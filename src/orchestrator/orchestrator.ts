import {
  err,
  ok,
  type AgentEventType,
  type AgentRuntimeEvent,
  type Issue,
  type IssueDetailSnapshot,
  type IssueRecentEvent,
  type RateLimitSnapshot,
  type Result,
  type RetryEntrySnapshot,
  type RunningSessionSnapshot,
  type RuntimeStateSnapshot,
  type ServiceConfig,
} from "../domain/types.js";
import type { WorkflowError } from "../domain/errors.js";
import type { Logger } from "../logging/logger.js";
import type { IssueTrackerAdapter } from "../tracker/adapter.js";
import { defaultTrackerRegistry, type TrackerRegistry } from "../tracker/registry.js";
import type { EffectiveWorkflow, WorkflowStore } from "../workflow/store.js";
import { WorkspaceManager } from "../workspace/manager.js";
import { resolveSafeWorkspacePath } from "../workspace/key.js";
import {
  isIssueRoutable,
  runAgentAttempt,
  type RunAgentAttemptOptions,
  type WorkerExitOutcome,
} from "../agent/runner.js";
import {
  computeRetryDelayMs,
  getAvailableGlobalSlots,
  hasAvailableSlotsForIssue,
  isIssueEligibleForDispatch,
  isIssueStateActive,
  isIssueStateTerminal,
  sortIssuesForDispatch,
} from "./scheduling.js";

const MAX_RECENT_EVENTS_PER_ISSUE = 50;

type TerminationDirective =
  | { readonly kind: "stall" }
  | { readonly kind: "reconcile_terminal" }
  | { readonly kind: "reconcile_stop" }
  | { readonly kind: "shutdown" };

interface RunningEntry {
  issue: Issue;
  readonly identifier: string;
  readonly abortController: AbortController;
  workerPromise: Promise<void>;
  terminationDirective: TerminationDirective | null;
  workspacePath: string | null;
  session_id: string | null;
  thread_id: string | null;
  turn_id: string | null;
  codex_app_server_pid: string | null;
  last_codex_event: AgentEventType | null;
  last_codex_timestamp_ms: number | null;
  last_codex_timestamp: string | null;
  last_codex_message: string;
  codex_input_tokens: number;
  codex_output_tokens: number;
  codex_total_tokens: number;
  last_reported_input_tokens: number;
  last_reported_output_tokens: number;
  last_reported_total_tokens: number;
  turn_count: number;
  readonly retry_attempt: number | null;
  readonly started_at_ms: number;
  readonly started_at: string;
}

interface RetryEntry {
  readonly issue_id: string;
  readonly identifier: string;
  readonly issue_url: string | null;
  readonly attempt: number;
  readonly due_at_ms: number;
  readonly due_at: string;
  readonly timer_handle: ReturnType<typeof setTimeout>;
  readonly error: string | null;
}

interface IssueDebugRecord {
  issue_id: string;
  issue_identifier: string;
  issue_url: string | null;
  status: "running" | "retrying" | "completed" | "released";
  workspace_path: string;
  restart_count: number;
  current_retry_attempt: number | null;
  last_error: string | null;
  recent_events: IssueRecentEvent[];
}

export interface OrchestratorClock {
  nowMs(): number;
  monotonicMs(): number;
}

const defaultClock: OrchestratorClock = {
  nowMs: () => Date.now(),
  monotonicMs: () => performance.now(),
};

export interface OrchestratorOptions {
  readonly workflowStore: WorkflowStore;
  readonly logger: Logger;
  readonly env?: NodeJS.ProcessEnv;
  readonly registry?: TrackerRegistry;
  readonly clock?: OrchestratorClock;
  readonly createTrackerAdapter?: (
    config: ServiceConfig,
  ) => Result<IssueTrackerAdapter, { category: string; message: string }>;
  readonly workerRunner?: (options: RunAgentAttemptOptions) => Promise<WorkerExitOutcome>;
  readonly onStateChange?: (snapshot: RuntimeStateSnapshot) => void;
}

/**
 * Single authoritative Orchestrator state machine (SPEC Sections 7, 8, 13, 14, 16).
 */
export class Orchestrator {
  private readonly workflowStore: WorkflowStore;
  private readonly logger: Logger;
  private readonly env: NodeJS.ProcessEnv;
  private readonly registry: TrackerRegistry;
  private readonly clock: OrchestratorClock;
  private readonly createTrackerAdapterOverride?: OrchestratorOptions["createTrackerAdapter"];
  private readonly workerRunner: (options: RunAgentAttemptOptions) => Promise<WorkerExitOutcome>;
  private readonly onStateChange?: (snapshot: RuntimeStateSnapshot) => void;

  // Authoritative in-memory orchestrator state (SPEC Section 4.1.8)
  private pollIntervalMs = 30_000;
  private maxConcurrentAgents = 10;
  private readonly running = new Map<string, RunningEntry>();
  private readonly claimed = new Set<string>();
  private readonly retryAttempts = new Map<string, RetryEntry>();
  private readonly completed = new Set<string>();
  private codexTotals = {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    ended_seconds_running: 0,
  };
  private codexRateLimits: RateLimitSnapshot | null = null;
  private readonly issueDebugByIdentifier = new Map<string, IssueDebugRecord>();

  // Lifecycle & tick scheduling
  private started = false;
  private stopping = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private tickInProgress = false;
  private refreshQueuedWhileBusy = false;

  constructor(options: OrchestratorOptions) {
    this.workflowStore = options.workflowStore;
    this.logger = options.logger;
    this.env = options.env ?? process.env;
    this.registry = options.registry ?? defaultTrackerRegistry;
    this.clock = options.clock ?? defaultClock;
    this.createTrackerAdapterOverride = options.createTrackerAdapter;
    this.workerRunner = options.workerRunner ?? runAgentAttempt;
    this.onStateChange = options.onStateChange;
  }

  /**
   * Startup sequence (SPEC Section 16.1):
   * 1. Load & validate workflow config (fail startup if invalid)
   * 2. Start workflow watch
   * 3. Startup terminal workspace cleanup
   * 4. Schedule immediate tick (0ms)
   */
  public async start(): Promise<Result<EffectiveWorkflow, WorkflowError>> {
    if (this.started) {
      const effective = this.workflowStore.getEffective();
      if (effective) return ok(effective);
    }

    const initial = await this.workflowStore.loadInitial();
    if (!initial.ok) {
      this.logger.error("startup_validation_failed", {
        code: initial.error.code,
        error: initial.error.message,
      });
      return initial;
    }

    this.applyEffectiveConfig(initial.value.config);
    this.started = true;
    this.stopping = false;
    this.workflowStore.startWatching();

    await this.startupTerminalWorkspaceCleanup(initial.value.config);

    this.scheduleNextTick(0);
    return ok(initial.value);
  }

  /**
   * Apply updated config values dynamically when WORKFLOW.md reloads (SPEC Section 6.2).
   */
  public applyEffectiveConfig(config: ServiceConfig): void {
    const prevPoll = this.pollIntervalMs;
    this.pollIntervalMs = config.polling.interval_ms;
    this.maxConcurrentAgents = config.agent.max_concurrent_agents;

    if (this.started && !this.stopping && prevPoll !== this.pollIntervalMs && !this.tickInProgress) {
      this.scheduleNextTick(this.pollIntervalMs);
    }
  }

  /**
   * Graceful shutdown: stops watcher, cancels timers, terminates running workers.
   */
  public async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.workflowStore.stopWatching();

    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }

    for (const retry of this.retryAttempts.values()) {
      clearTimeout(retry.timer_handle);
    }
    this.retryAttempts.clear();

    const activeWorkers: Promise<void>[] = [];
    for (const entry of this.running.values()) {
      entry.terminationDirective = { kind: "shutdown" };
      entry.abortController.abort();
      activeWorkers.push(entry.workerPromise);
    }

    await Promise.allSettled(activeWorkers);
    this.running.clear();
    this.claimed.clear();
    this.started = false;
  }

  /**
   * Trigger an immediate poll + reconciliation cycle (SPEC Section 13.7.2 POST /api/v1/refresh).
   */
  public requestRefresh(): { readonly queued: true; readonly coalesced: boolean; readonly requested_at: string } {
    const requestedAt = new Date(this.clock.nowMs()).toISOString();
    if (this.stopping) {
      return { queued: true, coalesced: true, requested_at: requestedAt };
    }
    if (this.tickInProgress) {
      const alreadyQueued = this.refreshQueuedWhileBusy;
      this.refreshQueuedWhileBusy = true;
      return { queued: true, coalesced: alreadyQueued, requested_at: requestedAt };
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.scheduleNextTick(0);
    return { queued: true, coalesced: false, requested_at: requestedAt };
  }

  /**
   * Execute one poll-and-dispatch tick directly (also useful for deterministic tests).
   */
  public async runTick(): Promise<void> {
    if (this.stopping || this.tickInProgress) {
      return;
    }
    this.tickInProgress = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }

    try {
      const effectiveBefore = this.workflowStore.getEffective();
      if (effectiveBefore) {
        this.applyEffectiveConfig(effectiveBefore.config);
        // Step 1: Reconcile active runs FIRST (even if dispatch preflight later fails!)
        await this.reconcileRunningIssues(effectiveBefore.config);
      }

      // Step 2: Per-tick dispatch preflight validation (SPEC Section 6.3 & 8.1)
      const validated = await this.workflowStore.validateForDispatch();
      if (!validated.ok) {
        this.logger.error("dispatch_preflight_failed", {
          code: validated.error.code,
          error: validated.error.message,
          outcome: "skipped_dispatch",
        });
        this.notifyObservers();
        return;
      }

      const effective = validated.value;
      this.applyEffectiveConfig(effective.config);

      // Step 3: Create adapter for current config and fetch candidates
      const adapterRes = this.buildAdapter(effective.config);
      if (!adapterRes.ok) {
        this.logger.error("tracker_adapter_init_failed", {
          category: adapterRes.error.category,
          error: adapterRes.error.message,
        });
        this.notifyObservers();
        return;
      }
      const adapter = adapterRes.value;

      const candidatesRes = await adapter.fetchIssuesByStates(effective.config.tracker.active_states);
      if (!candidatesRes.ok) {
        this.logger.error("tracker_candidate_fetch_failed", {
          category: candidatesRes.error.category,
          error: candidatesRes.error.message,
          outcome: "skipped_dispatch",
        });
        this.notifyObservers();
        return;
      }

      // Step 4 & 5: Sort and dispatch while slots remain
      const sorted = sortIssuesForDispatch(candidatesRes.value);
      for (const issue of sorted) {
        if (this.stopping) break;
        if (getAvailableGlobalSlots(this.maxConcurrentAgents, this.running.size) <= 0) {
          break;
        }
        const runningStates = this.getRunningStates();
        if (
          isIssueEligibleForDispatch({
            issue,
            config: effective.config,
            runningIds: new Set(this.running.keys()),
            claimedIds: this.claimed,
            runningStates,
          })
        ) {
          this.dispatchIssue(issue, effective, adapter, null);
        }
      }

      this.notifyObservers();
    } finally {
      this.tickInProgress = false;
      if (!this.stopping) {
        if (this.refreshQueuedWhileBusy) {
          this.refreshQueuedWhileBusy = false;
          this.scheduleNextTick(0);
        } else if (this.started) {
          this.scheduleNextTick(this.pollIntervalMs);
        }
      }
    }
  }

  /**
   * Startup terminal workspace cleanup (SPEC Section 8.6).
   */
  public async startupTerminalWorkspaceCleanup(config: ServiceConfig): Promise<void> {
    const adapterRes = this.buildAdapter(config);
    if (!adapterRes.ok) {
      this.logger.warn("startup_cleanup_adapter_failed", {
        category: adapterRes.error.category,
        error: adapterRes.error.message,
      });
      return;
    }

    const terminalRes = await adapterRes.value.fetchIssuesByStates(config.tracker.terminal_states);
    if (!terminalRes.ok) {
      this.logger.warn("startup_cleanup_fetch_failed", {
        category: terminalRes.error.category,
        error: terminalRes.error.message,
      });
      return;
    }

    const workspaceManager = new WorkspaceManager({
      workspaceRoot: config.workspace.root,
      hooks: config.hooks,
      logger: this.logger,
      env: this.env,
    });

    for (const issue of terminalRes.value) {
      const removed = await workspaceManager.removeWorkspace({
        issueId: issue.id,
        issueIdentifier: issue.identifier,
      });
      if (!removed.ok) {
        this.logger.warn("startup_cleanup_remove_failed", {
          issue_id: issue.id,
          issue_identifier: issue.identifier,
          error: removed.error.message,
        });
      }
    }
  }

  /**
   * Active run reconciliation: Part A stall detection, Part B tracker state refresh (SPEC Section 8.5 & 16.3).
   */
  public async reconcileRunningIssues(config: ServiceConfig): Promise<void> {
    if (this.running.size === 0) {
      return;
    }

    // Part A: Stall detection
    const stallTimeoutMs = config.codex.stall_timeout_ms;
    if (stallTimeoutMs > 0) {
      const nowMs = this.clock.nowMs();
      const stalledIds: string[] = [];
      for (const [issueId, entry] of this.running.entries()) {
        const lastActivityMs = entry.last_codex_timestamp_ms ?? entry.started_at_ms;
        if (nowMs - lastActivityMs > stallTimeoutMs) {
          stalledIds.push(issueId);
        }
      }
      for (const issueId of stalledIds) {
        const entry = this.running.get(issueId);
        if (!entry) continue;
        this.logger.warn("worker_stalled", {
          issue_id: issueId,
          issue_identifier: entry.identifier,
          session_id: entry.session_id ?? "none",
          stall_timeout_ms: stallTimeoutMs,
          outcome: "retrying",
        });
        await this.terminateRunningEntry(entry, { kind: "stall" });
      }
    }

    // Part B: Tracker state refresh
    const runningIds = [...this.running.keys()];
    if (runningIds.length === 0) {
      return;
    }

    const adapterRes = this.buildAdapter(config);
    if (!adapterRes.ok) {
      this.logger.debug("reconcile_keep_workers_running", {
        reason: adapterRes.error.message,
      });
      return;
    }

    const refreshedRes = await adapterRes.value.fetchIssuesByIds(runningIds);
    if (!refreshedRes.ok) {
      this.logger.debug("reconcile_keep_workers_running", {
        category: refreshedRes.error.category,
        error: refreshedRes.error.message,
      });
      return;
    }

    const refreshedById = new Map<string, Issue>();
    for (const issue of refreshedRes.value) {
      refreshedById.set(issue.id, issue);
    }

    for (const issueId of runningIds) {
      const entry = this.running.get(issueId);
      if (!entry) continue;

      const latest = refreshedById.get(issueId);
      if (!latest) {
        // Missing / no longer visible in configured scope -> stop without cleanup
        this.logger.info("reconcile_issue_missing", {
          issue_id: issueId,
          issue_identifier: entry.identifier,
          outcome: "stopping_worker",
        });
        await this.terminateRunningEntry(entry, { kind: "reconcile_stop" });
        continue;
      }

      if (isIssueStateTerminal(latest, config)) {
        this.logger.info("reconcile_issue_terminal", {
          issue_id: issueId,
          issue_identifier: entry.identifier,
          state: latest.state,
          outcome: "stopping_and_cleaning",
        });
        entry.issue = latest;
        await this.terminateRunningEntry(entry, { kind: "reconcile_terminal" });
        continue;
      }

      if (
        isIssueStateActive(latest, config) &&
        isIssueRoutable(latest, config.tracker.required_labels)
      ) {
        entry.issue = latest;
        continue;
      }

      // Non-active or no longer routable -> stop without workspace cleanup
      this.logger.info("reconcile_issue_ineligible", {
        issue_id: issueId,
        issue_identifier: entry.identifier,
        state: latest.state,
        dispatchable: latest.dispatchable,
        outcome: "stopping_worker",
      });
      entry.issue = latest;
      await this.terminateRunningEntry(entry, { kind: "reconcile_stop" });
    }
  }

  /**
   * Synchronous runtime snapshot for API & observability (SPEC Section 13.3 & 13.7.2).
   */
  public getRuntimeSnapshot(): RuntimeStateSnapshot {
    const nowMs = this.clock.nowMs();
    const generatedAt = new Date(nowMs).toISOString();

    let activeElapsedSeconds = 0;
    const runningRows: RunningSessionSnapshot[] = [];

    for (const entry of this.running.values()) {
      const elapsedSec = Math.max(0, (nowMs - entry.started_at_ms) / 1000);
      activeElapsedSeconds += elapsedSec;
      runningRows.push({
        issue_id: entry.issue.id,
        issue_identifier: entry.identifier,
        issue_url: entry.issue.url,
        state: entry.issue.state,
        session_id: entry.session_id,
        turn_count: entry.turn_count,
        last_event: entry.last_codex_event,
        last_message: entry.last_codex_message,
        started_at: entry.started_at,
        last_event_at: entry.last_codex_timestamp,
        tokens: {
          input_tokens: entry.codex_input_tokens,
          output_tokens: entry.codex_output_tokens,
          total_tokens: entry.codex_total_tokens,
        },
      });
    }

    const retryingRows: RetryEntrySnapshot[] = [];
    for (const retry of this.retryAttempts.values()) {
      retryingRows.push({
        issue_id: retry.issue_id,
        issue_identifier: retry.identifier,
        issue_url: retry.issue_url,
        attempt: retry.attempt,
        due_at: retry.due_at,
        error: retry.error,
      });
    }

    return {
      generated_at: generatedAt,
      counts: {
        running: runningRows.length,
        retrying: retryingRows.length,
      },
      running: runningRows,
      retrying: retryingRows,
      codex_totals: {
        input_tokens: this.codexTotals.input_tokens,
        output_tokens: this.codexTotals.output_tokens,
        total_tokens: this.codexTotals.total_tokens,
        seconds_running: Number((this.codexTotals.ended_seconds_running + activeElapsedSeconds).toFixed(1)),
      },
      rate_limits: this.codexRateLimits,
    };
  }

  /**
   * Issue-specific runtime/debug detail for GET /api/v1/<issue_identifier> (SPEC Section 13.7.2).
   */
  public getIssueDetailSnapshot(issueIdentifier: string): IssueDetailSnapshot | null {
    const debug = this.issueDebugByIdentifier.get(issueIdentifier);
    if (!debug) {
      return null;
    }

    const runningEntry = this.running.get(debug.issue_id) ?? null;
    const retryEntry = this.retryAttempts.get(debug.issue_id) ?? null;

    return {
      issue_identifier: debug.issue_identifier,
      issue_id: debug.issue_id,
      issue_url: debug.issue_url,
      status: runningEntry ? "running" : retryEntry ? "retrying" : debug.status,
      workspace: {
        path: runningEntry?.workspacePath ?? debug.workspace_path,
      },
      attempts: {
        restart_count: debug.restart_count,
        current_retry_attempt: retryEntry?.attempt ?? debug.current_retry_attempt,
      },
      running: runningEntry
        ? {
            session_id: runningEntry.session_id,
            turn_count: runningEntry.turn_count,
            state: runningEntry.issue.state,
            started_at: runningEntry.started_at,
            last_event: runningEntry.last_codex_event,
            last_message: runningEntry.last_codex_message,
            last_event_at: runningEntry.last_codex_timestamp,
            tokens: {
              input_tokens: runningEntry.codex_input_tokens,
              output_tokens: runningEntry.codex_output_tokens,
              total_tokens: runningEntry.codex_total_tokens,
            },
          }
        : null,
      retry: retryEntry
        ? {
            attempt: retryEntry.attempt,
            due_at: retryEntry.due_at,
            error: retryEntry.error,
          }
        : null,
      logs: {
        codex_session_logs: [],
      },
      recent_events: [...debug.recent_events],
      last_error: debug.last_error,
      tracked: {},
    };
  }

  /**
   * Expose read-only inspection helpers for testing.
   */
  public getInternalCounts(): {
    readonly running: number;
    readonly claimed: number;
    readonly retrying: number;
    readonly completed: number;
  } {
    return {
      running: this.running.size,
      claimed: this.claimed.size,
      retrying: this.retryAttempts.size,
      completed: this.completed.size,
    };
  }

  private dispatchIssue(
    issue: Issue,
    effective: EffectiveWorkflow,
    adapter: IssueTrackerAdapter,
    attempt: number | null,
  ): void {
    // Cancel any existing retry timer for this issue
    const existingRetry = this.retryAttempts.get(issue.id);
    if (existingRetry) {
      clearTimeout(existingRetry.timer_handle);
      this.retryAttempts.delete(issue.id);
    }

    const nowMs = this.clock.nowMs();
    const abortController = new AbortController();

    const predictedWorkspace = resolveSafeWorkspacePath(
      effective.config.workspace.root,
      issue.identifier,
    );
    const defaultWorkspacePath = predictedWorkspace.ok ? predictedWorkspace.value.workspacePath : "";

    const debug = this.ensureDebugRecord(issue, defaultWorkspacePath);
    debug.status = "running";
    if (attempt !== null) {
      debug.restart_count += 1;
      debug.current_retry_attempt = attempt;
    }

    const entry: RunningEntry = {
      issue,
      identifier: issue.identifier,
      abortController,
      workerPromise: Promise.resolve(),
      terminationDirective: null,
      workspacePath: defaultWorkspacePath || null,
      session_id: null,
      thread_id: null,
      turn_id: null,
      codex_app_server_pid: null,
      last_codex_event: null,
      last_codex_timestamp_ms: null,
      last_codex_timestamp: null,
      last_codex_message: "",
      codex_input_tokens: 0,
      codex_output_tokens: 0,
      codex_total_tokens: 0,
      last_reported_input_tokens: 0,
      last_reported_output_tokens: 0,
      last_reported_total_tokens: 0,
      turn_count: 0,
      retry_attempt: attempt,
      started_at_ms: nowMs,
      started_at: new Date(nowMs).toISOString(),
    };

    this.running.set(issue.id, entry);
    this.claimed.add(issue.id);

    this.logger.info("issue_dispatched", {
      issue_id: issue.id,
      issue_identifier: issue.identifier,
      state: issue.state,
      attempt: attempt ?? 0,
      outcome: "dispatched",
    });

    this.recordIssueEvent(debug, "dispatched", `Dispatched attempt ${attempt ?? 1} in state ${issue.state}`);

    const workerPromise = this.workerRunner({
      issue,
      attempt,
      promptTemplate: effective.definition.prompt_template,
      config: effective.config,
      trackerAdapter: adapter,
      logger: this.logger,
      signal: abortController.signal,
      env: this.env,
      onWorkspaceReady: (wsPath) => {
        entry.workspacePath = wsPath;
        debug.workspace_path = wsPath;
      },
      onTurnStarted: (turnNumber) => {
        entry.turn_count = turnNumber;
      },
      onIssueUpdated: (updated) => {
        entry.issue = updated;
        debug.issue_url = updated.url;
      },
      onAgentEvent: (event) => {
        this.handleAgentEvent(issue.id, event);
      },
    })
      .then((outcome) => {
        return this.handleWorkerExit(issue.id, outcome, effective.config);
      })
      .catch((caught: unknown) => {
        const message = caught instanceof Error ? caught.message : String(caught);
        return this.handleWorkerExit(
          issue.id,
          { kind: "failed", phase: "Failed", error: message, workspacePath: entry.workspacePath },
          effective.config,
        );
      });

    entry.workerPromise = workerPromise;
  }

  private handleAgentEvent(issueId: string, event: AgentRuntimeEvent): void {
    const entry = this.running.get(issueId);
    if (!entry) return;

    const nowMs = this.clock.nowMs();
    entry.last_codex_event = event.event;
    entry.last_codex_timestamp_ms = nowMs;
    entry.last_codex_timestamp = event.timestamp;
    if (event.codex_app_server_pid) {
      entry.codex_app_server_pid = event.codex_app_server_pid;
    }
    if (event.session_id) {
      entry.session_id = event.session_id;
    }
    if (event.thread_id) {
      entry.thread_id = event.thread_id;
    }
    if (event.turn_id) {
      entry.turn_id = event.turn_id;
    }
    if (event.message !== undefined) {
      entry.last_codex_message = event.message;
    }

    // Token delta accounting against absolute thread totals (SPEC Section 13.5)
    if (event.total_token_usage) {
      const nextInput = Math.max(entry.last_reported_input_tokens, event.total_token_usage.input_tokens);
      const nextOutput = Math.max(entry.last_reported_output_tokens, event.total_token_usage.output_tokens);
      const nextTotal = Math.max(entry.last_reported_total_tokens, event.total_token_usage.total_tokens);

      const deltaInput = nextInput - entry.last_reported_input_tokens;
      const deltaOutput = nextOutput - entry.last_reported_output_tokens;
      const deltaTotal = nextTotal - entry.last_reported_total_tokens;

      entry.last_reported_input_tokens = nextInput;
      entry.last_reported_output_tokens = nextOutput;
      entry.last_reported_total_tokens = nextTotal;

      entry.codex_input_tokens += deltaInput;
      entry.codex_output_tokens += deltaOutput;
      entry.codex_total_tokens += deltaTotal;

      this.codexTotals.input_tokens += deltaInput;
      this.codexTotals.output_tokens += deltaOutput;
      this.codexTotals.total_tokens += deltaTotal;
    }

    if (event.rate_limits) {
      this.codexRateLimits = event.rate_limits;
    }

    const debug = this.issueDebugByIdentifier.get(entry.identifier);
    if (debug) {
      this.recordIssueEvent(debug, event.event, event.message ?? event.event);
    }

    if (event.event === "session_started") {
      this.logger.info("codex_session_started", {
        issue_id: issueId,
        issue_identifier: entry.identifier,
        session_id: entry.session_id ?? "unknown",
        turn_count: entry.turn_count,
        outcome: "started",
      });
    }

    this.notifyObservers();
  }

  private async handleWorkerExit(
    issueId: string,
    outcome: WorkerExitOutcome,
    dispatchConfig: ServiceConfig,
  ): Promise<void> {
    const entry = this.running.get(issueId);
    if (!entry) return;

    this.running.delete(issueId);

    // Add ended session runtime seconds (SPEC Section 13.5)
    const elapsedSec = Math.max(0, (this.clock.nowMs() - entry.started_at_ms) / 1000);
    this.codexTotals.ended_seconds_running += elapsedSec;

    const latestConfig = this.workflowStore.getEffective()?.config ?? dispatchConfig;
    const debug = this.issueDebugByIdentifier.get(entry.identifier);
    const directive = entry.terminationDirective;

    if (directive?.kind === "shutdown" || this.stopping) {
      this.claimed.delete(issueId);
      if (debug) debug.status = "released";
      this.notifyObservers();
      return;
    }

    if (directive?.kind === "reconcile_terminal") {
      this.claimed.delete(issueId);
      if (debug) {
        debug.status = "released";
        this.recordIssueEvent(debug, "reconcile_terminal", "Stopped worker and cleaning terminal workspace");
      }
      await this.removeWorkspaceForIssue(latestConfig, issueId, entry.identifier);
      this.notifyObservers();
      return;
    }

    if (directive?.kind === "reconcile_stop") {
      this.claimed.delete(issueId);
      if (debug) {
        debug.status = "released";
        this.recordIssueEvent(debug, "reconcile_stop", "Stopped worker without workspace cleanup");
      }
      this.notifyObservers();
      return;
    }

    if (directive?.kind === "stall") {
      const nextAttempt = (entry.retry_attempt ?? 0) + 1;
      const reason = `stalled after ${latestConfig.codex.stall_timeout_ms}ms without activity`;
      if (debug) {
        debug.last_error = reason;
        this.recordIssueEvent(debug, "stalled", reason);
      }
      this.scheduleRetry(issueId, nextAttempt, {
        identifier: entry.identifier,
        issueUrl: entry.issue.url,
        delayType: "failure",
        error: reason,
        maxRetryBackoffMs: latestConfig.agent.max_retry_backoff_ms,
      });
      this.notifyObservers();
      return;
    }

    if (outcome.kind === "normal") {
      this.completed.add(issueId);
      if (debug) {
        debug.status = "completed";
        debug.last_error = null;
        this.recordIssueEvent(
          debug,
          "worker_completed",
          `Completed ${outcome.turnsExecuted} turn(s); scheduling continuation check`,
        );
      }
      this.logger.info("worker_exited_normal", {
        issue_id: issueId,
        issue_identifier: entry.identifier,
        session_id: entry.session_id ?? "none",
        turns_executed: outcome.turnsExecuted,
        outcome: "completed",
      });
      this.scheduleRetry(issueId, 1, {
        identifier: entry.identifier,
        issueUrl: entry.issue.url,
        delayType: "continuation",
        error: null,
        maxRetryBackoffMs: latestConfig.agent.max_retry_backoff_ms,
      });
      this.notifyObservers();
      return;
    }

    // Abnormal exit (failed or unexpected cancel)
    const errorMessage = outcome.kind === "failed" ? outcome.error : outcome.reason;
    const nextAttempt = (entry.retry_attempt ?? 0) + 1;
    if (debug) {
      debug.last_error = errorMessage;
      this.recordIssueEvent(debug, "worker_failed", errorMessage);
    }
    this.logger.warn("worker_exited_abnormal", {
      issue_id: issueId,
      issue_identifier: entry.identifier,
      session_id: entry.session_id ?? "none",
      next_attempt: nextAttempt,
      outcome: "retrying",
      error: errorMessage,
    });
    this.scheduleRetry(issueId, nextAttempt, {
      identifier: entry.identifier,
      issueUrl: entry.issue.url,
      delayType: "failure",
      error: errorMessage,
      maxRetryBackoffMs: latestConfig.agent.max_retry_backoff_ms,
    });
    this.notifyObservers();
  }

  private scheduleRetry(
    issueId: string,
    attempt: number,
    options: {
      readonly identifier: string;
      readonly issueUrl: string | null;
      readonly delayType: "continuation" | "failure";
      readonly error: string | null;
      readonly maxRetryBackoffMs: number;
    },
  ): void {
    const existing = this.retryAttempts.get(issueId);
    if (existing) {
      clearTimeout(existing.timer_handle);
    }

    const delayMs = computeRetryDelayMs({
      delayType: options.delayType,
      attempt,
      maxRetryBackoffMs: options.maxRetryBackoffMs,
    });

    const dueAtMonotonic = this.clock.monotonicMs() + delayMs;
    const dueAtIso = new Date(this.clock.nowMs() + delayMs).toISOString();

    const timerHandle = setTimeout(() => {
      void this.onRetryTimer(issueId);
    }, delayMs);
    timerHandle.unref?.();

    const retryEntry: RetryEntry = {
      issue_id: issueId,
      identifier: options.identifier,
      issue_url: options.issueUrl,
      attempt,
      due_at_ms: dueAtMonotonic,
      due_at: dueAtIso,
      timer_handle: timerHandle,
      error: options.error,
    };

    this.retryAttempts.set(issueId, retryEntry);
    this.claimed.add(issueId);

    const debug = this.issueDebugByIdentifier.get(options.identifier);
    if (debug) {
      debug.status = "retrying";
      debug.current_retry_attempt = attempt;
      if (options.error) {
        debug.last_error = options.error;
      }
    }

    this.logger.info("retry_scheduled", {
      issue_id: issueId,
      issue_identifier: options.identifier,
      attempt,
      delay_ms: delayMs,
      delay_type: options.delayType,
      outcome: "retrying",
      error: options.error ?? "none",
    });
  }

  /**
   * Handle a fired retry timer (SPEC Section 8.4 & 16.6).
   */
  public async onRetryTimer(issueId: string): Promise<void> {
    if (this.stopping) return;
    const retryEntry = this.retryAttempts.get(issueId);
    if (!retryEntry) return;
    this.retryAttempts.delete(issueId);

    const validated = await this.workflowStore.validateForDispatch();
    const fallbackEffective = this.workflowStore.getEffective();
    if (!validated.ok) {
      const maxBackoff =
        fallbackEffective?.config.agent.max_retry_backoff_ms ?? 300_000;
      this.logger.error("retry_preflight_failed", {
        issue_id: issueId,
        issue_identifier: retryEntry.identifier,
        error: validated.error.message,
      });
      this.scheduleRetry(issueId, retryEntry.attempt + 1, {
        identifier: retryEntry.identifier,
        issueUrl: retryEntry.issue_url,
        delayType: "failure",
        error: `dispatch validation failed: ${validated.error.message}`,
        maxRetryBackoffMs: maxBackoff,
      });
      this.notifyObservers();
      return;
    }

    const effective = validated.value;
    this.applyEffectiveConfig(effective.config);

    const adapterRes = this.buildAdapter(effective.config);
    if (!adapterRes.ok) {
      this.scheduleRetry(issueId, retryEntry.attempt + 1, {
        identifier: retryEntry.identifier,
        issueUrl: retryEntry.issue_url,
        delayType: "failure",
        error: `tracker adapter failed: ${adapterRes.error.message}`,
        maxRetryBackoffMs: effective.config.agent.max_retry_backoff_ms,
      });
      this.notifyObservers();
      return;
    }

    const refreshed = await adapterRes.value.fetchIssuesByIds([issueId]);
    if (!refreshed.ok) {
      this.scheduleRetry(issueId, retryEntry.attempt + 1, {
        identifier: retryEntry.identifier,
        issueUrl: retryEntry.issue_url,
        delayType: "failure",
        error: "retry refresh failed",
        maxRetryBackoffMs: effective.config.agent.max_retry_backoff_ms,
      });
      this.notifyObservers();
      return;
    }

    const issue = refreshed.value.find((item) => item.id === issueId) ?? null;
    if (!issue) {
      // Not found -> release claim
      this.claimed.delete(issueId);
      const debug = this.issueDebugByIdentifier.get(retryEntry.identifier);
      if (debug) debug.status = "released";
      this.notifyObservers();
      return;
    }

    if (isIssueStateTerminal(issue, effective.config)) {
      // Terminal -> clean workspace and release claim (SPEC Section 8.4)
      this.claimed.delete(issueId);
      const debug = this.issueDebugByIdentifier.get(issue.identifier);
      if (debug) {
        debug.status = "released";
        this.recordIssueEvent(debug, "retry_terminal", `Issue reached terminal state ${issue.state}`);
      }
      await this.removeWorkspaceForIssue(effective.config, issue.id, issue.identifier);
      this.notifyObservers();
      return;
    }

    if (
      !isIssueStateActive(issue, effective.config) ||
      !isIssueRoutable(issue, effective.config.tracker.required_labels)
    ) {
      // Non-active or no longer routable -> release claim without dispatch
      this.claimed.delete(issueId);
      const debug = this.issueDebugByIdentifier.get(issue.identifier);
      if (debug) {
        debug.status = "released";
        this.recordIssueEvent(debug, "retry_released", `Issue no longer active/routable (${issue.state})`);
      }
      this.notifyObservers();
      return;
    }

    // Active and routable: check slots
    if (
      !hasAvailableSlotsForIssue({
        config: effective.config,
        runningStates: this.getRunningStates(),
        issueState: issue.state,
      })
    ) {
      this.scheduleRetry(issueId, retryEntry.attempt + 1, {
        identifier: issue.identifier,
        issueUrl: issue.url,
        delayType: "failure",
        error: "no available orchestrator slots",
        maxRetryBackoffMs: effective.config.agent.max_retry_backoff_ms,
      });
      this.notifyObservers();
      return;
    }

    this.dispatchIssue(issue, effective, adapterRes.value, retryEntry.attempt);
    this.notifyObservers();
  }

  private async terminateRunningEntry(
    entry: RunningEntry,
    directive: TerminationDirective,
  ): Promise<void> {
    entry.terminationDirective = directive;
    entry.abortController.abort();
    await entry.workerPromise;
  }

  private async removeWorkspaceForIssue(
    config: ServiceConfig,
    issueId: string,
    issueIdentifier: string,
  ): Promise<void> {
    const workspaceManager = new WorkspaceManager({
      workspaceRoot: config.workspace.root,
      hooks: config.hooks,
      logger: this.logger,
      env: this.env,
    });
    const res = await workspaceManager.removeWorkspace({
      issueId,
      issueIdentifier,
    });
    if (!res.ok) {
      this.logger.warn("workspace_cleanup_failed", {
        issue_id: issueId,
        issue_identifier: issueIdentifier,
        error: res.error.message,
      });
    }
  }

  private buildAdapter(
    config: ServiceConfig,
  ): Result<IssueTrackerAdapter, { category: string; message: string }> {
    if (this.createTrackerAdapterOverride) {
      return this.createTrackerAdapterOverride(config);
    }
    return this.registry.createAdapter({
      trackerConfig: config.tracker,
      env: this.env,
      logger: this.logger,
    });
  }

  private getRunningStates(): string[] {
    const states: string[] = [];
    for (const entry of this.running.values()) {
      states.push(entry.issue.state);
    }
    return states;
  }

  private scheduleNextTick(delayMs: number): void {
    if (this.stopping) return;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.runTick();
    }, delayMs);
    this.pollTimer.unref?.();
  }

  private ensureDebugRecord(issue: Issue, workspacePath: string): IssueDebugRecord {
    let record = this.issueDebugByIdentifier.get(issue.identifier);
    if (!record) {
      record = {
        issue_id: issue.id,
        issue_identifier: issue.identifier,
        issue_url: issue.url,
        status: "running",
        workspace_path: workspacePath,
        restart_count: 0,
        current_retry_attempt: null,
        last_error: null,
        recent_events: [],
      };
      this.issueDebugByIdentifier.set(issue.identifier, record);
    } else {
      record.issue_id = issue.id;
      record.issue_url = issue.url;
      if (workspacePath) record.workspace_path = workspacePath;
    }
    return record;
  }

  private recordIssueEvent(debug: IssueDebugRecord, event: string, message: string): void {
    debug.recent_events.push({
      at: new Date(this.clock.nowMs()).toISOString(),
      event,
      message,
    });
    if (debug.recent_events.length > MAX_RECENT_EVENTS_PER_ISSUE) {
      debug.recent_events.splice(0, debug.recent_events.length - MAX_RECENT_EVENTS_PER_ISSUE);
    }
  }

  private notifyObservers(): void {
    if (!this.onStateChange) return;
    try {
      this.onStateChange(this.getRuntimeSnapshot());
    } catch (caught: unknown) {
      const msg = caught instanceof Error ? caught.message : String(caught);
      this.logger.warn("observer_notify_failed", { error: msg });
    }
  }
}
