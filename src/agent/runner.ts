import {
  normalizeState,
  type AgentRuntimeEvent,
  type Issue,
  type RunAttemptPhase,
  type ServiceConfig,
} from "../domain/types.js";
import type { Logger } from "../logging/logger.js";
import type { IssueTrackerAdapter } from "../tracker/adapter.js";
import { buildContinuationPrompt, renderPromptTemplate } from "../workflow/prompt.js";
import { WorkspaceManager } from "../workspace/manager.js";
import { CodexAppServerSession } from "./protocol.js";

export type WorkerExitOutcome =
  | { readonly kind: "normal"; readonly turnsExecuted: number; readonly workspacePath: string }
  | {
      readonly kind: "failed";
      readonly phase: RunAttemptPhase;
      readonly error: string;
      readonly workspacePath: string | null;
    }
  | {
      readonly kind: "cancelled";
      readonly reason: string;
      readonly workspacePath: string | null;
    };

export interface RunAgentAttemptOptions {
  readonly issue: Issue;
  readonly attempt: number | null;
  readonly promptTemplate: string;
  readonly config: ServiceConfig;
  readonly trackerAdapter: IssueTrackerAdapter;
  readonly logger: Logger;
  readonly signal: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
  readonly onPhaseChange?: (phase: RunAttemptPhase) => void;
  readonly onWorkspaceReady?: (workspacePath: string) => void;
  readonly onTurnStarted?: (turnNumber: number) => void;
  readonly onAgentEvent?: (event: AgentRuntimeEvent) => void;
  readonly onIssueUpdated?: (issue: Issue) => void;
}

export function isIssueRoutable(
  issue: Issue,
  requiredLabels: readonly string[],
): boolean {
  if (!issue.dispatchable) {
    return false;
  }
  if (requiredLabels.length === 0) {
    return true;
  }
  const issueLabelSet = new Set(issue.labels.map((l) => l.trim().toLowerCase()));
  for (const required of requiredLabels) {
    const normalized = required.trim().toLowerCase();
    // SPEC Section 5.3.1: A blank configured label matches no issue.
    if (normalized.length === 0) {
      return false;
    }
    if (!issueLabelSet.has(normalized)) {
      return false;
    }
  }
  return true;
}

/**
 * Executes a single worker attempt: workspace prep, before_run, multi-turn agent session
 * with tracker re-checks between turns, and best-effort after_run (SPEC Section 10.7 & 16.5).
 */
export async function runAgentAttempt(
  options: RunAgentAttemptOptions,
): Promise<WorkerExitOutcome> {
  const { config, trackerAdapter, signal } = options;
  let currentIssue = options.issue;
  const issueLogger = options.logger.child({
    issue_id: currentIssue.id,
    issue_identifier: currentIssue.identifier,
  });

  const workspaceManager = new WorkspaceManager({
    workspaceRoot: config.workspace.root,
    hooks: config.hooks,
    logger: issueLogger,
    env: options.env,
  });

  const activeStateSet = new Set(config.tracker.active_states.map(normalizeState));
  const terminalStateSet = new Set(config.tracker.terminal_states.map(normalizeState));

  // 1. Prepare workspace
  options.onPhaseChange?.("PreparingWorkspace");
  if (signal.aborted) {
    return { kind: "cancelled", reason: "aborted before workspace preparation", workspacePath: null };
  }

  const wsResult = await workspaceManager.ensureWorkspace({
    issueId: currentIssue.id,
    issueIdentifier: currentIssue.identifier,
  });
  if (!wsResult.ok) {
    issueLogger.error("worker_workspace_failed", {
      outcome: "failed",
      code: wsResult.error.code,
      error: wsResult.error.message,
    });
    return {
      kind: "failed",
      phase: "Failed",
      error: `workspace error: ${wsResult.error.message}`,
      workspacePath: null,
    };
  }

  const workspacePath = wsResult.value.path;
  options.onWorkspaceReady?.(workspacePath);

  // 2. before_run hook
  const beforeRunRes = await workspaceManager.runBeforeRunHook(workspacePath, {
    issueId: currentIssue.id,
    issueIdentifier: currentIssue.identifier,
  });
  if (!beforeRunRes.ok) {
    return {
      kind: "failed",
      phase: "Failed",
      error: `before_run hook error: ${beforeRunRes.error.message}`,
      workspacePath,
    };
  }

  if (signal.aborted) {
    await workspaceManager.runAfterRunHookBestEffort(workspacePath, {
      issueId: currentIssue.id,
      issueIdentifier: currentIssue.identifier,
    });
    return { kind: "cancelled", reason: "aborted before agent launch", workspacePath };
  }

  // 3. Launch & initialize coding-agent app-server session
  options.onPhaseChange?.("LaunchingAgentProcess");
  const sessionRes = await CodexAppServerSession.start({
    workspacePath,
    workspaceRoot: config.workspace.root,
    codexConfig: config.codex,
    logger: issueLogger,
    trackerAdapter,
    env: options.env,
    onEvent: options.onAgentEvent,
  });

  if (!sessionRes.ok) {
    await workspaceManager.runAfterRunHookBestEffort(workspacePath, {
      issueId: currentIssue.id,
      issueIdentifier: currentIssue.identifier,
    });
    return {
      kind: "failed",
      phase: sessionRes.error.code === "response_timeout" ? "TimedOut" : "Failed",
      error: `agent session startup error: ${sessionRes.error.message}`,
      workspacePath,
    };
  }

  const session = sessionRes.value;
  const onAbort = (): void => {
    session.stop();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  let turnsExecuted = 0;

  try {
    const maxTurns = config.agent.max_turns;

    for (let turnNumber = 1; turnNumber <= maxTurns; turnNumber += 1) {
      if (signal.aborted) {
        return { kind: "cancelled", reason: "cancelled by reconciliation", workspacePath };
      }

      // 4. Build prompt (full template on turn 1, continuation guidance on turns 2..N)
      options.onPhaseChange?.("BuildingPrompt");
      let prompt: string;
      if (turnNumber === 1) {
        const rendered = await renderPromptTemplate({
          template: options.promptTemplate,
          issue: currentIssue,
          attempt: options.attempt,
        });
        if (!rendered.ok) {
          return {
            kind: "failed",
            phase: "Failed",
            error: `prompt error: ${rendered.error.message}`,
            workspacePath,
          };
        }
        prompt = rendered.value;
      } else {
        prompt = buildContinuationPrompt({
          issue: currentIssue,
          turnNumber,
          maxTurns,
        });
      }

      // 5. Run turn
      options.onPhaseChange?.("StreamingTurn");
      options.onTurnStarted?.(turnNumber);
      const turnRes = await session.runTurn({
        prompt,
        issue: currentIssue,
        onEvent: options.onAgentEvent,
        signal,
      });

      if (!turnRes.ok) {
        if (signal.aborted) {
          return { kind: "cancelled", reason: "cancelled by reconciliation", workspacePath };
        }
        const phase: RunAttemptPhase =
          turnRes.error.code === "turn_timeout" ? "TimedOut" : "Failed";
        return {
          kind: "failed",
          phase,
          error: `agent turn error (${turnRes.error.code}): ${turnRes.error.message}`,
          workspacePath,
        };
      }

      turnsExecuted = turnNumber;

      // 6. Re-check tracker state after turn completion (SPEC Section 7.1 & 16.5)
      if (turnNumber >= maxTurns) {
        break;
      }

      const refreshed = await trackerAdapter.fetchIssuesByIds([currentIssue.id]);
      if (!refreshed.ok) {
        return {
          kind: "failed",
          phase: "Failed",
          error: `issue state refresh error: ${refreshed.error.message}`,
          workspacePath,
        };
      }

      const latestIssue = refreshed.value.find((i) => i.id === currentIssue.id);
      if (!latestIssue) {
        break;
      }

      currentIssue = latestIssue;
      options.onIssueUpdated?.(currentIssue);

      const normalizedState = normalizeState(currentIssue.state);
      const stillActive =
        activeStateSet.has(normalizedState) && !terminalStateSet.has(normalizedState);
      if (!stillActive || !isIssueRoutable(currentIssue, config.tracker.required_labels)) {
        break;
      }
    }

    options.onPhaseChange?.("Succeeded");
    return { kind: "normal", turnsExecuted, workspacePath };
  } finally {
    signal.removeEventListener("abort", onAbort);
    options.onPhaseChange?.("Finishing");
    session.stop();
    await workspaceManager.runAfterRunHookBestEffort(workspacePath, {
      issueId: currentIssue.id,
      issueIdentifier: currentIssue.identifier,
    });
  }
}
