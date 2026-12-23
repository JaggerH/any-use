import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnyRouter, createMockRouter, type AnyEnvelope } from "@any-use/core";
import { startRelayServer, type RunningRelayServer } from "@any-use/relay";
import { registerDefaultDrivers, runCli, type CliIO } from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

interface CliContext {
  io: CliIO;
  dir: string;
  stdout: () => string;
  stderr: () => string;
  run: (argv: string[]) => Promise<number>;
}

function createCliContext(options: { homeDir?: string; env?: NodeJS.ProcessEnv } = {}): CliContext {
  const dir = mkdtempSync(join(os.tmpdir(), "omni-cli-multihost-"));
  const homeDir = options.homeDir ?? dir;
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = {
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
    cwd: dir,
    env: {
      ...process.env,
      ...(options.env ?? {}),
      ANY_USE_SESSIONS_FILE: join(dir, "sessions.json"),
      ANY_USE_MOCK_STATE_FILE: join(dir, "mock-state.json"),
      ANY_USE_SNAPSHOT_CACHE_FILE: join(dir, "snapshot-cache.json")
    },
    homeDir
  };
  delete io.env.ANY_USE_RELAYS;
  delete io.env.ANY_USE_CDP_URL;
  delete io.env.ANY_USE_BROWSER_ENGINE;
  delete io.env.OMNI_USE_RELAYS;
  delete io.env.OMNI_USE_CDP_URL;
  delete io.env.OMNI_USE_BROWSER_ENGINE;
  if (options.env && "ANY_USE_RELAYS" in options.env) {
    const relayEnv = options.env.ANY_USE_RELAYS;
    if (relayEnv !== undefined) io.env.ANY_USE_RELAYS = relayEnv;
  }
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return {
    io,
    dir,
    stdout: () => out.join(""),
    stderr: () => err.join(""),
    run: (argv) => {
      out.length = 0;
      err.length = 0;
      return runCli(argv, io);
    }
  };
}

function writeRelaysFile(homeDir: string, relays: Record<string, unknown>): void {
  const dir = join(homeDir, ".config", "any-use");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "relays.json"), `${JSON.stringify(relays, null, 2)}\n`, "utf8");
}

async function startMockRelay(token: string): Promise<RunningRelayServer> {
  const running = await startRelayServer(createMockRouter({ asyncDelayMs: 0 }), {
    host: "127.0.0.1",
    port: 0,
    token,
    env: {}
  });
  cleanups.push(() => running.close());
  return running;
}

function parseJson<T = Record<string, unknown>>(text: string): AnyEnvelope<T> {
  return JSON.parse(text) as AnyEnvelope<T>;
}

describe("CLI router lifecycle", () => {
  it("calls router.close() after successful and failing target commands", async () => {
    for (const [argv, expectedCode] of [
      [["targets", "--mock", "--json"], 0],
      [["targets", "--mock", "--surface", "android", "--json"], 1]
    ] as const) {
      const ctx = createCliContext();
      let closeCalls = 0;
      ctx.io.onRouter = (router) => {
        const original = router.close.bind(router);
        router.close = async () => {
          closeCalls += 1;
          await original();
        };
      };
      expect(await ctx.run([...argv])).toBe(expectedCode);
      expect(closeCalls).toBe(1);
    }
  });
});

describe("relays.json auto-load and multi-host targets", () => {
  it("auto-loads ~/.config/any-use/relays.json and forwards --host to that relay", async () => {
    const relay = await startMockRelay("s3cret");
    const ctx = createCliContext();
    writeRelaysFile(ctx.io.homeDir, {
      cortana: { url: relay.url, token: "s3cret" }
    });

    expect(await ctx.run(["targets", "--host", "cortana", "--mock", "--json"])).toBe(0);
    const envelope = parseJson<{ targets: Array<{ target: string; surface: string }> }>(ctx.stdout());
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    const targets = envelope.data?.targets.map((info) => info.target) ?? [];
    expect(targets).toContain("remote:cortana/browser:chrome:1");
    expect(targets).toContain("remote:cortana/desktop:window/101");
    expect(targets.every((target) => target.startsWith("remote:cortana/"))).toBe(true);
  });

  it("prefixes remote:<host>/ on remote tab-open data.target", async () => {
    const relay = await startMockRelay("s3cret");
    const ctx = createCliContext();
    writeRelaysFile(ctx.io.homeDir, {
      cortana: { url: relay.url, token: "s3cret" }
    });

    expect(
      await ctx.run([
        "act",
        "remote:cortana/browser:chrome:1",
        "tab-open",
        "--url",
        "https://example.com/remote-tab",
        "--json"
      ])
    ).toBe(0);
    const envelope = parseJson<{
      kind: string;
      data?: { tabId?: string; target?: string; url?: string };
    }>(ctx.stdout());
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.data?.data).toMatchObject({
      tabId: "3",
      target: "remote:cortana/browser:chrome:3",
      url: "https://example.com/remote-tab"
    });
  });

  it("prefers ANY_USE_RELAYS over the relays.json file", async () => {
    const relay = await startMockRelay("s3cret");
    const ctx = createCliContext({
      env: { ANY_USE_RELAYS: JSON.stringify({ envhost: { url: relay.url, token: "s3cret" } }) }
    });
    writeRelaysFile(ctx.io.homeDir, {
      cortana: { url: relay.url, token: "s3cret" }
    });

    expect(await ctx.run(["targets", "--host", "cortana", "--mock", "--json"])).toBe(1);
    const failed = parseJson(ctx.stdout());
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.code).toBe("invalid_argument");

    expect(await ctx.run(["targets", "--host", "envhost", "--mock", "--json"])).toBe(0);
    const ok = parseJson<{ targets: Array<{ target: string }> }>(ctx.stdout());
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.data?.targets.map((info) => info.target)).toContain("remote:envhost/browser:chrome:1");
    }
  });

  it("aggregates local + remote targets for --host all and tolerates an offline relay", async () => {
    const relay = await startMockRelay("s3cret");
    const ctx = createCliContext();
    writeRelaysFile(ctx.io.homeDir, {
      cortana: { url: relay.url, token: "s3cret" },
      offline: { url: "http://127.0.0.1:1", token: "nope" }
    });

    expect(await ctx.run(["targets", "--host", "all", "--mock", "--json"])).toBe(0);
    const envelope = parseJson<{
      targets: Array<{ target: string }>;
      unavailable?: Record<string, { code: string; message: string }>;
    }>(ctx.stdout());
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    const targets = envelope.data?.targets.map((info) => info.target) ?? [];
    expect(targets).toContain("browser:chrome:1");
    expect(targets).toContain("remote:cortana/browser:chrome:1");
    expect(targets.some((target) => target.startsWith("remote:offline/"))).toBe(false);
    expect(envelope.data?.unavailable?.["remote:offline"]).toMatchObject({
      code: "target_offline"
    });
  });

  it("wires auto-loaded relays into the router used by MCP (registerDefaultDrivers)", async () => {
    const relay = await startMockRelay("s3cret");
    const ctx = createCliContext();
    writeRelaysFile(ctx.io.homeDir, {
      cortana: { url: relay.url, token: "s3cret" }
    });
    const router = new AnyRouter();
    registerDefaultDrivers(router, { env: {}, homeDir: ctx.io.homeDir });
    try {
      const envelope = await router.targets({ host: "cortana", includeCapabilities: true });
      expect(envelope.ok).toBe(true);
      if (!envelope.ok) return;
      expect(envelope.data?.targets.map((info) => info.target)).toContain("remote:cortana/browser:chrome:1");
    } finally {
      await router.close();
    }
  });
});
