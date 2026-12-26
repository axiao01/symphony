#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { err, ok, type Result } from "./domain/types.js";
import { Logger, type LogLevel } from "./logging/logger.js";
import { WorkflowStore } from "./workflow/store.js";
import { Orchestrator } from "./orchestrator/orchestrator.js";
import { SymphonyHttpServer } from "./http/server.js";

export interface ParsedCliArgs {
  readonly workflowPath?: string;
  readonly port?: number;
  readonly host?: string;
  readonly logLevel: LogLevel;
  readonly help: boolean;
}

const VALID_LOG_LEVELS = new Set<LogLevel>(["debug", "info", "warn", "error"]);

export function formatCliUsage(): string {
  return [
    "Usage: symphony [options] [workflow-file]",
    "",
    "Options:",
    "  --port <port>        Enable HTTP observability server & Vue dashboard (overrides server.port; 0 = ephemeral)",
    "  --host <host>        Bind host for HTTP server (default: 127.0.0.1)",
    "  --log-level <level>  Structured log level: debug | info | warn | error (default: info)",
    "  -h, --help           Show this help message",
    "",
    "Arguments:",
    "  workflow-file        Path to WORKFLOW.md (default: ./WORKFLOW.md)",
  ].join("\n");
}

export function parseCliArgs(argv: readonly string[]): Result<ParsedCliArgs, string> {
  let workflowPath: string | undefined;
  let port: number | undefined;
  let host: string | undefined;
  let logLevel: LogLevel = "info";
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }

    if (arg === "--port" || arg.startsWith("--port=")) {
      const rawVal = arg.startsWith("--port=") ? arg.slice("--port=".length) : argv[++i];
      if (rawVal === undefined || !/^\d+$/.test(rawVal)) {
        return err(`Invalid --port value "${rawVal ?? ""}". Expected a non-negative integer.`);
      }
      const parsedPort = Number.parseInt(rawVal, 10);
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        return err(`Invalid --port value "${rawVal}". Expected an integer between 0 and 65535.`);
      }
      port = parsedPort;
      continue;
    }

    if (arg === "--host" || arg.startsWith("--host=")) {
      const rawVal = arg.startsWith("--host=") ? arg.slice("--host=".length) : argv[++i];
      if (!rawVal || rawVal.trim().length === 0) {
        return err("Invalid --host value. Expected a non-empty hostname or IP address.");
      }
      host = rawVal.trim();
      continue;
    }

    if (arg === "--log-level" || arg.startsWith("--log-level=")) {
      const rawVal = arg.startsWith("--log-level=")
        ? arg.slice("--log-level=".length)
        : argv[++i];
      if (!rawVal || !VALID_LOG_LEVELS.has(rawVal as LogLevel)) {
        return err(
          `Invalid --log-level value "${rawVal ?? ""}". Expected debug, info, warn, or error.`,
        );
      }
      logLevel = rawVal as LogLevel;
      continue;
    }

    if (arg.startsWith("-")) {
      return err(`Unknown option: ${arg}`);
    }

    if (workflowPath !== undefined) {
      return err(`Unexpected extra positional argument: ${arg}`);
    }
    workflowPath = arg;
  }

  return ok({ workflowPath, port, host, logLevel, help });
}

export interface RunningServiceHandle {
  readonly orchestrator: Orchestrator;
  readonly workflowStore: WorkflowStore;
  readonly httpServer: SymphonyHttpServer | null;
  stop(): Promise<void>;
}

export async function startSymphonyService(options: {
  readonly workflowPath?: string;
  readonly cwd?: string;
  readonly port?: number;
  readonly host?: string;
  readonly logLevel?: LogLevel;
  readonly env?: NodeJS.ProcessEnv;
  readonly logger?: Logger;
}): Promise<Result<RunningServiceHandle, string>> {
  const logger = options.logger ?? new Logger({ minLevel: options.logLevel ?? "info" });

  let orchestratorRef: Orchestrator | null = null;
  const workflowStore = new WorkflowStore({
    workflowPath: options.workflowPath,
    cwd: options.cwd,
    env: options.env,
    cliPortOverride: options.port,
    logger,
    onReload: (effective) => {
      orchestratorRef?.applyEffectiveConfig(effective.config);
    },
  });

  const orchestrator = new Orchestrator({
    workflowStore,
    logger,
    env: options.env,
  });
  orchestratorRef = orchestrator;

  const startRes = await orchestrator.start();
  if (!startRes.ok) {
    return err(`${startRes.error.code}: ${startRes.error.message}`);
  }

  const config = startRes.value.config;
  const effectivePort = options.port !== undefined ? options.port : config.server.port;
  const effectiveHost = options.host ?? config.server.host;

  let httpServer: SymphonyHttpServer | null = null;
  if (effectivePort !== null) {
    httpServer = new SymphonyHttpServer({
      host: effectiveHost,
      port: effectivePort,
      backend: orchestrator,
      logger,
    });
    try {
      await httpServer.start();
    } catch (caught: unknown) {
      const msg = caught instanceof Error ? caught.message : String(caught);
      await orchestrator.stop();
      return err(`http_server_start_failed: ${msg}`);
    }
  }

  logger.info("symphony_service_started", {
    workflow_path: workflowStore.workflowPath,
    tracker_kind: config.tracker.kind,
    poll_interval_ms: config.polling.interval_ms,
    max_concurrent_agents: config.agent.max_concurrent_agents,
    http_url: httpServer?.getUrl() ?? "disabled",
    outcome: "started",
  });

  return ok({
    orchestrator,
    workflowStore,
    httpServer,
    async stop() {
      if (httpServer) {
        await httpServer.stop();
      }
      await orchestrator.stop();
      logger.info("symphony_service_stopped", { outcome: "stopped" });
    },
  });
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`Error: ${parsed.error}\n\n${formatCliUsage()}\n`);
    return 1;
  }

  if (parsed.value.help) {
    process.stdout.write(`${formatCliUsage()}\n`);
    return 0;
  }

  const serviceRes = await startSymphonyService({
    workflowPath: parsed.value.workflowPath,
    port: parsed.value.port,
    host: parsed.value.host,
    logLevel: parsed.value.logLevel,
  });

  if (!serviceRes.ok) {
    process.stderr.write(`Symphony startup failed: ${serviceRes.error}\n`);
    return 1;
  }

  const handle = serviceRes.value;

  return new Promise<number>((resolve) => {
    let shuttingDown = false;
    const shutdown = (signal: string): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      process.stderr.write(`Received ${signal}, shutting down Symphony...\n`);
      void handle.stop().then(
        () => resolve(0),
        (errObj: unknown) => {
          const msg = errObj instanceof Error ? errObj.message : String(errObj);
          process.stderr.write(`Shutdown error: ${msg}\n`);
          resolve(1);
        },
      );
    };

    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));
  });
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  void runCli().then((exitCode) => {
    process.exit(exitCode);
  });
}
