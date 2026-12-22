import { describe, expect, it } from "vitest";
import { parseTarget } from "@omni-use/core";
import {
  BrowserDriver,
  ChromeDevtoolsMcpUpstream,
  type ExecCommandFn,
  type ExecCommandResult,
  type McpToolCaller,
  type McpToolResult
} from "../src/index.js";

function ok(data: unknown): ExecCommandResult {
  return { stdout: JSON.stringify(data), stderr: "", exitCode: 0 };
}

function commandTail(args: string[]): string[] {
  const index = args.indexOf("--session");
  return index >= 0 ? args.slice(index + 2) : args;
}

function agentDriver(
  handler: (args: string[]) => unknown,
  calls: string[][]
): BrowserDriver {
  const exec: ExecCommandFn = async (_command, args) => {
    calls.push([...args]);
    const out = handler(args);
    if (typeof out === "object" && out !== null && "exitCode" in out) return out as ExecCommandResult;
    return ok({ success: true, data: out });
  };
  return new BrowserDriver({
    exec,
    browser: "chrome",
    upstream: "agent-browser",
    detect: () => ({ agentBrowser: true, chromeDevtoolsMcp: false })
  });
}

describe("browser fast path execution", () => {
  it("reuses agent-browser --observe full snapshots and refreshes refs", async () => {
    const calls: string[][] = [];
    let observation: unknown = {
      snapshot: {
        kind: "full",
        tree: '- button "Go" [ref=e1]\n- button "Save" [ref=e2]\n- button "Done" [ref=e3]',
        refs: { e1: { role: "button", name: "Go" } }
      }
    };
    const driver = agentDriver((args) => {
      if (args.includes("snapshot")) {
        return { snapshot: '- button "Go" [ref=e1]\n- button "Save" [ref=e2]' };
      }
      if (args.includes("click")) return { clicked: "#b", observation };
      return {};
    }, calls);
    const target = parseTarget("browser:chrome");
    const initial = await driver.snapshot(target, {});
    expect(initial.refs["@e2"]?.key).toBe("e2");

    const clicked = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(clicked.snapshot?.text).toContain('button "Done"');
    expect(clicked.snapshot?.refs["@e3"]?.key).toBe("e3");
    expect(typeof clicked.timingsMs?.total).toBe("number");
    expect(typeof clicked.timingsMs?.upstream).toBe("number");
    const clickCall = calls.find((call) => call.includes("click"));
    expect(clickCall).toContain("--observe");
    expect(commandTail(clickCall ?? [])).toEqual(["click", "e1"]);

    await driver.act(target, { kind: "click", ref: "@e3" });
    const clickCalls = calls.filter((call) => call.includes("click"));
    expect(commandTail(clickCalls.at(-1) ?? [])).toEqual(["click", "e3"]);
  });

  it("applies agent-browser delta observations against the previous tree", async () => {
    const calls: string[][] = [];
    const driver = agentDriver((args) => {
      if (args.includes("snapshot")) return { snapshot: '- button "Go" [ref=e1]\n- button "Save" [ref=e2]' };
      if (args.includes("click")) {
        return {
          observation: {
            snapshot: {
              kind: "delta",
              baseRevision: 1,
              revision: 2,
              treeChange: { startLine: 0, deleteCount: 1, lines: ['- button "Stop" [ref=e1]'] }
            }
          }
        };
      }
      return {};
    }, calls);
    const target = parseTarget("browser:chrome");
    await driver.snapshot(target, {});
    const clicked = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(clicked.snapshot?.text).toContain('button "Stop"');
    expect(clicked.snapshot?.refs["@e1"]?.name).toBe("Stop");
    expect(clicked.snapshot?.refs["@e2"]?.name).toBe("Save");
  });

  it("keeps cached refs intact on unchanged observations", async () => {
    const calls: string[][] = [];
    const driver = agentDriver((args) => {
      if (args.includes("snapshot")) return { snapshot: '- button "Go" [ref=e1]' };
      if (args.includes("click")) {
        return { observation: { snapshot: { kind: "unchanged", baseRevision: 1, revision: 2 } } };
      }
      return {};
    }, calls);
    const target = parseTarget("browser:chrome");
    await driver.snapshot(target, {});
    const clicked = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(clicked.snapshot).toBeUndefined();
    await driver.act(target, { kind: "click", ref: "@e1" });
    const clickCalls = calls.filter((call) => call.includes("click"));
    expect(clickCalls).toHaveLength(2);
    expect(commandTail(clickCalls[1] ?? [])).toEqual(["click", "e1"]);
  });

  it("passes maxDepth through to agent-browser --depth and prunes locally", async () => {
    const calls: string[][] = [];
    const driver = agentDriver((args) => {
      if (args.includes("snapshot")) {
        return {
          snapshot: [
            '- button "A" [ref=e1]',
            '  - button "B" [ref=e2]',
            '    - button "C" [ref=e3]'
          ].join("\n")
        };
      }
      return {};
    }, calls);
    const target = parseTarget("browser:chrome");
    const result = await driver.snapshot(target, { maxDepth: 2 });
    const snapshotCall = calls.find((call) => call.includes("snapshot"));
    expect(snapshotCall).toContain("--depth");
    expect(snapshotCall?.[snapshotCall.indexOf("--depth") + 1]).toBe("2");
    expect(result.truncated).toBe(true);
    expect(result.text).not.toContain('button "C"');
  });

  it("reuses chrome-devtools-mcp includeSnapshot node trees and refreshes refs", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") {
        return {
          content: [{
            type: "text",
            text: "1: Home (https://example.com) [selected]"
          }],
          structuredContent: {
            pages: [{ id: 1, title: "Home", url: "https://example.com", selected: true }]
          }
        };
      }
      if (name === "select_page") return { content: [{ type: "text", text: "{}" }] };
      if (name === "take_snapshot") {
        return {
          content: [{
            type: "text",
            text: 'uid=1_0 RootWebArea "Shop"\n  uid=1_1 button "Go"'
          }]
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
              children: [{ role: "button", uid: "1_2", name: "Save" }]
            }
          }
        };
      }
      return { content: [{ type: "text", text: "{}" }] };
    };
    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:1");
    const initial = await driver.snapshot(target, {});
    expect(initial.refs["@e1"]?.key).toBe("1_1");

    const clicked = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(clicked.snapshot?.text).toContain('button "Save"');
    expect(clicked.snapshot?.refs["@e1"]).toMatchObject({ name: "Save", key: "1_2" });
    expect(calls.find((call) => call.name === "click")?.args).toMatchObject({
      pageId: 1,
      uid: "1_1",
      includeSnapshot: true
    });

    await driver.act(target, { kind: "click", ref: "@e1" });
    const clickCalls = calls.filter((call) => call.name === "click");
    expect(clickCalls.at(-1)?.args).toMatchObject({ pageId: 1, uid: "1_2" });
    await driver.close();
  });

  it("lazily rebuilds the owned chrome-devtools-mcp client once after a transport failure", async () => {
    let factoryCalls = 0;
    const callers: Array<{ closed: boolean; call: McpToolCaller }> = [];
    const makeCaller = (failSnapshot: boolean) => {
      const state = { closed: false };
      const call: McpToolCaller = async (name) => {
        if (name === "list_pages") {
          return {
            content: [{ type: "text", text: "1: Home (https://example.com) [selected]" }],
            structuredContent: { pages: [{ id: 1, title: "Home", url: "https://example.com", selected: true }] }
          };
        }
        if (name === "select_page") return { content: [{ type: "text", text: "{}" }] };
        if (name === "take_snapshot") {
          if (failSnapshot) throw new Error("transport closed");
          return { content: [{ type: "text", text: 'uid=1_0 RootWebArea "Shop"' }] };
        }
        return { content: [{ type: "text", text: "{}" }] } as McpToolResult;
      };
      callers.push({ closed: state.closed, call });
      return Object.assign(call, {
        close: async () => {
          state.closed = true;
          callers[callers.length - 1]!.closed = true;
        }
      });
    };
    const upstream = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: "node",
      args: [],
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      timeoutMs: 1000,
      callerFactory: async () => {
        factoryCalls += 1;
        return makeCaller(factoryCalls === 1);
      }
    });
    const target = { surface: "browser" as const, browser: "chrome" as const, tabId: "1" };
    const snap = await upstream.snapshot(target, {});
    expect(factoryCalls).toBe(2);
    expect(callers[0]?.closed).toBe(true);
    expect(snap.nodes.length).toBeGreaterThan(0);
    await upstream.snapshot(target, {});
    expect(factoryCalls).toBe(2);
    await upstream.close();
  });
});
