import { spawn, type ChildProcess } from "node:child_process";
import { err, ok, type Result } from "../domain/types.js";
import { WorkspaceError } from "../domain/errors.js";
import type { Logger } from "../logging/logger.js";

export type HookName = "after_create" | "before_run" | "after_run" | "before_remove";

export interface HookExecutionResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

const MAX_CAPTURED_OUTPUT_BYTES = 8_192;
const MAX_LOG_SNIPPET_CHARS = 512;

function truncateForLog(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_LOG_SNIPPET_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_LOG_SNIPPET_CHARS)}...[truncated]`;
}

function appendCapped(current: string, chunk: Buffer): string {
  if (current.length >= MAX_CAPTURED_OUTPUT_BYTES) {
    return current;
  }
  const next = current + chunk.toString("utf8");
  return next.length > MAX_CAPTURED_OUTPUT_BYTES
    ? next.slice(0, MAX_CAPTURED_OUTPUT_BYTES)
    : next;
}

function spawnHookProcess(script: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  if (process.platform === "win32") {
    return spawn(script, {
      cwd,
      env,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  }
  return spawn("sh", ["-lc", script], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
    windowsHide: true,
  });
}

export function terminateProcessTree(child: ChildProcess): void {
  if (child.pid === undefined) {
    return;
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      child.kill("SIGKILL");
    }
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited
    }
  }
}

export interface RunHookOptions {
  readonly hookName: HookName;
  readonly script: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly logger: Logger;
  readonly issueId?: string;
  readonly issueIdentifier?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Execute a workspace lifecycle hook script with timeout enforcement and truncated logging
 * (SPEC Section 9.4 & 15.4).
 */
export async function runWorkspaceHook(
  options: RunHookOptions,
): Promise<Result<HookExecutionResult, WorkspaceError>> {
  const startedAt = Date.now();
  const logFields: Record<string, unknown> = {
    hook: options.hookName,
    cwd: options.cwd,
    timeout_ms: options.timeoutMs,
  };
  if (options.issueId) logFields.issue_id = options.issueId;
  if (options.issueIdentifier) logFields.issue_identifier = options.issueIdentifier;

  options.logger.info("workspace_hook_started", logFields);

  return new Promise<Result<HookExecutionResult, WorkspaceError>>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    let child: ChildProcess;
    try {
      child = spawnHookProcess(options.script, options.cwd, options.env ?? process.env);
    } catch (caught: unknown) {
      const message = caught instanceof Error ? caught.message : String(caught);
      options.logger.error("workspace_hook_failed", {
        ...logFields,
        outcome: "failed",
        error: message,
      });
      resolve(
        err(
          new WorkspaceError("hook_failed", `Failed to start hook ${options.hookName}: ${message}`, {
            cause: caught,
          }),
        ),
      );
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateProcessTree(child);
    }, options.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendCapped(stderr, chunk);
    });

    child.on("error", (spawnError: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      options.logger.error("workspace_hook_failed", {
        ...logFields,
        duration_ms: durationMs,
        outcome: "failed",
        error: spawnError.message,
      });
      resolve(
        err(
          new WorkspaceError(
            "hook_failed",
            `Hook ${options.hookName} failed to execute: ${spawnError.message}`,
            { cause: spawnError },
          ),
        ),
      );
    });

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;

      if (timedOut) {
        options.logger.error("workspace_hook_timeout", {
          ...logFields,
          duration_ms: durationMs,
          outcome: "timed_out",
          stdout: truncateForLog(stdout),
          stderr: truncateForLog(stderr),
        });
        resolve(
          err(
            new WorkspaceError(
              "hook_timeout",
              `Hook ${options.hookName} timed out after ${options.timeoutMs}ms`,
              { details: { hook: options.hookName, timeout_ms: options.timeoutMs } },
            ),
          ),
        );
        return;
      }

      if (code === 0) {
        options.logger.info("workspace_hook_completed", {
          ...logFields,
          duration_ms: durationMs,
          outcome: "completed",
        });
        resolve(ok({ exitCode: 0, stdout, stderr, durationMs }));
        return;
      }

      const reason =
        code !== null ? `exit code ${code}` : `terminated by signal ${signal ?? "unknown"}`;
      options.logger.error("workspace_hook_failed", {
        ...logFields,
        duration_ms: durationMs,
        outcome: "failed",
        exit_code: code,
        signal: signal ?? null,
        stdout: truncateForLog(stdout),
        stderr: truncateForLog(stderr),
      });
      resolve(
        err(
          new WorkspaceError(
            "hook_failed",
            `Hook ${options.hookName} failed (${reason})${stderr.trim() ? `: ${truncateForLog(stderr)}` : ""}`,
            { details: { hook: options.hookName, exit_code: code, signal } },
          ),
        ),
      );
    });
  });
}
