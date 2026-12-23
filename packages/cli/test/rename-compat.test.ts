import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnyError,
  AnyRouter,
  OmniError,
  OmniRouter,
  createMockRouter,
  readEnvWithFallback
} from "@any-use/core";
import {
  ANY_MCP_TOOL_NAMES,
  MCP_SERVER_NAME,
  OMNI_MCP_TOOL_NAMES,
  createAnyMcpServer,
  createOmniMcpServer
} from "@any-use/mcp";
import { RemoteRelayClient, startRelayServer, type RunningRelayServer } from "@any-use/relay";
import { resolveAgentBrowserBin, resolveChromeDevtoolsMcpBin } from "@any-use/driver-browser";
import { resolveAgentDesktopBin } from "@any-use/driver-desktop";
import { resolveMobileMcpBin } from "@any-use/driver-android";
import {
  legacyRelaysConfigFilePath,
  loadRelayConfigFile,
  relaysConfigFilePath,
  resolveBrowserDriverOptions,
  resolveRelayConfig
} from "../src/assembly.js";
import { runCli, type CliIO } from "../src/cli.js";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("any-use rename & transitional compatibility fallbacks", () => {
  it("loads ~/.config/any-use/relays.json first and falls back to ~/.config/omni-use/relays.json when absent", () => {
    const home = makeTempDir("any-use-relays-compat-");
    const legacyPath = legacyRelaysConfigFilePath(home);
    const primaryPath = relaysConfigFilePath(home);
    expect(primaryPath).toBe(join(home, ".config", "any-use", "relays.json"));
    expect(legacyPath).toBe(join(home, ".config", "omni-use", "relays.json"));

    // Only legacy omni-use file exists -> automatic fallback works.
    mkdirSync(join(home, ".config", "omni-use"), { recursive: true });
    writeFileSync(
      legacyPath,
      JSON.stringify({ cortana: { url: "http://legacy-cortana:8766", token: "legacy-tok" } }),
      "utf8"
    );
    expect(loadRelayConfigFile(home)).toEqual({
      cortana: { url: "http://legacy-cortana:8766", token: "legacy-tok" }
    });

    // Once ~/.config/any-use/relays.json exists, it takes precedence over legacy.
    mkdirSync(join(home, ".config", "any-use"), { recursive: true });
    writeFileSync(
      primaryPath,
      JSON.stringify({ cortana: { url: "http://primary-cortana:8766", token: "primary-tok" } }),
      "utf8"
    );
    expect(loadRelayConfigFile(home)).toEqual({
      cortana: { url: "http://primary-cortana:8766", token: "primary-tok" }
    });
  });

  it("prefers ANY_USE_* env vars and falls back cleanly to OMNI_USE_* env vars", () => {
    // Core helper
    expect(
      readEnvWithFallback("ANY_USE_FOO", "OMNI_USE_FOO", { ANY_USE_FOO: "new", OMNI_USE_FOO: "old" })
    ).toBe("new");
    expect(
      readEnvWithFallback("ANY_USE_FOO", "OMNI_USE_FOO", { OMNI_USE_FOO: "old" })
    ).toBe("old");
    expect(
      readEnvWithFallback("ANY_USE_FOO", "OMNI_USE_FOO", { ANY_USE_FOO: "", OMNI_USE_FOO: "old" })
    ).toBe("old");

    // Relays env
    const legacyRelays = resolveRelayConfig({
      OMNI_USE_RELAYS: JSON.stringify({ win: { url: "http://win-old:8766" } })
    });
    expect(legacyRelays).toEqual({ win: { url: "http://win-old:8766" } });

    const preferredRelays = resolveRelayConfig({
      ANY_USE_RELAYS: JSON.stringify({ win: { url: "http://win-new:8766" } }),
      OMNI_USE_RELAYS: JSON.stringify({ win: { url: "http://win-old:8766" } })
    });
    expect(preferredRelays).toEqual({ win: { url: "http://win-new:8766" } });

    // Browser engine & CDP URL
    expect(
      resolveBrowserDriverOptions({
        env: {
          OMNI_USE_BROWSER_ENGINE: "agent-browser",
          OMNI_USE_CDP_URL: "http://127.0.0.1:9222"
        }
      })
    ).toEqual({
      upstream: "agent-browser",
      cdpUrl: "http://127.0.0.1:9222"
    });

    expect(
      resolveBrowserDriverOptions({
        env: {
          ANY_USE_BROWSER_ENGINE: "chrome-devtools-mcp",
          OMNI_USE_BROWSER_ENGINE: "agent-browser",
          ANY_USE_CDP_URL: "http://127.0.0.1:9333",
          OMNI_USE_CDP_URL: "http://127.0.0.1:9222"
        }
      })
    ).toEqual({
      upstream: "chrome-devtools-mcp",
      cdpUrl: "http://127.0.0.1:9333"
    });

    // Driver binary override env vars
    expect(
      resolveAgentBrowserBin({ env: { OMNI_USE_AGENT_BROWSER_BIN: "/old/agent-browser" } }).bin
    ).toBe("/old/agent-browser");
    expect(
      resolveAgentBrowserBin({
        env: {
          ANY_USE_AGENT_BROWSER_BIN: "/new/agent-browser",
          OMNI_USE_AGENT_BROWSER_BIN: "/old/agent-browser"
        }
      }).bin
    ).toBe("/new/agent-browser");

    expect(
      resolveChromeDevtoolsMcpBin({ env: { OMNI_USE_CHROME_DEVTOOLS_MCP_BIN: "/old/cdm" } }).command
    ).toBe("/old/cdm");
    expect(
      resolveChromeDevtoolsMcpBin({
        env: {
          ANY_USE_CHROME_DEVTOOLS_MCP_BIN: "/new/cdm",
          OMNI_USE_CHROME_DEVTOOLS_MCP_BIN: "/old/cdm"
        }
      }).command
    ).toBe("/new/cdm");

    expect(
      resolveAgentDesktopBin({ env: { OMNI_USE_AGENT_DESKTOP_BIN: "/old/agent-desktop" } })?.command
    ).toBe("/old/agent-desktop");
    expect(
      resolveAgentDesktopBin({
        env: {
          ANY_USE_AGENT_DESKTOP_BIN: "/new/agent-desktop",
          OMNI_USE_AGENT_DESKTOP_BIN: "/old/agent-desktop"
        }
      })?.command
    ).toBe("/new/agent-desktop");

    expect(
      resolveMobileMcpBin({ env: { OMNI_USE_MOBILE_MCP_BIN: "/old/mobile-mcp" } })?.command
    ).toBe("/old/mobile-mcp");
    expect(
      resolveMobileMcpBin({
        env: {
          ANY_USE_MOBILE_MCP_BIN: "/new/mobile-mcp",
          OMNI_USE_MOBILE_MCP_BIN: "/old/mobile-mcp"
        }
      })?.command
    ).toBe("/new/mobile-mcp");
  });

  it("honors ANY_USE_RELAY_TOKEN with OMNI_USE_RELAY_TOKEN fallback on relay server and client", async () => {
    const router = createMockRouter({ asyncDelayMs: 0 });
    const legacyServer = await startRelayServer(router, {
      host: "127.0.0.1",
      port: 0,
      env: { OMNI_USE_RELAY_TOKEN: "legacy-secret" }
    });
    cleanups.push(() => legacyServer.close());

    const legacyClient = new RemoteRelayClient({
      baseUrl: legacyServer.url,
      env: { OMNI_USE_RELAY_TOKEN: "legacy-secret" }
    });
    cleanups.push(() => legacyClient.close());
    const legacyTargets = await legacyClient.targets("local");
    expect(legacyTargets.ok).toBe(true);

    // When both are set, ANY_USE_RELAY_TOKEN wins over OMNI_USE_RELAY_TOKEN.
    const preferredServer = await startRelayServer(router, {
      host: "127.0.0.1",
      port: 0,
      env: { ANY_USE_RELAY_TOKEN: "new-secret", OMNI_USE_RELAY_TOKEN: "legacy-secret" }
    });
    cleanups.push(() => preferredServer.close());

    const preferredClient = new RemoteRelayClient({
      baseUrl: preferredServer.url,
      env: { ANY_USE_RELAY_TOKEN: "new-secret", OMNI_USE_RELAY_TOKEN: "legacy-secret" }
    });
    cleanups.push(() => preferredClient.close());
    const preferredTargets = await preferredClient.targets("local");
    expect(preferredTargets.ok).toBe(true);

    const wrongClient = new RemoteRelayClient({
      baseUrl: preferredServer.url,
      env: { OMNI_USE_RELAY_TOKEN: "legacy-secret" }
    });
    cleanups.push(() => wrongClient.close());
    const rejected = await wrongClient.targets("local");
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.code).toBe("permission_denied");
  });

  it("honors OMNI_USE_ALLOW_EVAL and OMNI_USE_UPLOAD_DIRS fallback in CLI relay serve and prefers ANY_USE_*", async () => {
    const root = makeTempDir("any-use-sec-compat-");
    const allowedDir = join(root, "allowed");
    mkdirSync(allowedDir, { recursive: true });
    const filePath = join(allowedDir, "doc.txt");
    writeFileSync(filePath, "hello", "utf8");

    let running: RunningRelayServer | undefined;
    const io: Partial<CliIO> = {
      cwd: root,
      homeDir: root,
      stdout: () => {},
      stderr: () => {},
      env: {
        ...process.env,
        ANY_USE_SESSIONS_FILE: join(root, "sessions.json"),
        ANY_USE_MOCK_STATE_FILE: join(root, "mock.json"),
        ANY_USE_SNAPSHOT_CACHE_FILE: join(root, "cache.json"),
        OMNI_USE_ALLOW_EVAL: "1",
        OMNI_USE_UPLOAD_DIRS: allowedDir
      },
      onRelayServer: (server) => {
        running = server;
      }
    };
    delete io.env!.ANY_USE_ALLOW_EVAL;
    delete io.env!.ANY_USE_UPLOAD_DIRS;

    const code = await runCli(
      ["relay", "serve", "--mock", "--host", "127.0.0.1", "--port", "0", "--token", "tok"],
      io
    );
    expect(code).toBe(0);
    expect(running).toBeDefined();
    cleanups.push(() => running!.close());

    const evalRes = await fetch(`${running!.url}/v1/act`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok" },
      body: JSON.stringify({ target: "browser:chrome:1", kind: "eval", expression: "1 + 1" })
    });
    const evalJson = (await evalRes.json()) as { ok: boolean };
    expect(evalJson.ok).toBe(true);

    const uploadRes = await fetch(`${running!.url}/v1/act`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok" },
      body: JSON.stringify({
        target: "browser:chrome:1",
        kind: "upload",
        selector: "input[type=file]",
        paths: [filePath]
      })
    });
    const uploadJson = (await uploadRes.json()) as { ok: boolean };
    expect(uploadJson.ok).toBe(true);
  });

  it("exposes any-use MCP constants and preserves deprecated TS aliases", () => {
    expect(MCP_SERVER_NAME).toBe("any-use");
    expect(ANY_MCP_TOOL_NAMES).toEqual([
      "any_targets",
      "any_snapshot",
      "any_act",
      "any_wait",
      "any_screenshot",
      "any_session"
    ]);
    // Deprecated compatibility exports remain identical references.
    expect(OMNI_MCP_TOOL_NAMES).toBe(ANY_MCP_TOOL_NAMES);
    expect(createOmniMcpServer).toBe(createAnyMcpServer);
    expect(OmniError).toBe(AnyError);
    expect(OmniRouter).toBe(AnyRouter);
  });
});
