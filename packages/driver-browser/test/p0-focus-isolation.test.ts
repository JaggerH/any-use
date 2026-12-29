import { describe, expect, it } from "vitest";
import { parseTarget } from "@any-use/core";
import {
  BrowserDriver,
  buildChromeDevtoolsConnectionArgs,
  ChromeDevtoolsMcpUpstream,
  resolveChromeDevtoolsMcpBin,
  type McpToolCaller,
  type McpToolResult
} from "../src/index.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function textResult(text: string, structuredContent?: unknown): McpToolResult {
  return {
    content: [{ type: "text", text }],
    ...(structuredContent !== undefined ? { structuredContent } : {})
  };
}

function jsonScriptResult(value: unknown): McpToolResult {
  return textResult(`Script ran on page and returned:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``);
}

describe("P0 focus & mouse isolation (chrome-devtools-mcp)", () => {
  it("never passes bringToFront:true on default screenshot and returns background_unavailable on hidden-tab timeout", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown>; timeoutMs?: number }> = [];
    let hangShot = true;

    const caller: McpToolCaller = async (name, args = {}, opts) => {
      calls.push({ name, args, ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
      if (name === "list_pages") {
        return textResult("1: Active (https://a.example) [selected]\n2: Hidden (https://b.example)", {
          pages: [
            { id: 1, title: "Active", url: "https://a.example", selected: true },
            { id: 2, title: "Hidden", url: "https://b.example", selected: false }
          ]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_screenshot") {
        if (hangShot) {
          return new Promise<McpToolResult>(() => {
            /* simulate hidden Chrome tab paused compositor */
          });
        }
        return { content: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }] };
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller, timeoutMs: 80 });
    const target = parseTarget("browser:chrome:2");

    await expect(driver.screenshot(target, {})).rejects.toMatchObject({
      code: "background_unavailable",
      retryable: true,
      sideEffectDelivered: "no",
      hint: expect.stringContaining("--foreground")
    });
    expect(calls.filter((c) => c.name === "select_page").some((c) => c.args.bringToFront === true)).toBe(false);
    expect(calls.filter((c) => c.name === "select_page").at(-1)?.args).toEqual({ pageId: 2 });

    // Explicit foreground: true IS allowed to pass bringToFront: true and succeeds once compositor renders.
    hangShot = false;
    const fgShot = await driver.screenshot(target, { foreground: true });
    expect(fgShot.data).toBe(TINY_PNG_BASE64);
    expect(calls.filter((c) => c.name === "select_page").at(-1)?.args).toEqual({
      pageId: 2,
      bringToFront: true
    });
    await driver.close();
  });

  it("uses a tight 4s probe budget for background screenshot and cleans up SoM overlay on timeout without bringToFront", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown>; timeoutMs?: number }> = [];
    const caller: McpToolCaller = async (name, args = {}, opts) => {
      calls.push({ name, args, ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
      if (name === "list_pages") {
        return textResult("2: Hidden (https://b.example)", {
          pages: [{ id: 2, title: "Hidden", url: "https://b.example", selected: false }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("MAX_VISIT")) {
          return jsonScriptResult({
            ok: true,
            items: [{ refId: "dom-1", role: "clickable", name: "Submit", rect: { x: 10, y: 10, width: 80, height: 30 } }]
          });
        }
        if (fn.includes("data-any-use-som")) return jsonScriptResult({ ok: true, count: 1 });
        return jsonScriptResult({ ok: true, removed: true });
      }
      if (name === "take_screenshot") {
        throw new Error("Request timed out");
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller, timeoutMs: 30_000 });
    const target = parseTarget("browser:chrome:2");

    await expect(driver.screenshot(target, { annotate: true })).rejects.toMatchObject({
      code: "background_unavailable",
      retryable: true,
      sideEffectDelivered: "no"
    });

    // Never passed bringToFront: true anywhere in the sequence.
    expect(calls.some((c) => c.name === "select_page" && c.args.bringToFront === true)).toBe(false);
    // Probe budget capped to 4_000ms for background mode.
    const shotCall = calls.find((c) => c.name === "take_screenshot");
    expect(shotCall?.timeoutMs).toBe(4_000);
    // SoM overlay was injected and reliably cleaned up in finally.
    const evalScripts = calls
      .filter((c) => c.name === "evaluate_script")
      .map((c) => String(c.args.function ?? ""));
    expect(evalScripts.some((fn) => fn.includes("data-any-use-som"))).toBe(true);
    expect(evalScripts.at(-1)).toContain("removed: true");
    await driver.close();
  });

  it("navigates in-place for tabbed act open, opens background new_page for bare open and tab-open, and respects foreground:true", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let nextPageId = 10;
    const pages: Array<{ id: number; title: string; url: string; selected: boolean }> = [
      { id: 1, title: "Home", url: "https://example.com", selected: true }
    ];

    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") {
        return textResult(
          pages.map((p) => `${p.id}: ${p.title} (${p.url})${p.selected ? " [selected]" : ""}`).join("\n"),
          { pages }
        );
      }
      if (name === "select_page" || name === "navigate_page") return textResult("{}");
      if (name === "new_page") {
        const id = ++nextPageId;
        const url = String(args.url ?? "about:blank");
        const isForeground = args.background === false;
        if (isForeground) {
          for (const p of pages) p.selected = false;
        }
        pages.push({ id, title: "Opened", url, selected: isForeground });
        return textResult(
          pages.map((p) => `${p.id}: ${p.title} (${p.url})${p.selected ? " [selected]" : ""}`).join("\n"),
          { pages }
        );
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });

    // 1. Tabbed `act browser:chrome:1 open` -> navigate_page in-place (no new_page, no bringToFront)
    await driver.act(parseTarget("browser:chrome:1"), { kind: "open", url: "https://example.com/in-place" });
    expect(calls.filter((c) => c.name === "navigate_page")).toEqual([
      {
        name: "navigate_page",
        args: { pageId: 1, type: "url", url: "https://example.com/in-place", timeout: 15_000 }
      }
    ]);
    expect(calls.filter((c) => c.name === "new_page")).toHaveLength(0);

    // 2. Bare `act browser:chrome open` -> new_page with background: true
    const bareOpen = await driver.act(parseTarget("browser:chrome"), {
      kind: "open",
      url: "https://example.com/bg-bare"
    });
    expect(bareOpen.data).toMatchObject({ tool: "new_page", pageId: 11, target: "browser:chrome:11" });
    expect(calls.filter((c) => c.name === "new_page").at(-1)?.args).toEqual({
      url: "https://example.com/bg-bare",
      background: true,
      timeout: 15_000
    });

    // 3. `act tab-open` default -> new_page with background: true
    const tabOpen = await driver.act(parseTarget("browser:chrome:1"), {
      kind: "tab-open",
      url: "https://example.com/bg-tab"
    });
    expect(tabOpen.data).toMatchObject({ tool: "new_page", pageId: 12, target: "browser:chrome:12" });
    expect(calls.filter((c) => c.name === "new_page").at(-1)?.args).toEqual({
      url: "https://example.com/bg-tab",
      background: true,
      timeout: 15_000
    });

    // 4. `act browser:chrome open --foreground` -> new_page with background: false
    const fgOpen = await driver.act(parseTarget("browser:chrome"), {
      kind: "open",
      url: "https://example.com/fg-tab",
      foreground: true
    });
    expect(fgOpen.data).toMatchObject({ tool: "new_page", pageId: 13 });
    expect(calls.filter((c) => c.name === "new_page").at(-1)?.args).toEqual({
      url: "https://example.com/fg-tab",
      background: false,
      timeout: 15_000
    });

    // Never brought any tab to front via select_page.
    expect(calls.some((c) => c.name === "select_page" && c.args.bringToFront === true)).toBe(false);
    await driver.close();
  });

  it("never passes --backgroundNewPages and forwards cdpUrl to chrome-devtools-mcp (--browserUrl / --wsEndpoint)", () => {
    // Default connection args: --autoConnect only, NEVER --backgroundNewPages
    expect(buildChromeDevtoolsConnectionArgs()).toEqual(["--autoConnect"]);
    expect(buildChromeDevtoolsConnectionArgs("   ")).toEqual(["--autoConnect"]);

    const defaultDriver = new BrowserDriver({ browser: "chrome" });
    const defaultSpawn = defaultDriver.mcpSpawnArgs();
    expect(defaultSpawn).toContain("--autoConnect");
    expect(defaultSpawn).not.toContain("--backgroundNewPages");

    // HTTP URL -> --browserUrl (no --autoConnect)
    expect(buildChromeDevtoolsConnectionArgs("http://127.0.0.1:9222")).toEqual([
      "--browserUrl",
      "http://127.0.0.1:9222"
    ]);
    const httpBin = resolveChromeDevtoolsMcpBin({ cdpUrl: "http://127.0.0.1:9222", env: {} });
    expect(httpBin.args).toEqual(["--browserUrl", "http://127.0.0.1:9222", "--experimentalVision"]);
    expect(httpBin.args).not.toContain("--autoConnect");
    expect(httpBin.args).not.toContain("--backgroundNewPages");

    // WS URL -> --wsEndpoint (no --autoConnect)
    const wsUrl = "ws://127.0.0.1:9222/devtools/browser/abc-123";
    expect(buildChromeDevtoolsConnectionArgs(wsUrl)).toEqual(["--wsEndpoint", wsUrl]);
    const wsDriver = new BrowserDriver({ browser: "chrome", cdpUrl: wsUrl });
    const wsSpawn = wsDriver.mcpSpawnArgs();
    expect(wsSpawn).toContain("--wsEndpoint");
    expect(wsSpawn).toContain(wsUrl);
    expect(wsSpawn).not.toContain("--autoConnect");
    expect(wsSpawn).not.toContain("--backgroundNewPages");

    // Bare port number -> normalized --browserUrl http://127.0.0.1:<port>
    expect(buildChromeDevtoolsConnectionArgs("9222")).toEqual([
      "--browserUrl",
      "http://127.0.0.1:9222"
    ]);
    const portDriver = new BrowserDriver({ browser: "chrome", cdpUrl: "9222" });
    const portSpawn = portDriver.mcpSpawnArgs();
    expect(portSpawn).toContain("--browserUrl");
    expect(portSpawn).toContain("http://127.0.0.1:9222");
    expect(portSpawn).not.toContain("--autoConnect");
    expect(portSpawn).not.toContain("--backgroundNewPages");
  });

  it("keeps the owned --autoConnect caller alive when background screenshot returns background_unavailable", async () => {
    let factoryCalls = 0;
    let closed = false;
    const upstream = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: "node",
      args: ["--autoConnect"],
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      timeoutMs: 60,
      callerFactory: async () => {
        factoryCalls += 1;
        const call: McpToolCaller = async (name) => {
          if (name === "list_pages") {
            return textResult("1: Page (https://example.com)", {
              pages: [{ id: 1, title: "Page", url: "https://example.com", selected: false }]
            });
          }
          if (name === "select_page") return textResult("{}");
          if (name === "take_screenshot") {
            return new Promise<McpToolResult>(() => {
              /* hang */
            });
          }
          return textResult("{}");
        };
        return Object.assign(call, {
          close: async () => {
            closed = true;
          }
        });
      }
    });

    await expect(
      upstream.screenshot({ surface: "browser", browser: "chrome", tabId: "1" }, {})
    ).rejects.toMatchObject({
      code: "background_unavailable",
      retryable: true,
      sideEffectDelivered: "no"
    });
    expect(factoryCalls).toBe(1);
    expect(closed).toBe(false);
    await upstream.close();
  });
});
