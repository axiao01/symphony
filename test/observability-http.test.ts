import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Logger, formatLogLine, type LogRecord } from "../src/logging/logger.js";
import { SymphonyHttpServer, type HttpObservabilityBackend } from "../src/http/server.js";
import type { IssueDetailSnapshot, RuntimeStateSnapshot } from "../src/domain/types.js";

const servers: SymphonyHttpServer[] = [];

function makeSampleSnapshot(): RuntimeStateSnapshot {
  return {
    generated_at: "2026-12-26T00:00:00.000Z",
    counts: { running: 1, retrying: 1 },
    running: [
      {
        issue_id: "id-1",
        issue_identifier: "ENG-101",
        issue_url: "https://linear.app/eng-101",
        state: "In Progress",
        session_id: "thr-1-turn-2",
        turn_count: 2,
        last_event: "notification",
        last_message: "Running test suite",
        started_at: "2026-12-25T23:55:00.000Z",
        last_event_at: "2026-12-25T23:59:50.000Z",
        tokens: { input_tokens: 1000, output_tokens: 500, total_tokens: 1500 },
      },
    ],
    retrying: [
      {
        issue_id: "id-2",
        issue_identifier: "ENG-102",
        issue_url: "https://linear.app/eng-102",
        attempt: 2,
        due_at: "2026-12-26T00:00:20.000Z",
        error: "no available orchestrator slots",
      },
    ],
    codex_totals: {
      input_tokens: 1000,
      output_tokens: 500,
      total_tokens: 1500,
      seconds_running: 300.5,
    },
    rate_limits: { remaining: 50 },
  };
}

function makeSampleDetail(): IssueDetailSnapshot {
  return {
    issue_identifier: "ENG-101",
    issue_id: "id-1",
    issue_url: "https://linear.app/eng-101",
    status: "running",
    workspace: { path: "/tmp/symphony_workspaces/ENG-101" },
    attempts: { restart_count: 0, current_retry_attempt: null },
    running: {
      session_id: "thr-1-turn-2",
      turn_count: 2,
      state: "In Progress",
      started_at: "2026-12-25T23:55:00.000Z",
      last_event: "notification",
      last_message: "Running test suite",
      last_event_at: "2026-12-25T23:59:50.000Z",
      tokens: { input_tokens: 1000, output_tokens: 500, total_tokens: 1500 },
    },
    retry: null,
    logs: { codex_session_logs: [] },
    recent_events: [
      { at: "2026-12-25T23:59:50.000Z", event: "notification", message: "Running test suite" },
    ],
    last_error: null,
    tracked: {},
  };
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await s.stop();
  }
});

describe("Section 17.6 & 13.7: Structured Logging and HTTP Server Extension", () => {
  it("formats structured key=value logs, redacts secrets, and survives sink failures", () => {
    const healthyLines: string[] = [];
    const healthyRecords: LogRecord[] = [];
    const logger = new Logger({
      minLevel: "info",
      sinks: [
        {
          name: "broken-sink",
          write() {
            throw new Error("disk full");
          },
        },
        {
          name: "healthy-sink",
          write(line, rec) {
            healthyLines.push(line);
            healthyRecords.push(rec);
          },
        },
      ],
    });

    logger.info("codex_session_started", {
      issue_id: "id-1",
      issue_identifier: "ENG-1",
      session_id: "thr-1-turn-1",
      api_key: "top-secret-value",
      outcome: "started",
    });

    expect(healthyLines[0]).toContain("issue_id=id-1");
    expect(healthyLines[0]).toContain("issue_identifier=ENG-1");
    expect(healthyLines[0]).toContain("session_id=thr-1-turn-1");
    expect(healthyLines[0]).toContain('api_key="[REDACTED]"');
    expect(healthyLines[0]).not.toContain("top-secret-value");
    expect(healthyRecords.some((r) => r.event === "log_sink_failed")).toBe(true);

    const formatted = formatLogLine({
      timestamp: "2026-01-01T00:00:00.000Z",
      level: "warn",
      event: "retry_scheduled",
      fields: { issue_id: "i1", error: "hello world" },
    });
    expect(formatted).toBe(
      'ts=2026-01-01T00:00:00.000Z level=warn event=retry_scheduled issue_id=i1 error="hello world"',
    );
  });

  it("serves /api/v1/state, /api/v1/<id>, /api/v1/refresh, 404, 405, and built Vue 3 dashboard at /", async () => {
    let refreshCount = 0;
    const backend: HttpObservabilityBackend = {
      getRuntimeSnapshot: () => makeSampleSnapshot(),
      getIssueDetailSnapshot: (id) => (id === "ENG-101" ? makeSampleDetail() : null),
      requestRefresh: () => {
        refreshCount += 1;
        return {
          queued: true,
          coalesced: refreshCount > 1,
          requested_at: "2026-12-26T00:00:01.000Z",
        };
      },
    };

    const logger = new Logger({
      minLevel: "error",
      sinks: [{ name: "noop", write: () => undefined }],
    });
    const server = new SymphonyHttpServer({
      host: "127.0.0.1",
      port: 0, // ephemeral port
      backend,
      logger,
    });
    servers.push(server);
    const { url, port } = await server.start();
    expect(port).toBeGreaterThan(0);

    // GET /api/v1/state
    const stateRes = await fetch(`${url}/api/v1/state`);
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as RuntimeStateSnapshot;
    expect(stateJson.counts).toEqual({ running: 1, retrying: 1 });
    expect(stateJson.running[0]?.issue_identifier).toBe("ENG-101");

    // GET /api/v1/ENG-101
    const detailRes = await fetch(`${url}/api/v1/ENG-101`);
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as IssueDetailSnapshot;
    expect(detailJson.issue_identifier).toBe("ENG-101");
    expect(detailJson.status).toBe("running");

    // GET /api/v1/UNKNOWN-999 -> 404 JSON error envelope
    const notFoundRes = await fetch(`${url}/api/v1/UNKNOWN-999`);
    expect(notFoundRes.status).toBe(404);
    const notFoundJson = (await notFoundRes.json()) as { error: { code: string } };
    expect(notFoundJson.error.code).toBe("issue_not_found");

    // POST /api/v1/refresh -> 202 Accepted
    const refreshRes = await fetch(`${url}/api/v1/refresh`, { method: "POST" });
    expect(refreshRes.status).toBe(202);
    const refreshJson = (await refreshRes.json()) as {
      queued: boolean;
      coalesced: boolean;
      operations: string[];
    };
    expect(refreshJson.queued).toBe(true);
    expect(refreshJson.coalesced).toBe(false);
    expect(refreshJson.operations).toEqual(["poll", "reconcile"]);

    // 405 Method Not Allowed checks
    const badStateMethod = await fetch(`${url}/api/v1/state`, { method: "POST" });
    expect(badStateMethod.status).toBe(405);
    expect(badStateMethod.headers.get("allow")).toBe("GET");

    const badRefreshMethod = await fetch(`${url}/api/v1/refresh`, { method: "GET" });
    expect(badRefreshMethod.status).toBe(405);
    expect(badRefreshMethod.headers.get("allow")).toBe("POST");

    const badIssueMethod = await fetch(`${url}/api/v1/ENG-101`, { method: "DELETE" });
    expect(badIssueMethod.status).toBe(405);

    // GET / serves Vue dashboard HTML
    const homeRes = await fetch(`${url}/`);
    expect(homeRes.status).toBe(200);
    expect(homeRes.headers.get("content-type")).toContain("text/html");
    const html = await homeRes.text();
    expect(html).toContain("Symphony");

    // If web/dist exists, verify Vue built bundle script is served cleanly
    const distIndex = path.resolve(process.cwd(), "web", "dist", "index.html");
    if (fs.existsSync(distIndex)) {
      expect(html).toContain('<div id="app"></div>');
      const scriptMatch = /src="(\/assets\/[^"]+\.js)"/.exec(html);
      expect(scriptMatch?.[1]).toBeTruthy();
      const assetRes = await fetch(`${url}${scriptMatch![1]}`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toContain("javascript");
    }
  });

  it("surfaces snapshot timeout (504) and unavailable (503) errors cleanly", async () => {
    const logger = new Logger({
      minLevel: "error",
      sinks: [{ name: "noop", write: () => undefined }],
    });

    let mode: "timeout" | "error" = "timeout";
    const server = new SymphonyHttpServer({
      host: "127.0.0.1",
      port: 0,
      snapshotTimeoutMs: 100,
      logger,
      backend: {
        getRuntimeSnapshot: () => {
          if (mode === "timeout") {
            return new Promise<RuntimeStateSnapshot>(() => undefined);
          }
          throw new Error("orchestrator stopped");
        },
        getIssueDetailSnapshot: () => null,
        requestRefresh: () => ({
          queued: true,
          coalesced: false,
          requested_at: new Date().toISOString(),
        }),
      },
    });
    servers.push(server);
    const { url } = await server.start();

    const tRes = await fetch(`${url}/api/v1/state`);
    expect(tRes.status).toBe(504);
    const tJson = (await tRes.json()) as { error: { code: string } };
    expect(tJson.error.code).toBe("timeout");

    mode = "error";
    const eRes = await fetch(`${url}/api/v1/state`);
    expect(eRes.status).toBe(503);
    const eJson = (await eRes.json()) as { error: { code: string } };
    expect(eJson.error.code).toBe("unavailable");
  });
});
