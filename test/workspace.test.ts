import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertCanonicalWorkspaceContainment,
  deriveWorkspaceKey,
  resolveSafeWorkspacePath,
} from "../src/workspace/key.js";
import { WorkspaceManager } from "../src/workspace/manager.js";
import { Logger, type LogRecord } from "../src/logging/logger.js";
import type { HooksConfig } from "../src/domain/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "symphony-ws-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeMemoryLogger(): { logger: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const logger = new Logger({
    minLevel: "debug",
    sinks: [{ name: "mem", write: (_l, r) => records.push(r) }],
  });
  return { logger, records };
}

function defaultHooks(overrides: Partial<HooksConfig> = {}): HooksConfig {
  return {
    after_create: null,
    before_run: null,
    after_run: null,
    before_remove: null,
    timeout_ms: 5_000,
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Section 17.2: Workspace Manager and Safety", () => {
  it("keeps unchanged identifiers deterministic and adds collision-resistant 64-bit hash when sanitized", () => {
    expect(deriveWorkspaceKey("ENG-123")).toBe("ENG-123");
    expect(deriveWorkspaceKey("proj_1.0-alpha")).toBe("proj_1.0-alpha");

    const k1 = deriveWorkspaceKey("team/123");
    const k2 = deriveWorkspaceKey("team:123");
    expect(k1).not.toBe(k2);
    expect(k1).toMatch(/^team_123_[0-9a-f]{16}$/);
    expect(k2).toMatch(/^team_123_[0-9a-f]{16}$/);
    // Deterministic across calls
    expect(deriveWorkspaceKey("team/123")).toBe(k1);

    // Reserved traversal segments cannot escape
    const dotDot = deriveWorkspaceKey("..");
    expect(dotDot).not.toBe("..");
    expect(dotDot).toMatch(/^[A-Za-z0-9._-]+$/);
  });

  it("enforces workspace root containment invariants", async () => {
    const root = await makeTempDir();
    const safe = resolveSafeWorkspacePath(root, "../../etc/passwd");
    expect(safe.ok).toBe(true);
    if (safe.ok) {
      expect(path.dirname(safe.value.workspacePath)).toBe(path.resolve(root));
    }

    const outside = assertCanonicalWorkspaceContainment(root, path.dirname(root));
    expect(outside.ok).toBe(false);
    if (!outside.ok) {
      expect(outside.error.code).toBe("workspace_outside_root");
    }
  });

  it("creates missing workspace, reuses existing workspace, and rejects existing non-directory file", async () => {
    const root = await makeTempDir();
    const { logger } = makeMemoryLogger();
    const manager = new WorkspaceManager({
      workspaceRoot: root,
      hooks: defaultHooks(),
      logger,
    });

    const first = await manager.ensureWorkspace({ issueIdentifier: "ENG-10" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.created_now).toBe(true);
    expect(first.value.workspace_key).toBe("ENG-10");

    const second = await manager.ensureWorkspace({ issueIdentifier: "ENG-10" });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.created_now).toBe(false);
    expect(second.value.path).toBe(first.value.path);

    // Place a regular file at ENG-11 path
    await fs.writeFile(path.join(root, "ENG-11"), "blocking file", "utf8");
    const conflict = await manager.ensureWorkspace({ issueIdentifier: "ENG-11" });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe("workspace_not_a_directory");
    }
  });

  it("runs after_create only on new workspace and cleans up partial directory on failure", async () => {
    const root = await makeTempDir();
    const { logger } = makeMemoryLogger();
    const markerFile = "created.txt";

    const manager = new WorkspaceManager({
      workspaceRoot: root,
      hooks: defaultHooks({
        after_create: `node -e "require('fs').appendFileSync('${markerFile}', 'x')"`,
      }),
      logger,
    });

    const first = await manager.ensureWorkspace({ issueIdentifier: "ENG-20" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await manager.ensureWorkspace({ issueIdentifier: "ENG-20" });
    expect(second.ok).toBe(true);

    const marker = await fs.readFile(path.join(first.value.path, markerFile), "utf8");
    expect(marker).toBe("x"); // ran exactly once

    // Failing after_create aborts and deletes newly created workspace
    const failingManager = new WorkspaceManager({
      workspaceRoot: root,
      hooks: defaultHooks({
        after_create: `node -e "process.exit(2)"`,
      }),
      logger,
    });
    const failed = await failingManager.ensureWorkspace({ issueIdentifier: "ENG-21" });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.code).toBe("hook_failed");

    await expect(fs.stat(path.join(root, "ENG-21"))).rejects.toThrow();
  });

  it("enforces before_run failure/timeout and ignores after_run and before_remove failures", async () => {
    const root = await makeTempDir();
    const { logger, records } = makeMemoryLogger();

    const manager = new WorkspaceManager({
      workspaceRoot: root,
      hooks: defaultHooks({
        before_run: `node -e "setTimeout(() => {}, 5000)"`,
        after_run: `node -e "process.exit(3)"`,
        before_remove: `node -e "process.exit(4)"`,
        timeout_ms: 250,
      }),
      logger,
    });

    const ws = await manager.ensureWorkspace({ issueIdentifier: "ENG-30" });
    expect(ws.ok).toBe(true);
    if (!ws.ok) return;

    // before_run timeout aborts
    const beforeRes = await manager.runBeforeRunHook(ws.value.path, { issueIdentifier: "ENG-30" });
    expect(beforeRes.ok).toBe(false);
    if (!beforeRes.ok) expect(beforeRes.error.code).toBe("hook_timeout");

    // after_run failure is logged and ignored (does not throw)
    await manager.runAfterRunHookBestEffort(ws.value.path, { issueIdentifier: "ENG-30" });
    expect(records.some((r) => r.event === "workspace_after_run_ignored")).toBe(true);

    // before_remove failure is ignored and directory is still deleted
    const removed = await manager.removeWorkspace({ issueIdentifier: "ENG-30" });
    expect(removed.ok).toBe(true);
    if (removed.ok) expect(removed.value).toBe(true);
    await expect(fs.stat(ws.value.path)).rejects.toThrow();
    expect(records.some((r) => r.event === "workspace_before_remove_ignored")).toBe(true);
  });
});
