export interface BlockerRef {
  readonly id: string | null;
  readonly identifier: string | null;
  readonly state: string | null;
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

/**
 * Normalized schedulable work item (SPEC Section 4.1.1).
 */
export interface Issue {
  readonly id: string;
  readonly native_ref: JsonObject | null;
  readonly identifier: string;
  readonly title: string;
  readonly description: string | null;
  readonly priority: number | null;
  readonly state: string;
  readonly branch_name: string | null;
  readonly url: string | null;
  readonly assignee_id: string | null;
  readonly labels: readonly string[];
  readonly blocked_by: readonly BlockerRef[];
  readonly dispatchable: boolean;
  readonly created_at: string | null;
  readonly updated_at: string | null;
}

/**
 * Parsed WORKFLOW.md payload (SPEC Section 4.1.2).
 */
export interface WorkflowDefinition {
  readonly path: string;
  readonly config: Record<string, unknown>;
  readonly prompt_template: string;
}

export interface TrackerConfig {
  readonly kind: string;
  readonly provider: Record<string, unknown>;
  readonly required_labels: readonly string[];
  readonly active_states: readonly string[];
  readonly terminal_states: readonly string[];
}

export interface PollingConfig {
  readonly interval_ms: number;
}

export interface WorkspaceConfig {
  readonly root: string;
}

export interface HooksConfig {
  readonly after_create: string | null;
  readonly before_run: string | null;
  readonly after_run: string | null;
  readonly before_remove: string | null;
  readonly timeout_ms: number;
}

export interface AgentConfig {
  readonly max_concurrent_agents: number;
  readonly max_turns: number;
  readonly max_retry_backoff_ms: number;
  readonly max_concurrent_agents_by_state: Readonly<Record<string, number>>;
}

export interface CodexConfig {
  readonly command: string;
  readonly approval_policy: unknown;
  readonly thread_sandbox: unknown;
  readonly turn_sandbox_policy: unknown;
  readonly turn_timeout_ms: number;
  readonly read_timeout_ms: number;
  readonly stall_timeout_ms: number;
}

export interface ServerConfig {
  readonly port: number | null;
  readonly host: string;
}

/**
 * Typed runtime view of workflow configuration (SPEC Section 4.1.3 & 6.4).
 */
export interface ServiceConfig {
  readonly workflow_path: string;
  readonly tracker: TrackerConfig;
  readonly polling: PollingConfig;
  readonly workspace: WorkspaceConfig;
  readonly hooks: HooksConfig;
  readonly agent: AgentConfig;
  readonly codex: CodexConfig;
  readonly server: ServerConfig;
}

/**
 * Workspace creation/reuse result (SPEC Section 4.1.4).
 */
export interface Workspace {
  readonly path: string;
  readonly workspace_key: string;
  readonly created_now: boolean;
}

export type RunAttemptPhase =
  | "PreparingWorkspace"
  | "BuildingPrompt"
  | "LaunchingAgentProcess"
  | "InitializingSession"
  | "StreamingTurn"
  | "Finishing"
  | "Succeeded"
  | "Failed"
  | "TimedOut"
  | "Stalled"
  | "CanceledByReconciliation";

export interface TokenUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly total_tokens: number;
}

export interface RateLimitSnapshot {
  readonly [key: string]: unknown;
}

export type AgentEventType =
  | "session_started"
  | "startup_failed"
  | "turn_completed"
  | "turn_failed"
  | "turn_cancelled"
  | "turn_ended_with_error"
  | "turn_input_required"
  | "approval_auto_approved"
  | "unsupported_tool_call"
  | "notification"
  | "other_message"
  | "malformed";

export interface AgentRuntimeEvent {
  readonly event: AgentEventType;
  readonly timestamp: string;
  readonly codex_app_server_pid: string | null;
  readonly session_id?: string;
  readonly thread_id?: string;
  readonly turn_id?: string;
  readonly message?: string;
  /**
   * Absolute cumulative thread token totals when reported by the app-server
   * (e.g., thread/tokenUsage/updated or total_token_usage).
   */
  readonly total_token_usage?: TokenUsage;
  readonly rate_limits?: RateLimitSnapshot;
  readonly payload?: unknown;
}

export interface RunningSessionSnapshot {
  readonly issue_id: string;
  readonly issue_identifier: string;
  readonly issue_url: string | null;
  readonly state: string;
  readonly session_id: string | null;
  readonly turn_count: number;
  readonly last_event: AgentEventType | null;
  readonly last_message: string;
  readonly started_at: string;
  readonly last_event_at: string | null;
  readonly tokens: TokenUsage;
}

export interface RetryEntrySnapshot {
  readonly issue_id: string;
  readonly issue_identifier: string;
  readonly issue_url: string | null;
  readonly attempt: number;
  readonly due_at: string;
  readonly error: string | null;
}

export interface CodexTotalsSnapshot {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly total_tokens: number;
  readonly seconds_running: number;
}

/**
 * Runtime state snapshot returned by GET /api/v1/state (SPEC Section 13.7.2).
 */
export interface RuntimeStateSnapshot {
  readonly generated_at: string;
  readonly counts: {
    readonly running: number;
    readonly retrying: number;
  };
  readonly running: readonly RunningSessionSnapshot[];
  readonly retrying: readonly RetryEntrySnapshot[];
  readonly codex_totals: CodexTotalsSnapshot;
  readonly rate_limits: RateLimitSnapshot | null;
}

export interface IssueRecentEvent {
  readonly at: string;
  readonly event: string;
  readonly message: string;
}

export interface IssueDetailSnapshot {
  readonly issue_identifier: string;
  readonly issue_id: string;
  readonly issue_url: string | null;
  readonly status: "running" | "retrying" | "completed" | "released";
  readonly workspace: {
    readonly path: string;
  };
  readonly attempts: {
    readonly restart_count: number;
    readonly current_retry_attempt: number | null;
  };
  readonly running: {
    readonly session_id: string | null;
    readonly turn_count: number;
    readonly state: string;
    readonly started_at: string;
    readonly last_event: AgentEventType | null;
    readonly last_message: string;
    readonly last_event_at: string | null;
    readonly tokens: TokenUsage;
  } | null;
  readonly retry: {
    readonly attempt: number;
    readonly due_at: string;
    readonly error: string | null;
  } | null;
  readonly logs: {
    readonly codex_session_logs: readonly {
      readonly label: string;
      readonly path: string;
      readonly url: string | null;
    }[];
  };
  readonly recent_events: readonly IssueRecentEvent[];
  readonly last_error: string | null;
  readonly tracked: Record<string, unknown>;
}

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

export function normalizeState(state: string): string {
  return state.trim().toLowerCase();
}
