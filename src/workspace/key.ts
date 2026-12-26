import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { err, ok, type Result } from "../domain/types.js";
import { WorkspaceError } from "../domain/errors.js";

const ALLOWED_CHAR_REGEX = /[^A-Za-z0-9._-]/g;
const RESERVED_KEYS = new Set(["", ".", ".."]);

/**
 * Derive a deterministic, collision-resistant workspace key from issue.identifier
 * (SPEC Section 4.2 & 9.5 Invariant 3).
 *
 * - Characters outside [A-Za-z0-9._-] are replaced with `_`.
 * - Reserved path segments (`.` / `..` / empty) are also treated as changed.
 * - Whenever sanitization changes the identifier, appends `_<16-hex-sha256>`
 *   (64 bits of entropy using only allowed characters) so distinct identifiers
 *   that sanitize to the same text produce distinct keys.
 */
export function deriveWorkspaceKey(identifier: string): string {
  const sanitized = identifier.replace(ALLOWED_CHAR_REGEX, "_");
  const isReserved = RESERVED_KEYS.has(sanitized);

  if (!isReserved && sanitized === identifier) {
    return sanitized;
  }

  const hashSuffix = crypto.createHash("sha256").update(identifier, "utf8").digest("hex").slice(0, 16);
  const safePrefix = isReserved ? `ws_${sanitized.replace(/\./g, "_")}` : sanitized;
  return `${safePrefix}_${hashSuffix}`;
}

/**
 * Check whether candidatePath is strictly inside rootPath (SPEC Section 9.5 Invariant 2).
 */
export function isPathStrictlyInside(rootPath: string, candidatePath: string): boolean {
  const normalizedRoot = path.resolve(rootPath);
  const normalizedCandidate = path.resolve(candidatePath);

  const rel = path.relative(normalizedRoot, normalizedCandidate);
  if (rel === "" || rel === "." || rel === "..") {
    return false;
  }
  if (rel.startsWith(`..${path.sep}`) || rel.startsWith("../") || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

/**
 * Resolve the per-issue workspace path and enforce root containment invariants.
 */
export function resolveSafeWorkspacePath(
  workspaceRoot: string,
  issueIdentifier: string,
): Result<{ readonly workspaceKey: string; readonly workspacePath: string; readonly rootPath: string }, WorkspaceError> {
  if (!workspaceRoot || workspaceRoot.trim().length === 0) {
    return err(new WorkspaceError("invalid_workspace_root", "workspace.root must not be empty"));
  }
  if (!issueIdentifier || issueIdentifier.trim().length === 0) {
    return err(new WorkspaceError("workspace_outside_root", "issue.identifier must not be empty"));
  }

  const rootPath = path.resolve(workspaceRoot);
  const workspaceKey = deriveWorkspaceKey(issueIdentifier);
  const workspacePath = path.resolve(rootPath, workspaceKey);

  if (!isPathStrictlyInside(rootPath, workspacePath)) {
    return err(
      new WorkspaceError(
        "workspace_outside_root",
        `Workspace path ${workspacePath} escapes workspace root ${rootPath}`,
        { details: { rootPath, workspacePath, workspaceKey } },
      ),
    );
  }

  return ok({ workspaceKey, workspacePath, rootPath });
}

/**
 * Verify canonical realpath containment before launching an agent subprocess (guards symlinks).
 */
export function assertCanonicalWorkspaceContainment(
  workspaceRoot: string,
  workspacePath: string,
): Result<string, WorkspaceError> {
  const absRoot = path.resolve(workspaceRoot);
  const absWorkspace = path.resolve(workspacePath);

  if (!isPathStrictlyInside(absRoot, absWorkspace)) {
    return err(
      new WorkspaceError(
        "workspace_outside_root",
        `Workspace path ${absWorkspace} is not inside workspace root ${absRoot}`,
      ),
    );
  }

  try {
    const realRoot = fs.realpathSync(absRoot);
    const realWorkspace = fs.realpathSync(absWorkspace);
    if (!isPathStrictlyInside(realRoot, realWorkspace)) {
      return err(
        new WorkspaceError(
          "workspace_outside_root",
          `Canonical workspace path ${realWorkspace} escapes canonical root ${realRoot}`,
        ),
      );
    }
    return ok(realWorkspace);
  } catch (caught: unknown) {
    const message = caught instanceof Error ? caught.message : String(caught);
    return err(
      new WorkspaceError(
        "workspace_outside_root",
        `Unable to verify canonical workspace path ${absWorkspace}: ${message}`,
        { cause: caught },
      ),
    );
  }
}
