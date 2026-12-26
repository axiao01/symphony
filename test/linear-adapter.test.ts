import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { linearAdapterProfile } from "../src/tracker/linear.js";
import { Logger, type LogRecord } from "../src/logging/logger.js";
import type { TrackerConfig } from "../src/domain/types.js";

interface MockRequest {
  readonly headers: http.IncomingHttpHeaders;
  readonly body: { query?: string; variables?: Record<string, unknown> };
}

const servers: http.Server[] = [];

async function startMockGraphQLServer(
  handler: (req: MockRequest, res: http.ServerResponse) => void,
): Promise<{ url: string; requests: MockRequest[] }> {
  const requests: MockRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw ? (JSON.parse(raw) as MockRequest["body"]) : {};
      const captured: MockRequest = { headers: req.headers, body: parsed };
      requests.push(captured);
      handler(captured, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/graphql`, requests };
}

function makeConfig(endpoint: string, extraProvider: Record<string, unknown> = {}): TrackerConfig {
  return {
    kind: "linear",
    provider: {
      endpoint,
      api_key: "$TEST_LINEAR_KEY",
      project_slug: "symphony-proj",
      ...extraProvider,
    },
    required_labels: [],
    active_states: ["Todo", "In Progress"],
    terminal_states: ["Done", "Canceled"],
  };
}

function makeLogger(): { logger: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  return {
    records,
    logger: new Logger({
      minLevel: "debug",
      sinks: [{ name: "mem", write: (_l, r) => records.push(r) }],
    }),
  };
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("Section 17.3: Linear Issue Tracker Adapter", () => {
  it("short-circuits empty state_names and empty issue_ids without HTTP calls", async () => {
    const { url, requests } = await startMockGraphQLServer((_req, res) => {
      res.writeHead(500);
      res.end();
    });
    const { logger } = makeLogger();
    const adapterRes = linearAdapterProfile.createAdapter({
      trackerConfig: makeConfig(url),
      env: { TEST_LINEAR_KEY: "secret_token" },
      logger,
    });
    expect(adapterRes.ok).toBe(true);
    if (!adapterRes.ok) return;

    const byStates = await adapterRes.value.fetchIssuesByStates([]);
    const byIds = await adapterRes.value.fetchIssuesByIds([]);
    expect(byStates).toEqual({ ok: true, value: [] });
    expect(byIds).toEqual({ ok: true, value: [] });
    expect(requests.length).toBe(0);
    expect(adapterRes.value.secretEnvironmentNames()).toContain("LINEAR_API_KEY");
    expect(adapterRes.value.secretEnvironmentNames()).toContain("TEST_LINEAR_KEY");
  });

  it("paginates in order, normalizes labels/timestamps/blockers, sets dispatchable, and logs malformed state-list records", async () => {
    const { url, requests } = await startMockGraphQLServer((req, res) => {
      const after = req.body.variables?.after ?? null;
      if (after === null) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              issues: {
                nodes: [
                  {
                    id: "id-1",
                    identifier: "ENG-1",
                    title: "Blocked Todo",
                    description: "Desc",
                    priority: 1,
                    branchName: "eng-1",
                    url: "https://linear.app/eng-1",
                    createdAt: "2026-01-01T10:00:00Z",
                    updatedAt: "not-a-timestamp",
                    state: { name: "Todo" },
                    team: { key: "ENG" },
                    assignee: { id: "u1", email: "a@b.com", name: "Alice" },
                    labels: { nodes: [{ name: "  Backend " }, { name: "backend" }, { name: "   " }] },
                    inverseRelations: {
                      nodes: [
                        {
                          type: "blocks",
                          issue: { id: "b1", identifier: "ENG-0", state: { name: "In Progress" } },
                        },
                      ],
                    },
                  },
                  // Malformed record (missing title) -> omitted with warning in state-list fetch
                  {
                    id: "id-bad",
                    identifier: "ENG-BAD",
                    title: "",
                    state: { name: "Todo" },
                  },
                ],
                pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
              },
            },
          }),
        );
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              issues: {
                nodes: [
                  {
                    id: "id-2",
                    identifier: "ENG-2",
                    title: "Unblocked Todo",
                    description: null,
                    priority: 2.5, // non-integer -> null
                    state: { name: "Todo" },
                    labels: { nodes: [{ name: "Frontend" }] },
                    inverseRelations: {
                      nodes: [
                        {
                          type: "blocks",
                          issue: { id: "b2", identifier: "ENG-00", state: { name: "Done" } },
                        },
                      ],
                    },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          }),
        );
      }
    });

    const { logger, records } = makeLogger();
    const adapterRes = linearAdapterProfile.createAdapter({
      trackerConfig: makeConfig(url),
      env: { TEST_LINEAR_KEY: "secret_token" },
      logger,
    });
    expect(adapterRes.ok).toBe(true);
    if (!adapterRes.ok) return;

    const result = await adapterRes.value.fetchIssuesByStates(["Todo", "In Progress"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(requests.length).toBe(2);
    expect(requests[0]?.headers.authorization).toBe("secret_token");
    expect(result.value.map((i) => i.identifier)).toEqual(["ENG-1", "ENG-2"]);

    const first = result.value[0]!;
    expect(first.labels).toEqual(["backend"]);
    expect(first.created_at).toBe("2026-01-01T10:00:00.000Z");
    expect(first.updated_at).toBeNull();
    expect(first.dispatchable).toBe(false); // blocked by In Progress ENG-0
    expect(first.native_ref).toEqual({
      provider: "linear",
      issue_id: "id-1",
      project_slug: "symphony-proj",
      team_key: "ENG",
    });

    const second = result.value[1]!;
    expect(second.priority).toBeNull();
    expect(second.labels).toEqual(["frontend"]);
    expect(second.dispatchable).toBe(true); // blocker is Done (terminal)

    expect(records.some((r) => r.event === "tracker_malformed_issue_omitted")).toBe(true);
  });

  it("fails fetchIssuesByIds when a requested record is malformed instead of omitting it", async () => {
    const { url } = await startMockGraphQLServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            issues: {
              nodes: [{ id: "id-1", identifier: "", title: "Broken", state: { name: "Todo" } }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        }),
      );
    });

    const { logger } = makeLogger();
    const adapterRes = linearAdapterProfile.createAdapter({
      trackerConfig: makeConfig(url),
      env: { TEST_LINEAR_KEY: "secret_token" },
      logger,
    });
    expect(adapterRes.ok).toBe(true);
    if (!adapterRes.ok) return;

    const res = await adapterRes.value.fetchIssuesByIds(["id-1"]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.category).toBe("tracker_response");
  });

  it("maps pagination integrity errors, HTTP 500, HTTP 429 rate limits, and executes linear_graphql tool", async () => {
    let mode: "pagination" | "status500" | "rate429" | "tool" = "pagination";
    const { url } = await startMockGraphQLServer((_req, res) => {
      if (mode === "pagination") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: { issues: { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } } },
          }),
        );
        return;
      }
      if (mode === "status500") {
        res.writeHead(500);
        res.end("boom");
        return;
      }
      if (mode === "rate429") {
        res.writeHead(429, { "retry-after": "3" });
        res.end("slow down");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { viewer: { id: "usr-99" } } }));
    });

    const { logger } = makeLogger();
    const adapterRes = linearAdapterProfile.createAdapter({
      trackerConfig: makeConfig(url),
      env: { TEST_LINEAR_KEY: "secret_token" },
      logger,
    });
    expect(adapterRes.ok).toBe(true);
    if (!adapterRes.ok) return;
    const adapter = adapterRes.value;

    const pagRes = await adapter.fetchIssuesByStates(["Todo"]);
    expect(pagRes.ok).toBe(false);
    if (!pagRes.ok) expect(pagRes.error.category).toBe("tracker_pagination");

    mode = "status500";
    const s500 = await adapter.fetchIssuesByStates(["Todo"]);
    expect(s500.ok).toBe(false);
    if (!s500.ok) expect(s500.error.category).toBe("tracker_status");

    mode = "rate429";
    const s429 = await adapter.fetchIssuesByStates(["Todo"]);
    expect(s429.ok).toBe(false);
    if (!s429.ok) {
      expect(s429.error.category).toBe("tracker_rate_limited");
      expect(s429.error.retry_after_ms).toBe(3000);
    }

    mode = "tool";
    const dummyIssue = {
      id: "id-1",
      native_ref: null,
      identifier: "ENG-1",
      title: "T",
      description: null,
      priority: 1,
      state: "Todo",
      branch_name: null,
      url: null,
      assignee_id: null,
      labels: [],
      blocked_by: [],
      dispatchable: true,
      created_at: null,
      updated_at: null,
    };
    const toolOk = await adapter.executeAgentTool(
      "linear_graphql",
      { query: "{ viewer { id } }" },
      { issue: dummyIssue },
    );
    expect(toolOk.ok).toBe(true);
    if (toolOk.ok) {
      expect(toolOk.output).toEqual({ data: { viewer: { id: "usr-99" } } });
    }

    const toolBadArgs = await adapter.executeAgentTool(
      "linear_graphql",
      { query: "   " },
      { issue: dummyIssue },
    );
    expect(toolBadArgs.ok).toBe(false);

    const toolUnsupported = await adapter.executeAgentTool(
      "other_tool",
      {},
      { issue: dummyIssue },
    );
    expect(toolUnsupported.ok).toBe(false);
  });
});
