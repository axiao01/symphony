import {
  err,
  normalizeState,
  ok,
  type BlockerRef,
  type Issue,
  type JsonObject,
  type JsonValue,
  type TrackerConfig,
} from "../domain/types.js";
import type { TrackerError } from "../domain/errors.js";
import type { Logger } from "../logging/logger.js";
import type {
  AdapterResult,
  AgentToolContext,
  IssueTrackerAdapter,
  ToolResult,
  ToolSpec,
  TrackerAdapterProfile,
} from "./adapter.js";

export const LINEAR_DEFAULT_ENDPOINT = "https://api.linear.app/graphql";
export const LINEAR_DEFAULT_ACTIVE_STATES = ["Todo", "In Progress"] as const;
export const LINEAR_DEFAULT_TERMINAL_STATES = [
  "Closed",
  "Cancelled",
  "Canceled",
  "Duplicate",
  "Done",
] as const;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 250;

const ENV_REF_REGEX = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;

interface ResolvedLinearProvider {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly projectSlug: string;
  readonly assignee: string | null;
  readonly timeoutMs: number;
  readonly pageSize: number;
  readonly secretEnvNames: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveEnvIndirection(
  raw: unknown,
  env: NodeJS.ProcessEnv,
): { value: string | null; envVarName: string | null; wasEnvRef: boolean } {
  if (typeof raw !== "string") {
    return { value: null, envVarName: null, wasEnvRef: false };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { value: null, envVarName: null, wasEnvRef: false };
  }
  const match = ENV_REF_REGEX.exec(trimmed);
  if (match && match[1]) {
    const envVarName = match[1];
    const resolved = env[envVarName];
    if (typeof resolved !== "string" || resolved.trim().length === 0) {
      return { value: null, envVarName, wasEnvRef: true };
    }
    return { value: resolved.trim(), envVarName, wasEnvRef: true };
  }
  return { value: trimmed, envVarName: null, wasEnvRef: false };
}

function parseLinearProvider(
  provider: Readonly<Record<string, unknown>>,
  env: NodeJS.ProcessEnv,
): AdapterResult<ResolvedLinearProvider> {
  const secretEnvNames = new Set<string>(["LINEAR_API_KEY"]);

  // Endpoint
  let endpoint = LINEAR_DEFAULT_ENDPOINT;
  if (provider.endpoint !== undefined && provider.endpoint !== null) {
    if (typeof provider.endpoint !== "string") {
      return err({
        category: "invalid_tracker_config",
        message: "tracker.provider.endpoint must be a string",
      });
    }
    const resolvedEndpoint = resolveEnvIndirection(provider.endpoint, env);
    if (!resolvedEndpoint.value) {
      return err({
        category: "invalid_tracker_config",
        message: "tracker.provider.endpoint resolved to an empty value",
      });
    }
    try {
      const parsedUrl = new URL(resolvedEndpoint.value);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        return err({
          category: "invalid_tracker_config",
          message: "tracker.provider.endpoint must use http or https protocol",
        });
      }
      endpoint = resolvedEndpoint.value;
    } catch {
      return err({
        category: "invalid_tracker_config",
        message: `tracker.provider.endpoint is not a valid URL: ${resolvedEndpoint.value}`,
      });
    }
  }

  // API key (explicit provider.api_key or fallback LINEAR_API_KEY)
  let apiKey: string | null = null;
  if (provider.api_key !== undefined && provider.api_key !== null) {
    if (typeof provider.api_key !== "string") {
      return err({
        category: "invalid_tracker_config",
        message: "tracker.provider.api_key must be a string",
      });
    }
    const resolvedKey = resolveEnvIndirection(provider.api_key, env);
    if (resolvedKey.envVarName) {
      secretEnvNames.add(resolvedKey.envVarName);
    }
    if (!resolvedKey.value) {
      return err({
        category: "missing_tracker_secret",
        message: resolvedKey.envVarName
          ? `Linear API key environment variable $${resolvedKey.envVarName} is missing or empty`
          : "tracker.provider.api_key is missing or empty",
      });
    }
    apiKey = resolvedKey.value;
  } else {
    const fallback = env.LINEAR_API_KEY;
    if (typeof fallback === "string" && fallback.trim().length > 0) {
      apiKey = fallback.trim();
    } else {
      return err({
        category: "missing_tracker_secret",
        message: "Linear API key is required (set tracker.provider.api_key or LINEAR_API_KEY)",
      });
    }
  }

  // Project slug
  if (provider.project_slug === undefined || provider.project_slug === null) {
    return err({
      category: "invalid_tracker_config",
      message: "tracker.provider.project_slug is required for the Linear adapter",
    });
  }
  if (typeof provider.project_slug !== "string") {
    return err({
      category: "invalid_tracker_config",
      message: "tracker.provider.project_slug must be a string",
    });
  }
  const resolvedSlug = resolveEnvIndirection(provider.project_slug, env);
  if (!resolvedSlug.value) {
    return err({
      category: "invalid_tracker_config",
      message: "tracker.provider.project_slug resolved to an empty value",
    });
  }

  // Optional assignee filter
  let assignee: string | null = null;
  if (provider.assignee !== undefined && provider.assignee !== null) {
    if (typeof provider.assignee !== "string") {
      return err({
        category: "invalid_tracker_config",
        message: "tracker.provider.assignee must be a string",
      });
    }
    const resolvedAssignee = resolveEnvIndirection(provider.assignee, env);
    assignee = resolvedAssignee.value;
  }

  // Optional timeout_ms
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (provider.timeout_ms !== undefined && provider.timeout_ms !== null) {
    if (
      typeof provider.timeout_ms !== "number" ||
      !Number.isInteger(provider.timeout_ms) ||
      provider.timeout_ms <= 0
    ) {
      return err({
        category: "invalid_tracker_config",
        message: "tracker.provider.timeout_ms must be a positive integer",
      });
    }
    timeoutMs = provider.timeout_ms;
  }

  // Optional page_size
  let pageSize = DEFAULT_PAGE_SIZE;
  if (provider.page_size !== undefined && provider.page_size !== null) {
    if (
      typeof provider.page_size !== "number" ||
      !Number.isInteger(provider.page_size) ||
      provider.page_size <= 0 ||
      provider.page_size > MAX_PAGE_SIZE
    ) {
      return err({
        category: "invalid_tracker_config",
        message: `tracker.provider.page_size must be an integer between 1 and ${MAX_PAGE_SIZE}`,
      });
    }
    pageSize = provider.page_size;
  }

  return ok({
    endpoint,
    apiKey,
    projectSlug: resolvedSlug.value,
    assignee,
    timeoutMs,
    pageSize,
    secretEnvNames: [...secretEnvNames],
  });
}

const ISSUE_FIELDS_FRAGMENT = `
  id
  identifier
  title
  description
  priority
  branchName
  url
  createdAt
  updatedAt
  state {
    name
  }
  team {
    key
  }
  assignee {
    id
    email
    name
  }
  labels {
    nodes {
      name
    }
  }
  inverseRelations {
    nodes {
      type
      issue {
        id
        identifier
        state {
          name
        }
      }
    }
  }
`;

const FETCH_ISSUES_BY_STATES_QUERY = `
  query FetchIssuesByStates($projectSlug: String!, $stateNames: [String!]!, $first: Int!, $after: String) {
    issues(
      filter: {
        project: { slugId: { eq: $projectSlug } }
        state: { name: { in: $stateNames } }
      }
      first: $first
      after: $after
    ) {
      nodes {
        ${ISSUE_FIELDS_FRAGMENT}
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

const FETCH_ISSUES_BY_IDS_QUERY = `
  query FetchIssuesByIds($projectSlug: String!, $ids: [ID!]!, $first: Int!, $after: String) {
    issues(
      filter: {
        project: { slugId: { eq: $projectSlug } }
        id: { in: $ids }
      }
      first: $first
      after: $after
    ) {
      nodes {
        ${ISSUE_FIELDS_FRAGMENT}
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

function parseTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    return null;
  }
  return new Date(ms).toISOString();
}

function parseOptionalString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  return value.length > 0 ? value : null;
}

function parseRequiredString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? value : null;
}

function normalizeLabels(rawLabels: unknown): string[] {
  const nodes = isPlainObject(rawLabels) && Array.isArray(rawLabels.nodes) ? rawLabels.nodes : [];
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const node of nodes) {
    if (!isPlainObject(node) || typeof node.name !== "string") continue;
    const normalized = node.name.trim().toLowerCase();
    if (normalized.length === 0 || seen.has(normalized)) continue;
    seen.add(normalized);
    labels.push(normalized);
  }
  return labels;
}

function normalizeBlockedBy(rawRelations: unknown): BlockerRef[] {
  const nodes =
    isPlainObject(rawRelations) && Array.isArray(rawRelations.nodes) ? rawRelations.nodes : [];
  const blockers: BlockerRef[] = [];
  for (const rel of nodes) {
    if (!isPlainObject(rel)) continue;
    const type = typeof rel.type === "string" ? rel.type.trim().toLowerCase() : "";
    if (type !== "blocks") continue;
    const source = isPlainObject(rel.issue) ? rel.issue : null;
    if (!source) continue;
    const blockerId = parseOptionalString(source.id);
    const blockerIdentifier = parseOptionalString(source.identifier);
    const blockerState =
      isPlainObject(source.state) && typeof source.state.name === "string"
        ? source.state.name
        : null;
    if (blockerId === null && blockerIdentifier === null && blockerState === null) {
      continue;
    }
    blockers.push({
      id: blockerId,
      identifier: blockerIdentifier,
      state: blockerState,
    });
  }
  return blockers;
}

function toJsonSafeValue(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    const out: JsonValue[] = [];
    for (const item of value) {
      const converted = toJsonSafeValue(item);
      if (converted !== undefined) out.push(converted);
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      const converted = toJsonSafeValue(v);
      if (converted !== undefined) out[k] = converted;
    }
    return out;
  }
  return undefined;
}

function normalizeLinearIssue(
  rawNode: unknown,
  options: {
    readonly projectSlug: string;
    readonly terminalStateSet: ReadonlySet<string>;
    readonly requiredAssignee: string | null;
  },
): Issue | null {
  if (!isPlainObject(rawNode)) {
    return null;
  }

  const id = parseRequiredString(rawNode.id);
  const identifier = parseRequiredString(rawNode.identifier);
  const title = parseRequiredString(rawNode.title);
  const stateName =
    isPlainObject(rawNode.state) ? parseRequiredString(rawNode.state.name) : null;

  if (!id || !identifier || !title || !stateName) {
    return null;
  }

  const description = typeof rawNode.description === "string" ? rawNode.description : null;
  const priority =
    typeof rawNode.priority === "number" && Number.isInteger(rawNode.priority)
      ? rawNode.priority
      : null;
  const branchName = parseOptionalString(rawNode.branchName);
  const url = parseOptionalString(rawNode.url);

  const assigneeObj = isPlainObject(rawNode.assignee) ? rawNode.assignee : null;
  const assigneeId = assigneeObj ? parseOptionalString(assigneeObj.id) : null;
  const assigneeEmail = assigneeObj ? parseOptionalString(assigneeObj.email) : null;
  const assigneeName = assigneeObj ? parseOptionalString(assigneeObj.name) : null;

  const teamKey =
    isPlainObject(rawNode.team) ? parseOptionalString(rawNode.team.key) : null;

  const labels = normalizeLabels(rawNode.labels);
  const blockedBy = normalizeBlockedBy(rawNode.inverseRelations);

  // Provider-specific dispatchability rules:
  // 1. Todo blocker rule: if issue is in "Todo" state and any blocker is non-terminal, not dispatchable.
  // 2. Optional provider.assignee filter.
  let dispatchable = true;
  if (normalizeState(stateName) === "todo") {
    for (const blocker of blockedBy) {
      if (blocker.state === null || !options.terminalStateSet.has(normalizeState(blocker.state))) {
        dispatchable = false;
        break;
      }
    }
  }

  if (dispatchable && options.requiredAssignee !== null) {
    const target = options.requiredAssignee.trim().toLowerCase();
    const matchesAssignee =
      (assigneeId !== null && assigneeId.trim().toLowerCase() === target) ||
      (assigneeEmail !== null && assigneeEmail.trim().toLowerCase() === target) ||
      (assigneeName !== null && assigneeName.trim().toLowerCase() === target);
    if (!matchesAssignee) {
      dispatchable = false;
    }
  }

  const nativeRef: JsonObject = {
    provider: "linear",
    issue_id: id,
    project_slug: options.projectSlug,
    team_key: teamKey,
  };

  return {
    id,
    native_ref: nativeRef,
    identifier,
    title,
    description,
    priority,
    state: stateName,
    branch_name: branchName,
    url,
    assignee_id: assigneeId,
    labels,
    blocked_by: blockedBy,
    dispatchable,
    created_at: parseTimestamp(rawNode.createdAt),
    updated_at: parseTimestamp(rawNode.updatedAt),
  };
}

const LINEAR_GRAPHQL_TOOL_SPEC: ToolSpec = {
  name: "linear_graphql",
  description:
    "Execute a GraphQL query or mutation against the configured Linear workspace using Symphony host-side credentials.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "A single GraphQL query or mutation document.",
      },
      variables: {
        type: "object",
        description: "Optional GraphQL variables map.",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

export class LinearTrackerAdapter implements IssueTrackerAdapter {
  public readonly kind = "linear";
  private readonly provider: ResolvedLinearProvider;
  private readonly terminalStateSet: ReadonlySet<string>;
  private readonly logger: Logger;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    readonly provider: ResolvedLinearProvider;
    readonly terminalStates: readonly string[];
    readonly logger: Logger;
    readonly fetchImpl?: typeof fetch;
  }) {
    this.provider = options.provider;
    this.terminalStateSet = new Set(options.terminalStates.map(normalizeState));
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  public secretEnvironmentNames(): readonly string[] {
    return this.provider.secretEnvNames;
  }

  public agentToolSpecs(): readonly ToolSpec[] {
    return [LINEAR_GRAPHQL_TOOL_SPEC];
  }

  public async fetchIssuesByStates(stateNames: readonly string[]): Promise<AdapterResult<Issue[]>> {
    if (stateNames.length === 0) {
      return ok([]);
    }

    const collected: Issue[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;

    while (true) {
      const response = await this.executeGraphQL(FETCH_ISSUES_BY_STATES_QUERY, {
        projectSlug: this.provider.projectSlug,
        stateNames: [...stateNames],
        first: this.provider.pageSize,
        after: cursor,
      });

      if (!response.ok) {
        return response;
      }

      const page = this.extractIssuesConnection(response.value);
      if (!page.ok) {
        return page;
      }

      for (const rawNode of page.value.nodes) {
        const normalized = normalizeLinearIssue(rawNode, {
          projectSlug: this.provider.projectSlug,
          terminalStateSet: this.terminalStateSet,
          requiredAssignee: this.provider.assignee,
        });
        if (!normalized) {
          this.logger.warn("tracker_malformed_issue_omitted", {
            tracker_kind: this.kind,
            operation: "fetch_issues_by_states",
          });
          continue;
        }
        collected.push(normalized);
      }

      if (!page.value.hasNextPage) {
        break;
      }

      if (!page.value.endCursor || seenCursors.has(page.value.endCursor)) {
        return err({
          category: "tracker_pagination",
          message: "Linear pagination indicated hasNextPage=true with missing or repeated endCursor",
        });
      }
      seenCursors.add(page.value.endCursor);
      cursor = page.value.endCursor;
    }

    return ok(collected);
  }

  public async fetchIssuesByIds(issueIds: readonly string[]): Promise<AdapterResult<Issue[]>> {
    const uniqueIds = [...new Set(issueIds.filter((id) => id.trim().length > 0))];
    if (uniqueIds.length === 0) {
      return ok([]);
    }

    const collectedById = new Map<string, Issue>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;

    while (true) {
      const response = await this.executeGraphQL(FETCH_ISSUES_BY_IDS_QUERY, {
        projectSlug: this.provider.projectSlug,
        ids: uniqueIds,
        first: this.provider.pageSize,
        after: cursor,
      });

      if (!response.ok) {
        return response;
      }

      const page = this.extractIssuesConnection(response.value);
      if (!page.ok) {
        return page;
      }

      for (const rawNode of page.value.nodes) {
        const normalized = normalizeLinearIssue(rawNode, {
          projectSlug: this.provider.projectSlug,
          terminalStateSet: this.terminalStateSet,
          requiredAssignee: this.provider.assignee,
        });
        if (!normalized) {
          return err({
            category: "tracker_response",
            message: "Linear fetch_issues_by_ids returned a malformed issue record",
          });
        }
        if (!collectedById.has(normalized.id)) {
          collectedById.set(normalized.id, normalized);
        }
      }

      if (!page.value.hasNextPage) {
        break;
      }

      if (!page.value.endCursor || seenCursors.has(page.value.endCursor)) {
        return err({
          category: "tracker_pagination",
          message: "Linear pagination indicated hasNextPage=true with missing or repeated endCursor",
        });
      }
      seenCursors.add(page.value.endCursor);
      cursor = page.value.endCursor;
    }

    return ok([...collectedById.values()]);
  }

  public async executeAgentTool(
    name: string,
    args: unknown,
    _context: AgentToolContext,
  ): Promise<ToolResult> {
    if (name !== "linear_graphql") {
      return {
        ok: false,
        error: {
          code: "unsupported_tool",
          message: `Unsupported Linear tool: ${name}`,
        },
      };
    }

    if (!isPlainObject(args)) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "linear_graphql arguments must be an object with a non-empty 'query' string",
        },
      };
    }

    if (typeof args.query !== "string" || args.query.trim().length === 0) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "linear_graphql requires a non-empty 'query' string",
        },
      };
    }

    if (args.variables !== undefined && !isPlainObject(args.variables)) {
      return {
        ok: false,
        error: {
          code: "invalid_arguments",
          message: "linear_graphql 'variables' must be an object when provided",
        },
      };
    }

    const result = await this.executeGraphQL(
      args.query,
      isPlainObject(args.variables) ? args.variables : {},
      true,
    );

    if (!result.ok) {
      return {
        ok: false,
        error: {
          code: result.error.category,
          message: result.error.message,
        },
      };
    }

    const safeOutput = toJsonSafeValue(result.value) ?? null;
    return {
      ok: true,
      output: safeOutput,
    };
  }

  private extractIssuesConnection(
    body: Record<string, unknown>,
  ): AdapterResult<{ nodes: unknown[]; hasNextPage: boolean; endCursor: string | null }> {
    const data = isPlainObject(body.data) ? body.data : null;
    const issues = data && isPlainObject(data.issues) ? data.issues : null;
    if (!issues || !Array.isArray(issues.nodes)) {
      return err({
        category: "tracker_response",
        message: "Linear GraphQL response missing data.issues.nodes array",
      });
    }

    const pageInfo = isPlainObject(issues.pageInfo) ? issues.pageInfo : null;
    const hasNextPage = pageInfo ? Boolean(pageInfo.hasNextPage) : false;
    const endCursor =
      pageInfo && typeof pageInfo.endCursor === "string" && pageInfo.endCursor.length > 0
        ? pageInfo.endCursor
        : null;

    return ok({
      nodes: issues.nodes,
      hasNextPage,
      endCursor,
    });
  }

  private async executeGraphQL(
    query: string,
    variables: Record<string, unknown>,
    allowGraphQLErrorsInOutput = false,
  ): Promise<AdapterResult<Record<string, unknown>>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.provider.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(this.provider.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: this.provider.apiKey,
        },
        body: JSON.stringify({ query, variables }),
        signal: controller.signal,
      });
    } catch (caught: unknown) {
      clearTimeout(timer);
      const message = caught instanceof Error ? caught.message : String(caught);
      return err({
        category: "tracker_request",
        message: `Linear request failed: ${message}`,
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 429) {
      const retryAfterHeader = response.headers.get("retry-after");
      const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
      const retryAfterMs = Number.isFinite(retryAfterSec) ? Math.max(0, retryAfterSec * 1000) : undefined;
      return err({
        category: "tracker_rate_limited",
        message: "Linear API rate limit exceeded (HTTP 429)",
        status: 429,
        retryable: true,
        retry_after_ms: retryAfterMs,
      });
    }

    if (!response.ok) {
      return err({
        category: "tracker_status",
        message: `Linear API returned HTTP ${response.status}`,
        status: response.status,
        retryable: response.status >= 500,
      });
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (caught: unknown) {
      const message = caught instanceof Error ? caught.message : String(caught);
      return err({
        category: "tracker_response",
        message: `Linear API returned invalid JSON: ${message}`,
      });
    }

    if (!isPlainObject(parsed)) {
      return err({
        category: "tracker_response",
        message: "Linear API returned a non-object JSON payload",
      });
    }

    if (!allowGraphQLErrorsInOutput && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const isRateLimited = parsed.errors.some((item) => {
        if (!isPlainObject(item)) return false;
        const extensions = isPlainObject(item.extensions) ? item.extensions : null;
        const code = extensions && typeof extensions.code === "string" ? extensions.code : "";
        return code.toUpperCase() === "RATELIMITED";
      });

      const firstError = parsed.errors[0];
      const msg =
        isPlainObject(firstError) && typeof firstError.message === "string"
          ? firstError.message
          : "Linear GraphQL returned errors";

      const trackerError: TrackerError = {
        category: isRateLimited ? "tracker_rate_limited" : "tracker_response",
        message: msg,
        retryable: isRateLimited,
      };
      return err(trackerError);
    }

    return ok(parsed);
  }
}

export const linearAdapterProfile: TrackerAdapterProfile = {
  kind: "linear",
  defaultActiveStates: LINEAR_DEFAULT_ACTIVE_STATES,
  defaultTerminalStates: LINEAR_DEFAULT_TERMINAL_STATES,

  validateProviderConfig(provider, env) {
    const parsed = parseLinearProvider(provider, env);
    if (!parsed.ok) {
      return parsed;
    }
    return ok(undefined);
  },

  createAdapter({ trackerConfig, env, logger, fetchImpl }) {
    const parsed = parseLinearProvider(trackerConfig.provider, env);
    if (!parsed.ok) {
      return parsed;
    }
    return ok(
      new LinearTrackerAdapter({
        provider: parsed.value,
        terminalStates: trackerConfig.terminal_states,
        logger,
        fetchImpl,
      }),
    );
  },
};
