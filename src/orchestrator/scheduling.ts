import { normalizeState, type Issue, type ServiceConfig } from "../domain/types.js";
import { isIssueRoutable } from "../agent/runner.js";

export const CONTINUATION_RETRY_DELAY_MS = 1_000;
export const FAILURE_RETRY_BASE_DELAY_MS = 10_000;

/**
 * Priority rank per SPEC Section 8.2:
 * 1..4 ascending first; all other integers and null sort after that bucket.
 */
function priorityRank(priority: number | null): number {
  if (priority !== null && Number.isInteger(priority) && priority >= 1 && priority <= 4) {
    return priority;
  }
  return 5;
}

function createdAtMs(createdAt: string | null): number {
  if (createdAt === null) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(createdAt);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

/**
 * Deterministic candidate sort order (SPEC Section 8.2):
 * 1. priority 1..4 ascending; other integers & null after
 * 2. created_at oldest first; null last
 * 3. identifier lexicographic tie-breaker
 */
export function sortIssuesForDispatch(issues: readonly Issue[]): Issue[] {
  return [...issues].sort((a, b) => {
    const pDiff = priorityRank(a.priority) - priorityRank(b.priority);
    if (pDiff !== 0) return pDiff;

    const tA = createdAtMs(a.created_at);
    const tB = createdAtMs(b.created_at);
    if (tA !== tB) return tA - tB;

    if (a.identifier < b.identifier) return -1;
    if (a.identifier > b.identifier) return 1;
    return 0;
  });
}

export function getAvailableGlobalSlots(
  maxConcurrentAgents: number,
  runningCount: number,
): number {
  return Math.max(maxConcurrentAgents - runningCount, 0);
}

export function getStateConcurrencyLimit(
  config: ServiceConfig,
  stateName: string,
): number {
  const normalized = normalizeState(stateName);
  const override = config.agent.max_concurrent_agents_by_state[normalized];
  return override !== undefined ? override : config.agent.max_concurrent_agents;
}

export function countRunningInState(
  runningStates: Iterable<string>,
  targetState: string,
): number {
  const normalizedTarget = normalizeState(targetState);
  let count = 0;
  for (const state of runningStates) {
    if (normalizeState(state) === normalizedTarget) {
      count += 1;
    }
  }
  return count;
}

export function hasAvailableSlotsForIssue(options: {
  readonly config: ServiceConfig;
  readonly runningStates: readonly string[];
  readonly issueState: string;
}): boolean {
  const globalSlots = getAvailableGlobalSlots(
    options.config.agent.max_concurrent_agents,
    options.runningStates.length,
  );
  if (globalSlots <= 0) {
    return false;
  }
  const stateLimit = getStateConcurrencyLimit(options.config, options.issueState);
  const runningInState = countRunningInState(options.runningStates, options.issueState);
  return runningInState < stateLimit;
}

export function hasRequiredIssueIdentityFields(issue: Issue): boolean {
  return (
    issue.id.trim().length > 0 &&
    issue.identifier.trim().length > 0 &&
    issue.title.trim().length > 0 &&
    issue.state.trim().length > 0
  );
}

export function isIssueStateActive(issue: Issue, config: ServiceConfig): boolean {
  const normalized = normalizeState(issue.state);
  const activeSet = new Set(config.tracker.active_states.map(normalizeState));
  const terminalSet = new Set(config.tracker.terminal_states.map(normalizeState));
  return activeSet.has(normalized) && !terminalSet.has(normalized);
}

export function isIssueStateTerminal(issue: Issue, config: ServiceConfig): boolean {
  const normalized = normalizeState(issue.state);
  const terminalSet = new Set(config.tracker.terminal_states.map(normalizeState));
  return terminalSet.has(normalized);
}

/**
 * Full dispatch eligibility check (SPEC Section 8.2).
 */
export function isIssueEligibleForDispatch(options: {
  readonly issue: Issue;
  readonly config: ServiceConfig;
  readonly runningIds: ReadonlySet<string>;
  readonly claimedIds: ReadonlySet<string>;
  readonly runningStates: readonly string[];
  readonly ignoreClaimForId?: string;
}): boolean {
  const { issue, config } = options;
  if (!hasRequiredIssueIdentityFields(issue)) {
    return false;
  }
  if (!isIssueStateActive(issue, config)) {
    return false;
  }
  if (!isIssueRoutable(issue, config.tracker.required_labels)) {
    return false;
  }
  if (options.runningIds.has(issue.id)) {
    return false;
  }
  if (options.claimedIds.has(issue.id) && options.ignoreClaimForId !== issue.id) {
    return false;
  }
  return hasAvailableSlotsForIssue({
    config,
    runningStates: options.runningStates,
    issueState: issue.state,
  });
}

/**
 * Compute retry delay in milliseconds (SPEC Section 8.4):
 * - continuation: 1000ms
 * - failure: min(10000 * 2^(attempt - 1), max_retry_backoff_ms)
 */
export function computeRetryDelayMs(options: {
  readonly delayType: "continuation" | "failure";
  readonly attempt: number;
  readonly maxRetryBackoffMs: number;
}): number {
  if (options.delayType === "continuation") {
    return CONTINUATION_RETRY_DELAY_MS;
  }
  const safeAttempt = Math.max(1, Math.trunc(options.attempt));
  const exponent = Math.min(safeAttempt - 1, 30);
  const raw = FAILURE_RETRY_BASE_DELAY_MS * Math.pow(2, exponent);
  return Math.min(raw, options.maxRetryBackoffMs);
}
