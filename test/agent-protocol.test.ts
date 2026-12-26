import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAppServerSession } from "../src/agent/protocol.js";
import { runAgentAttempt } from "../src/agent/runner.js";
import { Logger } from "../src/logging/logger.js";
import {
  ok,
  type AgentRuntimeEvent,
  type CodexConfig,
  type Issue,
  type ServiceConfig,
} from "../src/domain/types.js";
import type { IssueTrackerAdapter } from "../src/tracker/adapter.js";

const tempDirs: string[] = [];
const mockServerPath = path.resolve(process.cwd(), "test", "fixtures", "mock-app-server.mjs");
const mockCommand = `node "${mockServerPath.replace(/\\/g, "/")}"`;

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "symphony-agent-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeSilentLogger(): Logger {
  return new Logger({
    minLevel: "debug",
    sinks: [{ name: "noop", write: () => undefined }],
  });
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "iss-100",
    native_ref: { provider: "linear", issue_id: "iss-100", project_slug: "p" },
    identifier: "ENG-100",
    title: "Fix protocol test",
    description: "Test description",
    priority: 1,
    state: "In Progress",
    branch_name: "eng-100",
    url: "https://linear.app/eng-100",
    assignee_id: null,
    labels: ["backend"],
    blocked_by: [],
    dispatchable: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeCodexConfig(overrides: Partial<CodexConfig> = {}): CodexConfig {
  return {
    command: mockCommand,
    approval_policy: "never",
    thread_sandbox: "workspace-write",
    turn_sandbox_policy: { type: "workspaceWrite" },
    turn_timeout_ms: 5_000,
    read_timeout_ms: 5_000,
    stall_timeout_ms: 60_000,
    ...overrides,
  };
}

function makeFakeAdapter(options?: {
  onRefresh?: () => Issue[];
  onToolCall?: (name: string, args: unknown, issue: Issue) => Promise<{ ok: true; output: string }>;
}): IssueTrackerAdapter {
  return {
    kind: "linear",
    fetchIssuesByStates: async () => ok([]),
    fetchIssuesByIds: async () => ok(options?.onRefresh ? options.onRefresh() : []),
    agentToolSpecs: () => [
      {
        name: "linear_graphql",
        description: "Run Linear GraphQL",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      },
    ],
    secretEnvironmentNames: () => ["LINEAR_API_KEY", "CUSTOM_TRACKER_SECRET"],
    executeAgentTool: async (name, args, ctx) => {
      if (options?.onToolCall) {
        return options.onToolCall(name, args, ctx.issue);
      }
      return { ok: true, output: { viewer: { id: "u1" }, issue_id: ctx.issue.id } };
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

describe("Section 17.5: Coding-Agent App-Server Client & Runner", () => {
  it("strips tracker secrets from child env, uses workspace cwd, advertises tools, and rejects out-of-root cwd", async () => {
    const root = await makeTempDir();
    const ws = path.join(root, "ENG-100");
    await fs.mkdir(ws, { recursive: true });

    // Out-of-root rejected before spawn
    const badCwd = await CodexAppServerSession.start({
      workspacePath: root,
      workspaceRoot: root,
      codexConfig: makeCodexConfig(),
      logger: makeSilentLogger(),
    });
    expect(badCwd.ok).toBe(false);
    if (!badCwd.ok) expect(badCwd.error.code).toBe("invalid_workspace_cwd");

    const events: AgentRuntimeEvent[] = [];
    const sessionRes = await CodexAppServerSession.start({
      workspacePath: ws,
      workspaceRoot: root,
      codexConfig: makeCodexConfig(),
      logger: makeSilentLogger(),
      trackerAdapter: makeFakeAdapter(),
      env: {
        ...process.env,
        MOCK_SCENARIO: "env_check",
        LINEAR_API_KEY: "super-secret-token",
        CUSTOM_TRACKER_SECRET: "another-secret",
      },
    });
    expect(sessionRes.ok).toBe(true);
    if (!sessionRes.ok) return;

    try {
      const turnRes = await sessionRes.value.runTurn({
        prompt: "Hello agent",
        issue: makeIssue(),
        onEvent: (e) => events.push(e),
      });
      expect(turnRes.ok).toBe(true);
      if (turnRes.ok) {
        expect(turnRes.value.sessionId).toBe("thr_mock_1-turn_mock_1");
      }

      const notif = events.find((e) => e.event === "notification" && e.message?.startsWith("{"));
      expect(notif).toBeTruthy();
      const info = JSON.parse(notif!.message!) as {
        cwdBase: string;
        leakedSecret: boolean;
        tools: string[];
        approvalPolicy: string;
      };
      expect(info.leakedSecret).toBe(false);
      expect(info.tools).toEqual(["linear_graphql"]);
      expect(info.approvalPolicy).toBe("never");
      expect(info.cwdBase).toBe("ENG-100");
    } finally {
      sessionRes.value.stop();
    }
  });

  it("handles auto-approvals, advertised host-side tool execution, and unsupported tool rejection without stalling", async () => {
    const root = await makeTempDir();
    const ws = path.join(root, "ENG-100");
    await fs.mkdir(ws, { recursive: true });

    let capturedToolIssueId: string | null = null;
    const adapter = makeFakeAdapter({
      onToolCall: async (_name, _args, issue) => {
        capturedToolIssueId = issue.id;
        return { ok: true, output: "tool-result-ok" };
      },
    });

    const events: AgentRuntimeEvent[] = [];
    const sessionRes = await CodexAppServerSession.start({
      workspacePath: ws,
      workspaceRoot: root,
      codexConfig: makeCodexConfig(),
      logger: makeSilentLogger(),
      trackerAdapter: adapter,
      env: { ...process.env, MOCK_SCENARIO: "approvals_and_tools" },
    });
    expect(sessionRes.ok).toBe(true);
    if (!sessionRes.ok) return;

    try {
      const res = await sessionRes.value.runTurn({
        prompt: "Test tools",
        issue: makeIssue(),
        onEvent: (e) => events.push(e),
      });
      expect(res.ok).toBe(true);
      expect(capturedToolIssueId).toBe("iss-100");
      expect(events.some((e) => e.event === "approval_auto_approved")).toBe(true);
      expect(events.some((e) => e.event === "unsupported_tool_call")).toBe(true);
      expect(events.some((e) => e.message === "tool_ok=true")).toBe(true);
    } finally {
      sessionRes.value.stop();
    }
  });

  it("handles partial chunks, malformed lines, absolute token totals (ignoring delta-only), and rate limits", async () => {
    const root = await makeTempDir();
    const ws = path.join(root, "ENG-100");
    await fs.mkdir(ws, { recursive: true });

    const events: AgentRuntimeEvent[] = [];
    const sessionRes = await CodexAppServerSession.start({
      workspacePath: ws,
      workspaceRoot: root,
      codexConfig: makeCodexConfig(),
      logger: makeSilentLogger(),
      env: { ...process.env, MOCK_SCENARIO: "chunked_and_tokens" },
    });
    expect(sessionRes.ok).toBe(true);
    if (!sessionRes.ok) return;

    try {
      const res = await sessionRes.value.runTurn({
        prompt: "Chunk test",
        issue: makeIssue(),
        onEvent: (e) => events.push(e),
      });
      expect(res.ok).toBe(true);
      expect(events.some((e) => e.event === "malformed")).toBe(true);
      expect(events.some((e) => e.message === "chunked message ok")).toBe(true);
      const tokenEvents = events.filter((e) => e.total_token_usage !== undefined);
      expect(tokenEvents.length).toBe(2);
      expect(tokenEvents[0]?.total_token_usage).toEqual({
        input_tokens: 120,
        output_tokens: 80,
        total_tokens: 200,
      });
      expect(events.some((e) => e.rate_limits?.requests_remaining === 42)).toBe(true);
    } finally {
      sessionRes.value.stop();
    }
  });

  it("fails immediately on user input requests and enforces read_timeout_ms & turn_timeout_ms", async () => {
    const root = await makeTempDir();
    const ws = path.join(root, "ENG-100");
    await fs.mkdir(ws, { recursive: true });

    // 1. User input required -> immediate turn_input_required error
    const inputSession = await CodexAppServerSession.start({
      workspacePath: ws,
      workspaceRoot: root,
      codexConfig: makeCodexConfig(),
      logger: makeSilentLogger(),
      env: { ...process.env, MOCK_SCENARIO: "user_input" },
    });
    expect(inputSession.ok).toBe(true);
    if (inputSession.ok) {
      const res = await inputSession.value.runTurn({ prompt: "Hi", issue: makeIssue() });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("turn_input_required");
      inputSession.value.stop();
    }

    // 2. Read timeout during initialize
    const readTimeoutRes = await CodexAppServerSession.start({
      workspacePath: ws,
      workspaceRoot: root,
      codexConfig: makeCodexConfig({ read_timeout_ms: 250 }),
      logger: makeSilentLogger(),
      env: { ...process.env, MOCK_SCENARIO: "read_timeout" },
    });
    expect(readTimeoutRes.ok).toBe(false);
    if (!readTimeoutRes.ok) expect(readTimeoutRes.error.code).toBe("response_timeout");

    // 3. Turn silence timeout
    const turnTimeoutSession = await CodexAppServerSession.start({
      workspacePath: ws,
      workspaceRoot: root,
      codexConfig: makeCodexConfig({ turn_timeout_ms: 250 }),
      logger: makeSilentLogger(),
      env: { ...process.env, MOCK_SCENARIO: "turn_timeout" },
    });
    expect(turnTimeoutSession.ok).toBe(true);
    if (turnTimeoutSession.ok) {
      const res = await turnTimeoutSession.value.runTurn({ prompt: "Wait", issue: makeIssue() });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("turn_timeout");
      turnTimeoutSession.value.stop();
    }
  });

  it("runs multi-turn continuation loop on the same thread in AgentRunner until issue leaves active state", async () => {
    const root = await makeTempDir();
    const issue = makeIssue({ state: "In Progress" });
    let refreshCount = 0;

    const adapter = makeFakeAdapter({
      onRefresh: () => {
        refreshCount += 1;
        // Stay active after turn 1, then move to Human Review after turn 2
        return [
          {
            ...issue,
            state: refreshCount === 1 ? "In Progress" : "Human Review",
          },
        ];
      },
    });

    const config: ServiceConfig = {
      workflow_path: path.join(root, "WORKFLOW.md"),
      tracker: {
        kind: "linear",
        provider: {},
        required_labels: [],
        active_states: ["Todo", "In Progress"],
        terminal_states: ["Done"],
      },
      polling: { interval_ms: 30_000 },
      workspace: { root },
      hooks: {
        after_create: null,
        before_run: null,
        after_run: null,
        before_remove: null,
        timeout_ms: 5_000,
      },
      agent: {
        max_concurrent_agents: 2,
        max_turns: 5,
        max_retry_backoff_ms: 60_000,
        max_concurrent_agents_by_state: {},
      },
      codex: makeCodexConfig(),
      server: { port: null, host: "127.0.0.1" },
    };

    const sessionIds: string[] = [];
    const messages: string[] = [];
    const controller = new AbortController();

    const outcome = await runAgentAttempt({
      issue,
      attempt: null,
      promptTemplate: "Initial task for {{ issue.identifier }}",
      config,
      trackerAdapter: adapter,
      logger: makeSilentLogger(),
      signal: controller.signal,
      env: { ...process.env, MOCK_SCENARIO: "happy" },
      onAgentEvent: (ev) => {
        if (ev.event === "session_started" && ev.session_id) sessionIds.push(ev.session_id);
        if (ev.event === "notification" && ev.message) messages.push(ev.message);
      },
    });

    expect(outcome.kind).toBe("normal");
    if (outcome.kind === "normal") {
      expect(outcome.turnsExecuted).toBe(2);
    }
    expect(sessionIds).toEqual(["thr_mock_1-turn_mock_1", "thr_mock_1-turn_mock_2"]);
    expect(messages.some((m) => m.includes("Initial task for ENG-100"))).toBe(true);
    expect(messages.some((m) => m.includes("Continuation guidance (turn 2 of 5)"))).toBe(true);
  });
});
