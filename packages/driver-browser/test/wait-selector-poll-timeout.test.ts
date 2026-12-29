import { describe, expect, it } from "vitest";
import { AnyError, parseTarget } from "@any-use/core";
import { BrowserDriver, type McpToolCaller, type McpToolResult } from "../src/index.js";

function jsonScriptResult(value: unknown): McpToolResult {
  return {
    content: [
      {
        type: "text",
        text: `Script ran on page and returned:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``
      }
    ]
  };
}

function textResult(text: string, structuredContent?: unknown): McpToolResult {
  return {
    content: [{ type: "text", text }],
    ...(structuredContent !== undefined ? { structuredContent } : {})
  };
}

const PAGES_RESULT = {
  pages: [
    {
      id: 7,
      title: "X Articles",
      url: "https://x.com/compose/articles",
      selected: true
    }
  ]
};

describe("wait --selector transient poll timeout resilience", () => {
  it("retries when the first evaluate_script poll times out, succeeds on the second poll, and uses 5000ms clamped poll timeouts", async () => {
    let now = 0;
    let pollCount = 0;
    const pollTimeouts: Array<number | undefined> = [];

    const caller: McpToolCaller = async (name, _args = {}, callOpts) => {
      if (name === "list_pages") return textResult("7: X Articles (https://x.com/compose/articles) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "evaluate_script") {
        pollCount += 1;
        pollTimeouts.push(callOpts?.timeoutMs);
        if (pollCount === 1) {
          // Simulate a slow hydrating SPA poll consuming the full 5000ms poll timeout.
          now += callOpts?.timeoutMs ?? 5_000;
          throw new Error('MCP error -32001: Request timed out');
        }
        now += 40;
        return jsonScriptResult({ ok: true, matched: true, visible: true });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: caller,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      }
    });
    const target = parseTarget("browser:chrome:7");

    const res = await driver.wait(target, {
      selector: '[data-testid="article-editor"]',
      timeoutMs: 12_000,
      pollIntervalMs: 100
    });

    expect(res).toMatchObject({
      satisfied: true,
      matched: { selector: '[data-testid="article-editor"]' }
    });
    expect(pollCount).toBe(2);
    expect(pollTimeouts).toEqual([5_000, 5_000]);

    await driver.close();
  });

  it("clamps per-poll timeout to remainingMs (floor 500ms) and throws wait_timeout once the overall deadline expires", async () => {
    let now = 0;
    const pollTimeouts: Array<number | undefined> = [];

    const caller: McpToolCaller = async (name, _args = {}, callOpts) => {
      if (name === "list_pages") return textResult("7: X Articles (https://x.com/compose/articles) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "evaluate_script") {
        const budget = callOpts?.timeoutMs ?? 5_000;
        pollTimeouts.push(budget);
        now += budget;
        throw new AnyError("wait_timeout", `chrome-devtools-mcp tool "evaluate_script" timed out after ${budget}ms.`);
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: caller,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      }
    });
    const target = parseTarget("browser:chrome:7");

    await expect(
      driver.wait(target, {
        selector: ".never-appears",
        timeoutMs: 7_000,
        pollIntervalMs: 100
      })
    ).rejects.toMatchObject({
      code: "wait_timeout",
      retryable: true,
      sideEffectDelivered: "no"
    });
    // Poll 1: min(5000, max(500, 7000)) = 5000 -> sleeps 100ms -> remaining = 1900.
    // Poll 2: min(5000, max(500, 1900)) = 1900 -> elapsed = 7000 >= 7000 -> wait_timeout.
    expect(pollTimeouts).toEqual([5_000, 1_900]);

    // Also verify the 500ms floor when remainingMs < 500.
    now = 0;
    pollTimeouts.length = 0;
    await expect(
      driver.wait(target, {
        selector: ".never-appears",
        timeoutMs: 250,
        pollIntervalMs: 50
      })
    ).rejects.toMatchObject({ code: "wait_timeout" });
    expect(pollTimeouts).toEqual([500]);

    await driver.close();
  });

  it("still rethrows invalid_argument (invalid_selector) and fatal/transport errors immediately without retrying", async () => {
    let now = 0;
    let invalidPolls = 0;
    let transportPolls = 0;

    const caller: McpToolCaller = async (name, args = {}) => {
      if (name === "list_pages") return textResult("7: X Articles (https://x.com/compose/articles) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("[data-timeout")) {
          invalidPolls += 1;
          return jsonScriptResult({ ok: false, reason: "invalid_selector", message: "SyntaxError" });
        }
        transportPolls += 1;
        throw new Error("Connection closed");
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: caller,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      }
    });
    const target = parseTarget("browser:chrome:7");

    // Selector containing "timeout" must still immediately fail as invalid_argument, never swallowed as timeout.
    await expect(
      driver.wait(target, { selector: "[data-timeout", timeoutMs: 10_000, pollIntervalMs: 50 })
    ).rejects.toMatchObject({ code: "invalid_argument" });
    expect(invalidPolls).toBe(1);

    // Fatal/transport errors must immediately fail as target_offline without retrying.
    await expect(
      driver.wait(target, { selector: ".editor", timeoutMs: 10_000, pollIntervalMs: 50 })
    ).rejects.toMatchObject({ code: "target_offline" });
    expect(transportPolls).toBe(1);

    await driver.close();
  });

  it("retries transient selector poll timeouts in combined selector + text wait", async () => {
    let now = 0;
    let selectorPolls = 0;

    const caller: McpToolCaller = async (name, args = {}, callOpts) => {
      if (name === "list_pages") return textResult("7: X Articles (https://x.com/compose/articles) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        return textResult('uid=1_0 RootWebArea "X Articles"\n  uid=1_1 StaticText "Ready to publish"');
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("MAX_VISIT")) {
          return jsonScriptResult({ ok: true, items: [] });
        }
        selectorPolls += 1;
        if (selectorPolls === 1) {
          now += callOpts?.timeoutMs ?? 5_000;
          throw new Error("Request timed out");
        }
        return jsonScriptResult({ ok: true, matched: true, visible: true });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: caller,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      }
    });
    const target = parseTarget("browser:chrome:7");

    const res = await driver.wait(target, {
      selector: '[data-testid="article-editor"]',
      text: "Ready to publish",
      timeoutMs: 12_000,
      pollIntervalMs: 100
    });

    expect(res).toMatchObject({
      satisfied: true,
      matched: {
        selector: '[data-testid="article-editor"]',
        text: "Ready to publish"
      }
    });
    expect(selectorPolls).toBe(2);

    await driver.close();
  });
});
