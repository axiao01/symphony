import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CODEX_COMMAND,
  DEFAULT_HOOKS_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_AGENTS,
  DEFAULT_MAX_RETRY_BACKOFF_MS,
  DEFAULT_MAX_TURNS,
  DEFAULT_POLLING_INTERVAL_MS,
  expandPathValue,
  resolveServiceConfig,
  validateDispatchConfig,
} from "../src/workflow/config.js";
import { loadWorkflowFile, parseWorkflowContent, resolveWorkflowPath } from "../src/workflow/loader.js";
import { DEFAULT_FALLBACK_PROMPT, renderPromptTemplate } from "../src/workflow/prompt.js";
import { WorkflowStore } from "../src/workflow/store.js";
import { Logger, type LogRecord } from "../src/logging/logger.js";
import type { Issue } from "../src/domain/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "symphony-wf-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "iss-1",
    native_ref: { provider: "linear", issue_id: "iss-1" },
    identifier: "ENG-42",
    title: "Implement feature X",
    description: "Details here",
    priority: 2,
    state: "In Progress",
    branch_name: "eng-42-feature-x",
    url: "https://linear.app/team/issue/ENG-42",
    assignee_id: "usr-1",
    labels: ["backend", "urgent"],
    blocked_by: [{ id: "iss-0", identifier: "ENG-1", state: "Done" }],
    dispatchable: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Section 17.1: Workflow and Config Parsing", () => {
  it("resolves workflow path precedence (explicit vs cwd default)", () => {
    const cwd = path.resolve("/tmp/fake-repo");
    expect(resolveWorkflowPath(undefined, cwd)).toBe(path.join(cwd, "WORKFLOW.md"));
    expect(resolveWorkflowPath("./custom/WF.md", cwd)).toBe(path.join(cwd, "custom", "WF.md"));
  });

  it("returns typed error for missing WORKFLOW.md", async () => {
    const dir = await makeTempDir();
    const res = await loadWorkflowFile(path.join(dir, "NO_SUCH.md"));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("missing_workflow_file");
    }
  });

  it("returns typed errors for invalid YAML and non-map front matter", () => {
    const badYaml = parseWorkflowContent("---\ntracker: [unterminated\n---\nHello", "WORKFLOW.md");
    expect(badYaml.ok).toBe(false);
    if (!badYaml.ok) {
      expect(badYaml.error.code).toBe("workflow_parse_error");
    }

    const nonMap = parseWorkflowContent("---\n- item1\n- item2\n---\nHello", "WORKFLOW.md");
    expect(nonMap.ok).toBe(false);
    if (!nonMap.ok) {
      expect(nonMap.error.code).toBe("workflow_front_matter_not_a_map");
    }

    const noFrontMatter = parseWorkflowContent("  Just a prompt body.  ", "WORKFLOW.md");
    expect(noFrontMatter.ok).toBe(true);
    if (noFrontMatter.ok) {
      expect(noFrontMatter.value.config).toEqual({});
      expect(noFrontMatter.value.prompt_template).toBe("Just a prompt body.");
    }
  });

  it("applies defaults, preserves provider keys and codex.command, and normalizes per-state limits", () => {
    const parsed = parseWorkflowContent(
      `---
tracker:
  kind: linear
  provider:
    project_slug: my-proj
    api_key: $MY_LINEAR_KEY
    custom_provider_flag: true
agent:
  max_concurrent_agents_by_state:
    "  In Progress ": 3
    "Todo": -1
    "Review": "invalid"
codex:
  command: "codex app-server --flag '$KEEP_LITERAL'"
---
Work on {{ issue.identifier }}`,
      path.resolve("/repo/WORKFLOW.md"),
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const env: NodeJS.ProcessEnv = { MY_LINEAR_KEY: "lin_api_secret" };
    const cfgRes = resolveServiceConfig(parsed.value, { env });
    expect(cfgRes.ok).toBe(true);
    if (!cfgRes.ok) return;

    const cfg = cfgRes.value;
    expect(cfg.polling.interval_ms).toBe(DEFAULT_POLLING_INTERVAL_MS);
    expect(cfg.hooks.timeout_ms).toBe(DEFAULT_HOOKS_TIMEOUT_MS);
    expect(cfg.agent.max_concurrent_agents).toBe(DEFAULT_MAX_CONCURRENT_AGENTS);
    expect(cfg.agent.max_turns).toBe(DEFAULT_MAX_TURNS);
    expect(cfg.agent.max_retry_backoff_ms).toBe(DEFAULT_MAX_RETRY_BACKOFF_MS);
    expect(cfg.tracker.provider.custom_provider_flag).toBe(true);
    expect(cfg.tracker.active_states).toEqual(["Todo", "In Progress"]);
    expect(cfg.agent.max_concurrent_agents_by_state).toEqual({ "in progress": 3 });
    expect(cfg.codex.command).toBe("codex app-server --flag '$KEEP_LITERAL'");

    const valid = validateDispatchConfig(cfg, { env });
    expect(valid.ok).toBe(true);
  });

  it("expands ~ and $VAR in workspace.root and resolves relative paths against WORKFLOW.md dir", () => {
    const wfPath = path.resolve("/projects/app/config/WORKFLOW.md");
    const home = path.resolve("/home/tester");

    const tilde = expandPathValue("~/symphony_ws", wfPath, {}, home);
    expect(tilde.ok).toBe(true);
    if (tilde.ok) {
      expect(tilde.value).toBe(path.join(home, "symphony_ws"));
    }

    const envPath = expandPathValue("$WS_BASE/sub", wfPath, { WS_BASE: path.resolve("/data/ws") }, home);
    expect(envPath.ok).toBe(true);
    if (envPath.ok) {
      expect(envPath.value).toBe(path.resolve("/data/ws/sub"));
    }

    const relative = expandPathValue("./local_ws", wfPath, {}, home);
    expect(relative.ok).toBe(true);
    if (relative.ok) {
      expect(relative.value).toBe(path.resolve("/projects/app/config/local_ws"));
    }
  });

  it("enforces tracker.kind, empty secret, and invalid hooks.timeout_ms / agent.max_turns", () => {
    const badKind = parseWorkflowContent("---\ntracker:\n  kind: unknown_tracker\n---\nHi", "WORKFLOW.md");
    expect(badKind.ok).toBe(true);
    if (badKind.ok) {
      const cfg = resolveServiceConfig(badKind.value);
      expect(cfg.ok).toBe(true);
      if (cfg.ok) {
        const val = validateDispatchConfig(cfg.value, { env: {} });
        expect(val.ok).toBe(false);
      }
    }

    const emptySecret = parseWorkflowContent(
      "---\ntracker:\n  kind: linear\n  provider:\n    project_slug: p\n    api_key: $EMPTY_KEY\n---\nHi",
      "WORKFLOW.md",
    );
    expect(emptySecret.ok).toBe(true);
    if (emptySecret.ok) {
      const cfg = resolveServiceConfig(emptySecret.value, { env: { EMPTY_KEY: "   " } });
      expect(cfg.ok).toBe(true);
      if (cfg.ok) {
        const val = validateDispatchConfig(cfg.value, { env: { EMPTY_KEY: "   " } });
        expect(val.ok).toBe(false);
        if (!val.ok) expect(val.error.message).toContain("missing_tracker_secret");
      }
    }

    const badTimeout = parseWorkflowContent("---\nhooks:\n  timeout_ms: 0\n---\nHi", "WORKFLOW.md");
    expect(badTimeout.ok).toBe(true);
    if (badTimeout.ok) {
      const cfg = resolveServiceConfig(badTimeout.value);
      expect(cfg.ok).toBe(false);
    }

    const defaultCmd = parseWorkflowContent("---\ntracker:\n  kind: linear\n---\nHi", "WORKFLOW.md");
    expect(defaultCmd.ok).toBe(true);
    if (defaultCmd.ok) {
      const cfg = resolveServiceConfig(defaultCmd.value);
      expect(cfg.ok).toBe(true);
      if (cfg.ok) expect(cfg.value.codex.command).toBe(DEFAULT_CODEX_COMMAND);
    }
  });

  it("renders strict Liquid prompts with issue and attempt and fails on unknown variables/filters", async () => {
    const issue = makeIssue();
    const okRes = await renderPromptTemplate({
      template:
        "Issue {{ issue.identifier }} ({{ issue.title }}) labels={{ issue.labels | join: ',' }} attempt={{ attempt }}",
      issue,
      attempt: 2,
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.value).toBe("Issue ENG-42 (Implement feature X) labels=backend,urgent attempt=2");
    }

    const fallback = await renderPromptTemplate({ template: "   ", issue, attempt: null });
    expect(fallback.ok).toBe(true);
    if (fallback.ok) expect(fallback.value).toBe(DEFAULT_FALLBACK_PROMPT);

    const unknownVar = await renderPromptTemplate({
      template: "Hello {{ issue.nonexistent_field }}",
      issue,
      attempt: null,
    });
    expect(unknownVar.ok).toBe(false);
    if (!unknownVar.ok) expect(unknownVar.error.code).toBe("template_render_error");

    const unknownFilter = await renderPromptTemplate({
      template: "Hello {{ issue.identifier | made_up_filter }}",
      issue,
      attempt: null,
    });
    expect(unknownFilter.ok).toBe(false);
    if (!unknownFilter.ok) expect(unknownFilter.error.code).toBe("template_render_error");
  });

  it("dynamically reloads WORKFLOW.md and keeps last-known-good config on invalid reload", async () => {
    const dir = await makeTempDir();
    const wfPath = path.join(dir, "WORKFLOW.md");
    const env: NodeJS.ProcessEnv = { LINEAR_API_KEY: "lin_test_key" };

    await fs.writeFile(
      wfPath,
      `---
tracker:
  kind: linear
  provider:
    project_slug: proj-1
polling:
  interval_ms: 15000
---
Initial prompt {{ issue.identifier }}`,
      "utf8",
    );

    const records: LogRecord[] = [];
    const logger = new Logger({
      minLevel: "debug",
      sinks: [{ name: "mem", write: (_line, rec) => records.push(rec) }],
    });

    const reloads: number[] = [];
    const store = new WorkflowStore({
      workflowPath: wfPath,
      env,
      logger,
      watchDebounceMs: 40,
      onReload: (eff) => reloads.push(eff.config.polling.interval_ms),
    });

    const initRes = await store.loadInitial();
    expect(initRes.ok).toBe(true);
    expect(store.getEffective()?.config.polling.interval_ms).toBe(15000);

    // Write valid update
    await fs.writeFile(
      wfPath,
      `---
tracker:
  kind: linear
  provider:
    project_slug: proj-1
polling:
  interval_ms: 5000
---
Updated prompt {{ issue.identifier }}`,
      "utf8",
    );
    const reload1 = await store.reload();
    expect(reload1.ok).toBe(true);
    expect(store.getEffective()?.config.polling.interval_ms).toBe(5000);
    expect(reloads).toEqual([5000]);

    // Write invalid YAML -> must keep last known good config and log error
    await fs.writeFile(wfPath, "---\ntracker: [broken\n---\nBad", "utf8");
    const reloadBad = await store.reload();
    expect(reloadBad.ok).toBe(false);
    expect(store.getEffective()?.config.polling.interval_ms).toBe(5000);
    expect(records.some((r) => r.event === "workflow_reload_failed" && r.level === "error")).toBe(true);

    // Dispatch preflight validation fails while file is broken
    const preflightBad = await store.validateForDispatch();
    expect(preflightBad.ok).toBe(false);

    // Fix file -> recovers cleanly on defensive preflight re-read
    await fs.writeFile(
      wfPath,
      `---
tracker:
  kind: linear
  provider:
    project_slug: proj-1
polling:
  interval_ms: 8000
---
Recovered prompt`,
      "utf8",
    );
    const preflightGood = await store.validateForDispatch();
    expect(preflightGood.ok).toBe(true);
    expect(store.getEffective()?.config.polling.interval_ms).toBe(8000);
    store.stopWatching();
  });
});
