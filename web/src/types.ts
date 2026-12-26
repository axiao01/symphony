export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface RunningSessionRow {
  issue_id: string;
  issue_identifier: string;
  issue_url: string | null;
  state: string;
  session_id: string | null;
  turn_count: number;
  last_event: string | null;
  last_message: string;
  started_at: string;
  last_event_at: string | null;
  tokens: TokenUsage;
}

export interface RetryQueueRow {
  issue_id: string;
  issue_identifier: string;
  issue_url: string | null;
  attempt: number;
  due_at: string;
  error: string | null;
}

export interface CodexTotals {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  seconds_running: number;
}

export interface RuntimeStateSnapshot {
  generated_at: string;
  counts: {
    running: number;
    retrying: number;
  };
  running: RunningSessionRow[];
  retrying: RetryQueueRow[];
  codex_totals: CodexTotals;
  rate_limits: Record<string, unknown> | null;
}

export interface IssueRecentEvent {
  at: string;
  event: string;
  message: string;
}

export interface IssueDetailSnapshot {
  issue_identifier: string;
  issue_id: string;
  issue_url: string | null;
  status: "running" | "retrying" | "completed" | "released";
  workspace: {
    path: string;
  };
  attempts: {
    restart_count: number;
    current_retry_attempt: number | null;
  };
  running: {
    session_id: string | null;
    turn_count: number;
    state: string;
    started_at: string;
    last_event: string | null;
    last_message: string;
    last_event_at: string | null;
    tokens: TokenUsage;
  } | null;
  retry: {
    attempt: number;
    due_at: string;
    error: string | null;
  } | null;
  logs: {
    codex_session_logs: Array<{
      label: string;
      path: string;
      url: string | null;
    }>;
  };
  recent_events: IssueRecentEvent[];
  last_error: string | null;
  tracked: Record<string, unknown>;
}

export interface RefreshResponse {
  queued: boolean;
  coalesced: boolean;
  requested_at: string;
  operations: string[];
}
