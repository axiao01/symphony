import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import {
  err,
  ok,
  type Result,
  type ServiceConfig,
  type WorkflowDefinition,
} from "../domain/types.js";
import type { WorkflowError } from "../domain/errors.js";
import type { Logger } from "../logging/logger.js";
import { defaultTrackerRegistry, type TrackerRegistry } from "../tracker/registry.js";
import { loadWorkflowFile, resolveWorkflowPath } from "./loader.js";
import { resolveServiceConfig, validateDispatchConfig } from "./config.js";

export interface EffectiveWorkflow {
  readonly definition: WorkflowDefinition;
  readonly config: ServiceConfig;
  readonly loadedAt: string;
}

export interface WorkflowStoreOptions {
  readonly workflowPath?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly registry?: TrackerRegistry;
  readonly cliPortOverride?: number;
  readonly logger: Logger;
  readonly onReload?: (effective: EffectiveWorkflow) => void;
  readonly watchDebounceMs?: number;
}

/**
 * Manages WORKFLOW.md loading, dynamic file watching, defensive re-reads, and
 * last-known-good retention on invalid reloads (SPEC Section 6.2 & 6.3).
 */
export class WorkflowStore {
  public readonly workflowPath: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDir?: string;
  private readonly registry: TrackerRegistry;
  private readonly cliPortOverride?: number;
  private readonly logger: Logger;
  private readonly onReload?: (effective: EffectiveWorkflow) => void;
  private readonly watchDebounceMs: number;

  private current: EffectiveWorkflow | null = null;
  private lastReloadError: WorkflowError | null = null;
  private lastStatSignature: string | null = null;
  private watcher: fs.FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: WorkflowStoreOptions) {
    this.workflowPath = resolveWorkflowPath(options.workflowPath, options.cwd);
    this.env = options.env ?? process.env;
    this.homeDir = options.homeDir;
    this.registry = options.registry ?? defaultTrackerRegistry;
    this.cliPortOverride = options.cliPortOverride;
    this.logger = options.logger;
    this.onReload = options.onReload;
    this.watchDebounceMs = options.watchDebounceMs ?? 150;
  }

  public getEffective(): EffectiveWorkflow | null {
    return this.current;
  }

  public getLastReloadError(): WorkflowError | null {
    return this.lastReloadError;
  }

  /**
   * Initial load and startup dispatch validation (SPEC Section 6.3).
   */
  public async loadInitial(): Promise<Result<EffectiveWorkflow, WorkflowError>> {
    const loaded = await this.readAndResolve();
    if (!loaded.ok) {
      this.lastReloadError = loaded.error;
      return loaded;
    }

    const validation = validateDispatchConfig(loaded.value.config, {
      env: this.env,
      registry: this.registry,
    });
    if (!validation.ok) {
      this.lastReloadError = validation.error;
      return validation;
    }

    this.current = loaded.value;
    this.lastReloadError = null;
    this.lastStatSignature = await this.computeStatSignature();
    return ok(loaded.value);
  }

  /**
   * Reload WORKFLOW.md from disk. On invalid reload, keeps last known good effective
   * configuration and emits an operator-visible error (SPEC Section 6.2).
   */
  public async reload(): Promise<Result<EffectiveWorkflow, WorkflowError>> {
    const loaded = await this.readAndResolve();
    if (!loaded.ok) {
      this.lastReloadError = loaded.error;
      this.logger.error("workflow_reload_failed", {
        workflow_path: this.workflowPath,
        code: loaded.error.code,
        error: loaded.error.message,
        kept_last_known_good: this.current !== null,
      });
      return loaded;
    }

    const validation = validateDispatchConfig(loaded.value.config, {
      env: this.env,
      registry: this.registry,
    });
    if (!validation.ok) {
      this.lastReloadError = validation.error;
      this.logger.error("workflow_reload_validation_failed", {
        workflow_path: this.workflowPath,
        code: validation.error.code,
        error: validation.error.message,
        kept_last_known_good: this.current !== null,
      });
      return validation;
    }

    this.current = loaded.value;
    this.lastReloadError = null;
    this.lastStatSignature = await this.computeStatSignature();
    this.logger.info("workflow_reloaded", {
      workflow_path: this.workflowPath,
      poll_interval_ms: loaded.value.config.polling.interval_ms,
      max_concurrent_agents: loaded.value.config.agent.max_concurrent_agents,
    });
    this.onReload?.(loaded.value);
    return ok(loaded.value);
  }

  /**
   * Defensive per-tick check: re-reads if file stat changed or if the last reload errored,
   * and validates dispatch preflight (SPEC Section 6.2 & 6.3).
   */
  public async validateForDispatch(): Promise<Result<EffectiveWorkflow, WorkflowError>> {
    const sig = await this.computeStatSignature();
    if (sig !== this.lastStatSignature || this.lastReloadError !== null || this.current === null) {
      const reloaded = await this.reload();
      if (!reloaded.ok) {
        return reloaded;
      }
      return reloaded;
    }

    const validation = validateDispatchConfig(this.current.config, {
      env: this.env,
      registry: this.registry,
    });
    if (!validation.ok) {
      this.lastReloadError = validation.error;
      return validation;
    }
    return ok(this.current);
  }

  public startWatching(): void {
    if (this.watcher) return;
    const dir = path.dirname(this.workflowPath);
    const targetName = path.basename(this.workflowPath);

    try {
      this.watcher = fs.watch(dir, (_eventType, filename) => {
        if (filename && filename.toString() !== targetName) {
          return;
        }
        if (this.debounceTimer) {
          clearTimeout(this.debounceTimer);
        }
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = null;
          void this.reload();
        }, this.watchDebounceMs);
        this.debounceTimer.unref?.();
      });

      this.watcher.on("error", (watchError: Error) => {
        this.logger.warn("workflow_watch_error", {
          workflow_path: this.workflowPath,
          error: watchError.message,
        });
      });
    } catch (caught: unknown) {
      const message = caught instanceof Error ? caught.message : String(caught);
      this.logger.warn("workflow_watch_unavailable", {
        workflow_path: this.workflowPath,
        error: message,
      });
    }
  }

  public stopWatching(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  private async readAndResolve(): Promise<Result<EffectiveWorkflow, WorkflowError>> {
    const defResult = await loadWorkflowFile(this.workflowPath);
    if (!defResult.ok) {
      return defResult;
    }

    const cfgResult = resolveServiceConfig(defResult.value, {
      env: this.env,
      homeDir: this.homeDir,
      registry: this.registry,
      cliPortOverride: this.cliPortOverride,
    });
    if (!cfgResult.ok) {
      return cfgResult;
    }

    return ok({
      definition: defResult.value,
      config: cfgResult.value,
      loadedAt: new Date().toISOString(),
    });
  }

  private async computeStatSignature(): Promise<string | null> {
    try {
      const stat = await fsPromises.stat(this.workflowPath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  }
}
