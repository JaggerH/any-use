import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BrowserDriver } from "@any-use/driver-browser";
import type { RunningRelayServer } from "@any-use/relay";
import {
  createDefaultDrivers,
  resolveBrowserDriverOptions,
  runCli,
  type CliIO
} from "../src/index.js";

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

  it("threads uploadDirs from assembly options and ANY_USE_UPLOAD_DIRS into BrowserDriver", () => {
    const root = mkdtempSync(join(os.tmpdir(), "any-use-assembly-upload-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dirA = join(root, "dir-a");
    const dirB = join(root, "dir-b");

    // Default (no option, no env): no uploadDirs / no --filesystem-root.
    const defaultOpts = resolveBrowserDriverOptions({ env: {} });
    expect(defaultOpts.uploadDirs).toBeUndefined();
    const defaultDrivers = createDefaultDrivers({ env: {} });
    const defaultBrowser = defaultDrivers.browser as BrowserDriver;
    expect(defaultBrowser.configuredUploadDirs()).toEqual([]);
    expect(defaultBrowser.mcpSpawnArgs()).not.toContain("--filesystem-root");

    // Explicit assembly option uploadDirs threads cleanly into BrowserDriver.
    const explicitDrivers = createDefaultDrivers({ env: {} }, { uploadDirs: [dirA, dirB] });
    const explicitBrowser = explicitDrivers.browser as BrowserDriver;
    expect(explicitBrowser.configuredUploadDirs()).toEqual([resolve(dirA), resolve(dirB)]);
    expect(explicitBrowser.mcpSpawnArgs()).toContain("--filesystem-root");
    expect(explicitBrowser.mcpSpawnArgs()).toContain(resolve(dirA));
    expect(explicitBrowser.mcpSpawnArgs()).toContain(resolve(dirB));

    // ANY_USE_UPLOAD_DIRS env var threads cleanly when option is omitted.
    const envDrivers = createDefaultDrivers({
      env: { ANY_USE_UPLOAD_DIRS: [dirA, dirB].join(delimiter) }
    });
    const envBrowser = envDrivers.browser as BrowserDriver;
    expect(envBrowser.configuredUploadDirs()).toEqual([resolve(dirA), resolve(dirB)]);

    // Explicit uploadDirs: [] overrides env to preserve fail-closed behavior.
    const emptyOverrideDrivers = createDefaultDrivers(
      { env: { ANY_USE_UPLOAD_DIRS: dirA } },
      { uploadDirs: [] }
    );
    const emptyOverrideBrowser = emptyOverrideDrivers.browser as BrowserDriver;
    expect(emptyOverrideBrowser.configuredUploadDirs()).toEqual([]);
    expect(emptyOverrideBrowser.mcpSpawnArgs()).not.toContain("--filesystem-root");
  });

  it("forwards remote-only upload paths when local ANY_USE_UPLOAD_DIRS is empty, denies unauthorized local files locally, and stages authorized local files cross-host", async () => {
    const root = mkdtempSync(join(os.tmpdir(), "any-use-cli-remote-upload-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const relayAllowed = join(root, "relay-allowed");
    const clientAllowed = join(root, "client-allowed");
    mkdirSync(relayAllowed);
    mkdirSync(clientAllowed);
    // Remote-only paths do NOT exist on the local client filesystem (like Windows paths on Cortana).
    const remoteOnlyInside = join(relayAllowed, "remote-only-cover.png");
    const remoteOnlyOutside = join(root, "remote-only-secret.png");
    // Local files exist on the client filesystem in a different directory than the relay's upload-dir.
    const localClientFile = join(clientAllowed, "poc-evidence.jpg");
    const localOutsideFile = join(root, "local-secret.jpg");
    writeFileSync(localClientFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    writeFileSync(localOutsideFile, "top-secret");

    let relayServer: RunningRelayServer | undefined;
    cleanups.push(async () => {
      await relayServer?.close();
    });
    const relayCtx = createContext();
    relayCtx.io.onRelayServer = (running) => {
      relayServer = running;
    };
    expect(
      await relayCtx.run([
        "relay",
        "serve",
        "--mock",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--allow-insecure-localhost",
        "--upload-dir",
        relayAllowed
      ])
    ).toBe(0);
    expect(relayServer).toBeDefined();

    // 1. Remote-only path passes through when local ANY_USE_UPLOAD_DIRS="" and is enforced by remote relay.
    const clientCtx = createContext({ ANY_USE_UPLOAD_DIRS: "" });
    expect(
      await clientCtx.run([
        "act",
        "remote:cortana/browser:chrome:1",
        "upload",
        "--selector",
        "#file",
        "--file",
        remoteOnlyInside,
        "--relay",
        `cortana=${relayServer!.url}`,
        "--json"
      ])
    ).toBe(0);
    expect(JSON.parse(clientCtx.stdout())).toMatchObject({ ok: true });

    // Remote-only path outside relay's allowed dir is denied by the remote relay.
    expect(
      await clientCtx.run([
        "act",
        "remote:cortana/browser:chrome:1",
        "upload",
        "--selector",
        "#file",
        "--file",
        remoteOnlyOutside,
        "--relay",
        `cortana=${relayServer!.url}`,
        "--json"
      ])
    ).toBe(1);
    expect(JSON.parse(clientCtx.stdout())).toMatchObject({
      ok: false,
      error: { code: "permission_denied" }
    });

    // 2. Existing local file WITHOUT client --upload-dir is rejected locally with permission_denied.
    expect(
      await clientCtx.run([
        "act",
        "remote:cortana/browser:chrome:1",
        "upload",
        "--selector",
        "#file",
        "--file",
        localClientFile,
        "--relay",
        `cortana=${relayServer!.url}`,
        "--json"
      ])
    ).toBe(1);
    expect(JSON.parse(clientCtx.stdout())).toMatchObject({
      ok: false,
      error: { code: "permission_denied" }
    });

    // 3. Existing local file OUTSIDE client --upload-dir is rejected locally with permission_denied.
    expect(
      await clientCtx.run([
        "act",
        "remote:cortana/browser:chrome:1",
        "upload",
        "--selector",
        "#file",
        "--file",
        localOutsideFile,
        "--upload-dir",
        clientAllowed,
        "--relay",
        `cortana=${relayServer!.url}`,
        "--json"
      ])
    ).toBe(1);
    expect(JSON.parse(clientCtx.stdout())).toMatchObject({
      ok: false,
      error: { code: "permission_denied" }
    });

    // 4. Existing local file INSIDE client --upload-dir is staged to relay's .any-use-staging and succeeds!
    expect(
      await clientCtx.run([
        "act",
        "remote:cortana/browser:chrome:1",
        "upload",
        "--selector",
        "#file",
        "--file",
        localClientFile,
        "--upload-dir",
        clientAllowed,
        "--relay",
        `cortana=${relayServer!.url}`,
        "--json"
      ])
    ).toBe(0);
    const stagedAct = JSON.parse(clientCtx.stdout()) as { ok: boolean; data?: { data?: { paths?: string[] } } };
    expect(stagedAct.ok).toBe(true);
    expect(stagedAct.data?.data?.paths?.[0]).toContain(".any-use-staging");
    expect(stagedAct.data?.data?.paths?.[0]).toContain("poc-evidence.jpg");

    // 5. Batch upload with local file stages cleanly via /v1/batch too!
    const batchSteps = JSON.stringify([
      {
        op: "act",
        request: {
          kind: "upload",
          selector: "#file",
          paths: [localClientFile]
        }
      }
    ]);
    expect(
      await clientCtx.run([
        "batch",
        "remote:cortana/browser:chrome:1",
        "--steps",
        batchSteps,
        "--upload-dir",
        clientAllowed,
        "--relay",
        `cortana=${relayServer!.url}`,
        "--json"
      ])
    ).toBe(0);
    expect(JSON.parse(clientCtx.stdout())).toMatchObject({ ok: true, data: { completed: 1 } });
  });
});
