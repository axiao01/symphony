#!/usr/bin/env node
/**
 * Mock Codex App-Server speaking stdio JSON-RPC 2.0 (JSONL) for Section 17.5 tests.
 * Behavior is controlled via MOCK_SCENARIO env var.
 */
import * as path from "node:path";
import * as readline from "node:readline";

const scenario = process.env.MOCK_SCENARIO || "happy";
let turnCounter = 0;
let advertisedTools = [];
let lastStartParams = null;

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendRaw(str) {
  process.stdout.write(str);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

// Emit diagnostic stderr to prove stderr stays separate from JSON-RPC stdout
process.stderr.write("mock-app-server diagnostic startup line\n");

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response from client to a server-initiated request
  if (msg.id !== undefined && msg.method === undefined) {
    handleClientResponse(msg);
    return;
  }

  const { id, method, params } = msg;

  if (method === "initialize") {
    if (scenario === "read_timeout") {
      // Never reply so read_timeout_ms triggers
      return;
    }
    send({
      id,
      result: {
        serverInfo: { name: "mock-codex-app-server", version: "1.0.0" },
        capabilities: {},
      },
    });
    return;
  }

  if (method === "initialized") {
    return;
  }

  if (method === "thread/start") {
    advertisedTools = Array.isArray(params?.dynamicTools) ? params.dynamicTools : [];
    lastStartParams = params;
    send({
      id,
      result: {
        thread: {
          id: "thr_mock_1",
          cwd: params?.cwd ?? process.cwd(),
          advertisedToolNames: advertisedTools.map((t) => t.name),
        },
      },
    });
    return;
  }

  if (method === "turn/start") {
    turnCounter += 1;
    const turnId = `turn_mock_${turnCounter}`;
    send({
      id,
      result: {
        turn: {
          id: turnId,
          status: "inProgress",
        },
      },
    });

    setImmediate(() => runTurnScenario(turnId, params));
  }
});

let pendingCallback = null;

function handleClientResponse(msg) {
  if (pendingCallback) {
    const cb = pendingCallback;
    pendingCallback = null;
    cb(msg);
  }
}

function runTurnScenario(turnId, params) {
  if (scenario === "turn_timeout") {
    // Stay silent until turn_timeout_ms fires
    return;
  }

  if (scenario === "user_input") {
    send({
      id: "srv_input_1",
      method: "item/tool/requestUserInput",
      params: { prompt: "Need operator password" },
    });
    return;
  }

  if (scenario === "turn_failed") {
    send({
      method: "turn/completed",
      params: { turn: { id: turnId, status: "failed", error: { message: "simulated failure" } } },
    });
    return;
  }

  if (scenario === "turn_cancelled") {
    send({
      method: "turn/completed",
      params: { turn: { id: turnId, status: "cancelled" } },
    });
    return;
  }

  if (scenario === "env_check") {
    const leakedSecret =
      process.env.LINEAR_API_KEY !== undefined || process.env.CUSTOM_TRACKER_SECRET !== undefined;
    send({
      method: "item/agentMessage/delta",
      params: {
        delta: JSON.stringify({
          cwdBase: path.basename(process.cwd()),
          leakedSecret,
          tools: advertisedTools.map((t) => t.name),
          approvalPolicy: lastStartParams?.approvalPolicy ?? null,
        }),
      },
    });
    send({
      method: "turn/completed",
      params: { turn: { id: turnId, status: "completed" } },
    });
    return;
  }

  if (scenario === "approvals_and_tools") {
    // 1. Send approval request
    pendingCallback = (approvalReply) => {
      const approved = approvalReply?.result?.decision === "acceptForSession";
      if (!approved) {
        send({
          method: "turn/failed",
          params: { message: "approval was not auto-accepted" },
        });
        return;
      }

      // 2. Call unsupported tool -> expect failure response without stalling
      pendingCallback = (unsupportedReply) => {
        if (unsupportedReply?.result?.success !== false) {
          send({ method: "turn/failed", params: { message: "expected unsupported tool failure" } });
          return;
        }

        // 3. Call advertised linear_graphql tool
        pendingCallback = (toolReply) => {
          send({
            method: "item/agentMessage/delta",
            params: { delta: `tool_ok=${String(toolReply?.result?.success)}` },
          });
          send({
            method: "turn/completed",
            params: { turn: { id: turnId, status: "completed" } },
          });
        };

        send({
          id: "srv_tool_ok",
          method: "item/tool/call",
          params: {
            tool: "linear_graphql",
            arguments: { query: "{ viewer { id } }" },
          },
        });
      };

      send({
        id: "srv_tool_bad",
        method: "item/tool/call",
        params: { tool: "nonexistent_tool", arguments: {} },
      });
    };

    send({
      id: "srv_approval_1",
      method: "item/commandExecution/requestApproval",
      params: { command: "npm test" },
    });
    return;
  }

  if (scenario === "chunked_and_tokens") {
    // Emit malformed line + partial chunked JSON + delta-only token event (must be ignored) + absolute totals + rate limits
    sendRaw("not-valid-json\n");
    const notif = JSON.stringify({
      method: "item/agentMessage/delta",
      params: { delta: "chunked message ok" },
    });
    sendRaw(notif.slice(0, 15));
    setTimeout(() => {
      sendRaw(`${notif.slice(15)}\n`);
      // Delta-only last_token_usage must be ignored
      send({
        method: "codex/event/token_count",
        params: { info: { last_token_usage: { input_tokens: 9999, output_tokens: 9999, total_tokens: 19998 } } },
      });
      // Absolute totals
      send({
        method: "thread/tokenUsage/updated",
        params: {
          tokenUsage: {
            total: { input_tokens: 120, output_tokens: 80, total_tokens: 200 },
          },
        },
      });
      // Repeat same absolute totals (orchestrator must not double-count)
      send({
        method: "thread/tokenUsage/updated",
        params: {
          tokenUsage: {
            total: { input_tokens: 120, output_tokens: 80, total_tokens: 200 },
          },
        },
      });
      // Rate limits update
      send({
        method: "account/rateLimits/updated",
        params: { rateLimits: { requests_remaining: 42, reset_at: "2026-12-26T01:00:00Z" } },
      });
      send({
        method: "turn/completed",
        params: { turn: { id: turnId, status: "completed" } },
      });
    }, 20);
    return;
  }

  // Default "happy" (supports multi-turn continuation!)
  send({
    method: "thread/tokenUsage/updated",
    params: {
      tokenUsage: {
        total: {
          input_tokens: 100 * turnCounter,
          output_tokens: 50 * turnCounter,
          total_tokens: 150 * turnCounter,
        },
      },
    },
  });
  send({
    method: "item/agentMessage/delta",
    params: { delta: `Completed turn ${turnCounter}: ${params?.input?.[0]?.text?.slice(0, 40) ?? ""}` },
  });
  send({
    method: "turn/completed",
    params: { turn: { id: turnId, status: "completed" } },
  });
}
