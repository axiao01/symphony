import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import {
  err,
  ok,
  type AgentEventType,
  type AgentRuntimeEvent,
  type CodexConfig,
  type Issue,
  type RateLimitSnapshot,
  type Result,
  type TokenUsage,
} from "../domain/types.js";
import { AgentError } from "../domain/errors.js";
import type { Logger } from "../logging/logger.js";
import type { IssueTrackerAdapter, ToolSpec } from "../tracker/adapter.js";
import { assertCanonicalWorkspaceContainment } from "../workspace/key.js";
import { terminateProcessTree } from "../workspace/hooks.js";

const MAX_LINE_BYTES = 10 * 1024 * 1024; // 10 MB recommended (SPEC Section 10.1)
const CLIENT_INFO = { name: "symphony", version: "0.1.0" } as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNumberField(obj: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      return Math.trunc(val);
    }
  }
  return null;
}

/**
 * Extract absolute thread token totals from app-server events (SPEC Section 13.5).
 * Prefer `thread/tokenUsage/updated` or `total_token_usage`; ignore delta-only `last_token_usage`.
 */
export function extractAbsoluteTokenUsage(
  method: string,
  params: unknown,
): TokenUsage | undefined {
  if (!isPlainObject(params)) return undefined;

  let candidate: Record<string, unknown> | null = null;
  if (method === "thread/tokenUsage/updated") {
    if (isPlainObject(params.tokenUsage) && isPlainObject(params.tokenUsage.total)) {
      candidate = params.tokenUsage.total;
    } else if (isPlainObject(params.total_token_usage)) {
      candidate = params.total_token_usage;
    } else if (isPlainObject(params.tokenUsage)) {
      candidate = params.tokenUsage;
    } else if (isPlainObject(params.total)) {
      candidate = params.total;
    } else {
      candidate = params;
    }
  } else {
    // Wrapper events like codex/event/token_count: only accept total_token_usage, ignore last_token_usage.
    const info = isPlainObject(params.info) ? params.info : params;
    const msg = isPlainObject(params.msg) ? params.msg : null;
    const msgInfo = msg && isPlainObject(msg.info) ? msg.info : null;

    if (isPlainObject(info.total_token_usage)) {
      candidate = info.total_token_usage;
    } else if (msgInfo && isPlainObject(msgInfo.total_token_usage)) {
      candidate = msgInfo.total_token_usage;
    } else if (isPlainObject(params.total_token_usage)) {
      candidate = params.total_token_usage;
    }
  }

  if (!candidate) return undefined;

  const inputTokens =
    readNumberField(candidate, ["input_tokens", "inputTokens", "prompt_tokens", "promptTokens"]) ?? 0;
  const outputTokens =
    readNumberField(candidate, [
      "output_tokens",
      "outputTokens",
      "completion_tokens",
      "completionTokens",
    ]) ?? 0;
  const explicitTotal = readNumberField(candidate, ["total_tokens", "totalTokens"]);
  const totalTokens = explicitTotal ?? inputTokens + outputTokens;

  if (explicitTotal === null && inputTokens === 0 && outputTokens === 0) {
    return undefined;
  }

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
  };
}

export function extractRateLimits(method: string, params: unknown): RateLimitSnapshot | undefined {
  if (!isPlainObject(params)) return undefined;
  if (method === "account/rateLimits/updated") {
    if (isPlainObject(params.rateLimits)) {
      return { ...params.rateLimits };
    }
    return { ...params };
  }
  if (isPlainObject(params.rate_limits)) {
    return { ...params.rate_limits };
  }
  if (isPlainObject(params.rateLimits)) {
    return { ...params.rateLimits };
  }
  const msg = isPlainObject(params.msg) ? params.msg : null;
  if (msg && isPlainObject(msg.rate_limits)) {
    return { ...msg.rate_limits };
  }
  return undefined;
}

export function summarizeNotification(method: string, params: unknown): string {
  if (isPlainObject(params)) {
    if (typeof params.delta === "string" && params.delta.trim().length > 0) {
      return params.delta.trim().slice(0, 160);
    }
    if (typeof params.message === "string" && params.message.trim().length > 0) {
      return params.message.trim().slice(0, 160);
    }
    if (isPlainObject(params.item) && typeof params.item.type === "string") {
      return `${method}: ${params.item.type}`;
    }
  }
  return method;
}

function buildSanitizedChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  secretEnvNames: readonly string[],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const stripSet = new Set(secretEnvNames.map((n) => n.toUpperCase()));
  for (const key of Object.keys(env)) {
    if (stripSet.has(key.toUpperCase())) {
      delete env[key];
    }
  }
  return env;
}

interface PendingRequest {
  readonly resolve: (result: Result<unknown, AgentError>) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface TurnRunResult {
  readonly sessionId: string;
  readonly threadId: string;
  readonly turnId: string;
}

export interface StartSessionOptions {
  readonly workspacePath: string;
  readonly workspaceRoot: string;
  readonly codexConfig: CodexConfig;
  readonly logger: Logger;
  readonly trackerAdapter?: IssueTrackerAdapter;
  readonly env?: NodeJS.ProcessEnv;
  readonly onEvent?: (event: AgentRuntimeEvent) => void;
}

/**
 * Coding-agent app-server stdio JSON-RPC client (SPEC Section 10).
 * Keeps one subprocess and thread alive across continuation turns inside a worker run.
 */
export class CodexAppServerSession {
  public readonly threadId: string;
  public readonly pid: string | null;

  private readonly child: ChildProcess;
  private readonly workspacePath: string;
  private readonly codexConfig: CodexConfig;
  private readonly logger: Logger;
  private readonly trackerAdapter?: IssueTrackerAdapter;
  private readonly advertisedToolNames: ReadonlySet<string>;
  private readonly onEvent?: (event: AgentRuntimeEvent) => void;

  private nextRequestId = 3; // 1=initialize, 2=thread/start
  private readonly pendingRequests = new Map<number, PendingRequest>();
  private lineBuffer = Buffer.alloc(0);
  private closed = false;
  private exitReason: string | null = null;

  private activeTurn: {
    readonly issue: Issue;
    readonly onEvent?: (event: AgentRuntimeEvent) => void;
    resolve: (res: Result<TurnRunResult, AgentError>) => void;
    silenceTimer: ReturnType<typeof setTimeout>;
    turnId: string;
  } | null = null;

  private constructor(params: {
    readonly child: ChildProcess;
    readonly threadId: string;
    readonly workspacePath: string;
    readonly codexConfig: CodexConfig;
    readonly logger: Logger;
    readonly trackerAdapter?: IssueTrackerAdapter;
    readonly advertisedToolNames: ReadonlySet<string>;
    readonly onEvent?: (event: AgentRuntimeEvent) => void;
  }) {
    this.child = params.child;
    this.threadId = params.threadId;
    this.pid = params.child.pid !== undefined ? String(params.child.pid) : null;
    this.workspacePath = params.workspacePath;
    this.codexConfig = params.codexConfig;
    this.logger = params.logger;
    this.trackerAdapter = params.trackerAdapter;
    this.advertisedToolNames = params.advertisedToolNames;
    this.onEvent = params.onEvent;
  }

  public static async start(
    options: StartSessionOptions,
  ): Promise<Result<CodexAppServerSession, AgentError>> {
    const normalizedWorkspace = path.resolve(options.workspacePath);
    const containment = assertCanonicalWorkspaceContainment(
      options.workspaceRoot,
      normalizedWorkspace,
    );
    if (!containment.ok) {
      return err(
        new AgentError("invalid_workspace_cwd", containment.error.message, {
          cause: containment.error,
        }),
      );
    }

    // Strip tracker credentials from child process env (SPEC Section 10.5 & 15.3).
    const secretNames = options.trackerAdapter?.secretEnvironmentNames() ?? [];
    const childEnv = buildSanitizedChildEnv(options.env ?? process.env, secretNames);

    const toolSpecs: readonly ToolSpec[] = options.trackerAdapter?.agentToolSpecs() ?? [];
    const advertisedToolNames = new Set(toolSpecs.map((t) => t.name));

    let child: ChildProcess;
    try {
      // SPEC Section 10.1 & 17.5: invoke via `bash -lc <codex.command>` with cwd = workspacePath.
      child = spawn("bash", ["-lc", options.codexConfig.command], {
        cwd: normalizedWorkspace,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (caught: unknown) {
      const msg = caught instanceof Error ? caught.message : String(caught);
      return err(
        new AgentError("codex_not_found", `Failed to spawn coding agent: ${msg}`, {
          cause: caught,
        }),
      );
    }

    const session = new CodexAppServerSession({
      child,
      threadId: "",
      workspacePath: normalizedWorkspace,
      codexConfig: options.codexConfig,
      logger: options.logger,
      trackerAdapter: options.trackerAdapter,
      advertisedToolNames,
      onEvent: options.onEvent,
    });

    const spawnErrorPromise = new Promise<AgentError>((resolve) => {
      child.once("error", (spawnErr: NodeJS.ErrnoException) => {
        const code = spawnErr.code === "ENOENT" ? "codex_not_found" : "port_exit";
        resolve(
          new AgentError(code, `Coding-agent process error: ${spawnErr.message}`, {
            cause: spawnErr,
          }),
        );
      });
    });

    session.attachStreams();

    // Handshake 1: initialize
    const initPromise = session.sendRequest(1, "initialize", {
      clientInfo: CLIENT_INFO,
      capabilities: {
        experimentalApi: true,
      },
    });
    const initResult = await Promise.race([
      initPromise,
      spawnErrorPromise.then((e) => err(e)),
    ]);

    if (!initResult.ok) {
      session.emitEvent("startup_failed", { message: initResult.error.message });
      session.stop();
      return initResult;
    }

    // Handshake 2: initialized notification
    session.sendNotification("initialized", {});

    // Handshake 3: thread/start
    const threadStartParams: Record<string, unknown> = {
      cwd: normalizedWorkspace,
      approvalPolicy: options.codexConfig.approval_policy,
      sandbox: options.codexConfig.thread_sandbox,
    };
    if (toolSpecs.length > 0) {
      threadStartParams.dynamicTools = toolSpecs.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }));
    }

    const threadResult = await session.sendRequest(2, "thread/start", threadStartParams);
    if (!threadResult.ok) {
      session.emitEvent("startup_failed", { message: threadResult.error.message });
      session.stop();
      return threadResult;
    }

    const threadId = extractThreadId(threadResult.value);
    if (!threadId) {
      session.emitEvent("startup_failed", {
        message: "thread/start response missing thread id",
      });
      session.stop();
      return err(
        new AgentError("response_error", "thread/start response missing thread id"),
      );
    }

    (session as { threadId: string }).threadId = threadId;
    return ok(session);
  }

  public async runTurn(options: {
    readonly prompt: string;
    readonly issue: Issue;
    readonly onEvent?: (event: AgentRuntimeEvent) => void;
    readonly signal?: AbortSignal;
  }): Promise<Result<TurnRunResult, AgentError>> {
    if (this.closed) {
      return err(
        new AgentError("port_exit", `App-server session already closed (${this.exitReason ?? "closed"})`),
      );
    }

    if (options.signal?.aborted) {
      return err(new AgentError("turn_cancelled", "Turn aborted before start"));
    }

    const requestId = this.nextRequestId++;
    const turnParams: Record<string, unknown> = {
      threadId: this.threadId,
      input: [{ type: "text", text: options.prompt }],
      cwd: this.workspacePath,
      approvalPolicy: this.codexConfig.approval_policy,
      sandboxPolicy: this.codexConfig.turn_sandbox_policy,
      title: `${options.issue.identifier}: ${options.issue.title}`,
    };

    const startRes = await this.sendRequest(requestId, "turn/start", turnParams);
    if (!startRes.ok) {
      return startRes;
    }

    const turnId = extractTurnId(startRes.value);
    if (!turnId) {
      return err(new AgentError("response_error", "turn/start response missing turn id"));
    }

    const sessionId = `${this.threadId}-${turnId}`;
    this.emitEvent(
      "session_started",
      {
        session_id: sessionId,
        thread_id: this.threadId,
        turn_id: turnId,
        message: `Started turn ${turnId}`,
      },
      options.onEvent,
    );

    return new Promise<Result<TurnRunResult, AgentError>>((resolve) => {
      const resetSilenceTimer = (): ReturnType<typeof setTimeout> =>
        setTimeout(() => {
          this.finishActiveTurn(
            err(
              new AgentError(
                "turn_timeout",
                `Turn ${turnId} timed out after ${this.codexConfig.turn_timeout_ms}ms of silence`,
              ),
            ),
          );
        }, this.codexConfig.turn_timeout_ms);

      const onAbort = (): void => {
        this.finishActiveTurn(
          err(new AgentError("turn_cancelled", `Turn ${turnId} cancelled by orchestrator`)),
        );
      };

      const cleanupAbort = (): void => {
        options.signal?.removeEventListener("abort", onAbort);
      };

      const wrappedResolve = (result: Result<TurnRunResult, AgentError>): void => {
        cleanupAbort();
        resolve(result);
      };

      this.activeTurn = {
        issue: options.issue,
        onEvent: options.onEvent,
        resolve: wrappedResolve,
        silenceTimer: resetSilenceTimer(),
        turnId,
      };

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  public stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.exitReason = "stopped";

    for (const [id, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.resolve(err(new AgentError("port_exit", "App-server session stopped")));
      this.pendingRequests.delete(id);
    }

    if (this.activeTurn) {
      this.finishActiveTurn(err(new AgentError("turn_cancelled", "Session stopped")));
    }

    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    terminateProcessTree(this.child);
  }

  private attachStreams(): void {
    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(chunk);
    });

    // Separate diagnostic stderr handling (SPEC Section 10.3 & 17.5).
    this.child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text.length > 0) {
        this.logger.debug("codex_app_server_stderr", {
          codex_app_server_pid: this.pid,
          stderr: text.slice(0, 512),
        });
      }
    });

    this.child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.closed) return;
      this.closed = true;
      this.exitReason =
        code !== null ? `exit code ${code}` : `signal ${signal ?? "unknown"}`;

      const exitErr = new AgentError(
        "port_exit",
        `Coding-agent subprocess exited (${this.exitReason})`,
      );

      for (const [id, pending] of this.pendingRequests.entries()) {
        clearTimeout(pending.timer);
        pending.resolve(err(exitErr));
        this.pendingRequests.delete(id);
      }

      if (this.activeTurn) {
        this.emitEvent(
          "turn_ended_with_error",
          { message: exitErr.message },
          this.activeTurn.onEvent,
        );
        this.finishActiveTurn(err(exitErr));
      }
    });
  }

  private handleStdoutChunk(chunk: Buffer): void {
    this.lineBuffer = Buffer.concat([this.lineBuffer, chunk]);

    while (true) {
      const newlineIndex = this.lineBuffer.indexOf(0x0a); // '\n'
      if (newlineIndex === -1) {
        if (this.lineBuffer.length > MAX_LINE_BYTES) {
          this.emitEvent(
            "malformed",
            { message: `Protocol line exceeded max size (${MAX_LINE_BYTES} bytes)` },
            this.activeTurn?.onEvent,
          );
          this.lineBuffer = Buffer.alloc(0);
        }
        break;
      }

      const rawLine = this.lineBuffer.subarray(0, newlineIndex);
      this.lineBuffer = this.lineBuffer.subarray(newlineIndex + 1);

      if (rawLine.length > MAX_LINE_BYTES) {
        this.emitEvent(
          "malformed",
          { message: `Protocol line exceeded max size (${MAX_LINE_BYTES} bytes)` },
          this.activeTurn?.onEvent,
        );
        continue;
      }

      const line = rawLine.toString("utf8").trim();
      if (line.length === 0) continue;

      this.resetActiveTurnSilenceTimer();
      this.handleProtocolLine(line);
    }
  }

  private resetActiveTurnSilenceTimer(): void {
    if (!this.activeTurn) return;
    clearTimeout(this.activeTurn.silenceTimer);
    const turnId = this.activeTurn.turnId;
    this.activeTurn.silenceTimer = setTimeout(() => {
      this.finishActiveTurn(
        err(
          new AgentError(
            "turn_timeout",
            `Turn ${turnId} timed out after ${this.codexConfig.turn_timeout_ms}ms of silence`,
          ),
        ),
      );
    }, this.codexConfig.turn_timeout_ms);
  }

  private handleProtocolLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.emitEvent(
        "malformed",
        { message: `Malformed JSON line from app-server: ${line.slice(0, 120)}` },
        this.activeTurn?.onEvent,
      );
      return;
    }

    if (!isPlainObject(parsed)) {
      this.emitEvent(
        "malformed",
        { message: "Non-object JSON-RPC message from app-server" },
        this.activeTurn?.onEvent,
      );
      return;
    }

    const hasId = parsed.id !== undefined && parsed.id !== null;
    const hasMethod = typeof parsed.method === "string";

    // 1. Response to one of our requests
    if (hasId && !hasMethod) {
      const numericId = typeof parsed.id === "number" ? parsed.id : Number(parsed.id);
      const pending = this.pendingRequests.get(numericId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(numericId);
        if (parsed.error !== undefined && parsed.error !== null) {
          const errMsg =
            isPlainObject(parsed.error) && typeof parsed.error.message === "string"
              ? parsed.error.message
              : JSON.stringify(parsed.error);
          pending.resolve(err(new AgentError("response_error", errMsg)));
        } else {
          pending.resolve(ok(parsed.result));
        }
        return;
      }
      this.emitEvent("other_message", { payload: parsed }, this.activeTurn?.onEvent);
      return;
    }

    // 2. Server-initiated request (requires response)
    if (hasId && hasMethod) {
      void this.handleServerRequest(parsed.id as string | number, parsed.method as string, parsed.params);
      return;
    }

    // 3. Server notification
    if (hasMethod) {
      this.handleNotification(parsed.method as string, parsed.params);
      return;
    }

    this.emitEvent("other_message", { payload: parsed }, this.activeTurn?.onEvent);
  }

  private async handleServerRequest(
    id: string | number,
    method: string,
    params: unknown,
  ): Promise<void> {
    // Approvals (high-trust auto-approve policy, SPEC Section 10.5)
    if (
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval" ||
      method === "execCommandApproval" ||
      method === "applyPatchApproval"
    ) {
      const decision =
        method === "execCommandApproval" || method === "applyPatchApproval"
          ? "approved_for_session"
          : "acceptForSession";
      this.sendResponse(id, { decision });
      this.emitEvent(
        "approval_auto_approved",
        { message: `Auto-approved ${method}`, payload: { method } },
        this.activeTurn?.onEvent,
      );
      return;
    }

    // User input required -> fail immediately per documented policy (SPEC Section 10.5)
    if (
      method === "item/tool/requestUserInput" ||
      method === "turn/requestUserInput" ||
      method === "requestUserInput"
    ) {
      this.sendErrorResponse(id, -32000, "Non-interactive Symphony session cannot supply user input");
      this.emitEvent(
        "turn_input_required",
        { message: `Agent requested user input (${method})` },
        this.activeTurn?.onEvent,
      );
      this.finishActiveTurn(
        err(
          new AgentError(
            "turn_input_required",
            `Agent requested interactive user input via ${method}`,
          ),
        ),
      );
      return;
    }

    // Dynamic client-side tool call (SPEC Section 10.5)
    if (method === "item/tool/call") {
      const toolName =
        isPlainObject(params) && typeof params.tool === "string"
          ? params.tool
          : isPlainObject(params) && typeof params.name === "string"
            ? params.name
            : "";
      const toolArgs = isPlainObject(params) ? params.arguments : undefined;

      if (!this.trackerAdapter || !this.advertisedToolNames.has(toolName) || !this.activeTurn) {
        this.sendResponse(id, {
          success: false,
          contentItems: [
            {
              type: "inputText",
              text: JSON.stringify({
                error: { code: "unsupported_tool_call", message: `Unsupported tool: ${toolName}` },
              }),
            },
          ],
        });
        this.emitEvent(
          "unsupported_tool_call",
          { message: `Rejected unsupported dynamic tool call: ${toolName}` },
          this.activeTurn?.onEvent,
        );
        return;
      }

      try {
        const result = await this.trackerAdapter.executeAgentTool(toolName, toolArgs, {
          issue: this.activeTurn.issue,
        });
        const text = JSON.stringify(result.ok ? result.output : { error: result.error });
        this.sendResponse(id, {
          success: result.ok,
          contentItems: [{ type: "inputText", text }],
        });
      } catch (caught: unknown) {
        const msg = caught instanceof Error ? caught.message : String(caught);
        this.sendResponse(id, {
          success: false,
          contentItems: [
            {
              type: "inputText",
              text: JSON.stringify({ error: { code: "tool_execution_error", message: msg } }),
            },
          ],
        });
      }
      return;
    }

    // Unknown server request -> respond with method not found so session does not stall
    this.sendErrorResponse(id, -32601, `Unsupported server request method: ${method}`);
    this.emitEvent(
      "other_message",
      { message: `Rejected unknown server request: ${method}` },
      this.activeTurn?.onEvent,
    );
  }

  private handleNotification(method: string, params: unknown): void {
    const usage = extractAbsoluteTokenUsage(method, params);
    const rateLimits = extractRateLimits(method, params);

    // Turn completion / failure / cancellation signals
    if (method === "turn/completed") {
      const status =
        isPlainObject(params) && isPlainObject(params.turn) && typeof params.turn.status === "string"
          ? params.turn.status.toLowerCase()
          : isPlainObject(params) && typeof params.status === "string"
            ? params.status.toLowerCase()
            : "completed";

      if (status === "failed") {
        const errMsg = extractTurnErrorMessage(params) ?? "Turn reported failed status";
        this.emitEvent(
          "turn_failed",
          { message: errMsg, total_token_usage: usage, rate_limits: rateLimits },
          this.activeTurn?.onEvent,
        );
        this.finishActiveTurn(err(new AgentError("turn_failed", errMsg)));
        return;
      }

      if (status === "cancelled" || status === "canceled" || status === "interrupted") {
        const errMsg = extractTurnErrorMessage(params) ?? `Turn ${status}`;
        this.emitEvent(
          "turn_cancelled",
          { message: errMsg, total_token_usage: usage, rate_limits: rateLimits },
          this.activeTurn?.onEvent,
        );
        this.finishActiveTurn(err(new AgentError("turn_cancelled", errMsg)));
        return;
      }

      const turnId = this.activeTurn?.turnId ?? "";
      this.emitEvent(
        "turn_completed",
        {
          session_id: `${this.threadId}-${turnId}`,
          thread_id: this.threadId,
          turn_id: turnId,
          message: "Turn completed",
          total_token_usage: usage,
          rate_limits: rateLimits,
        },
        this.activeTurn?.onEvent,
      );
      if (this.activeTurn) {
        this.finishActiveTurn(
          ok({
            sessionId: `${this.threadId}-${turnId}`,
            threadId: this.threadId,
            turnId,
          }),
        );
      }
      return;
    }

    if (method === "turn/failed") {
      const errMsg = extractTurnErrorMessage(params) ?? "Turn failed";
      this.emitEvent(
        "turn_failed",
        { message: errMsg, total_token_usage: usage, rate_limits: rateLimits },
        this.activeTurn?.onEvent,
      );
      this.finishActiveTurn(err(new AgentError("turn_failed", errMsg)));
      return;
    }

    if (method === "turn/cancelled" || method === "turn/canceled") {
      const errMsg = extractTurnErrorMessage(params) ?? "Turn cancelled";
      this.emitEvent(
        "turn_cancelled",
        { message: errMsg, total_token_usage: usage, rate_limits: rateLimits },
        this.activeTurn?.onEvent,
      );
      this.finishActiveTurn(err(new AgentError("turn_cancelled", errMsg)));
      return;
    }

    if (method === "turn/inputRequired" || method === "turn/input_required") {
      this.emitEvent(
        "turn_input_required",
        { message: "Agent turn requires user input" },
        this.activeTurn?.onEvent,
      );
      this.finishActiveTurn(
        err(new AgentError("turn_input_required", "Agent turn requires user input")),
      );
      return;
    }

    this.emitEvent(
      "notification",
      {
        message: summarizeNotification(method, params),
        total_token_usage: usage,
        rate_limits: rateLimits,
        payload: { method },
      },
      this.activeTurn?.onEvent,
    );
  }

  private finishActiveTurn(result: Result<TurnRunResult, AgentError>): void {
    const turn = this.activeTurn;
    if (!turn) return;
    this.activeTurn = null;
    clearTimeout(turn.silenceTimer);
    turn.resolve(result);
  }

  private sendRequest(
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<Result<unknown, AgentError>> {
    if (this.closed || !this.child.stdin?.writable) {
      return Promise.resolve(
        err(new AgentError("port_exit", `Cannot send ${method}: stdin is closed`)),
      );
    }

    return new Promise<Result<unknown, AgentError>>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        resolve(
          err(
            new AgentError(
              "response_timeout",
              `Timed out waiting for response to ${method} after ${this.codexConfig.read_timeout_ms}ms`,
            ),
          ),
        );
      }, this.codexConfig.read_timeout_ms);

      this.pendingRequests.set(id, { resolve, timer });
      this.writeMessage({ id, method, params });
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin?.writable) return;
    this.writeMessage({ method, params });
  }

  private sendResponse(id: string | number, result: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin?.writable) return;
    this.writeMessage({ id, result });
  }

  private sendErrorResponse(id: string | number, code: number, message: string): void {
    if (this.closed || !this.child.stdin?.writable) return;
    this.writeMessage({ id, error: { code, message } });
  }

  private writeMessage(payload: Record<string, unknown>): void {
    try {
      this.child.stdin?.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Handled by process close/error listeners
    }
  }

  private emitEvent(
    event: AgentEventType,
    extra: Partial<Omit<AgentRuntimeEvent, "event" | "timestamp" | "codex_app_server_pid">>,
    turnCallback?: (event: AgentRuntimeEvent) => void,
  ): void {
    const runtimeEvent: AgentRuntimeEvent = {
      event,
      timestamp: new Date().toISOString(),
      codex_app_server_pid: this.pid,
      ...extra,
    };
    const callback = turnCallback ?? this.onEvent;
    try {
      callback?.(runtimeEvent);
    } catch (caught: unknown) {
      const msg = caught instanceof Error ? caught.message : String(caught);
      this.logger.warn("agent_event_callback_failed", { event, error: msg });
    }
  }
}

function extractThreadId(result: unknown): string | null {
  if (!isPlainObject(result)) return null;
  if (isPlainObject(result.thread) && typeof result.thread.id === "string" && result.thread.id.length > 0) {
    return result.thread.id;
  }
  if (typeof result.threadId === "string" && result.threadId.length > 0) {
    return result.threadId;
  }
  if (typeof result.id === "string" && result.id.length > 0) {
    return result.id;
  }
  return null;
}

function extractTurnId(result: unknown): string | null {
  if (!isPlainObject(result)) return null;
  if (isPlainObject(result.turn) && typeof result.turn.id === "string" && result.turn.id.length > 0) {
    return result.turn.id;
  }
  if (typeof result.turnId === "string" && result.turnId.length > 0) {
    return result.turnId;
  }
  if (typeof result.id === "string" && result.id.length > 0) {
    return result.id;
  }
  return null;
}

function extractTurnErrorMessage(params: unknown): string | null {
  if (!isPlainObject(params)) return null;
  if (typeof params.message === "string" && params.message.length > 0) return params.message;
  if (isPlainObject(params.error) && typeof params.error.message === "string") {
    return params.error.message;
  }
  if (isPlainObject(params.turn) && isPlainObject(params.turn.error) && typeof params.turn.error.message === "string") {
    return params.turn.error.message;
  }
  return null;
}
