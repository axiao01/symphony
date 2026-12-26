import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { computeRetryDelayMs, sortIssuesForDispatch } from "../src/orchestrator/scheduling.js";
import { WorkflowStore } from "../src/workflow/store.js";
import { Logger } from "../src/logging/logger.js";
import { err, ok, type Issue } from "../src/domain/types.js";
import type { IssueTrackerAdapter } from "../src/tracker/adapter.js";
import type { RunAgentAttemptOptions, WorkerExitOutcome } from "../src/agent/runner.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "symphony-orch-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeIssue(overrides: Partial<Issue> & { id: string; identifier: string }): Issue {
  return {
    native_ref: null,
    title: `Title ${overrides.identifier}`,
    description: null,
    priority: 2,
    state: "Todo",
    branch_name: null,
    url: `https://tracker.example/issues/${overrides.identifier}`,
    assignee_id: null,
    labels: [],
    blocked_by: [],
    dispatchable: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

class FakeTracker implements IssueTrackerAdapter {
  public readonly kind = "linear";
  public issuesById = new Map<string, Issue>();
  public failStateFetch = false;
  public failIdFetch = false;
  public stateFetchCalls = 0;
  public idFetchCalls = 0;

  constructor(issues: Issue[] = []) {
    for (const issue of issues) {
      this.issuesById.set(issue.id, issue);
    }
  }

  public async fetchIssuesByStates(stateNames: readonly string[]) {
    if (stateNames.length === 0) return ok([]);
    this.stateFetchCalls += 1;
    if (this.failStateFetch) {
      return err({ category: "tracker_request" as const, message: "simulated outage" });
    }
    const wanted = new Set(stateNames.map((s) => s.trim().toLowerCase()));
    const matched = [...this.issuesById.values()].filter((i) =>
      wanted.has(i.state.trim().toLowerCase()),
    );
    return ok(matched);
  }

  public async fetchIssuesByIds(issueIds: readonly string[]) {
    if (issueIds.length === 0) return ok([]);
    this.idFetchCalls += 1;
    if (this.failIdFetch) {
      return err({ category: "tracker_request" as const, message: "simulated refresh outage" });
    }
    const matched: Issue[] = [];
    for (const id of issueIds) {
      const found = this.issuesById.get(id);
      if (found) matched.push(found);
    }
    return ok(matched);
  }

  public agentToolSpecs() {
    return [];
  }
  public secretEnvironmentNames() {
    return [];
  }
  public async executeAgentTool() {
    return { ok: false as const, error: { code: "unsupported", message: "none" } };
  }
}

async function createWorkflowFile(
  dir: string,
  extraYaml: string = "",
  overrideTracker = false,
): Promise<{ wfPath: string; wsRoot: string }> {
  const wsRoot = path.join(dir, "workspaces");
  const wfPath = path.join(dir, "WORKFLOW.md");
  const trackerBlock = overrideTracker
    ? ""
    : `tracker:
  kind: linear
  provider:
    project_slug: test-proj
    api_key: dummy-key
`;
  await fs.writeFile(
    wfPath,
    `---
${trackerBlock}polling:
  interval_ms: 60000
workspace:
  root: "${wsRoot.replace(/\\/g, "/")}"
${extraYaml}
---
Work on {{ issue.identifier }}`,
    "utf8",
  );
  return { wfPath, wsRoot };
}

function makeSilentLogger(): Logger {
  return new Logger({
    minLevel: "error",
    sinks: [{ name: "noop", write: () => undefined }],
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Section 17.4: Orchestrator Dispatch, Reconciliation, and Retry", () => {
  it("sorts candidates by priority 1..4, then oldest created_at, then identifier", () => {
    const sorted = sortIssuesForDispatch([
      makeIssue({ id: "a", identifier: "ENG-9", priority: null, created_at: "2026-01-01T00:00:00Z" }),
      makeIssue({ id: "b", identifier: "ENG-5", priority: 0, created_at: "2025-12-31T00:00:00Z" }),
      makeIssue({ id: "c", identifier: "ENG-3", priority: 2, created_at: "2026-01-02T00:00:00Z" }),
      makeIssue({ id: "d", identifier: "ENG-2", priority: 2, created_at: "2026-01-01T00:00:00Z" }),
      makeIssue({ id: "e", identifier: "ENG-1", priority: 1, created_at: "2026-01-05T00:00:00Z" }),
      makeIssue({ id: "f", identifier: "ENG-4", priority: 2, created_at: "2026-01-01T00:00:00Z" }),
    ]);

    expect(sorted.map((i) => i.identifier)).toEqual([
      "ENG-1", // priority 1
      "ENG-2", // priority 2, older, ENG-2 < ENG-4
      "ENG-4", // priority 2, older
      "ENG-3", // priority 2, newer
      "ENG-5", // priority 0 (outside 1..4 bucket), older than ENG-9
      "ENG-9", // priority null
    ]);
  });

  it("computes continuation 1s and capped exponential backoff delays", () => {
    expect(computeRetryDelayMs({ delayType: "continuation", attempt: 1, maxRetryBackoffMs: 300_000 })).toBe(1000);
    expect(computeRetryDelayMs({ delayType: "failure", attempt: 1, maxRetryBackoffMs: 300_000 })).toBe(10_000);
    expect(computeRetryDelayMs({ delayType: "failure", attempt: 2, maxRetryBackoffMs: 300_000 })).toBe(20_000);
    expect(computeRetryDelayMs({ delayType: "failure", attempt: 3, maxRetryBackoffMs: 300_000 })).toBe(40_000);
    expect(computeRetryDelayMs({ delayType: "failure", attempt: 10, maxRetryBackoffMs: 45_000 })).toBe(45_000);
  });

  it("enforces dispatchable, required_labels, global and per-state concurrency caps, and startup cleanup", async () => {
    const dir = await makeTempDir();
    const { wfPath, wsRoot } = await createWorkflowFile(
      dir,
      `tracker:
  kind: linear
  provider:
    project_slug: test-proj
    api_key: dummy-key
  required_labels: ["Ready"]
  active_states: ["Todo", "In Progress"]
  terminal_states: ["Done"]
agent:
  max_concurrent_agents: 2
  max_concurrent_agents_by_state:
    "todo": 1`,
      true,
    );

    // Pre-create stale terminal workspace
    await fs.mkdir(path.join(wsRoot, "ENG-DONE"), { recursive: true });

    const tracker = new FakeTracker([
      makeIssue({ id: "done-1", identifier: "ENG-DONE", state: "Done" }),
      makeIssue({ id: "i1", identifier: "ENG-1", state: "Todo", priority: 1, labels: ["ready"], dispatchable: false }),
      makeIssue({ id: "i2", identifier: "ENG-2", state: "Todo", priority: 1, labels: ["other"], dispatchable: true }),
      makeIssue({ id: "i3", identifier: "ENG-3", state: "Todo", priority: 2, labels: ["ready"], dispatchable: true }),
      makeIssue({ id: "i4", identifier: "ENG-4", state: "Todo", priority: 3, labels: ["ready"], dispatchable: true }),
      makeIssue({ id: "i5", identifier: "ENG-5", state: "In Progress", priority: 4, labels: ["ready"], dispatchable: true }),
    ]);

    const dispatched: string[] = [];
    const resolvers = new Map<string, (outcome: WorkerExitOutcome) => void>();

    const logger = makeSilentLogger();
    const store = new WorkflowStore({ workflowPath: wfPath, logger });
    const orch = new Orchestrator({
      workflowStore: store,
      logger,
      createTrackerAdapter: () => ok(tracker),
      workerRunner: (opts: RunAgentAttemptOptions) => {
        dispatched.push(opts.issue.identifier);
        return new Promise<WorkerExitOutcome>((resolve) => {
          resolvers.set(opts.issue.id, resolve);
          opts.signal.addEventListener("abort", () =>
            resolve({ kind: "cancelled", reason: "aborted", workspacePath: null }),
          );
        });
      },
    });

    const init = await store.loadInitial();
    expect(init.ok).toBe(true);
    if (!init.ok) return;

    await orch.startupTerminalWorkspaceCleanup(init.value.config);
    await expect(fs.stat(path.join(wsRoot, "ENG-DONE"))).rejects.toThrow();

    await orch.runTick();

    // ENG-1 excluded (dispatchable=false), ENG-2 excluded (missing label "ready"),
    // ENG-3 dispatched (Todo cap = 1), ENG-4 skipped (Todo cap reached), ENG-5 dispatched (In Progress, global cap = 2).
    expect(dispatched).toEqual(["ENG-3", "ENG-5"]);
    expect(orch.getRuntimeSnapshot().counts.running).toBe(2);

    await orch.stop();
  });

  it("reconciles active updates, terminal workspace cleanup, non-active stops, and stall timeouts", async () => {
    const dir = await makeTempDir();
    const { wfPath, wsRoot } = await createWorkflowFile(
      dir,
      `codex:
  stall_timeout_ms: 1000`,
    );

    const issueA = makeIssue({ id: "a", identifier: "ENG-A", state: "In Progress" });
    const issueB = makeIssue({ id: "b", identifier: "ENG-B", state: "In Progress" });
    const issueC = makeIssue({ id: "c", identifier: "ENG-C", state: "In Progress" });
    const tracker = new FakeTracker([issueA, issueB, issueC]);

    await fs.mkdir(path.join(wsRoot, "ENG-A"), { recursive: true });
    await fs.mkdir(path.join(wsRoot, "ENG-B"), { recursive: true });
    await fs.mkdir(path.join(wsRoot, "ENG-C"), { recursive: true });

    let fakeNow = 10_000;
    const logger = makeSilentLogger();
    const store = new WorkflowStore({ workflowPath: wfPath, logger });
    const eventCallbacks = new Map<string, RunAgentAttemptOptions["onAgentEvent"]>();

    const orch = new Orchestrator({
      workflowStore: store,
      logger,
      clock: { nowMs: () => fakeNow, monotonicMs: () => fakeNow },
      createTrackerAdapter: () => ok(tracker),
      workerRunner: (opts) => {
        eventCallbacks.set(opts.issue.id, opts.onAgentEvent);
        opts.onTurnStarted?.(1);
        return new Promise<WorkerExitOutcome>((resolve) => {
          opts.signal.addEventListener("abort", () =>
            resolve({ kind: "cancelled", reason: "aborted", workspacePath: path.join(wsRoot, opts.issue.identifier) }),
          );
        });
      },
    });

    const init = await store.loadInitial();
    expect(init.ok).toBe(true);
    if (!init.ok) return;

    // Reconcile with no running issues is a no-op (no tracker ID fetch)
    await orch.reconcileRunningIssues(init.value.config);
    expect(tracker.idFetchCalls).toBe(0);

    // Dispatch all 3
    await orch.runTick();
    expect(orch.getRuntimeSnapshot().counts.running).toBe(3);

    // Emit token usage & rate limits on A and B (including repeated absolute totals -> no double counting)
    eventCallbacks.get("a")?.({
      event: "session_started",
      timestamp: new Date(fakeNow).toISOString(),
      codex_app_server_pid: "123",
      session_id: "thr-1-turn-1",
      total_token_usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
      rate_limits: { remaining: 99 },
    });
    eventCallbacks.get("a")?.({
      event: "notification",
      timestamp: new Date(fakeNow).toISOString(),
      codex_app_server_pid: "123",
      total_token_usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
    });

    const snapBefore = orch.getRuntimeSnapshot();
    expect(snapBefore.codex_totals.total_tokens).toBe(150);
    expect(snapBefore.rate_limits).toEqual({ remaining: 99 });

    // Transition A -> Done (terminal -> stop + clean workspace)
    // Transition B -> Human Review (non-active -> stop WITHOUT workspace cleanup)
    // Leave C active, but advance clock past stall_timeout_ms without events on C!
    tracker.issuesById.set("a", { ...issueA, state: "Done" });
    tracker.issuesById.set("b", { ...issueB, state: "Human Review" });

    // Bump A & B activity so they don't stall, while C stays stale at t=10000
    fakeNow = 10_800;
    eventCallbacks.get("a")?.({
      event: "notification",
      timestamp: new Date(fakeNow).toISOString(),
      codex_app_server_pid: "123",
    });
    eventCallbacks.get("b")?.({
      event: "notification",
      timestamp: new Date(fakeNow).toISOString(),
      codex_app_server_pid: "124",
    });

    fakeNow = 11_500; // C elapsed 1500ms > 1000ms stall_timeout_ms; A & B elapsed 700ms
    await orch.reconcileRunningIssues(init.value.config);

    // A stopped & workspace deleted
    await expect(fs.stat(path.join(wsRoot, "ENG-A"))).rejects.toThrow();
    // B stopped & workspace preserved
    await expect(fs.stat(path.join(wsRoot, "ENG-B"))).resolves.toBeTruthy();
    // C stalled -> stopped & retry queued
    const snapAfter = orch.getRuntimeSnapshot();
    expect(snapAfter.counts.running).toBe(0);
    expect(snapAfter.counts.retrying).toBe(1);
    expect(snapAfter.retrying[0]?.issue_identifier).toBe("ENG-C");
    expect(snapAfter.retrying[0]?.error).toContain("stalled");

    await orch.stop();
  });

  it("schedules continuation retry on normal exit, backoff on failure, and requeues on slot exhaustion", async () => {
    const dir = await makeTempDir();
    const { wfPath } = await createWorkflowFile(
      dir,
      `agent:
  max_concurrent_agents: 1
  max_retry_backoff_ms: 25000`,
    );

    const issue1 = makeIssue({ id: "1", identifier: "ENG-1", state: "Todo" });
    const issue2 = makeIssue({ id: "2", identifier: "ENG-2", state: "Todo" });
    const tracker = new FakeTracker([issue1]);

    let nextOutcome: WorkerExitOutcome = { kind: "normal", turnsExecuted: 1, workspacePath: "/tmp/ws" };
    let holdWorker = false;
    let releaseHeld: (() => void) | null = null;

    const logger = makeSilentLogger();
    const store = new WorkflowStore({ workflowPath: wfPath, logger });
    const orch = new Orchestrator({
      workflowStore: store,
      logger,
      createTrackerAdapter: () => ok(tracker),
      workerRunner: (opts) => {
        if (holdWorker) {
          return new Promise<WorkerExitOutcome>((resolve) => {
            releaseHeld = () => resolve({ kind: "normal", turnsExecuted: 1, workspacePath: "/tmp/ws" });
            opts.signal.addEventListener("abort", () =>
              resolve({ kind: "cancelled", reason: "aborted", workspacePath: null }),
            );
          });
        }
        return Promise.resolve(nextOutcome);
      },
    });

    await store.loadInitial();

    // 1. Normal exit -> continuation retry attempt 1
    await orch.runTick();
    await new Promise((r) => setTimeout(r, 20));
    let snap = orch.getRuntimeSnapshot();
    expect(snap.counts.retrying).toBe(1);
    expect(snap.retrying[0]?.attempt).toBe(1);
    expect(snap.retrying[0]?.error).toBeNull();

    // 2. Retry fires while failing -> failure backoff retry attempt 2
    nextOutcome = { kind: "failed", phase: "Failed", error: "boom", workspacePath: null };
    await orch.onRetryTimer("1");
    await new Promise((r) => setTimeout(r, 20));
    snap = orch.getRuntimeSnapshot();
    expect(snap.counts.retrying).toBe(1);
    expect(snap.retrying[0]?.attempt).toBe(2);
    expect(snap.retrying[0]?.error).toBe("boom");

    // 3. Occupy the single global slot with issue2, then fire retry timer for issue1 -> slot exhaustion requeue
    holdWorker = true;
    tracker.issuesById.set("2", issue2);
    await orch.runTick();
    expect(orch.getRuntimeSnapshot().counts.running).toBe(1);

    await orch.onRetryTimer("1");
    snap = orch.getRuntimeSnapshot();
    expect(snap.retrying.find((r) => r.issue_id === "1")?.error).toBe(
      "no available orchestrator slots",
    );

    releaseHeld?.();
    await orch.stop();
  });
});
