import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCliArgs, runCli, startSymphonyService } from "../src/cli.js";
import { Logger } from "../src/logging/logger.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "symphony-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Section 17.7: CLI and Host Lifecycle", () => {
  it("parses positional workflow path, --port, --host, --log-level, and rejects invalid arguments", () => {
    const okArgs = parseCliArgs(["--port", "8080", "--host=0.0.0.0", "--log-level", "debug", "./custom.md"]);
    expect(okArgs.ok).toBe(true);
    if (okArgs.ok) {
      expect(okArgs.value).toEqual({
        workflowPath: "./custom.md",
        port: 8080,
        host: "0.0.0.0",
        logLevel: "debug",
        help: false,
      });
    }

    const ephemeralPort = parseCliArgs(["--port=0"]);
    expect(ephemeralPort.ok).toBe(true);
    if (ephemeralPort.ok) expect(ephemeralPort.value.port).toBe(0);

    expect(parseCliArgs(["--port", "-1"]).ok).toBe(false);
    expect(parseCliArgs(["--port", "abc"]).ok).toBe(false);
    expect(parseCliArgs(["--unknown"]).ok).toBe(false);
    expect(parseCliArgs(["a.md", "b.md"]).ok).toBe(false);
  });

  it("exits 0 on --help and exits nonzero on nonexistent explicit workflow path", async () => {
    expect(await runCli(["--help"])).toBe(0);
    const dir = await makeTempDir();
    const exitCode = await runCli([path.join(dir, "DOES_NOT_EXIST.md")]);
    expect(exitCode).toBe(1);
  });

  it("starts and shuts down cleanly with ephemeral --port overriding server.port", async () => {
    const dir = await makeTempDir();
    const wfPath = path.join(dir, "WORKFLOW.md");
    await fs.writeFile(
      wfPath,
      `---
tracker:
  kind: linear
  provider:
    endpoint: http://127.0.0.1:1/graphql
    project_slug: demo
    api_key: dummy-key
polling:
  interval_ms: 60000
server:
  port: 65000
---
Solve {{ issue.identifier }}`,
      "utf8",
    );

    const logger = new Logger({
      minLevel: "error",
      sinks: [{ name: "noop", write: () => undefined }],
    });

    const serviceRes = await startSymphonyService({
      workflowPath: wfPath,
      port: 0, // CLI override for server.port
      logger,
    });
    expect(serviceRes.ok).toBe(true);
    if (!serviceRes.ok) return;

    try {
      const httpServer = serviceRes.value.httpServer;
      expect(httpServer).not.toBeNull();
      const url = httpServer!.getUrl()!;
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      const res = await fetch(`${url}/api/v1/state`);
      expect(res.status).toBe(200);
    } finally {
      await serviceRes.value.stop();
    }
  });
});
