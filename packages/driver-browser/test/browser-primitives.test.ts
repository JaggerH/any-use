import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AnyError, parseTarget, resolveBundledNodeBin } from "@any-use/core";
import {
  BrowserDriver,
  resolveAgentBrowserBin,
  resolveChromeDevtoolsMcpBin,
  type ExecCommandFn,
  type ExecCommandResult,
  type McpToolCaller,
  type McpToolResult
} from "../src/index.js";

function ok(stdout: unknown): ExecCommandResult {
  return { stdout: JSON.stringify(stdout), stderr: "", exitCode: 0 };
}

function makeExec(handler: (args: string[]) => unknown): {
  exec: ExecCommandFn;
  calls: string[][];
} {
  const calls: string[][] = [];
  const exec: ExecCommandFn = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "npx") return { stdout: "", stderr: "not installed", exitCode: 1 };
    if (args[0] === "--version") return { stdout: "agent-browser 0.45.1", stderr: "", exitCode: 0 };
    const out = handler(args);
    if (typeof out === "object" && out !== null && "exitCode" in out) return out as ExecCommandResult;
    return ok(out);
  };
  return { exec, calls };
}

function commandTail(args: string[]): string[] {
  const session = args.indexOf("--session");
  return session >= 0 ? args.slice(session + 2) : args;
}

const SNAPSHOT_LINES = [
  '- WebArea "Shop"',
  '  - button "Accept" [ref=e1]',
  '  - button "Upload" [ref=e2]',
  '  - textbox "Email" value="dev@example.com" [ref=e3]'
].join("\n");

describe("bundled upstream engine resolution", () => {
  it("resolves the real bundled agent-browser and chrome-devtools-mcp entrypoints on disk", () => {
    const agent = resolveBundledNodeBin("agent-browser", "bin/agent-browser.js", import.meta.url);
    expect(agent).not.toBeUndefined();
    expect(agent?.command).toBe(process.execPath);
    expect(agent?.prefixArgs).toEqual([agent?.path]);
    expect(agent?.path.endsWith("agent-browser.js")).toBe(true);
    expect(existsSync(agent?.path ?? "")).toBe(true);

    const mcp = resolveBundledNodeBin(
      "chrome-devtools-mcp",
      "out/Default/gen/src/bin/chrome-devtools-mcp.js",
      import.meta.url
    );
    expect(mcp).not.toBeUndefined();
    expect(mcp?.command).toBe(process.execPath);
    expect(mcp?.prefixArgs).toEqual([mcp?.path]);
    expect(mcp?.path.endsWith("chrome-devtools-mcp.js")).toBe(true);
    expect(existsSync(mcp?.path ?? "")).toBe(true);

    expect(resolveBundledNodeBin("definitely-not-installed-pkg", "index.js", import.meta.url)).toBeUndefined();
  });

  it("prefers bundled binaries by default and keeps explicit/env/PATH overrides", () => {
    const agent = resolveAgentBrowserBin({ env: {} });
    expect(agent.bundled).toBe(true);
    expect(agent.bin).toBe(process.execPath);
    expect(agent.prefixArgs[0]?.endsWith(join("bin", "agent-browser.js"))).toBe(true);

    const mcp = resolveChromeDevtoolsMcpBin({ env: {} });
    expect(mcp.bundled).toBe(true);
    expect(mcp.command).toBe(process.execPath);
    expect(mcp.args).toEqual(["--autoConnect", "--experimentalVision"]);
    expect(mcp.prefixArgs[0]?.endsWith("chrome-devtools-mcp.js")).toBe(true);

    expect(resolveAgentBrowserBin({ agentBrowserBin: "custom-agent-browser" })).toEqual({
      bin: "custom-agent-browser",
      prefixArgs: [],
      bundled: false
    });
    expect(resolveAgentBrowserBin({ env: { ANY_USE_AGENT_BROWSER_BIN: "/opt/agent-browser" } })).toEqual({
      bin: "/opt/agent-browser",
      prefixArgs: [],
      bundled: false
    });
    expect(
      resolveChromeDevtoolsMcpBin({ env: { ANY_USE_CHROME_DEVTOOLS_MCP_BIN: "/opt/cdt.js" } })
    ).toMatchObject({
      command: process.execPath,
      args: ["--autoConnect", "--experimentalVision"],
      bundled: false
    });

    const customExec: ExecCommandFn = async () => ({ stdout: "", stderr: "", exitCode: 1 });
    expect(resolveAgentBrowserBin({ exec: customExec, env: {} })).toEqual({
      bin: "agent-browser",
      prefixArgs: [],
      bundled: false
    });
    expect(resolveChromeDevtoolsMcpBin({ exec: customExec, env: {} })).toMatchObject({
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@latest", "--autoConnect", "--experimentalVision"],
      bundled: false
    });
  });
});

describe("BrowserDriver new primitives: agent-browser upstream", () => {
  function agentDriver(handler: (args: string[]) => unknown): {
    driver: BrowserDriver;
    calls: string[][];
  } {
    const { exec, calls } = makeExec((args) => {
      const tail = commandTail(args);
      if (tail[0] === "tab" && !["list", "new", "close", "keep"].includes(tail[1] ?? "")) {
        return { success: true, data: {} };
      }
      return handler(args);
    });
    return { driver: new BrowserDriver({ exec, env: {} }), calls };
  }

  it("supports tab-open and tab-close with structured data", async () => {
    const { driver, calls } = agentDriver((args) => {
      if (args.includes("tab") && args.includes("new")) {
        return { success: true, data: { tabId: "t3", url: "https://example.com/new" } };
      }
      if (args.includes("tab") && args.includes("close")) return { success: true, data: {} };
      throw new Error(`unexpected args ${args.join(" ")}`);
    });
    const target = parseTarget("browser:chrome:t1");

    const opened = await driver.act(target, { kind: "tab-open", url: "https://example.com/new" });
    expect(opened.data).toEqual({
      upstream: "agent-browser",
      tool: "tab",
      tabId: "t3",
      target: "browser:chrome:t3",
      url: "https://example.com/new"
    });
    expect(commandTail(calls.find((call) => call.includes("new")) ?? [])).toEqual([
      "tab",
      "new",
      "https://example.com/new"
    ]);

    const closed = await driver.act(parseTarget("browser:chrome:t2"), { kind: "tab-close" });
    expect(closed.data).toEqual({
      upstream: "agent-browser",
      tool: "tab",
      closed: true,
      tabId: "t2"
    });
    expect(commandTail(calls.find((call) => call.includes("close")) ?? [])).toEqual([
      "tab",
      "close",
      "t2"
    ]);

    await expect(driver.act(parseTarget("browser:chrome"), { kind: "tab-close" })).rejects.toMatchObject({
      code: "invalid_argument"
    });
  });

  it("parses tab-open id from a tab list fallback when tab new returns no id", async () => {
    const { driver } = agentDriver((args) => {
      if (args.includes("new")) return { success: true, data: {} };
      if (args.includes("list")) {
        return {
          success: true,
          data: {
            tabs: [
              { id: "t1", url: "https://a.example" },
              { id: "t4", url: "https://b.example" }
            ]
          }
        };
      }
      return { success: true, data: {} };
    });
    const opened = await driver.act(parseTarget("browser:chrome:t1"), {
      kind: "tab-open",
      url: "https://b.example"
    });
    expect(opened.data).toMatchObject({ tabId: "t4", target: "browser:chrome:t4", url: "https://b.example" });
  });

  it("evaluates expressions via base64 eval and preserves result values", async () => {
    const { driver, calls } = agentDriver((args) => {
      if (args.includes("eval")) return { success: true, data: { result: ["title", 1] } };
      throw new Error(`unexpected args ${args.join(" ")}`);
    });
    const target = parseTarget("browser:chrome:t1");
    const result = await driver.act(target, { kind: "eval", expression: "document.title" });
    expect(result.data).toEqual({
      upstream: "agent-browser",
      tool: "eval",
      value: ["title", 1]
    });
    const evalCall = calls.find((call) => commandTail(call)[0] === "eval") as string[];
    const evalTail = commandTail(evalCall);
    expect(evalTail.slice(0, 2)).toEqual(["eval", "-b"]);
    expect(Buffer.from(evalTail[2] ?? "", "base64").toString("utf8")).toBe("document.title");

    const unserializable = agentDriver(() => ({
      success: true,
      data: { result: null, unserializable: "NaN" }
    }));
    const nan = await unserializable.driver.act(target, { kind: "eval", expression: "0 / 0" });
    expect(nan.data?.value).toBe("NaN");

    await expect(driver.act(target, { kind: "eval" })).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("does not false-positive challenge detection on ordinary eval return values", async () => {
    const { driver } = agentDriver(() => ({
      success: true,
      data: { result: "captcha is a word returned by the page script" }
    }));
    const result = await driver.act(parseTarget("browser:chrome:t1"), {
      kind: "eval",
      expression: "window.someText"
    });
    expect(result.data?.value).toBe("captcha is a word returned by the page script");
  });

  it("uploads files by snapshot ref or CSS selector and validates paths", async () => {
    const { driver, calls } = agentDriver((args) => {
      if (args.includes("snapshot")) return { success: true, data: { snapshot: SNAPSHOT_LINES } };
      if (args.includes("upload")) return { success: true, data: {} };
      return { success: true, data: {} };
    });
    const target = parseTarget("browser:chrome:t1");
    await driver.snapshot(target, {});

    const byRef = await driver.act(target, {
      kind: "upload",
      ref: "@e2",
      paths: ["/tmp/a.pdf", "/tmp/b.png"]
    });
    expect(byRef.data).toEqual({
      upstream: "agent-browser",
      tool: "upload",
      paths: ["/tmp/a.pdf", "/tmp/b.png"]
    });
    expect(commandTail(calls.at(-1) as string[])).toEqual([
      "upload",
      "--",
      "e2",
      "/tmp/a.pdf",
      "/tmp/b.png"
    ]);

    await driver.act(target, {
      kind: "upload",
      selector: "#file-input",
      paths: ["/tmp/only.pdf"]
    });
    expect(commandTail(calls.at(-1) as string[])).toEqual([
      "upload",
      "--",
      "#file-input",
      "/tmp/only.pdf"
    ]);

    await expect(driver.act(target, { kind: "upload", selector: "#file-input" })).rejects.toMatchObject({
      code: "invalid_argument"
    });
    await expect(driver.act(target, { kind: "upload", paths: ["/tmp/a.pdf"] })).rejects.toMatchObject({
      code: "invalid_argument"
    });
  });

  it("surfaces upstream challenge errors on tab/eval/upload calls", async () => {
    const { driver } = agentDriver(() => ({
      success: false,
      error: { code: "challenge_detected", message: "Cloudflare challenge" }
    }));
    await expect(
      driver.act(parseTarget("browser:chrome:t1"), { kind: "eval", expression: "document.title" })
    ).rejects.toBeInstanceOf(AnyError);
    await expect(
      driver.act(parseTarget("browser:chrome:t1"), { kind: "eval", expression: "document.title" })
    ).rejects.toMatchObject({ code: "challenge_detected" });
  });
});

describe("BrowserDriver new primitives: chrome-devtools-mcp upstream", () => {
  function makeCaller(handler: (name: string, args: Record<string, unknown>) => unknown): {
    caller: McpToolCaller;
    calls: Array<{ name: string; args: Record<string, unknown> }>;
  } {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      const out = handler(name, args);
      if (typeof out === "object" && out !== null && ("content" in out || "isError" in out || "structuredContent" in out)) {
        return out as McpToolResult;
      }
      return { content: [{ type: "text", text: JSON.stringify(out ?? {}) }] };
    };
    return { caller, calls };
  }

  const PAGES_RESULT = {
    pages: [
      { id: 1, title: "Home", url: "https://example.com", selected: true },
      { id: 2, title: "Docs", url: "https://example.com/docs", selected: false }
    ]
  };

  it("supports tab-open (pageId parsed) and tab-close", async () => {
    const { caller, calls } = makeCaller((name, args) => {
      if (name === "list_pages") return PAGES_RESULT;
      if (name === "new_page") {
        return {
          pages: [
            ...PAGES_RESULT.pages,
            { id: 3, title: "New", url: String(args.url), selected: false }
          ]
        };
      }
      if (name === "close_page") return { ok: true };
      if (name === "select_page") return { ok: true };
      return {};
    });
    const driver = new BrowserDriver({ mcpToolCaller: caller, browser: "chrome" });

    const opened = await driver.act(parseTarget("browser:chrome:1"), {
      kind: "tab-open",
      url: "https://example.com/new"
    });
    expect(calls.find((call) => call.name === "new_page")?.args).toEqual({
      url: "https://example.com/new",
      background: true,
      timeout: 15_000
    });
    expect(opened.data).toEqual({
      upstream: "chrome-devtools-mcp",
      tool: "new_page",
      tabId: "3",
      pageId: 3,
      target: "browser:chrome:3",
      url: "https://example.com/new"
    });

    // foreground: true brings the tab to the front (background: false).
    await driver.act(parseTarget("browser:chrome:1"), {
      kind: "tab-open",
      url: "https://example.com/front",
      foreground: true
    });
    expect(calls.filter((call) => call.name === "new_page").at(-1)?.args).toEqual({
      url: "https://example.com/front",
      background: false,
      timeout: 15_000
    });

    const closed = await driver.act(parseTarget("browser:chrome:2"), { kind: "tab-close" });
    expect(calls.find((call) => call.name === "close_page")?.args).toEqual({ pageId: 2 });
    expect(closed.data).toEqual({
      upstream: "chrome-devtools-mcp",
      tool: "close_page",
      closed: true,
      tabId: "2",
      pageId: 2
    });

    await expect(driver.act(parseTarget("browser:chrome"), { kind: "tab-close" })).rejects.toMatchObject({
      code: "invalid_argument"
    });
  });

  it("evaluates scripts via evaluate_script format=script and parses JSON results", async () => {
    const { caller, calls } = makeCaller((name, args) => {
      if (name === "list_pages") return PAGES_RESULT;
      if (name === "select_page") return { ok: true };
      if (name === "evaluate_script") {
        expect(args).toEqual({
          pageId: 1,
          format: "script",
          function: "document.title"
        });
        return {
          content: [
            {
              type: "text",
              text: 'Script ran on page and returned:\n```json\n"Example Domain"\n```'
            }
          ]
        };
      }
      return {};
    });
    const driver = new BrowserDriver({ mcpToolCaller: caller, browser: "chrome" });
    const result = await driver.act(parseTarget("browser:chrome:1"), {
      kind: "eval",
      expression: "document.title"
    });
    expect(result.data).toEqual({
      upstream: "chrome-devtools-mcp",
      tool: "evaluate_script",
      value: "Example Domain"
    });

    const structured = makeCaller((name) => {
      if (name === "list_pages") return PAGES_RESULT;
      if (name === "evaluate_script") {
        return {
          content: [
            {
              type: "text",
              text: 'Script ran on page and returned:\n```json\n{"count":3}\n```'
            }
          ]
        };
      }
      return {};
    });
    const driver2 = new BrowserDriver({ mcpToolCaller: structured.caller, browser: "chrome" });
    const objectResult = await driver2.act(parseTarget("browser:chrome:1"), {
      kind: "eval",
      expression: "({ count: 3 })"
    });
    expect(objectResult.data?.value).toEqual({ count: 3 });

    // Page data is untrusted and must not trigger challenge_detected false positives.
    const challengeWords = makeCaller((name) => {
      if (name === "list_pages") return PAGES_RESULT;
      if (name === "evaluate_script") {
        return {
          content: [
            {
              type: "text",
              text: 'Script ran on page and returned:\n```json\n"captcha explains verify you are human"\n```'
            }
          ]
        };
      }
      return {};
    });
    const driver3 = new BrowserDriver({ mcpToolCaller: challengeWords.caller, browser: "chrome" });
    const plain = await driver3.act(parseTarget("browser:chrome:1"), {
      kind: "eval",
      expression: "document.body.innerText"
    });
    expect(plain.data?.value).toBe("captcha explains verify you are human");

    await expect(
      driver.act(parseTarget("browser:chrome:1"), { kind: "eval" })
    ).rejects.toMatchObject({ code: "invalid_argument" });
    expect(calls.some((call) => call.name === "evaluate_script")).toBe(true);
  });

  it("uploads files via upload_file with uid and filePaths array", async () => {
    const { caller, calls } = makeCaller((name) => {
      if (name === "list_pages") return PAGES_RESULT;
      if (name === "select_page") return { ok: true };
      if (name === "take_snapshot") return 'uid=1_0 RootWebArea "Shop"\n  uid=1_1 button "Choose file"';
      if (name === "upload_file") return { ok: true };
      return {};
    });
    const driver = new BrowserDriver({ mcpToolCaller: caller, browser: "chrome" });
    const target = parseTarget("browser:chrome:1");
    await driver.snapshot(target, {});
    const result = await driver.act(target, {
      kind: "upload",
      ref: "@e1",
      paths: ["/tmp/a.pdf", "/tmp/b.pdf"]
    });
    expect(calls.find((call) => call.name === "upload_file")?.args).toEqual({
      pageId: 1,
      uid: "1_1",
      filePaths: ["/tmp/a.pdf", "/tmp/b.pdf"],
      includeSnapshot: true
    });
    expect(result.data).toEqual({
      upstream: "chrome-devtools-mcp",
      tool: "upload_file",
      paths: ["/tmp/a.pdf", "/tmp/b.pdf"]
    });

    await expect(
      driver.act(target, { kind: "upload", paths: ["/tmp/a.pdf"] })
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.act(target, { kind: "upload", ref: "@e1" })).rejects.toMatchObject({
      code: "invalid_argument"
    });
  });

});
