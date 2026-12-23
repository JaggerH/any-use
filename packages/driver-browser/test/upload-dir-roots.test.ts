import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  BrowserDriver,
  ChromeDevtoolsMcpUpstream,
  buildChromeDevtoolsMcpArgs,
  buildMcpRoots,
  createChromeDevtoolsMcpCaller,
  normalizeUploadDirs,
  type ExecCommandFn
} from "../src/index.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const NOOP_EXEC: ExecCommandFn = async () => ({ stdout: "", stderr: "", exitCode: 0 });

/**
 * Minimal stdio MCP server that records its spawned argv, the client's
 * initialize capabilities, and the client's `roots/list` response, then
 * returns them via a `probe` tool call.
 */
const ROOTS_PROBE_MCP_SCRIPT = `
let buffer = "";
let clientCapabilities = null;
let rootsResult = null;
let rootsError = null;
let rootsPendingResolve = null;
const rootsReady = new Promise((resolve) => { rootsPendingResolve = resolve; });

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }

    if (msg.method === "initialize") {
      clientCapabilities = msg.params && msg.params.capabilities ? msg.params.capabilities : {};
      const version = msg.params && msg.params.protocolVersion ? msg.params.protocolVersion : "2024-11-05";
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo: { name: "roots-probe", version: "0.0.0" }
        }
      });
    } else if (msg.method === "notifications/initialized") {
      if (clientCapabilities && clientCapabilities.roots) {
        send({ jsonrpc: "2.0", id: "roots-req-1", method: "roots/list", params: {} });
      } else {
        rootsPendingResolve();
      }
    } else if (msg.id === "roots-req-1") {
      if (msg.error) rootsError = msg.error;
      else rootsResult = msg.result;
      rootsPendingResolve();
    } else if (msg.method === "tools/call") {
      Promise.race([rootsReady, new Promise((r) => setTimeout(r, 2000))]).then(() => {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  argv: process.argv.slice(2),
                  clientCapabilities,
                  rootsResult,
                  rootsError
                })
              }
            ]
          }
        });
      });
    } else if (msg.id !== undefined && msg.id !== null) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "not found" }
      });
    }
  }
});
`;

interface ProbePayload {
  argv: string[];
  clientCapabilities: Record<string, unknown>;
  rootsResult: { roots?: Array<{ uri: string; name?: string }> } | null;
  rootsError: unknown;
}

async function runRootsProbe(uploadDirs?: readonly string[]): Promise<ProbePayload> {
  const tmpDir = mkdtempSync(join(os.tmpdir(), "any-use-roots-probe-"));
  cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
  const scriptPath = join(tmpDir, "probe-mcp.mjs");
  writeFileSync(scriptPath, ROOTS_PROBE_MCP_SCRIPT, "utf8");

  const caller = await createChromeDevtoolsMcpCaller({
    command: process.execPath,
    prefixArgs: [scriptPath],
    args: ["--autoConnect"],
    ...(uploadDirs !== undefined ? { uploadDirs } : {})
  });
  try {
    const result = await caller("probe", {});
    const text = result.content?.[0]?.text ?? "{}";
    return JSON.parse(text) as ProbePayload;
  } finally {
    await caller.close();
  }
}

describe("chrome-devtools-mcp --filesystem-root & MCP roots/list forwarding", () => {
  it("normalizes, resolves, and deduplicates uploadDirs while skipping empty entries", () => {
    const root = mkdtempSync(join(os.tmpdir(), "any-use-norm-dirs-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dirA = join(root, "alpha");
    const dirB = join(root, "beta");

    expect(normalizeUploadDirs(undefined)).toEqual([]);
    expect(normalizeUploadDirs([])).toEqual([]);
    expect(normalizeUploadDirs(["", "   "])).toEqual([]);
    expect(normalizeUploadDirs([dirA, `  ${dirA}  `, "", join(dirA, "..", "alpha"), dirB])).toEqual([
      resolve(dirA),
      resolve(dirB)
    ]);
  });

  it("adds zero --filesystem-root args when uploadDirs is empty and repeatable args for 1+ dirs", () => {
    const root = mkdtempSync(join(os.tmpdir(), "any-use-fs-args-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dirA = join(root, "uploads-a");
    const dirB = join(root, "uploads-b");

    expect(buildChromeDevtoolsMcpArgs(["--autoConnect"], [])).toEqual(["--autoConnect"]);
    expect(buildChromeDevtoolsMcpArgs(["--autoConnect"], undefined)).toEqual(["--autoConnect"]);

    expect(buildChromeDevtoolsMcpArgs(["--autoConnect"], [dirA])).toEqual([
      "--autoConnect",
      "--filesystem-root",
      resolve(dirA)
    ]);

    expect(buildChromeDevtoolsMcpArgs(["--autoConnect"], [dirA, dirB])).toEqual([
      "--autoConnect",
      "--filesystem-root",
      resolve(dirA),
      "--filesystem-root",
      resolve(dirB)
    ]);

    // Does not duplicate a root already present in baseArgs.
    expect(
      buildChromeDevtoolsMcpArgs(["--autoConnect", "--filesystem-root", resolve(dirA)], [dirA, dirB])
    ).toEqual([
      "--autoConnect",
      "--filesystem-root",
      resolve(dirA),
      "--filesystem-root",
      resolve(dirB)
    ]);
  });

  it("builds valid MCP file:// roots for configured uploadDirs and empty list when none configured", () => {
    const root = mkdtempSync(join(os.tmpdir(), "any-use-mcp-roots-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dirA = join(root, "cover assets");
    const dirB = join(root, "builds");

    expect(buildMcpRoots([])).toEqual([]);
    expect(buildMcpRoots(undefined)).toEqual([]);
    expect(buildMcpRoots([dirA, dirB])).toEqual([
      { uri: pathToFileURL(resolve(dirA)).href, name: basename(resolve(dirA)) },
      { uri: pathToFileURL(resolve(dirB)).href, name: basename(resolve(dirB)) }
    ]);
  });

  it("ChromeDevtoolsMcpUpstream passes --filesystem-root for 1 and multiple uploadDirs and none when empty", () => {
    const root = mkdtempSync(join(os.tmpdir(), "any-use-upstream-roots-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dirA = join(root, "dir-a");
    const dirB = join(root, "dir-b");

    const emptyUpstream = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: process.execPath,
      prefixArgs: ["chrome-devtools-mcp.js"],
      args: ["--autoConnect"],
      uploadDirs: [],
      exec: NOOP_EXEC,
      timeoutMs: 5000
    });
    expect(emptyUpstream.configuredUploadDirs()).toEqual([]);
    expect(emptyUpstream.resolvedSpawnArgs()).toEqual(["chrome-devtools-mcp.js", "--autoConnect"]);
    expect(emptyUpstream.resolvedSpawnArgs()).not.toContain("--filesystem-root");

    const singleUpstream = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: process.execPath,
      prefixArgs: ["chrome-devtools-mcp.js"],
      args: ["--autoConnect"],
      uploadDirs: [dirA],
      exec: NOOP_EXEC,
      timeoutMs: 5000
    });
    expect(singleUpstream.configuredUploadDirs()).toEqual([resolve(dirA)]);
    expect(singleUpstream.resolvedSpawnArgs()).toEqual([
      "chrome-devtools-mcp.js",
      "--autoConnect",
      "--filesystem-root",
      resolve(dirA)
    ]);

    const multiUpstream = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: process.execPath,
      prefixArgs: ["chrome-devtools-mcp.js"],
      args: ["--autoConnect"],
      uploadDirs: [dirA, dirB],
      exec: NOOP_EXEC,
      timeoutMs: 5000
    });
    expect(multiUpstream.configuredUploadDirs()).toEqual([resolve(dirA), resolve(dirB)]);
    expect(multiUpstream.resolvedSpawnArgs()).toEqual([
      "chrome-devtools-mcp.js",
      "--autoConnect",
      "--filesystem-root",
      resolve(dirA),
      "--filesystem-root",
      resolve(dirB)
    ]);
  });

  it("negotiates MCP roots capability and responds to roots/list with empty roots and zero --filesystem-root args when unconfigured", async () => {
    const probe = await runRootsProbe([]);
    expect(probe.argv).toEqual(["--autoConnect"]);
    expect(probe.argv).not.toContain("--filesystem-root");
    expect(probe.clientCapabilities).toMatchObject({ roots: { listChanged: false } });
    expect(probe.rootsError).toBeNull();
    expect(probe.rootsResult).toEqual({ roots: [] });
  });

  it("spawns with repeatable --filesystem-root args and answers MCP roots/list with valid file:// URIs", async () => {
    const root = mkdtempSync(join(os.tmpdir(), "any-use-stdio-roots-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dirA = join(root, "itchio-upload");
    const dirB = join(root, "extra assets");
    mkdirSync(dirA);
    mkdirSync(dirB);

    const probe = await runRootsProbe([dirA, dirB]);
    expect(probe.argv).toEqual([
      "--autoConnect",
      "--filesystem-root",
      resolve(dirA),
      "--filesystem-root",
      resolve(dirB)
    ]);
    expect(probe.clientCapabilities).toMatchObject({ roots: { listChanged: false } });
    expect(probe.rootsError).toBeNull();
    expect(probe.rootsResult).toEqual({
      roots: [
        { uri: pathToFileURL(resolve(dirA)).href, name: "itchio-upload" },
        { uri: pathToFileURL(resolve(dirB)).href, name: "extra assets" }
      ]
    });
  });

  it("BrowserDriver forwards explicit uploadDirs and ANY_USE_UPLOAD_DIRS env into chrome-devtools-mcp spawn args", () => {
    const root = mkdtempSync(join(os.tmpdir(), "any-use-driver-roots-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dirA = join(root, "dir-a");
    const dirB = join(root, "dir-b");

    const defaultDriver = new BrowserDriver({ exec: NOOP_EXEC, env: {} });
    expect(defaultDriver.configuredUploadDirs()).toEqual([]);
    expect(defaultDriver.mcpSpawnArgs()).not.toContain("--filesystem-root");

    const explicitDriver = new BrowserDriver({
      exec: NOOP_EXEC,
      env: {},
      uploadDirs: [dirA, dirB]
    });
    expect(explicitDriver.configuredUploadDirs()).toEqual([resolve(dirA), resolve(dirB)]);
    expect(explicitDriver.mcpSpawnArgs()).toContain("--filesystem-root");
    expect(explicitDriver.mcpSpawnArgs()).toContain(resolve(dirA));
    expect(explicitDriver.mcpSpawnArgs()).toContain(resolve(dirB));

    const envDriver = new BrowserDriver({
      exec: NOOP_EXEC,
      env: { ANY_USE_UPLOAD_DIRS: [dirA, dirB].join(delimiter) }
    });
    expect(envDriver.configuredUploadDirs()).toEqual([resolve(dirA), resolve(dirB)]);

    // Explicit empty array overrides env so default-safe callers cannot widen access.
    const overrideEmpty = new BrowserDriver({
      exec: NOOP_EXEC,
      env: { ANY_USE_UPLOAD_DIRS: dirA },
      uploadDirs: []
    });
    expect(overrideEmpty.configuredUploadDirs()).toEqual([]);
    expect(overrideEmpty.mcpSpawnArgs()).not.toContain("--filesystem-root");
  });
});
