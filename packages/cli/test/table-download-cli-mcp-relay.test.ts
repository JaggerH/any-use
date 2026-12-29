import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnyError,
  AnyRouter,
  type ActRequest,
  type ActResult,
  type AnyDriver
} from "@any-use/core";
import { RemoteRelayClient, startRelayServer } from "@any-use/relay";
import { runCli, type CliIO } from "../src/index.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeBrowserDriver(onAct: (req: ActRequest) => ActResult | Promise<ActResult>): AnyDriver {
  return {
    surface: "browser",
    name: "fake-browser",
    capabilities: () => ({
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true
    }),
    targets: () => [{ target: "browser:chrome:1", surface: "browser", title: "Cloud Report", active: true }],
    snapshot: async () => ({
      text: '- clickable "下载日志" [ref=@e1]',
      treeDiff: false,
      refs: { "@e1": { role: "clickable", name: "下载日志" } },
      nodeCount: 1,
      truncated: false,
      state: { version: 1, entries: [] },
      hiddenCount: 0
    }),
    act: async (_target, req) => onAct(req),
    wait: async () => ({ satisfied: true, elapsedMs: 1, conditions: ["text"] }),
    screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 1, height: 1 })
  };
}

describe("CLI, MCP, and Relay end-to-end threading for --nth, --role, and --expect-download", () => {
  it("parses and validates --role, --nth, --expect-download, --download-dir, and --download-timeout in CLI act", async () => {
    const dir = makeTmpDir("any-use-cli-dl-");
    const run = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const io: CliIO = {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
        cwd: dir,
        env: {
          ...process.env,
          ANY_USE_SESSIONS_FILE: join(dir, "sessions.json"),
          ANY_USE_MOCK_STATE_FILE: join(dir, "mock-state.json"),
          ANY_USE_SNAPSHOT_CACHE_FILE: join(dir, "snapshot-cache.json")
        },
        homeDir: dir
      };
      const code = await runCli(argv, io);
      return { code, stdout: out.join(""), stderr: err.join("") };
    };

    // Negative --nth rejected with invalid_argument
    const badNth = await run([
      "act",
      "browser:chrome:1",
      "click",
      "--text",
      "下载日志",
      "--nth",
      "-1",
      "--mock",
      "--json"
    ]);
    expect(badNth.code).toBe(1);
    expect(JSON.parse(badNth.stdout)).toMatchObject({
      ok: false,
      error: { code: "invalid_argument" }
    });

    // Out-of-range --download-timeout (> 60000) rejected with invalid_argument
    const badTimeout = await run([
      "act",
      "browser:chrome:1",
      "click",
      "--text",
      "下载日志",
      "--expect-download",
      "--download-timeout",
      "90000",
      "--mock",
      "--json"
    ]);
    expect(badTimeout.code).toBe(1);
    expect(JSON.parse(badTimeout.stdout)).toMatchObject({
      ok: false,
      error: { code: "invalid_argument" }
    });

    // Valid flags pass CLI parsing cleanly (tested against live local relay below)
    const received: ActRequest[] = [];
    const allowedDir = makeTmpDir("any-use-relay-dl-");
    const router = new AnyRouter();
    router.registerDriver(
      createFakeBrowserDriver((req) => {
        received.push(req);
        const filePath = join(allowedDir, "report.zip");
        writeFileSync(filePath, "zipbytes");
        return {
          kind: req.kind,
          sideEffectDelivered: "yes",
          message: "clicked",
          downloads: [{ filename: "report.zip", path: filePath, sizeBytes: 8, state: "completed" }],
          data: {
            clickMethod: "cdp_click_at",
            downloads: [{ filename: "report.zip", path: filePath, sizeBytes: 8, state: "completed" }]
          }
        };
      })
    );
    const relay = await startRelayServer(router, {
      host: "127.0.0.1",
      port: 0,
      token: "dl-secret",
      security: { uploadDirs: [allowedDir] },
      auditLogPath: false,
      auditStderr: false
    });
    cleanups.push(() => relay.close());

    const okRes = await run([
      "act",
      "remote:cortana/browser:chrome:1",
      "click",
      "--text",
      "下载日志",
      "--role",
      "clickable",
      "--nth",
      "2",
      "--expect-download",
      "--download-dir",
      allowedDir,
      "--download-timeout",
      "12000",
      "--relay",
      `cortana=${relay.url},token=dl-secret`,
      "--json"
    ]);
    expect(okRes.code).toBe(0);
    const parsed = JSON.parse(okRes.stdout);
    expect(parsed).toMatchObject({
      ok: true,
      data: {
        downloads: [{ filename: "report.zip", sizeBytes: 8, state: "completed" }],
        data: { clickMethod: "cdp_click_at" }
      }
    });
    expect(received[0]).toMatchObject({
      kind: "click",
      text: "下载日志",
      role: "clickable",
      nth: 2,
      expectDownload: true,
      downloadDir: allowedDir,
      downloadTimeoutMs: 12000
    });
  });

  it("forwards nth, role, expectDownload over Relay, rejects unauthorized downloadDir, and preserves download_not_triggered", async () => {
    const allowedDir = makeTmpDir("any-use-relay-allow-");
    const forbiddenDir = makeTmpDir("any-use-relay-forbid-");
    const seen: ActRequest[] = [];

    const router = new AnyRouter();
    router.registerDriver(
      createFakeBrowserDriver((req) => {
        seen.push(req);
        if (req.nth === 9) {
          throw new AnyError("download_not_triggered", "No file landed", {
            retryable: true,
            sideEffectDelivered: "maybe",
            details: { clickMethod: "cdp_click_at" }
          });
        }
        return {
          kind: req.kind,
          sideEffectDelivered: "yes",
          downloads: [{ filename: "ok.zip", path: join(allowedDir, "ok.zip"), sizeBytes: 100, state: "completed" }],
          data: { clickMethod: "cdp_click_at" }
        };
      })
    );

    const relay = await startRelayServer(router, {
      host: "127.0.0.1",
      port: 0,
      token: "tok",
      security: { uploadDirs: [allowedDir] },
      auditLogPath: false,
      auditStderr: false
    });
    cleanups.push(() => relay.close());

    const client = new RemoteRelayClient({
      hosts: { cortana: { baseUrl: relay.url, token: "tok" } }
    });
    cleanups.push(() => client.close());

    // 1. Unauthorized downloadDir rejected by Relay fail-closed with permission_denied
    const denied = await client.act("cortana", "browser:chrome:1", {
      kind: "click",
      text: "下载日志",
      expectDownload: true,
      downloadDir: forbiddenDir
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe("permission_denied");

    // 2. download_not_triggered preserved faithfully across Relay HTTP envelope
    const notTriggered = await client.act("cortana", "browser:chrome:1", {
      kind: "click",
      text: "下载日志",
      nth: 9,
      expectDownload: true,
      downloadDir: allowedDir,
      downloadTimeoutMs: 2500
    });
    expect(notTriggered.ok).toBe(false);
    if (!notTriggered.ok) {
      expect(notTriggered.error.code).toBe("download_not_triggered");
      expect(notTriggered.error.retryable).toBe(true);
      expect(notTriggered.error.sideEffectDelivered).toBe("maybe");
      expect(notTriggered.error.details).toMatchObject({ clickMethod: "cdp_click_at" });
    }
    expect(seen[0]).toMatchObject({ nth: 9, expectDownload: true, downloadTimeoutMs: 2500 });
  });
});
