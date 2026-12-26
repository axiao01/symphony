import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { IssueDetailSnapshot, RuntimeStateSnapshot } from "../domain/types.js";
import type { Logger } from "../logging/logger.js";

export interface HttpObservabilityBackend {
  getRuntimeSnapshot(): RuntimeStateSnapshot | Promise<RuntimeStateSnapshot>;
  getIssueDetailSnapshot(issueIdentifier: string): IssueDetailSnapshot | null | Promise<IssueDetailSnapshot | null>;
  requestRefresh(): {
    readonly queued: true;
    readonly coalesced: boolean;
    readonly requested_at: string;
  };
}

export interface SymphonyHttpServerOptions {
  readonly host: string;
  readonly port: number;
  readonly backend: HttpObservabilityBackend;
  readonly logger: Logger;
  readonly staticDir?: string;
  readonly snapshotTimeoutMs?: number;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".map": "application/json; charset=utf-8",
};

function defaultStaticDir(): string {
  const currentFile = fileURLToPath(import.meta.url);
  // dist/http/server.js or src/http/server.ts -> repo root is ../..
  return path.resolve(path.dirname(currentFile), "..", "..", "web", "dist");
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendApiError(
  res: http.ServerResponse,
  statusCode: number,
  code: string,
  message: string,
  extraHeaders: Record<string, string> = {},
): void {
  sendJson(res, statusCode, { error: { code, message } }, extraHeaders);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("timeout"));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function renderFallbackHtml(snapshot: RuntimeStateSnapshot | null): string {
  const summary = snapshot
    ? `Running: ${snapshot.counts.running} | Retrying: ${snapshot.counts.retrying} | Tokens: ${snapshot.codex_totals.total_tokens} | Runtime: ${snapshot.codex_totals.seconds_running}s`
    : "Snapshot unavailable";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Symphony Observability Dashboard</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0b1020; color: #e2e8f0; margin: 2rem; }
    code { background: #1e293b; padding: 0.15rem 0.4rem; border-radius: 4px; }
    .card { background: #111827; border: 1px solid #1f2937; border-radius: 8px; padding: 1.25rem; max-width: 720px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Symphony Service</h1>
    <p>${summary}</p>
    <p>Vue 3 dashboard bundle not found in <code>web/dist</code>. Run <code>npm run build:web</code> to serve the interactive dashboard, or inspect <a href="/api/v1/state" style="color:#60a5fa">/api/v1/state</a>.</p>
  </div>
</body>
</html>`;
}

/**
 * Optional HTTP Server Extension (SPEC Section 13.7):
 * - Serves built Vue 3 observability dashboard at `/`
 * - Serves JSON REST API under `/api/v1/*`
 */
export class SymphonyHttpServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly backend: HttpObservabilityBackend;
  private readonly logger: Logger;
  private readonly staticDir: string;
  private readonly snapshotTimeoutMs: number;
  private server: http.Server | null = null;
  private boundPort: number | null = null;

  constructor(options: SymphonyHttpServerOptions) {
    this.host = options.host;
    this.requestedPort = options.port;
    this.backend = options.backend;
    this.logger = options.logger;
    this.staticDir = path.resolve(options.staticDir ?? defaultStaticDir());
    this.snapshotTimeoutMs = options.snapshotTimeoutMs ?? 5_000;
  }

  public getPort(): number | null {
    return this.boundPort;
  }

  public getUrl(): string | null {
    if (this.boundPort === null) return null;
    const hostPart = this.host.includes(":") ? `[${this.host}]` : this.host;
    return `http://${hostPart}:${this.boundPort}`;
  }

  public async start(): Promise<{ readonly host: string; readonly port: number; readonly url: string }> {
    if (this.server) {
      return {
        host: this.host,
        port: this.boundPort ?? this.requestedPort,
        url: this.getUrl() ?? `http://${this.host}:${this.requestedPort}`,
      };
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((caught: unknown) => {
        const message = caught instanceof Error ? caught.message : String(caught);
        this.logger.error("http_request_error", { error: message });
        if (!res.headersSent) {
          sendApiError(res, 500, "internal_error", "Internal server error");
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const address = server.address() as AddressInfo | null;
    this.server = server;
    this.boundPort = address ? address.port : this.requestedPort;
    const url = this.getUrl() ?? `http://${this.host}:${this.boundPort}`;

    this.logger.info("http_server_started", {
      host: this.host,
      port: this.boundPort,
      url,
      static_dir: this.staticDir,
    });

    return { host: this.host, port: this.boundPort, url };
  }

  public async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    this.boundPort = null;

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    this.logger.info("http_server_stopped", { outcome: "stopped" });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    let pathname: string;
    try {
      pathname = new URL(rawUrl, "http://localhost").pathname;
    } catch {
      sendApiError(res, 400, "invalid_url", "Malformed request URL");
      return;
    }

    // API routes under /api/v1/*
    if (pathname === "/api/v1/state") {
      if (method !== "GET") {
        sendApiError(res, 405, "method_not_allowed", `Method ${method} not allowed on /api/v1/state`, {
          allow: "GET",
        });
        return;
      }
      try {
        const snapshot = await withTimeout(
          Promise.resolve(this.backend.getRuntimeSnapshot()),
          this.snapshotTimeoutMs,
        );
        sendJson(res, 200, snapshot);
      } catch (caught: unknown) {
        const msg = caught instanceof Error ? caught.message : String(caught);
        if (msg === "timeout") {
          sendApiError(res, 504, "timeout", "Timed out retrieving runtime state snapshot");
        } else {
          sendApiError(res, 503, "unavailable", `Runtime state unavailable: ${msg}`);
        }
      }
      return;
    }

    if (pathname === "/api/v1/refresh") {
      if (method !== "POST") {
        sendApiError(
          res,
          405,
          "method_not_allowed",
          `Method ${method} not allowed on /api/v1/refresh`,
          { allow: "POST" },
        );
        return;
      }
      // Drain optional request body cleanly
      req.resume();
      const refresh = this.backend.requestRefresh();
      sendJson(res, 202, {
        queued: refresh.queued,
        coalesced: refresh.coalesced,
        requested_at: refresh.requested_at,
        operations: ["poll", "reconcile"],
      });
      return;
    }

    if (pathname.startsWith("/api/v1/")) {
      const rest = pathname.slice("/api/v1/".length);
      if (rest.length === 0 || rest.includes("/")) {
        sendApiError(res, 404, "not_found", `Unknown API endpoint: ${pathname}`);
        return;
      }
      if (method !== "GET") {
        sendApiError(
          res,
          405,
          "method_not_allowed",
          `Method ${method} not allowed on ${pathname}`,
          { allow: "GET" },
        );
        return;
      }

      let identifier: string;
      try {
        identifier = decodeURIComponent(rest);
      } catch {
        sendApiError(res, 400, "invalid_identifier", "Malformed issue identifier encoding");
        return;
      }

      try {
        const detail = await withTimeout(
          Promise.resolve(this.backend.getIssueDetailSnapshot(identifier)),
          this.snapshotTimeoutMs,
        );
        if (!detail) {
          sendApiError(
            res,
            404,
            "issue_not_found",
            `Issue "${identifier}" is not known in current runtime state`,
          );
          return;
        }
        sendJson(res, 200, detail);
      } catch (caught: unknown) {
        const msg = caught instanceof Error ? caught.message : String(caught);
        if (msg === "timeout") {
          sendApiError(res, 504, "timeout", "Timed out retrieving issue detail snapshot");
        } else {
          sendApiError(res, 503, "unavailable", `Issue detail unavailable: ${msg}`);
        }
      }
      return;
    }

    if (pathname.startsWith("/api/")) {
      sendApiError(res, 404, "not_found", `Unknown API endpoint: ${pathname}`);
      return;
    }

    // Dashboard & static assets
    if (method !== "GET" && method !== "HEAD") {
      sendApiError(res, 405, "method_not_allowed", `Method ${method} not allowed on ${pathname}`, {
        allow: "GET, HEAD",
      });
      return;
    }

    await this.serveStaticOrDashboard(pathname, method === "HEAD", res);
  }

  private async serveStaticOrDashboard(
    pathname: string,
    headOnly: boolean,
    res: http.ServerResponse,
  ): Promise<void> {
    const indexPath = path.join(this.staticDir, "index.html");
    const hasBuiltSpa = fs.existsSync(indexPath);

    if (!hasBuiltSpa) {
      if (pathname === "/" || pathname === "/index.html") {
        let snapshot: RuntimeStateSnapshot | null = null;
        try {
          snapshot = await withTimeout(
            Promise.resolve(this.backend.getRuntimeSnapshot()),
            this.snapshotTimeoutMs,
          );
        } catch {
          snapshot = null;
        }
        const html = renderFallbackHtml(snapshot);
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(headOnly ? undefined : html);
        return;
      }
      sendApiError(res, 404, "not_found", `Asset not found: ${pathname}`);
      return;
    }

    // Resolve requested static asset inside staticDir safely (prevent path traversal)
    const relativeReq = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const candidatePath = path.resolve(this.staticDir, relativeReq);
    const relCheck = path.relative(this.staticDir, candidatePath);
    const isInsideStatic =
      relCheck !== "" && !relCheck.startsWith("..") && !path.isAbsolute(relCheck);

    let fileToServe: string | null = null;
    if (isInsideStatic) {
      try {
        const stat = await fsPromises.stat(candidatePath);
        if (stat.isFile()) {
          fileToServe = candidatePath;
        }
      } catch {
        // Fall through to SPA index.html for client-side routes without file extension
      }
    }

    if (!fileToServe) {
      if (pathname === "/" || !path.extname(pathname)) {
        fileToServe = indexPath;
      } else {
        sendApiError(res, 404, "not_found", `Asset not found: ${pathname}`);
        return;
      }
    }

    const ext = path.extname(fileToServe).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const cacheControl =
      ext === ".html" ? "no-store" : "public, max-age=31536000, immutable";

    const content = await fsPromises.readFile(fileToServe);
    res.writeHead(200, {
      "content-type": contentType,
      "content-length": String(content.byteLength),
      "cache-control": cacheControl,
    });
    res.end(headOnly ? undefined : content);
  }
}
