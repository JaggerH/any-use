import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RelayBrowserRequestAuditEvent } from "@any-use/core";
import type { RunningRelayServer } from "@any-use/relay";
import { runCli, type CliIO } from "../src/index.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function createContext(extraEnv: NodeJS.ProcessEnv = {}): {
  dir: string;
  io: CliIO;
  stdout: () => string;
  stderr: () => string;
  run: (argv: string[]) => Promise<number>;
} {
  const dir = mkdtempSync(join(os.tmpdir(), "any-use-cli-audit-"));
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    cwd: dir,
    env: {
      ...process.env,
      ...extraEnv,
      ANY_USE_SESSIONS_FILE: join(dir, "sessions.json"),
      ANY_USE_MOCK_STATE_FILE: join(dir, "mock-state.json"),
      ANY_USE_SNAPSHOT_CACHE_FILE: join(dir, "snapshot-cache.json")
    },
    homeDir: dir
  };
  for (const key of [
    "ANY_USE_RELAYS",
    "OMNI_USE_RELAYS",
    "ANY_USE_ALLOW_EVAL",
    "OMNI_USE_ALLOW_EVAL",
    "ANY_USE_EVAL_TOKEN",
    "OMNI_USE_EVAL_TOKEN",
    "ANY_USE_CALLER",
    "OMNI_USE_CALLER",
    "ANY_USE_AUDIT_LOG",
    "OMNI_USE_AUDIT_LOG"
  ]) {
    if (!(key in extraEnv)) delete io.env[key];
  }
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    io,
    stdout: () => out.join(""),
    stderr: () => err.join(""),
    run: (argv) => {
      out.length = 0;
      err.length = 0;
      return runCli(argv, io);
    }
  };
}

describe("CLI relay serve --eval-token, --audit-log, and X-Any-Use-Caller", () => {
  it("supports --eval-token and --audit-log on relay serve and records X-Any-Use-Caller from CLI requests", async () => {
    const relayCtx = createContext();
    const auditLogPath = join(relayCtx.dir, "relay-browser.jsonl");
    let server: RunningRelayServer | undefined;
    relayCtx.io.onRelayServer = (running) => {
      server = running;
    };
    cleanups.push(async () => {
      await server?.close();
    });

    const normalToken = "cli-normal-token-111";
    const evalToken = "cli-eval-token-222";
    expect(
      await relayCtx.run([
        "relay",
        "serve",
        "--mock",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--token",
        normalToken,
        "--eval-token",
        evalToken,
        "--audit-log",
        auditLogPath
      ])
    ).toBe(0);
    expect(server).toBeDefined();

    // CLI client using normal token: snapshot works, eval is denied.
    const normalCli = createContext({ ANY_USE_CALLER: "qa-agent@javis" });
    expect(
      await normalCli.run([
        "snapshot",
        "remote:cortana/browser:chrome:1",
        "--relay",
        `cortana=${server!.url},token=${normalToken}`,
        "--json"
      ])
    ).toBe(0);
    expect(JSON.parse(normalCli.stdout())).toMatchObject({ ok: true });

    expect(
      await normalCli.run([
        "act",
        "remote:cortana/browser:chrome:1",
        "eval",
        "--expression",
        "document.title",
        "--relay",
        `cortana=${server!.url},token=${normalToken}`,
        "--json"
      ])
    ).toBe(1);
    expect(JSON.parse(normalCli.stdout())).toMatchObject({
      ok: false,
      error: { code: "permission_denied" }
    });

    // CLI client on loopback using evalToken: eval succeeds on both act and batch!
    const evalCli = createContext({ ANY_USE_CALLER: "loopback-eval-job@cortana" });
    expect(
      await evalCli.run([
        "act",
        "remote:cortana/browser:chrome:1",
        "eval",
        "--expression",
        "document.title",
        "--relay",
        `cortana=${server!.url},token=${evalToken}`,
        "--json"
      ])
    ).toBe(0);
    expect(JSON.parse(evalCli.stdout())).toMatchObject({
      ok: true,
      data: { data: { tool: "eval", value: "Mock Shop — Checkout" } }
    });

    expect(
      await evalCli.run([
        "batch",
        "remote:cortana/browser:chrome:1",
        "--steps",
        '[{"op":"act","request":{"kind":"eval","expression":"document.title"}}]',
        "--relay",
        `cortana=${server!.url},token=${evalToken}`,
        "--json"
      ])
    ).toBe(0);
    expect(JSON.parse(evalCli.stdout())).toMatchObject({ ok: true });

    const lines = readFileSync(auditLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as RelayBrowserRequestAuditEvent);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatchObject({
      event: "relay_browser_request",
      caller: "qa-agent@javis",
      op: "snapshot",
      target: "browser:chrome:1",
      ok: true
    });
    expect(lines[1]).toMatchObject({
      event: "relay_browser_request",
      caller: "qa-agent@javis",
      op: "act",
      target: "browser:chrome:1",
      ok: false,
      errorCode: "permission_denied"
    });
    expect(lines[2]).toMatchObject({
      event: "relay_browser_request",
      caller: "loopback-eval-job@cortana",
      op: "act",
      target: "browser:chrome:1",
      ok: true
    });
    expect(lines[3]).toMatchObject({
      event: "relay_browser_request",
      caller: "loopback-eval-job@cortana",
      op: "batch",
      target: "browser:chrome:1",
      ok: true
    });

    // Neither token may appear in JSONL or stderr.
    const rawLog = readFileSync(auditLogPath, "utf8");
    expect(rawLog).not.toContain(normalToken);
    expect(rawLog).not.toContain(evalToken);
    expect(relayCtx.stderr()).not.toContain(normalToken);
    expect(relayCtx.stderr()).not.toContain(evalToken);
    expect(relayCtx.stderr()).toContain("[any-use-audit] relay_browser_request");
  });

  it("honors ANY_USE_EVAL_TOKEN environment variable on relay serve", async () => {
    const evalToken = "env-eval-token-333";
    const relayCtx = createContext({
      ANY_USE_EVAL_TOKEN: evalToken,
      ANY_USE_AUDIT_LOG: "off"
    });
    let server: RunningRelayServer | undefined;
    relayCtx.io.onRelayServer = (running) => {
      server = running;
    };
    cleanups.push(async () => {
      await server?.close();
    });

    expect(
      await relayCtx.run([
        "relay",
        "serve",
        "--mock",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--token",
        "env-normal-token-444"
      ])
    ).toBe(0);
    expect(server).toBeDefined();

    const resp = await fetch(`${server!.url}/v1/act`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${evalToken}`
      },
      body: JSON.stringify({
        target: "browser:chrome:1",
        kind: "eval",
        expression: "document.title"
      })
    });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ ok: true });
  });
});
