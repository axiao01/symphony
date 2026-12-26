import * as os from "node:os";
import * as path from "node:path";
import {
  err,
  normalizeState,
  ok,
  type Result,
  type ServiceConfig,
  type WorkflowDefinition,
} from "../domain/types.js";
import { WorkflowError } from "../domain/errors.js";
import { defaultTrackerRegistry, type TrackerRegistry } from "../tracker/registry.js";

export const DEFAULT_POLLING_INTERVAL_MS = 30_000;
export const DEFAULT_HOOKS_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_CONCURRENT_AGENTS = 10;
export const DEFAULT_MAX_TURNS = 20;
export const DEFAULT_MAX_RETRY_BACKOFF_MS = 300_000;
export const DEFAULT_CODEX_COMMAND = "codex app-server";
export const DEFAULT_CODEX_APPROVAL_POLICY = "never";
export const DEFAULT_CODEX_THREAD_SANDBOX = "workspace-write";
export const DEFAULT_CODEX_TURN_SANDBOX_POLICY = { type: "workspaceWrite" } as const;
export const DEFAULT_CODEX_TURN_TIMEOUT_MS = 3_600_000;
export const DEFAULT_CODEX_READ_TIMEOUT_MS = 5_000;
export const DEFAULT_CODEX_STALL_TIMEOUT_MS = 300_000;
export const DEFAULT_SERVER_HOST = "127.0.0.1";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getSection(config: Record<string, unknown>, key: string): Record<string, unknown> {
  const section = config[key];
  return isPlainObject(section) ? section : {};
}

function parsePositiveInt(
  value: unknown,
  defaultValue: number,
  fieldName: string,
): Result<number, WorkflowError> {
  if (value === undefined || value === null) {
    return ok(defaultValue);
  }
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return ok(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return ok(parsed);
    }
  }
  return err(
    new WorkflowError("invalid_config", `${fieldName} must be a positive integer`),
  );
}

function parseNonNegativeOrNegativeInt(
  value: unknown,
  defaultValue: number,
  fieldName: string,
): Result<number, WorkflowError> {
  if (value === undefined || value === null) {
    return ok(defaultValue);
  }
  if (typeof value === "number" && Number.isInteger(value)) {
    return ok(value);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isInteger(parsed)) {
      return ok(parsed);
    }
  }
  return err(new WorkflowError("invalid_config", `${fieldName} must be an integer`));
}

function parseOptionalNonNegativeInt(
  value: unknown,
  fieldName: string,
): Result<number | null, WorkflowError> {
  if (value === undefined || value === null) {
    return ok(null);
  }
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return ok(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isInteger(parsed) && parsed >= 0) {
      return ok(parsed);
    }
  }
  return err(
    new WorkflowError("invalid_config", `${fieldName} must be a non-negative integer`),
  );
}

function parseStringList(
  value: unknown,
  defaultValue: readonly string[],
  fieldName: string,
): Result<string[], WorkflowError> {
  if (value === undefined || value === null) {
    return ok([...defaultValue]);
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item !== "string") {
        return err(
          new WorkflowError("invalid_config", `${fieldName} entries must be strings`),
        );
      }
      out.push(item);
    }
    return ok(out);
  }
  if (typeof value === "string") {
    return ok(
      value
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    );
  }
  return err(new WorkflowError("invalid_config", `${fieldName} must be a list of strings`));
}

function parseOptionalHookScript(
  value: unknown,
  fieldName: string,
): Result<string | null, WorkflowError> {
  if (value === undefined || value === null) {
    return ok(null);
  }
  if (typeof value !== "string") {
    return err(new WorkflowError("invalid_config", `${fieldName} must be a string`));
  }
  return ok(value.trim().length > 0 ? value : null);
}

/**
 * Expand $VAR / ${VAR} references and leading ~ for local filesystem paths (SPEC Section 6.1).
 */
export function expandPathValue(
  rawPath: string,
  workflowFilePath: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): Result<string, WorkflowError> {
  // Replace $VAR or ${VAR} tokens
  let expanded = rawPath.trim();
  if (expanded.length === 0) {
    return err(new WorkflowError("invalid_config", "workspace.root must not be empty"));
  }

  let missingVar: string | null = null;
  expanded = expanded.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, braced, plain) => {
    const name = (braced ?? plain) as string;
    const val = env[name];
    if (val === undefined || val.trim().length === 0) {
      missingVar = name;
      return "";
    }
    return val;
  });

  if (missingVar !== null) {
    return err(
      new WorkflowError(
        "invalid_config",
        `workspace.root references unset or empty environment variable $${missingVar}`,
      ),
    );
  }

  if (expanded === "~") {
    expanded = homeDir;
  } else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(homeDir, expanded.slice(2));
  }

  const baseDir = path.dirname(path.resolve(workflowFilePath));
  return ok(path.resolve(baseDir, expanded));
}

export interface ResolveConfigOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly registry?: TrackerRegistry;
  readonly cliPortOverride?: number;
}

/**
 * Resolve and validate typed ServiceConfig from a WorkflowDefinition (SPEC Section 5.3 & 6).
 */
export function resolveServiceConfig(
  workflow: WorkflowDefinition,
  options: ResolveConfigOptions = {},
): Result<ServiceConfig, WorkflowError> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const registry = options.registry ?? defaultTrackerRegistry;

  const trackerSection = getSection(workflow.config, "tracker");
  const pollingSection = getSection(workflow.config, "polling");
  const workspaceSection = getSection(workflow.config, "workspace");
  const hooksSection = getSection(workflow.config, "hooks");
  const agentSection = getSection(workflow.config, "agent");
  const codexSection = getSection(workflow.config, "codex");
  const serverSection = getSection(workflow.config, "server");

  // 1. Tracker
  const rawKind = trackerSection.kind;
  const trackerKind = typeof rawKind === "string" ? rawKind.trim() : "";
  const profile = trackerKind.length > 0 ? registry.getProfile(trackerKind) : undefined;

  let provider: Record<string, unknown> = {};
  if (trackerSection.provider !== undefined && trackerSection.provider !== null) {
    if (!isPlainObject(trackerSection.provider)) {
      return err(
        new WorkflowError("invalid_config", "tracker.provider must be a mapping/object"),
      );
    }
    provider = { ...trackerSection.provider };
  }

  const requiredLabelsRes = parseStringList(
    trackerSection.required_labels,
    [],
    "tracker.required_labels",
  );
  if (!requiredLabelsRes.ok) return requiredLabelsRes;

  const activeStatesRes = parseStringList(
    trackerSection.active_states,
    profile?.defaultActiveStates ?? [],
    "tracker.active_states",
  );
  if (!activeStatesRes.ok) return activeStatesRes;

  const terminalStatesRes = parseStringList(
    trackerSection.terminal_states,
    profile?.defaultTerminalStates ?? [],
    "tracker.terminal_states",
  );
  if (!terminalStatesRes.ok) return terminalStatesRes;

  // 2. Polling
  const pollIntervalRes = parsePositiveInt(
    pollingSection.interval_ms,
    DEFAULT_POLLING_INTERVAL_MS,
    "polling.interval_ms",
  );
  if (!pollIntervalRes.ok) return pollIntervalRes;

  // 3. Workspace
  let workspaceRoot = path.resolve(path.join(os.tmpdir(), "symphony_workspaces"));
  if (workspaceSection.root !== undefined && workspaceSection.root !== null) {
    if (typeof workspaceSection.root !== "string") {
      return err(new WorkflowError("invalid_config", "workspace.root must be a string"));
    }
    const expandedRoot = expandPathValue(workspaceSection.root, workflow.path, env, homeDir);
    if (!expandedRoot.ok) return expandedRoot;
    workspaceRoot = expandedRoot.value;
  }

  // 4. Hooks
  const afterCreateRes = parseOptionalHookScript(hooksSection.after_create, "hooks.after_create");
  if (!afterCreateRes.ok) return afterCreateRes;
  const beforeRunRes = parseOptionalHookScript(hooksSection.before_run, "hooks.before_run");
  if (!beforeRunRes.ok) return beforeRunRes;
  const afterRunRes = parseOptionalHookScript(hooksSection.after_run, "hooks.after_run");
  if (!afterRunRes.ok) return afterRunRes;
  const beforeRemoveRes = parseOptionalHookScript(hooksSection.before_remove, "hooks.before_remove");
  if (!beforeRemoveRes.ok) return beforeRemoveRes;
  const hooksTimeoutRes = parsePositiveInt(
    hooksSection.timeout_ms,
    DEFAULT_HOOKS_TIMEOUT_MS,
    "hooks.timeout_ms",
  );
  if (!hooksTimeoutRes.ok) return hooksTimeoutRes;

  // 5. Agent
  const maxConcurrentRes = parsePositiveInt(
    agentSection.max_concurrent_agents,
    DEFAULT_MAX_CONCURRENT_AGENTS,
    "agent.max_concurrent_agents",
  );
  if (!maxConcurrentRes.ok) return maxConcurrentRes;

  const maxTurnsRes = parsePositiveInt(
    agentSection.max_turns,
    DEFAULT_MAX_TURNS,
    "agent.max_turns",
  );
  if (!maxTurnsRes.ok) return maxTurnsRes;

  const maxRetryBackoffRes = parsePositiveInt(
    agentSection.max_retry_backoff_ms,
    DEFAULT_MAX_RETRY_BACKOFF_MS,
    "agent.max_retry_backoff_ms",
  );
  if (!maxRetryBackoffRes.ok) return maxRetryBackoffRes;

  const byState: Record<string, number> = {};
  if (isPlainObject(agentSection.max_concurrent_agents_by_state)) {
    for (const [rawState, rawLimit] of Object.entries(
      agentSection.max_concurrent_agents_by_state,
    )) {
      const normalizedKey = normalizeState(rawState);
      if (normalizedKey.length === 0) continue;
      let parsedLimit: number | null = null;
      if (typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit > 0) {
        parsedLimit = rawLimit;
      } else if (typeof rawLimit === "string" && /^\d+$/.test(rawLimit.trim())) {
        const num = Number.parseInt(rawLimit.trim(), 10);
        if (Number.isInteger(num) && num > 0) {
          parsedLimit = num;
        }
      }
      // SPEC Section 5.3.5: Invalid entries (non-positive or non-numeric) are ignored.
      if (parsedLimit !== null) {
        byState[normalizedKey] = parsedLimit;
      }
    }
  }

  // 6. Codex
  let codexCommand = DEFAULT_CODEX_COMMAND;
  if (codexSection.command !== undefined && codexSection.command !== null) {
    if (typeof codexSection.command !== "string") {
      return err(new WorkflowError("invalid_config", "codex.command must be a string"));
    }
    codexCommand = codexSection.command;
  }

  const turnTimeoutRes = parsePositiveInt(
    codexSection.turn_timeout_ms,
    DEFAULT_CODEX_TURN_TIMEOUT_MS,
    "codex.turn_timeout_ms",
  );
  if (!turnTimeoutRes.ok) return turnTimeoutRes;

  const readTimeoutRes = parsePositiveInt(
    codexSection.read_timeout_ms,
    DEFAULT_CODEX_READ_TIMEOUT_MS,
    "codex.read_timeout_ms",
  );
  if (!readTimeoutRes.ok) return readTimeoutRes;

  const stallTimeoutRes = parseNonNegativeOrNegativeInt(
    codexSection.stall_timeout_ms,
    DEFAULT_CODEX_STALL_TIMEOUT_MS,
    "codex.stall_timeout_ms",
  );
  if (!stallTimeoutRes.ok) return stallTimeoutRes;

  // 7. Optional HTTP Server extension (SPEC Section 13.7)
  const serverPortRes = parseOptionalNonNegativeInt(serverSection.port, "server.port");
  if (!serverPortRes.ok) return serverPortRes;
  const effectivePort =
    options.cliPortOverride !== undefined ? options.cliPortOverride : serverPortRes.value;

  let serverHost = DEFAULT_SERVER_HOST;
  if (serverSection.host !== undefined && serverSection.host !== null) {
    if (typeof serverSection.host !== "string" || serverSection.host.trim().length === 0) {
      return err(new WorkflowError("invalid_config", "server.host must be a non-empty string"));
    }
    serverHost = serverSection.host.trim();
  }

  return ok({
    workflow_path: workflow.path,
    tracker: {
      kind: trackerKind,
      provider,
      required_labels: requiredLabelsRes.value,
      active_states: activeStatesRes.value,
      terminal_states: terminalStatesRes.value,
    },
    polling: {
      interval_ms: pollIntervalRes.value,
    },
    workspace: {
      root: workspaceRoot,
    },
    hooks: {
      after_create: afterCreateRes.value,
      before_run: beforeRunRes.value,
      after_run: afterRunRes.value,
      before_remove: beforeRemoveRes.value,
      timeout_ms: hooksTimeoutRes.value,
    },
    agent: {
      max_concurrent_agents: maxConcurrentRes.value,
      max_turns: maxTurnsRes.value,
      max_retry_backoff_ms: maxRetryBackoffRes.value,
      max_concurrent_agents_by_state: byState,
    },
    codex: {
      command: codexCommand,
      approval_policy:
        codexSection.approval_policy !== undefined
          ? codexSection.approval_policy
          : DEFAULT_CODEX_APPROVAL_POLICY,
      thread_sandbox:
        codexSection.thread_sandbox !== undefined
          ? codexSection.thread_sandbox
          : DEFAULT_CODEX_THREAD_SANDBOX,
      turn_sandbox_policy:
        codexSection.turn_sandbox_policy !== undefined
          ? codexSection.turn_sandbox_policy
          : DEFAULT_CODEX_TURN_SANDBOX_POLICY,
      turn_timeout_ms: turnTimeoutRes.value,
      read_timeout_ms: readTimeoutRes.value,
      stall_timeout_ms: stallTimeoutRes.value,
    },
    server: {
      port: effectivePort,
      host: serverHost,
    },
  });
}

/**
 * Dispatch preflight validation (SPEC Section 6.3).
 */
export function validateDispatchConfig(
  config: ServiceConfig,
  options: { readonly env?: NodeJS.ProcessEnv; readonly registry?: TrackerRegistry } = {},
): Result<void, WorkflowError> {
  const env = options.env ?? process.env;
  const registry = options.registry ?? defaultTrackerRegistry;

  if (!config.tracker.kind || config.tracker.kind.trim().length === 0) {
    return err(
      new WorkflowError("invalid_config", "tracker.kind is required for dispatch"),
    );
  }

  const profile = registry.getProfile(config.tracker.kind);
  if (!profile) {
    return err(
      new WorkflowError(
        "invalid_config",
        `Unsupported tracker.kind "${config.tracker.kind}". Supported: ${registry.supportedKinds().join(", ")}`,
      ),
    );
  }

  const providerValidation = profile.validateProviderConfig(config.tracker.provider, env);
  if (!providerValidation.ok) {
    return err(
      new WorkflowError(
        "invalid_config",
        `${providerValidation.error.category}: ${providerValidation.error.message}`,
        { details: { category: providerValidation.error.category } },
      ),
    );
  }

  if (config.tracker.active_states.length === 0) {
    return err(
      new WorkflowError("invalid_config", "tracker.active_states must contain at least one state"),
    );
  }

  if (config.tracker.terminal_states.length === 0) {
    return err(
      new WorkflowError(
        "invalid_config",
        "tracker.terminal_states must contain at least one state",
      ),
    );
  }

  if (!config.codex.command || config.codex.command.trim().length === 0) {
    return err(
      new WorkflowError("invalid_config", "codex.command must be present and non-empty"),
    );
  }

  return ok(undefined);
}
