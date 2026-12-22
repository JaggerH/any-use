import { describe, expect, it } from "vitest";
import {
  HandlePinTable,
  OmniError,
  buildSnapshot,
  parseTarget,
  type A11yNode
} from "@omni-use/core";
import {
  BrowserDriver,
  type McpToolCaller,
  type McpToolResult
} from "../src/index.js";

interface Call {
  name: string;
  args: Record<string, unknown>;
}

function ok(content: string, structuredContent?: unknown): McpToolResult {
  return {
    content: [{ type: "text", text: content }],
    ...(structuredContent !== undefined ? { structuredContent } : {})
  };
}

function snapshotText(entries: Array<{ uid: string; role: string; name: string }>): string {
  return ["uid=1_0 RootWebArea \"Shop\"", ...entries.map((entry) => `  uid=${entry.uid} ${entry.role} ${JSON.stringify(entry.name)}`)].join("\n");
}

function makePagesCaller(
  onCall: (name: string, args: Record<string, unknown>) => McpToolResult | Promise<McpToolResult>
): { caller: McpToolCaller; calls: Call[] } {
  const calls: Call[] = [];
  const caller: McpToolCaller = async (name, args = {}) => {
    calls.push({ name, args });
    if (name === "list_pages") {
      return ok("1: Home (https://example.com) [selected]\n2: Docs (https://example.com/docs)", {
        pages: [
          { id: 1, title: "Home", url: "https://example.com", selected: true },
          { id: 2, title: "Docs", url: "https://example.com/docs", selected: false }
        ]
      });
    }
    if (name === "select_page") return ok("{}");
    if (name === "close_page") return ok("{}");
    return onCall(name, args);
  };
  return { caller, calls };
}

describe("chrome-devtools-mcp select_page hot reuse", () => {
  it("skips redundant select_page for repeated acts on the same tab, re-selects on tab switch and after tab-close", async () => {
    const { caller, calls } = makePagesCaller((name, args) => {
      if (name === "take_snapshot") {
        return ok(snapshotText([{ uid: "1_1", role: "button", name: "Go" }]));
      }
      if (name === "click") {
        expect(args.includeSnapshot).toBe(true);
        return ok("Clicked");
      }
      return ok("{}");
    });
    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const page1 = parseTarget("browser:chrome:1");
    const page2 = parseTarget("browser:chrome:2");

    await driver.snapshot(page1, {});
    for (let i = 0; i < 5; i += 1) {
      const acted = await driver.act(page1, { kind: "click", ref: "@e1" });
      expect(acted.sideEffectDelivered).toBe("yes");
    }
    const selectCountAfterPage1 = calls.filter((call) => call.name === "select_page").length;
    expect(selectCountAfterPage1).toBe(1);
    expect(calls.filter((call) => call.name === "click")).toHaveLength(5);

    await driver.snapshot(page2, {});
    await driver.act(page2, { kind: "click", ref: "@e1" });
    await driver.act(page2, { kind: "click", ref: "@e1" });
    const selectCountAfterPage2 = calls.filter((call) => call.name === "select_page").length;
    expect(selectCountAfterPage2).toBe(2);
    expect(calls.filter((call) => call.name === "select_page").at(-1)?.args).toMatchObject({ pageId: 2 });

    // Switching back to page 1 must call select_page again.
    await driver.act(page1, { kind: "click", ref: "@e1" });
    expect(calls.filter((call) => call.name === "select_page").length).toBe(3);
    expect(calls.filter((call) => call.name === "select_page").at(-1)?.args).toMatchObject({ pageId: 1 });

    // Closing the selected tab clears selection so the next operation re-selects.
    const page2Targets = await driver.snapshot(page2, {});
    expect(page2Targets.refs["@e1"]).toBeDefined();
    await driver.act(page2, { kind: "tab-close" });
    await driver.snapshot(page2, {});
    const selectCalls = calls.filter((call) => call.name === "select_page");
    expect(selectCalls.at(-1)?.args).toMatchObject({ pageId: 2 });
    expect(selectCalls).toHaveLength(5);
    await driver.close();
  });
});

describe("optimistic handle pinning and stale_ref recovery", () => {
  it("pins stable uids from snapshots, bounds the table at 256 refs/target, and resolves optimistically", async () => {
    const many: A11yNode[] = Array.from({ length: 300 }, (_, index) => ({
      role: "button",
      name: `Button ${index}`,
      key: `1_${index + 1}`
    }));
    const text = [
      "uid=1_0 RootWebArea",
      ...many.map((node) => `  uid=${node.key} ${node.role} ${JSON.stringify(node.name)}`)
    ].join("\n");
    const count = { snapshots: 0 };
    const caller: McpToolCaller = async (name) => {
      if (name === "list_pages") {
        return ok("1: Home [selected]", {
          pages: [{ id: 1, title: "Home", url: "https://example.com", selected: true }]
        });
      }
      if (name === "select_page") return ok("{}");
      if (name === "take_snapshot") {
        count.snapshots += 1;
        return ok(text);
      }
      if (name === "click") return ok("Clicked");
      return ok("{}");
    };
    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:1");
    const snap = await driver.snapshot(target, {});
    expect(Object.keys(snap.refs).length).toBeGreaterThan(256);
    expect(driver.handleCountFor(target)).toBe(256);
    expect(driver.handleTableStats().maxPerTarget).toBe(256);

    // First ref still resolves (fallback to refMap) and upstream receives its native uid.
    const clickArgs: Array<Record<string, unknown>> = [];
    const spyCaller: McpToolCaller = async (name, args = {}) => {
      if (name === "click") {
        clickArgs.push(args);
        return ok("Clicked");
      }
      return caller(name, args);
    };
    const spyDriver = new BrowserDriver({ browser: "chrome", mcpToolCaller: spyCaller });
    await spyDriver.snapshot(target, {});
    const acted = await spyDriver.act(target, { kind: "click", ref: "@e1" });
    expect(acted.sideEffectDelivered).toBe("yes");
    expect(clickArgs[0]).toMatchObject({ uid: "1_1" });
    await driver.close();
    await spyDriver.close();
  });

  it("rescans once and retries only after stale_ref with sideEffectDelivered=no for a unique named control", async () => {
    let snapshotVersion = 0;
    const clicks: Array<Record<string, unknown>> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      if (name === "list_pages") {
        return ok("1: Home [selected]", {
          pages: [{ id: 1, title: "Home", url: "https://example.com", selected: true }]
        });
      }
      if (name === "select_page") return ok("{}");
      if (name === "take_snapshot") {
        snapshotVersion += 1;
        return snapshotVersion === 1
          ? ok(snapshotText([
              { uid: "1_1", role: "button", name: "Go" },
              { uid: "1_2", role: "button", name: "Save" }
            ]))
          : ok(snapshotText([
              { uid: "1_3", role: "button", name: "Close" },
              { uid: "1_4", role: "button", name: "Go" },
              { uid: "1_5", role: "button", name: "Save" }
            ]));
      }
      if (name === "click") {
        clicks.push(args);
        if (args.uid === "1_2") {
          throw new OmniError("stale_ref", "stale ref", { sideEffectDelivered: "no" });
        }
        return ok("Clicked");
      }
      return ok("{}");
    };
    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:1");
    const snap = await driver.snapshot(target, {});
    const saveRef = Object.entries(snap.refs).find(([, info]) => info.name === "Save")?.[0];
    expect(saveRef).toBe("@e2");

    const result = await driver.act(target, { kind: "click", ref: saveRef as string });
    expect(result.sideEffectDelivered).toBe("yes");
    expect(result.ref).toBe("@e2");
    expect(result.recovery?.staleRef).toMatchObject({
      rescanned: true,
      retried: true,
      fromRef: "@e2",
      ref: "@e3"
    });
    expect(clicks.map((call) => call.uid)).toEqual(["1_2", "1_5"]);
    expect(snapshotVersion).toBe(2);
    await driver.close();
  });

  it("never replays when stale_ref has sideEffectDelivered=maybe or the control is unnamed/duplicated", async () => {
    for (const scenario of ["maybe", "duplicate"] as const) {
      let snapshotCalls = 0;
      let clickCalls = 0;
      const caller: McpToolCaller = async (name) => {
        if (name === "list_pages") {
          return ok("1: Home [selected]", {
            pages: [{ id: 1, title: "Home", url: "https://example.com", selected: true }]
          });
        }
        if (name === "select_page") return ok("{}");
        if (name === "take_snapshot") {
          snapshotCalls += 1;
          return scenario === "duplicate"
            ? ok(snapshotText([
                { uid: "1_1", role: "button", name: "Delete" },
                { uid: "1_2", role: "button", name: "Delete" }
              ]))
            : ok(snapshotText([{ uid: "1_1", role: "button", name: "Delete" }]));
        }
        if (name === "click") {
          clickCalls += 1;
          throw new OmniError("stale_ref", "stale ref", {
            sideEffectDelivered: scenario === "maybe" ? "maybe" : "no"
          });
        }
        return ok("{}");
      };
      const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
      const target = parseTarget("browser:chrome:1");
      await driver.snapshot(target, {});
      await expect(driver.act(target, { kind: "click", ref: "@e1" })).rejects.toMatchObject({
        code: "stale_ref",
        sideEffectDelivered: scenario === "maybe" ? "maybe" : "no"
      });
      expect(clickCalls).toBe(1);
      expect(snapshotCalls).toBe(1);
      await driver.close();
    }
  });
});

describe("HandlePinTable unit bounds", () => {
  it("evicts oldest pins beyond the per-target bound and finds only unique role+name matches", () => {
    const table = new HandlePinTable(3);
    table.replace("t", [
      { ref: "@e1", role: "button", name: "A", key: "k1" },
      { ref: "@e2", role: "button", name: "B", key: "k2" },
      { ref: "@e3", role: "button", name: "C", key: "k3" },
      { ref: "@e4", role: "button", name: "D", key: "k4" }
    ]);
    expect(table.sizeFor("t")).toBe(3);
    expect(table.get("t", "@e1")).toBeNull();
    expect(table.get("t", "@e4")?.key).toBe("k4");
    expect(table.uniqueByRoleAndName("t", "button", "D")?.ref).toBe("@e4");
    expect(table.uniqueByRoleAndName("t", "button", undefined)).toBeNull();
    table.replace("t", [
      { ref: "@e1", role: "button", name: "Same" },
      { ref: "@e2", role: "button", name: "Same" }
    ]);
    expect(table.uniqueByRoleAndName("t", "button", "Same")).toBeNull();
    const snap = buildSnapshot([{ role: "button", name: "X", key: "x" }]);
    expect(snap.refs["@e1"]?.key).toBe("x");
  });
});
