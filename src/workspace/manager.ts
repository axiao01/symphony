import * as fs from "node:fs/promises";
import { err, ok, type HooksConfig, type Result, type Workspace } from "../domain/types.js";
import { WorkspaceError } from "../domain/errors.js";
import type { Logger } from "../logging/logger.js";
import { assertCanonicalWorkspaceContainment, resolveSafeWorkspacePath } from "./key.js";
import { runWorkspaceHook } from "./hooks.js";

export interface WorkspaceManagerOptions {
  readonly workspaceRoot: string;
  readonly hooks: HooksConfig;
  readonly logger: Logger;
  readonly env?: NodeJS.ProcessEnv;
}

export interface WorkspaceIssueContext {
  readonly issueId?: string;
  readonly issueIdentifier: string;
}

/**
 * Manages deterministic per-issue workspaces, safety invariants, and lifecycle hooks
 * (SPEC Section 9 & 15.2).
 */
export class WorkspaceManager {
  private readonly workspaceRoot: string;
  private readonly hooks: HooksConfig;
  private readonly logger: Logger;
  private readonly env?: NodeJS.ProcessEnv;

  constructor(options: WorkspaceManagerOptions) {
    this.workspaceRoot = options.workspaceRoot;
    this.hooks = options.hooks;
    this.logger = options.logger;
    this.env = options.env;
  }

  public getWorkspaceRoot(): string {
    return this.workspaceRoot;
  }

  public resolvePathForIssue(
    issueIdentifier: string,
  ): Result<{ readonly workspaceKey: string; readonly workspacePath: string; readonly rootPath: string }, WorkspaceError> {
    return resolveSafeWorkspacePath(this.workspaceRoot, issueIdentifier);
  }

  /**
   * Ensure the per-issue workspace exists (creating it if missing, reusing if present).
   * Runs `after_create` hook only when newly created; failure aborts creation and removes
   * the partially prepared directory.
   */
  public async ensureWorkspace(
    context: WorkspaceIssueContext,
  ): Promise<Result<Workspace, WorkspaceError>> {
    const resolved = this.resolvePathForIssue(context.issueIdentifier);
    if (!resolved.ok) {
      return resolved;
    }

    const { rootPath, workspaceKey, workspacePath } = resolved.value;

    try {
      await fs.mkdir(rootPath, { recursive: true });
    } catch (caught: unknown) {
      const message = caught instanceof Error ? caught.message : String(caught);
      return err(
        new WorkspaceError(
          "invalid_workspace_root",
          `Failed to create workspace root ${rootPath}: ${message}`,
          { cause: caught },
        ),
      );
    }

    let createdNow = false;
    try {
      const stat = await fs.lstat(workspacePath);
      if (!stat.isDirectory()) {
        // Documented policy (SPEC Section 17.2): fail safely on existing non-directory path.
        return err(
          new WorkspaceError(
            "workspace_not_a_directory",
            `Workspace path ${workspacePath} exists and is not a directory`,
          ),
        );
      }
      createdNow = false;
    } catch (caught: unknown) {
      const nodeErr = caught as NodeJS.ErrnoException;
      if (nodeErr.code !== "ENOENT") {
        return err(
          new WorkspaceError(
            "workspace_create_failed",
            `Unable to inspect workspace path ${workspacePath}: ${nodeErr.message}`,
            { cause: caught },
          ),
        );
      }

      try {
        await fs.mkdir(workspacePath, { recursive: false });
        createdNow = true;
      } catch (mkdirErr: unknown) {
        const errCode = (mkdirErr as NodeJS.ErrnoException).code;
        if (errCode === "EEXIST") {
          const stat = await fs.lstat(workspacePath);
          if (!stat.isDirectory()) {
            return err(
              new WorkspaceError(
                "workspace_not_a_directory",
                `Workspace path ${workspacePath} exists and is not a directory`,
              ),
            );
          }
          createdNow = false;
        } else {
          const msg = mkdirErr instanceof Error ? mkdirErr.message : String(mkdirErr);
          return err(
            new WorkspaceError(
              "workspace_create_failed",
              `Failed to create workspace directory ${workspacePath}: ${msg}`,
              { cause: mkdirErr },
            ),
          );
        }
      }
    }

    const containment = assertCanonicalWorkspaceContainment(rootPath, workspacePath);
    if (!containment.ok) {
      return containment;
    }

    if (createdNow && this.hooks.after_create) {
      const hookRes = await runWorkspaceHook({
        hookName: "after_create",
        script: this.hooks.after_create,
        cwd: workspacePath,
        timeoutMs: this.hooks.timeout_ms,
        logger: this.logger,
        issueId: context.issueId,
        issueIdentifier: context.issueIdentifier,
        env: this.env,
      });
      if (!hookRes.ok) {
        // Remove partially prepared newly-created workspace directory (SPEC Section 9.3).
        await fs.rm(workspacePath, { recursive: true, force: true }).catch(() => undefined);
        return hookRes;
      }
    }

    return ok({
      path: workspacePath,
      workspace_key: workspaceKey,
      created_now: createdNow,
    });
  }

  /**
   * Run `before_run` hook if configured; failure/timeout is fatal to the current attempt.
   */
  public async runBeforeRunHook(
    workspacePath: string,
    context: WorkspaceIssueContext,
  ): Promise<Result<void, WorkspaceError>> {
    if (!this.hooks.before_run) {
      return ok(undefined);
    }
    const containment = assertCanonicalWorkspaceContainment(this.workspaceRoot, workspacePath);
    if (!containment.ok) {
      return containment;
    }
    const hookRes = await runWorkspaceHook({
      hookName: "before_run",
      script: this.hooks.before_run,
      cwd: workspacePath,
      timeoutMs: this.hooks.timeout_ms,
      logger: this.logger,
      issueId: context.issueId,
      issueIdentifier: context.issueIdentifier,
      env: this.env,
    });
    if (!hookRes.ok) {
      return hookRes;
    }
    return ok(undefined);
  }

  /**
   * Run `after_run` hook best-effort; failure/timeout is logged and ignored (SPEC Section 9.4).
   */
  public async runAfterRunHookBestEffort(
    workspacePath: string,
    context: WorkspaceIssueContext,
  ): Promise<void> {
    if (!this.hooks.after_run) {
      return;
    }
    try {
      const stat = await fs.lstat(workspacePath);
      if (!stat.isDirectory()) return;
    } catch {
      return;
    }
    const res = await runWorkspaceHook({
      hookName: "after_run",
      script: this.hooks.after_run,
      cwd: workspacePath,
      timeoutMs: this.hooks.timeout_ms,
      logger: this.logger,
      issueId: context.issueId,
      issueIdentifier: context.issueIdentifier,
      env: this.env,
    });
    if (!res.ok) {
      this.logger.warn("workspace_after_run_ignored", {
        issue_id: context.issueId,
        issue_identifier: context.issueIdentifier,
        error: res.error.message,
      });
    }
  }

  /**
   * Remove a per-issue workspace directory safely, running `before_remove` best-effort first.
   */
  public async removeWorkspace(
    context: WorkspaceIssueContext,
  ): Promise<Result<boolean, WorkspaceError>> {
    const resolved = this.resolvePathForIssue(context.issueIdentifier);
    if (!resolved.ok) {
      return resolved;
    }

    const { rootPath, workspacePath } = resolved.value;

    let exists = false;
    let isDir = false;
    try {
      const stat = await fs.lstat(workspacePath);
      exists = true;
      isDir = stat.isDirectory();
    } catch (caught: unknown) {
      if ((caught as NodeJS.ErrnoException).code === "ENOENT") {
        return ok(false);
      }
      const message = caught instanceof Error ? caught.message : String(caught);
      return err(
        new WorkspaceError(
          "workspace_remove_failed",
          `Unable to inspect workspace ${workspacePath} before removal: ${message}`,
          { cause: caught },
        ),
      );
    }

    if (!exists) {
      return ok(false);
    }

    const containment = assertCanonicalWorkspaceContainment(rootPath, workspacePath);
    if (!containment.ok) {
      return containment;
    }

    if (isDir && this.hooks.before_remove) {
      const hookRes = await runWorkspaceHook({
        hookName: "before_remove",
        script: this.hooks.before_remove,
        cwd: workspacePath,
        timeoutMs: this.hooks.timeout_ms,
        logger: this.logger,
        issueId: context.issueId,
        issueIdentifier: context.issueIdentifier,
        env: this.env,
      });
      if (!hookRes.ok) {
        this.logger.warn("workspace_before_remove_ignored", {
          issue_id: context.issueId,
          issue_identifier: context.issueIdentifier,
          error: hookRes.error.message,
        });
      }
    }

    try {
      await fs.rm(workspacePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      this.logger.info("workspace_removed", {
        issue_id: context.issueId,
        issue_identifier: context.issueIdentifier,
        workspace_path: workspacePath,
        outcome: "completed",
      });
      return ok(true);
    } catch (caught: unknown) {
      const message = caught instanceof Error ? caught.message : String(caught);
      return err(
        new WorkspaceError(
          "workspace_remove_failed",
          `Failed to remove workspace ${workspacePath}: ${message}`,
          { cause: caught },
        ),
      );
    }
  }
}
