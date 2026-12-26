# Symphony (Node.js + Vue 3)

A TypeScript/Node.js + Vue 3 implementation of the [OpenAI Symphony Service Specification](https://github.com/openai/symphony/blob/main/SPEC.md) (Draft v1).

Symphony is a long-running automation daemon that continuously polls a configured issue tracker, prepares an isolated per-issue filesystem workspace, runs a multi-turn coding-agent session (`codex app-server`) inside that workspace, reconciles active runs against live tracker state, and serves an optional live **Vue 3** observability dashboard and JSON REST API.

---

## Architecture Overview

The implementation is organized into clean, spec-aligned layers:

| Layer | Directory / Files | Responsibility |
| --- | --- | --- |
| **Domain & Errors** | `src/domain/` | Normalized `Issue`, `WorkflowDefinition`, `ServiceConfig`, snapshot types, and typed error classes. |
| **Workflow & Config** | `src/workflow/` | `WORKFLOW.md` discovery & YAML front matter parsing, typed config resolution (`$VAR` and `~` expansion), dispatch preflight validation, strict LiquidJS prompt rendering, and dynamic file-watch reload with last-known-good fallback. |
| **Issue Tracker Adapter** | `src/tracker/` | Portable `IssueTrackerAdapter` contract, adapter registry, and full Linear GraphQL adapter (`tracker.kind: linear`) with cursor pagination, normalization, and the host-side `linear_graphql` agent tool. |
| **Workspace Manager** | `src/workspace/` | Deterministic sanitized & collision-resistant workspace keys (64-bit SHA-256 suffix when modified), strict root/realpath containment checks, and cross-platform lifecycle hooks (`after_create`, `before_run`, `after_run`, `before_remove`). |
| **Agent Runner & Protocol** | `src/agent/` | Stdio JSON-RPC 2.0 (JSONL) client for `codex app-server` (`initialize`, `initialized`, `thread/start`, `turn/start`), multi-turn continuation loop up to `agent.max_turns`, token/rate-limit extraction, and secret-stripped child environment. |
| **Orchestrator** | `src/orchestrator/` | Single-authority in-memory state machine (`running`, `claimed`, `retry_attempts`, `completed`, `codex_totals`, `codex_rate_limits`), candidate sorting, global & per-state concurrency caps, stall/state reconciliation, and exponential backoff retries. |
| **Observability & HTTP** | `src/logging/`, `src/http/` | Fault-tolerant structured `key=value` logger with secret redaction, plus Optional HTTP Server Extension (`GET /api/v1/state`, `GET /api/v1/<issue_identifier>`, `POST /api/v1/refresh`, and `/` Vue 3 SPA). |
| **Vue 3 Dashboard** | `web/` | Vite + Vue 3 + TypeScript live observability UI consuming `/api/v1/*`. |

---

## Trust & Safety Posture (SPEC Sections 1, 10.5, and 15)

**Intended Environment:** Trusted engineering environments by default (high-trust automation posture), with explicit configuration knobs to tighten controls.

1. **Approval, Sandbox, and User-Input Policy (Implementation-Defined Defaults):**
   - `codex.approval_policy` defaults to `"never"` (high-trust pass-through). If the app-server still emits an interactive approval request (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `execCommandApproval`, `applyPatchApproval`), Symphony auto-approves it for the session and emits `approval_auto_approved`.
   - `codex.thread_sandbox` defaults to `"workspace-write"` and `codex.turn_sandbox_policy` defaults to `{ "type": "workspaceWrite" }`. All three Codex fields are passed through verbatim so operators can tighten them to stricter policies supported by their installed `codex app-server` version.
   - **User-Input-Required Policy:** Non-interactive runs MUST NOT stall indefinitely. Any user-input request (`item/tool/requestUserInput`, `turn/inputRequired`, etc.) fails the turn immediately with `turn_input_required` so the orchestrator can handle retry/backoff.
   - **Unsupported Dynamic Tool Calls:** Rejected with a structured failure response without stalling the session (`unsupported_tool_call`).
2. **Filesystem & Workspace Containment:**
   - Every workspace path is derived from a sanitized key (`[A-Za-z0-9._-]`) with a 64-bit SHA-256 hash suffix whenever sanitization changes the identifier (preventing collisions and traversal segments like `..`).
   - Canonical (`realpath`) containment inside `workspace.root` is verified before workspace hooks and before spawning the coding-agent subprocess with `cwd == workspace_path`.
   - An existing non-directory file at a workspace location fails safely (`workspace_not_a_directory`) rather than being overwritten.
3. **Secret Isolation:**
   - Tracker credentials SHOULD be supplied via host environment references (`$LINEAR_API_KEY` or custom `$VAR_NAME`), never as literals in repository-owned `WORKFLOW.md`.
   - Declared tracker credential environment variables (including `LINEAR_API_KEY` and any `$VAR_NAME` referenced by `tracker.provider.api_key`) are stripped from the coding-agent child process environment.
   - Structured logs automatically redact fields whose keys match secret patterns (`api_key`, `token`, `secret`, `password`, `authorization`).
4. **Hook Script Trust:**
   - `hooks.*` scripts in `WORKFLOW.md` execute in a local shell inside the per-issue workspace directory and are treated as trusted repository configuration. Timeouts (`hooks.timeout_ms`, default `60000` ms) terminate the process tree and log output is truncated.
5. **HTTP Server Binding:**
   - The Optional HTTP Server Extension binds `127.0.0.1` (loopback) by default unless explicitly overridden via `server.host` or `--host`.

---

## Linear Tracker Adapter Profile (SPEC Section 11.2)

- **Supported `tracker.kind`:** `linear`
- **Default `active_states`:** `["Todo", "In Progress"]`
- **Default `terminal_states`:** `["Closed", "Cancelled", "Canceled", "Duplicate", "Done"]`
- **`tracker.provider` keys:**
  - `project_slug` (string, **required**): Linear project `slugId` scope filter. Supports `$VAR_NAME`.
  - `api_key` (string, optional): Linear API key or `$VAR_NAME`. When omitted, falls back to `process.env.LINEAR_API_KEY`. An empty resolved secret fails with `missing_tracker_secret`.
  - `endpoint` (string, optional): Default `https://api.linear.app/graphql`. Supports `$VAR_NAME`.
  - `assignee` (string, optional): Optional assignee ID, email, or name filter (case-insensitive).
  - `timeout_ms` (positive integer, optional): HTTP request timeout, default `30000`.
  - `page_size` (integer `1..250`, optional): GraphQL page size, default `50`.
  - Unknown keys in `tracker.provider` are preserved without error.
- **Secret environment variables stripped from agent child env:** `LINEAR_API_KEY` plus any `$VAR_NAME` referenced in `tracker.provider.api_key`.
- **Scope & Pagination:** Queries filter by `project.slugId == project_slug` and paginate via `pageInfo { hasNextPage endCursor }`, preserving page order and returning `tracker_pagination` on missing/repeated cursors.
- **Normalization:**
  - `id`: Linear issue `id`; `native_ref`: `{ provider: "linear", issue_id, project_slug, team_key }`.
  - `labels`: trimmed, lowercased, blank dropped, deduplicated.
  - `priority`: integer or `null` (non-integers normalize to `null`).
  - `created_at` / `updated_at`: RFC 3339 ISO string or `null`.
  - `blocked_by`: derived from `inverseRelations` with `type == "blocks"`.
  - `dispatchable`: `false` when normalized `state == "todo"` and any `blocked_by` entry has a missing or non-terminal state, or when `provider.assignee` is configured and does not match; otherwise `true`.
  - Malformed records: omitted with a warning during `fetchIssuesByStates`; fail the call with `tracker_response` during `fetchIssuesByIds`.
- **Provider-Native Agent Tool (`linear_graphql`):**
  - **Input schema:** `{ query: string (required), variables?: object }`
  - **Mutation capability:** Yes (can execute Linear GraphQL mutations permitted by the configured API key).
  - **Auth boundary:** Runs in the Symphony host process with the configured adapter credential; the coding agent never sees the raw API token.
- **Error Category Mapping:** All adapter failures return `{ ok: false, error: { category, message, retryable?, retry_after_ms?, status? } }` mapped directly to `unsupported_tracker_kind`, `invalid_tracker_config`, `missing_tracker_secret`, `tracker_request`, `tracker_status`, `tracker_response`, `tracker_pagination`, and `tracker_rate_limited`.

---

## Getting Started

### Prerequisites

- **Node.js** `>= 20` (tested on Node.js 22)
- **npm** `>= 10`
- **bash** available on `PATH` for launching `codex.command` (`bash -lc <codex.command>`)

### Install, Build, Typecheck, and Test

```bash
# Install root backend + web workspace dependencies
npm install

# Typecheck both Node.js backend and Vue 3 frontend
npm run typecheck

# Build backend (dist/) and Vue 3 production bundle (web/dist/)
npm run build

# Run full unit & integration test suite (SPEC Section 17.1-17.7)
npm test
```

### Running Symphony

1. Copy [`WORKFLOW.example.md`](./WORKFLOW.example.md) to `WORKFLOW.md` and configure `tracker.provider.project_slug` and hooks for your repository.
2. Export your tracker credential:
   ```bash
   export LINEAR_API_KEY="lin_api_..."
   ```
3. Start the service:
   ```bash
   # Uses ./WORKFLOW.md by default
   npm start

   # Explicit workflow path and HTTP observability dashboard on port 8080
   node dist/cli.js ./WORKFLOW.md --port 8080

   # Ephemeral port for local testing
   node dist/cli.js ./WORKFLOW.md --port 0 --log-level debug
   ```

### CLI Options

```text
Usage: symphony [options] [workflow-file]

Options:
  --port <port>        Enable HTTP observability server & Vue dashboard (overrides server.port; 0 = ephemeral)
  --host <host>        Bind host for HTTP server (default: 127.0.0.1)
  --log-level <level>  Structured log level: debug | info | warn | error (default: info)
  -h, --help           Show this help message

Arguments:
  workflow-file        Path to WORKFLOW.md (default: ./WORKFLOW.md)
```

---

## HTTP API & Vue 3 Observability Dashboard (SPEC Section 13.7)

Enable the HTTP extension via `--port <port>` (overrides `server.port`) or `server.port` in `WORKFLOW.md`.

### Endpoints

| Method & Path | Response | Description |
| --- | --- | --- |
| `GET /` | `200 text/html` | Built Vue 3 observability dashboard (`web/dist`). |
| `GET /api/v1/state` | `200 application/json` | Full runtime snapshot (`generated_at`, `counts`, `running`, `retrying`, `codex_totals`, `rate_limits`). |
| `GET /api/v1/<issue_identifier>` | `200` / `404` JSON | Issue-specific workspace, attempt, live session, retry, and recent events timeline (`404` `{ error: { code: "issue_not_found", message } }` when unknown). |
| `POST /api/v1/refresh` | `202 application/json` | Queues/coalesces an immediate poll + reconciliation cycle (`{ queued, coalesced, requested_at, operations }`). |
| Unsupported methods | `405 application/json` | Returns `Allow` header and `{ error: { code: "method_not_allowed", message } }`. |

### Frontend Development Mode

To run the Vue 3 Vite dev server with HMR proxying `/api` requests to a running Symphony backend on `127.0.0.1:8080`:

```bash
# Terminal 1: Start Symphony backend with HTTP API on port 8080
node dist/cli.js ./WORKFLOW.md --port 8080

# Terminal 2: Start Vite dev server (http://localhost:5173)
npm run dev:web
```

---

## Implementation-Defined Choices & Caveats

- **Platform shell execution:** `codex.command` launches via `bash -lc <codex.command>` per SPEC Section 10.1. Workspace lifecycle hooks run via `sh -lc <script>` on POSIX and `%ComSpec% /d /s /c <script>` on Windows.
- **HTTP port changes on reload:** Per SPEC Section 6.2 and 13.7, editing `WORKFLOW.md` dynamically reloads polling, concurrency, states, hooks, codex settings, and prompt templates without restart; changing `server.port` or `server.host` requires a restart.
- **In-memory scheduler state:** Per SPEC Section 14.3, orchestrator claims, retry timers, and session counters are in-memory; restart recovery relies on startup terminal workspace cleanup plus fresh tracker polling and preserved per-issue workspaces.
- **Real Integration Profile (Section 17.8):** Automated CI runs deterministic Core + Extension conformance tests using local mock HTTP and stdio app-server fixtures; real Linear API + Codex app-server smoke testing requires host credentials and network access.
