import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunningRelayServer } from "@any-use/relay";
import { runCli, type CliIO } from "../src/index.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function createContext(extraEnv: NodeJS.ProcessEnv = {}): {
  io: CliIO;
  stdout: () => string;
  run: (argv: string[]) => Promise<number>;
} {
  const dir = mkdtempSync(join(os.tmpdir(), "omni-cli-security-"));
  const out: string[] = [];
  const io: CliIO = {
    stdout: (text) => out.push(text),
    stderr: (text) => out.push(text),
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
  delete io.env.ANY_USE_RELAYS;
  delete io.env.ANY_USE_CDP_URL;
  delete io.env.ANY_USE_BROWSER_ENGINE;
  delete io.env.OMNI_USE_RELAYS;
  delete io.env.OMNI_USE_CDP_URL;
  delete io.env.OMNI_USE_BROWSER_ENGINE;
  if (!("ANY_USE_ALLOW_EVAL" in extraEnv)) delete io.env.ANY_USE_ALLOW_EVAL;
  if (!("ANY_USE_UPLOAD_DIRS" in extraEnv)) delete io.env.ANY_USE_UPLOAD_DIRS;
  if (!("OMNI_USE_ALLOW_EVAL" in extraEnv)) delete io.env.OMNI_USE_ALLOW_EVAL;
  if (!("OMNI_USE_UPLOAD_DIRS" in extraEnv)) delete io.env.OMNI_USE_UPLOAD_DIRS;
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return {
    io,
    stdout: () => out.join(""),
    run: (argv) => {
      out.length = 0;
      return runCli(argv, io);
    }
  };
}

async function postJson(
  url: string,
  body: Record<string, unknown>
): Promise<{ ok: boolean; data?: { data?: Record<string, unknown> }; error?: { code: string; message: string } }> {
  const response = await fetch(`${url}/v1/act`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  return (await response.json()) as {
    ok: boolean;
    data?: { data?: Record<string, unknown> };
    error?: { code: string; message: string };
  };
}

describe("CLI relay serve --allow-eval / --upload-dir", () => {
  it("denies eval and upload by default and allows them with --allow-eval / --upload-dir", async () => {
    let defaultServer: RunningRelayServer | undefined;
    cleanups.push(async () => {
      await defaultServer?.close();
    });
    const ctx = createContext();
    ctx.io.onRelayServer = (running) => {
      defaultServer = running;
    };
    expect(
      await ctx.run([
        "relay",
        "serve",
        "--mock",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--allow-insecure-localhost"
      ])
    ).toBe(0);
    expect(defaultServer).toBeDefined();
    const deniedEval = await postJson(defaultServer?.url ?? "", {
      target: "browser:chrome:1",
      kind: "eval",
      expression: "document.title"
    });
    expect(deniedEval.ok).toBe(false);
    expect(deniedEval.error).toMatchObject({ code: "permission_denied" });

    const deniedUpload = await postJson(defaultServer?.url ?? "", {
      target: "browser:chrome:1",
      kind: "upload",
      selector: "#file",
      paths: ["/tmp/a.pdf"]
    });
    expect(deniedUpload.ok).toBe(false);
    expect(deniedUpload.error).toMatchObject({
      code: "permission_denied",
      message: "File upload requires an explicit allowed directory."
    });

    const root = mkdtempSync(join(os.tmpdir(), "omni-cli-upload-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const allowed = join(root, "allowed");
    mkdirSync(allowed);
    const insideFile = join(allowed, "ok.pdf");
    const outsideFile = join(root, "outside.pdf");
    writeFileSync(insideFile, "ok");
    writeFileSync(outsideFile, "secret");

    let enabledServer: RunningRelayServer | undefined;
    cleanups.push(async () => {
      await enabledServer?.close();
    });
    const enabled = createContext();
    enabled.io.onRelayServer = (running) => {
      enabledServer = running;
    };
    expect(
      await enabled.run([
        "relay",
        "serve",
        "--mock",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--allow-insecure-localhost",
        "--allow-eval",
        "--upload-dir",
        allowed
      ])
    ).toBe(0);
    expect(enabledServer).toBeDefined();

    const allowedEval = await postJson(enabledServer?.url ?? "", {
      target: "browser:chrome:1",
      kind: "eval",
      expression: "document.title"
    });
    expect(allowedEval.ok).toBe(true);
    expect(allowedEval.data?.data).toMatchObject({ tool: "eval", value: "Mock Shop — Checkout" });

    const allowedUpload = await postJson(enabledServer?.url ?? "", {
      target: "browser:chrome:1",
      kind: "upload",
      selector: "#file",
      paths: [insideFile]
    });
    expect(allowedUpload.ok).toBe(true);

    const outsideUpload = await postJson(enabledServer?.url ?? "", {
      target: "browser:chrome:1",
      kind: "upload",
      selector: "#file",
      paths: [outsideFile]
    });
    expect(outsideUpload.ok).toBe(false);
    expect(outsideUpload.error).toMatchObject({ code: "permission_denied" });
  });

  it("honors ANY_USE_ALLOW_EVAL and ANY_USE_UPLOAD_DIRS environment variables", async () => {
    const root = mkdtempSync(join(os.tmpdir(), "omni-cli-env-upload-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const allowed = join(root, "allowed");
    mkdirSync(allowed);
    const insideFile = join(allowed, "env.pdf");
    writeFileSync(insideFile, "ok");

    let server: RunningRelayServer | undefined;
    cleanups.push(async () => {
      await server?.close();
    });
    const ctx = createContext({
      ANY_USE_ALLOW_EVAL: "1",
      ANY_USE_UPLOAD_DIRS: allowed
    });
    ctx.io.onRelayServer = (running) => {
      server = running;
    };
    expect(
      await ctx.run([
        "relay",
        "serve",
        "--mock",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--allow-insecure-localhost"
      ])
    ).toBe(0);
    expect(server).toBeDefined();
    const evalResult = await postJson(server?.url ?? "", {
      target: "browser:chrome:1",
      kind: "eval",
      expression: "document.title"
    });
    expect(evalResult.ok).toBe(true);
    const uploadResult = await postJson(server?.url ?? "", {
      target: "browser:chrome:1",
      kind: "upload",
      selector: "#file",
      paths: [insideFile]
    });
    expect(uploadResult.ok).toBe(true);
  });

  it("applies --upload-dir policy to CLI act when provided", async () => {
    const root = mkdtempSync(join(os.tmpdir(), "omni-cli-act-upload-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const allowed = join(root, "allowed");
    mkdirSync(allowed);
    const insideFile = join(allowed, "ok.pdf");
    const outsideFile = join(root, "outside.pdf");
    writeFileSync(insideFile, "ok");
    writeFileSync(outsideFile, "secret");

    const ctx = createContext();
    expect(
      await ctx.run([
        "act",
        "browser:chrome:1",
        "upload",
        "--selector",
        "#file",
        "--file",
        insideFile,
        "--upload-dir",
        allowed,
        "--mock",
        "--json"
      ])
    ).toBe(0);

    expect(
      await ctx.run([
        "act",
        "browser:chrome:1",
        "upload",
        "--selector",
        "#file",
        "--file",
        outsideFile,
        "--upload-dir",
        allowed,
        "--mock",
        "--json"
      ])
    ).toBe(1);
    expect(ctx.stdout()).toContain("permission_denied");
  });
});
