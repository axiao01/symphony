import type { Issue, JsonValue, Result, TrackerConfig } from "../domain/types.js";
import type { TrackerError } from "../domain/errors.js";
import type { Logger } from "../logging/logger.js";

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface AgentToolContext {
  readonly issue: Issue;
}

export type ToolResult =
  | { readonly ok: true; readonly output: JsonValue }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: string;
        readonly message: string;
        readonly details?: JsonValue;
      };
    };

export type AdapterResult<T> = Result<T, TrackerError>;

/**
 * Portable Issue Tracker Adapter interface (SPEC Section 11 & 10.5).
 */
export interface IssueTrackerAdapter {
  readonly kind: string;

  /**
   * Fetch normalized issues visible in the configured tracker scope and requested states.
   * Empty stateNames MUST return ok([]) without making a provider request.
   */
  fetchIssuesByStates(stateNames: readonly string[]): Promise<AdapterResult<Issue[]>>;

  /**
   * Fetch current normalized issue snapshots for the supplied opaque dispatch IDs.
   * Empty issueIds MUST return ok([]) without making a provider request.
   */
  fetchIssuesByIds(issueIds: readonly string[]): Promise<AdapterResult<Issue[]>>;

  /**
   * Optional provider-native tool declarations advertised to the coding agent.
   */
  agentToolSpecs(): readonly ToolSpec[];

  /**
   * Environment variable names containing tracker credentials that MUST be stripped
   * from coding-agent child process environments (SPEC Section 10.5 & 15.3).
   */
  secretEnvironmentNames(): readonly string[];

  /**
   * Execute an advertised provider-native tool host-side with configured adapter credentials.
   */
  executeAgentTool(
    name: string,
    args: unknown,
    context: AgentToolContext,
  ): Promise<ToolResult>;
}

export interface TrackerAdapterProfile {
  readonly kind: string;
  readonly defaultActiveStates: readonly string[];
  readonly defaultTerminalStates: readonly string[];
  validateProviderConfig(
    provider: Readonly<Record<string, unknown>>,
    env: NodeJS.ProcessEnv,
  ): AdapterResult<void>;
  createAdapter(options: {
    readonly trackerConfig: TrackerConfig;
    readonly env: NodeJS.ProcessEnv;
    readonly logger: Logger;
    readonly fetchImpl?: typeof fetch;
  }): AdapterResult<IssueTrackerAdapter>;
}
