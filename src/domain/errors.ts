export type WorkflowErrorCode =
  | "missing_workflow_file"
  | "workflow_parse_error"
  | "workflow_front_matter_not_a_map"
  | "template_parse_error"
  | "template_render_error"
  | "invalid_config";

export type TrackerErrorCategory =
  | "unsupported_tracker_kind"
  | "invalid_tracker_config"
  | "missing_tracker_secret"
  | "tracker_request"
  | "tracker_status"
  | "tracker_response"
  | "tracker_pagination"
  | "tracker_rate_limited";

export type WorkspaceErrorCode =
  | "invalid_workspace_root"
  | "workspace_outside_root"
  | "workspace_not_a_directory"
  | "workspace_create_failed"
  | "workspace_remove_failed"
  | "hook_failed"
  | "hook_timeout";

export type AgentErrorCode =
  | "codex_not_found"
  | "invalid_workspace_cwd"
  | "response_timeout"
  | "turn_timeout"
  | "port_exit"
  | "response_error"
  | "turn_failed"
  | "turn_cancelled"
  | "turn_input_required";

export class SymphonyError<TCode extends string = string> extends Error {
  public readonly code: TCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: TCode, message: string, options?: { cause?: unknown; details?: Record<string, unknown> }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SymphonyError";
    this.code = code;
    this.details = options?.details;
  }
}

export class WorkflowError extends SymphonyError<WorkflowErrorCode> {
  constructor(code: WorkflowErrorCode, message: string, options?: { cause?: unknown; details?: Record<string, unknown> }) {
    super(code, message, options);
    this.name = "WorkflowError";
  }
}

export interface TrackerError {
  readonly category: TrackerErrorCategory;
  readonly message: string;
  readonly retryable?: boolean;
  readonly retry_after_ms?: number;
  readonly status?: number;
  readonly details?: Record<string, unknown>;
}

export class WorkspaceError extends SymphonyError<WorkspaceErrorCode> {
  constructor(code: WorkspaceErrorCode, message: string, options?: { cause?: unknown; details?: Record<string, unknown> }) {
    super(code, message, options);
    this.name = "WorkspaceError";
  }
}

export class AgentError extends SymphonyError<AgentErrorCode> {
  constructor(code: AgentErrorCode, message: string, options?: { cause?: unknown; details?: Record<string, unknown> }) {
    super(code, message, options);
    this.name = "AgentError";
  }
}
