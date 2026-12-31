import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnyRouter, parseTarget } from "@any-use/core";
import {
  BrowserDriver,
  type ExecCommandFn,
  type ExecCommandResult,
  type McpToolCaller,
  type McpToolResult
} from "../src/index.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const PAGES = [
  { id: 1, title: "Home", url: "https://example.com", selected: true },
  { id: 2, title: "Docs", url: "https://example.com/docs", selected: false }
];

function okMcp(stdout: unknown): ExecCommandResult {
  return { stdout: JSON.stringify(stdout), stderr: "", exitCode: 0 };
}

function agentBrowserExec(calls: string[][]): ExecCommandFn {
  return async (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "--version") return { stdout: "agent-browser 0.45.1", stderr: "", exitCode: 0 };
    if (args.includes("tab") && args.includes("list")) {
      return okMcp({
        success: true,
        data: { tabs: [{ id: "t1", title: "Home", url: "https://example.com", active: true }] }
      });
    }
    if (args.includes("snapshot")) {
      return okMcp({ success: true, data: { snapshot: '- button "Go" [ref=e1]' } });
    }
    return okMcp({ success: true, data: {} });
  };
}

function makeMcpCaller(onCall: (name: string, args: Record<string, unknown>) => void): {
  caller: McpToolCaller & { close(): Promise<void> };
  closed: () => boolean;
} {
  const state = { closed: false };
  const call = async (
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<McpToolResult> => {
    onCall(name, args);
    if (name === "list_pages") {
      return {
        content: [{ type: "text", text: "1: Home (https://example.com) [selected]" }],
        structuredContent: { pages: PAGES }
      };
    }
    if (name === "select_page") return { content: [{ type: "text", text: "{}" }] };
    if (name === "take_snapshot") {
      return {
        content: [
          {
            type: "text",
            text: [
              'uid=1_0 RootWebArea "Shop"',
              '  uid=1_1 button "Buy"',
              '    uid=1_2 button "Deep"',
              '  uid=1_3 textbox "Email"',
              '  uid=1_4 combobox "Country"'
            ].join("\n")
          }
        ]
      };
    }
    if (name === "click") {
      return {
        content: [{ type: "text", text: "Clicked" }],
        structuredContent: {
          snapshot: {
            role: "RootWebArea",
            uid: "1_0",
            name: "Shop",
            children: [{ role: "button", uid: "1_4", name: "Buy now" }]
          }
        }
      };
    }
    if (name === "evaluate_script") {
      if (args.format === "function") {
        return {
          content: [{ type: "text", text: 'Script ran on page and returned:\n```json\n{"ok":true,"kind":"input","verified":true,"length":5}\n```' }]
        };
      }
      return {
        content: [{ type: "text", text: 'Script ran on page and returned:\n```json\n"Example Domain"\n```' }]
      };
    }
    if (name === "upload_file") return { content: [{ type: "text", text: "{}" }] };
    return { content: [{ type: "text", text: "{}" }] };
  };
  const caller = Object.assign(call, {
    close: async (): Promise<void> => {
      state.closed = true;
    }
  });
  return { caller, closed: () => state.closed };
}

describe("BrowserDriver default hot channel selection", () => {
  it("prefers chrome-devtools-mcp when both upstreams are available and reuses one persistent caller", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let factoryCalls = 0;
    const mcp = makeMcpCaller((name, args) => calls.push({ name, args }));
    const exec: ExecCommandFn = async () => ({ stdout: "", stderr: "", exitCode: 1 });
    const driver = new BrowserDriver({
      exec,
      detect: () => ({ agentBrowser: true, chromeDevtoolsMcp: true }),
      mcpCallerFactory: async () => {
        factoryCalls += 1;
        return mcp.caller;
      }
    });

    const caps = await driver.capabilities();
    expect(caps).toMatchObject({
      installed: true,
      snapshot: true,
      act: true,
      upstream: "chrome-devtools-mcp"
    });

    const targets = await driver.targets();
    expect(targets.map((item) => item.target)).toEqual(["browser:chrome:1", "browser:chrome:2"]);
    expect(targets[0]?.meta).toMatchObject({ pageId: 1, upstream: "chrome-devtools-mcp" });
    expect(factoryCalls).toBe(1);

    const target = parseTarget("browser:chrome:1");
    const snapshot = await driver.snapshot(target, {});
    expect(snapshot.text).toContain('button "Buy"');
    const clicked = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(clicked.sideEffectDelivered).toBe("yes");
    expect(clicked.snapshot?.text).toContain('button "Buy now"');
    expect(factoryCalls).toBe(1);
    expect(calls.filter((call) => call.name === "take_snapshot")).toHaveLength(1);
    await driver.close();
    expect(mcp.closed()).toBe(true);
  });

  it("falls back to agent-browser when chrome-devtools-mcp is unavailable", async () => {
    const calls: string[][] = [];
    const driver = new BrowserDriver({
      exec: agentBrowserExec(calls),
      detect: () => ({ agentBrowser: true, chromeDevtoolsMcp: false })
    });
    const caps = await driver.capabilities();
    expect(caps.upstream).toBe("agent-browser");
    const targets = await driver.targets();
    expect(targets[0]).toMatchObject({
      target: "browser:chrome:t1",
      meta: { upstream: "agent-browser" }
    });
    expect(calls.some((call) => call[0] === "agent-browser")).toBe(true);
    await driver.close();
  });

  it("honors ANY_USE_BROWSER_ENGINE=agent-browser even when MCP is available", async () => {
    const calls: string[][] = [];
    let mcpFactoryCalls = 0;
    const driver = new BrowserDriver({
      exec: agentBrowserExec(calls),
      env: { ANY_USE_BROWSER_ENGINE: "agent-browser" },
      detect: () => ({ agentBrowser: true, chromeDevtoolsMcp: true }),
      mcpCallerFactory: async () => {
        mcpFactoryCalls += 1;
        throw new Error("MCP must not be started when agent-browser is forced");
      }
    });
    const caps = await driver.capabilities();
    expect(caps.upstream).toBe("agent-browser");
    const targets = await driver.targets();
    expect(targets[0]?.meta).toMatchObject({ upstream: "agent-browser" });
    expect(mcpFactoryCalls).toBe(0);
    expect(calls.some((call) => call[0] === "agent-browser")).toBe(true);
    await driver.close();
  });

  it("fails clearly when chrome-devtools-mcp is explicitly selected but unavailable", async () => {
    const driver = new BrowserDriver({
      exec: agentBrowserExec([]),
      env: { ANY_USE_BROWSER_ENGINE: "chrome-devtools-mcp" },
      detect: () => ({ agentBrowser: true, chromeDevtoolsMcp: false })
    });
    await expect(driver.targets()).rejects.toMatchObject({
      code: "unsupported_capability",
      message: expect.stringContaining("chrome-devtools-mcp")
    });
    await driver.close();
  });
});

describe("chrome-devtools-mcp primitive parity and security gates", () => {
  it("supports snapshot maxDepth/interactive and full act primitives over MCP", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const mcp = makeMcpCaller((name, args) => calls.push({ name, args }));
    const driver = new BrowserDriver({ mcpToolCaller: mcp.caller, browser: "chrome" });
    const target = parseTarget("browser:chrome:1");

    const pruned = await driver.snapshot(target, { maxDepth: 2, interactive: true });
    expect(pruned.truncated).toBe(true);
    expect(pruned.text).toContain('button "Buy"');
    expect(pruned.text).not.toContain('button "Deep"');
    const lastSnapshotArgs = calls.filter((call) => call.name === "take_snapshot").at(-1)?.args;
    expect(lastSnapshotArgs).toEqual({ pageId: 1 });

    await driver.act(target, { kind: "type", ref: "@e2", text: "row" });
    await driver.act(target, { kind: "fill", ref: "@e2", text: "a@b.c" });
    await driver.act(target, { kind: "fill", ref: "@e3", text: "US" });
    await driver.act(target, { kind: "click", ref: "@e1" });
    await driver.act(target, { kind: "press", key: "Enter" });
    await driver.act(target, { kind: "key", key: "Tab" });
    await driver.act(target, { kind: "scroll", direction: "down", amount: 400 });
    await driver.act(target, { kind: "hover", ref: "@e1" });
    await driver.act(target, { kind: "navigate", url: "https://example.com/next" });
    await driver.act(target, { kind: "goto", url: "https://example.com/goto" });
    await driver.act(target, { kind: "open", url: "https://example.com/new" });
    const opened = await driver.act(parseTarget("browser:chrome:1"), {
      kind: "tab-open",
      url: "https://example.com/tab"
    });
    expect(opened.data).toMatchObject({ upstream: "chrome-devtools-mcp", tool: "new_page" });
    await driver.act(parseTarget("browser:chrome:1"), { kind: "tab-close" });
    const evaluated = await driver.act(target, { kind: "eval", expression: "document.title" });
    expect(evaluated.data).toMatchObject({ tool: "evaluate_script", value: "Example Domain" });
    const uploaded = await driver.act(target, {
      kind: "upload",
      ref: "@e1",
      paths: ["/tmp/a.pdf"]
    });
    expect(uploaded.data).toMatchObject({ tool: "upload_file", paths: ["/tmp/a.pdf"] });

    const names = calls.map((call) => call.name);
    for (const tool of [
      "click",
      "fill",
      "press_key",
      "hover",
      "navigate_page",
      "new_page",
      "close_page",
      "evaluate_script",
      "upload_file"
    ]) {
      expect(names).toContain(tool);
    }
    await driver.close();
  });

  it("enforces router eval/upload policy before any MCP tool call", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const mcp = makeMcpCaller((name, args) => calls.push({ name, args }));
    const driver = new BrowserDriver({ mcpToolCaller: mcp.caller, browser: "chrome" });
    const target = "browser:chrome:1";

    const deniedRouter = new AnyRouter({ security: { allowEval: false, uploadDirs: [] } });
    deniedRouter.registerDriver(driver);
    try {
      const deniedEval = await deniedRouter.act(target, { kind: "eval", expression: "document.title" });
      expect(deniedEval.ok).toBe(false);
      if (!deniedEval.ok) expect(deniedEval.error.code).toBe("permission_denied");
      const deniedUpload = await deniedRouter.act(target, {
        kind: "upload",
        ref: "@e1",
        paths: ["/tmp/a.pdf"]
      });
      expect(deniedUpload.ok).toBe(false);
      if (!deniedUpload.ok) expect(deniedUpload.error.code).toBe("permission_denied");
      expect(calls.some((call) => call.name === "evaluate_script")).toBe(false);
      expect(calls.some((call) => call.name === "upload_file")).toBe(false);
    } finally {
      await deniedRouter.close();
    }

    const root = mkdtempSync(join(os.tmpdir(), "omni-browser-mcp-security-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const allowedDir = join(root, "allowed");
    mkdirSync(allowedDir);
    const file = join(allowedDir, "a.pdf");
    writeFileSync(file, "ok");

    const allowedDriver = new BrowserDriver({ mcpToolCaller: mcp.caller, browser: "chrome" });
    const allowedRouter = new AnyRouter({ security: { allowEval: true, uploadDirs: [allowedDir] } });
    allowedRouter.registerDriver(allowedDriver);
    try {
      await allowedRouter.snapshot(target, {});
      const evaluated = await allowedRouter.act(target, { kind: "eval", expression: "document.title" });
      expect(evaluated.ok).toBe(true);
      if (evaluated.ok) expect(evaluated.data).toMatchObject({ kind: "eval" });
      const uploaded = await allowedRouter.act(target, { kind: "upload", ref: "@e1", paths: [file] });
      expect(uploaded.ok).toBe(true);
      expect(calls.some((call) => call.name === "evaluate_script")).toBe(true);
      expect(calls.some((call) => call.name === "upload_file")).toBe(true);
    } finally {
      await allowedRouter.close();
    }
  });
});
