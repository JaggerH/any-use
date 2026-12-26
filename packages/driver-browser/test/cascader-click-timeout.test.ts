import { describe, expect, it } from "vitest";
import { parseTarget } from "@any-use/core";
import {
  BrowserDriver,
  buildDomInteractiveScanScript,
  buildElementClickScript,
  buildSelectorPointerActionScript,
  type McpToolCaller,
  type McpToolResult
} from "../src/index.js";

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

const VULBOX_PAGES = {
  pages: [
    {
      id: 25,
      title: "提交漏洞 - 漏洞盒子",
      url: "https://user.vulbox.com/management/submit/1841",
      selected: true
    }
  ]
};

describe("Ant Design Vue cascader 30s timeout & submenu expansion fixes", () => {
  it("falls back from native click 'did not become interactive' on readonly cascader input to controlled DOM click (waitForStableDom:false) and surfaces Level-1 options in addedRefs", async () => {
    let level1Open = false;
    const calls: Array<{ name: string; args: Record<string, unknown>; timeoutMs?: number }> = [];

    const caller: McpToolCaller = async (name, args = {}, callOpts) => {
      calls.push({ name, args, ...(callOpts?.timeoutMs !== undefined ? { timeoutMs: callOpts.timeoutMs } : {}) });
      if (name === "list_pages") {
        return textResult("25: 提交漏洞 (https://user.vulbox.com/management/submit/1841) [selected]", VULBOX_PAGES);
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        const level1Lines = level1Open
          ? [
              '  uid=372_134 menuitem "Web漏洞"',
              '  uid=372_135 menuitem "移动客户端漏洞"',
              '  uid=372_136 menuitem "智能硬件"'
            ].join("\n")
          : "";
        return textResult(
          [
            'uid=372_0 RootWebArea "提交漏洞 - 漏洞盒子"',
            '  uid=372_50 textbox "* 漏洞类型" readonly',
            ...(level1Lines !== "" ? [level1Lines] : [])
          ].join("\n")
        );
      }
      if (name === "click") {
        // Exact production error from chrome-devtools-mcp on Ant Design Vue readonly <input>
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Error: Failed to interact with the element with uid 372_50. The element did not become interactive within the configured timeout."
            }
          ]
        };
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("MAX_VISIT")) {
          return jsonScriptResult({ ok: true, items: [] });
        }
        if (fn.includes("resolveInteractiveClickTarget")) {
          level1Open = true;
          return jsonScriptResult({
            ok: true,
            action: "click",
            x: 320,
            y: 260,
            tagName: "SPAN",
            promotedToContainer: true
          });
        }
        return jsonScriptResult({ ok: true });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: caller,
      sleep: async () => {}
    });
    const target = parseTarget("browser:chrome:25");

    const snap = await driver.snapshot(target, { interactive: true });
    const inputRef = Object.entries(snap.refs).find(([, info]) => info.name === "* 漏洞类型")?.[0];
    expect(inputRef).toBeDefined();

    const clicked = await driver.act(target, { kind: "click", ref: inputRef });
    expect(clicked.sideEffectDelivered).toBe("yes");
    expect(clicked.data).toMatchObject({
      tool: "evaluate_script",
      fallbackFrom: "click",
      uid: "372_50",
      promotedToContainer: true
    });

    // Native click call MUST be capped well below 30s (<= 8_000ms)
    const clickCall = calls.find((c) => c.name === "click");
    expect(clickCall?.timeoutMs).toBeLessThanOrEqual(8_000);

    // Every evaluate_script call in the fallback path MUST explicitly pass waitForStableDom: false
    const evalCalls = calls.filter((c) => c.name === "evaluate_script");
    expect(evalCalls.length).toBeGreaterThanOrEqual(1);
    expect(evalCalls.every((c) => c.args.waitForStableDom === false)).toBe(true);

    // Newly opened Level-1 cascader options appear immediately in addedRefs and with * markers!
    const addedNames = Object.values(clicked.addedRefs ?? {}).map((r) => r.name);
    expect(addedNames).toEqual(["Web漏洞", "移动客户端漏洞", "智能硬件"]);
    expect(clicked.snapshot?.text).toContain('* menuitem "Web漏洞"');
    expect(clicked.snapshot?.text).toContain('* menuitem "移动客户端漏洞"');
    expect(clicked.snapshot?.text).toContain('* menuitem "智能硬件"');
    await driver.close();
  });

  it("falls back swiftly when native click on cascader menuitem times out and reveals Level-2 submenu options in addedRefs", async () => {
    let level2Open = false;
    const calls: Array<{ name: string; args: Record<string, unknown>; timeoutMs?: number }> = [];

    const caller: McpToolCaller = async (name, args = {}, callOpts) => {
      calls.push({ name, args, ...(callOpts?.timeoutMs !== undefined ? { timeoutMs: callOpts.timeoutMs } : {}) });
      if (name === "list_pages") {
        return textResult("25: 提交漏洞 (https://user.vulbox.com/management/submit/1841) [selected]", VULBOX_PAGES);
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        const level2Lines = level2Open
          ? [
              '  uid=372_201 menuitem "Android App漏洞"',
              '  uid=372_202 menuitem "iOS App漏洞"',
              '  uid=372_203 menuitem "小程序漏洞"'
            ].join("\n")
          : "";
        return textResult(
          [
            'uid=372_0 RootWebArea "提交漏洞 - 漏洞盒子"',
            '  uid=372_50 textbox "* 漏洞类型" readonly',
            '  uid=372_134 menuitem "Web漏洞"',
            '  uid=372_135 menuitem "移动客户端漏洞"',
            '  uid=372_136 menuitem "智能硬件"',
            ...(level2Lines !== "" ? [level2Lines] : [])
          ].join("\n")
        );
      }
      if (name === "click") {
        // Simulate chrome-devtools-mcp click hanging on animated cascader menuitem until per-step timeout
        return new Promise<McpToolResult>(() => {});
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("MAX_VISIT")) return jsonScriptResult({ ok: true, items: [] });
        if (fn.includes("performClick")) {
          level2Open = true;
          return jsonScriptResult({ ok: true, action: "click", x: 340, y: 310, tagName: "LI" });
        }
        return jsonScriptResult({ ok: true });
      }
      return textResult("{}");
    };

    // Use tight test timeoutMs so the test finishes in <1s while proving timeout -> fallback -> Level-2 reveal.
    const driver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: caller,
      timeoutMs: 300,
      sleep: async () => {}
    });
    const target = parseTarget("browser:chrome:25");

    const snap = await driver.snapshot(target, { interactive: true });
    const mobileRef = Object.entries(snap.refs).find(([, info]) => info.name === "移动客户端漏洞")?.[0];
    expect(mobileRef).toBeDefined();

    const started = Date.now();
    const clicked = await driver.act(target, { kind: "click", ref: mobileRef });
    const elapsedMs = Date.now() - started;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(clicked.sideEffectDelivered).toBe("yes");
    expect(clicked.data).toMatchObject({
      tool: "evaluate_script",
      fallbackFrom: "click",
      uid: "372_135"
    });
    expect(calls.filter((c) => c.name === "evaluate_script").every((c) => c.args.waitForStableDom === false)).toBe(true);

    const addedNames = Object.values(clicked.addedRefs ?? {}).map((r) => r.name);
    expect(addedNames).toEqual(["Android App漏洞", "iOS App漏洞", "小程序漏洞"]);
    expect(clicked.snapshot?.text).toContain('* menuitem "Android App漏洞"');
    expect(clicked.snapshot?.text).toContain('* menuitem "iOS App漏洞"');
    expect(clicked.snapshot?.text).toContain('* menuitem "小程序漏洞"');
    await driver.close();
  });

  it("passes waitForStableDom:false on click --selector '.ant-cascader-picker', opens Level-1 fast without 30s timeout, and never fails a completed click if post-snapshot hangs", async () => {
    let menuOpened = false;
    let hangPostSnapshot = false;
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];

    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") {
        return textResult("25: 提交漏洞 (https://user.vulbox.com/management/submit/1841) [selected]", VULBOX_PAGES);
      }
      if (name === "select_page") return textResult("{}");
      if (name === "click_at") {
        return { isError: true, content: [{ type: "text", text: "MCP error -32602: Tool click_at disabled" }] };
      }
      if (name === "take_snapshot") {
        if (hangPostSnapshot) return new Promise<McpToolResult>(() => {});
        const items = menuOpened
          ? ['  uid=372_134 menuitem "Web漏洞"', '  uid=372_135 menuitem "移动客户端漏洞"']
          : [];
        return textResult(['uid=372_0 RootWebArea "提交漏洞"', '  uid=372_50 textbox "* 漏洞类型" readonly', ...items].join("\n"));
      }
      if (name === "evaluate_script") {
        // Simulate WaitForHelper hanging if any caller ever forgot waitForStableDom: false!
        if (args.waitForStableDom !== false) {
          return new Promise<McpToolResult>(() => {});
        }
        const fn = String(args.function ?? "");
        if (fn.includes("MAX_VISIT")) return jsonScriptResult({ ok: true, items: [] });
        if (fn.includes("inViewport")) return jsonScriptResult({ ok: true, x: 300, y: 200, inViewport: true, tagName: "SPAN" });
        if (fn.includes("performClick")) {
          menuOpened = true;
          return jsonScriptResult({ ok: true, action: "click", x: 300, y: 200, tagName: "SPAN" });
        }
        return jsonScriptResult({ ok: true });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: caller,
      timeoutMs: 250,
      sleep: async () => {}
    });
    const target = parseTarget("browser:chrome:25");

    await driver.snapshot(target, { interactive: true });

    // 1. click --selector '.ant-cascader-picker' opens Level-1 and returns addedRefs immediately with waitForStableDom:false!
    const opened = await driver.act(target, { kind: "click", selector: ".ant-cascader-picker" });
    expect(opened.sideEffectDelivered).toBe("yes");
    expect(calls.filter((c) => c.name === "evaluate_script").every((c) => c.args.waitForStableDom === false)).toBe(true);
    expect(Object.values(opened.addedRefs ?? {}).map((r) => r.name)).toEqual(["Web漏洞", "移动客户端漏洞"]);
    expect(opened.snapshot?.text).toContain('* menuitem "移动客户端漏洞"');

    // 2. Even if post-action take_snapshot hangs after the click succeeded, click MUST still return ok (not 30s wait_timeout)!
    hangPostSnapshot = true;
    const stillOk = await driver.act(target, { kind: "click", selector: ".ant-cascader-picker" });
    expect(stillOk.sideEffectDelivered).toBe("yes");
    await driver.close();
  });

  it("promotes readonly <input> inside .ant-cascader-picker, dispatches pointerover/mouseenter/mouseover + mousedown/mouseup/click for hover & click cascaders, and scans role=menuitem even with inherited cursor", () => {
    interface EventRecord {
      target: string;
      type: string;
      bubbles: boolean;
    }
    const events: EventRecord[] = [];
    const scrollArgs: unknown[] = [];

    class FakeEvent {
      readonly bubbles: boolean;
      readonly cancelable: boolean;
      constructor(readonly type: string, init: { bubbles?: boolean; cancelable?: boolean } = {}) {
        this.bubbles = init.bubbles !== undefined ? init.bubbles : true;
        this.cancelable = init.cancelable !== undefined ? init.cancelable : true;
      }
    }

    const picker = {
      nodeType: 1,
      tagName: "SPAN",
      className: "ant-cascader-picker",
      isConnected: true,
      clicked: 0,
      focused: 0,
      parentElement: null as unknown,
      children: [] as unknown[],
      getAttribute: () => null,
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ left: 100, top: 200, width: 240, height: 32, right: 340, bottom: 232 }),
      scrollIntoView(opts: unknown) {
        scrollArgs.push(opts);
      },
      focus() {
        this.focused += 1;
      },
      click() {
        this.clicked += 1;
        events.push({ target: "picker", type: "click", bubbles: true });
      },
      dispatchEvent(ev: FakeEvent) {
        events.push({ target: "picker", type: ev.type, bubbles: ev.bubbles });
        return true;
      }
    };

    const readonlyInput = {
      nodeType: 1,
      tagName: "INPUT",
      type: "text",
      readOnly: true,
      className: "ant-input ant-cascader-input",
      isConnected: true,
      parentElement: picker,
      children: [],
      getAttribute: (name: string) => (name === "readonly" ? "" : null),
      hasAttribute: (name: string) => name === "readonly",
      closest: (sel: string) => (sel.includes(".ant-cascader-picker") ? picker : null),
      getBoundingClientRect: () => ({ left: 100, top: 200, width: 240, height: 32, right: 340, bottom: 232 }),
      scrollIntoView() {},
      focus() {},
      click() {
        events.push({ target: "input", type: "click", bubbles: true });
      },
      dispatchEvent(ev: FakeEvent) {
        events.push({ target: "input", type: ev.type, bubbles: ev.bubbles });
        return true;
      }
    };

    let hoverExpanded = false;
    let clickExpanded = false;
    const menuItem = {
      nodeType: 1,
      tagName: "LI",
      className: "ant-cascader-menu-item ant-cascader-menu-item-expand",
      isConnected: true,
      innerText: "移动客户端漏洞",
      textContent: "移动客户端漏洞",
      parentElement: null as unknown,
      children: [],
      getAttribute: (name: string) => (name === "role" ? "menuitem" : null),
      hasAttribute: (name: string) => name === "role",
      closest: () => null,
      getBoundingClientRect: () => ({ left: 100, top: 240, width: 180, height: 32, right: 280, bottom: 272 }),
      scrollIntoView(opts: unknown) {
        scrollArgs.push(opts);
      },
      focus() {},
      click() {
        clickExpanded = true;
        events.push({ target: "menuitem", type: "click", bubbles: true });
      },
      dispatchEvent(ev: FakeEvent) {
        events.push({ target: "menuitem", type: ev.type, bubbles: ev.bubbles });
        if (ev.type === "mouseenter") hoverExpanded = true;
        return true;
      }
    };

    const menuUl = {
      nodeType: 1,
      tagName: "UL",
      className: "ant-cascader-menu",
      isConnected: true,
      parentElement: null as unknown,
      children: [menuItem],
      getAttribute: () => null,
      hasAttribute: () => false,
      setAttribute: () => {},
      removeAttribute: () => {},
      getBoundingClientRect: () => ({ left: 100, top: 240, width: 180, height: 200, right: 280, bottom: 440 })
    };
    menuItem.parentElement = menuUl;
    (menuItem as Record<string, unknown>).setAttribute = () => {};
    (menuItem as Record<string, unknown>).removeAttribute = () => {};

    const fakeBody = {
      nodeType: 1,
      tagName: "BODY",
      className: "",
      isConnected: true,
      parentElement: null,
      children: [menuUl],
      getAttribute: () => null,
      hasAttribute: () => false,
      setAttribute: () => {},
      removeAttribute: () => {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 })
    };
    menuUl.parentElement = fakeBody;

    const fakeDocument = {
      body: fakeBody,
      title: "提交漏洞",
      documentElement: { clientWidth: 1280, clientHeight: 800 },
      querySelectorAll: (sel: string) => (sel === ".ant-cascader-menu-item" ? [menuItem] : [])
    };
    const fakeWindow = {
      innerWidth: 1280,
      innerHeight: 800,
      // Both UL and LI share cursor:pointer (inherited), simulating Ant Design Vue CSS!
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", cursor: "pointer" })
    };

    // 1. buildElementClickScript on readonly <input> promotes to .ant-cascader-picker & scrolls with block:'nearest'
    const uidClickFn = new Function(
      "document",
      "window",
      "location",
      "PointerEvent",
      "MouseEvent",
      `return (${buildElementClickScript("click")});`
    )(fakeDocument, fakeWindow, { href: "https://user.vulbox.com/management/submit/1841" }, FakeEvent, FakeEvent) as (
      el: unknown
    ) => { ok: boolean; promotedToContainer?: boolean };

    const pickerRes = uidClickFn(readonlyInput);
    expect(pickerRes).toMatchObject({ ok: true, promotedToContainer: true });
    expect(picker.clicked).toBe(1);
    expect(scrollArgs[0]).toMatchObject({ block: "nearest" });
    expect(events.filter((e) => e.target === "picker").map((e) => e.type)).toEqual([
      "pointerover",
      "pointerenter",
      "mouseover",
      "mouseenter",
      "mousemove",
      "pointerdown",
      "mousedown",
      "pointerup",
      "mouseup",
      "click"
    ]);

    // 2. buildSelectorPointerActionScript on li.ant-cascader-menu-item triggers BOTH hover (mouseenter) and click!
    const menuClickFn = new Function(
      "document",
      "window",
      "location",
      "PointerEvent",
      "MouseEvent",
      `return (${buildSelectorPointerActionScript(".ant-cascader-menu-item", "click")});`
    )(fakeDocument, fakeWindow, { href: "https://user.vulbox.com/management/submit/1841" }, FakeEvent, FakeEvent) as () => {
      ok: boolean;
    };
    const menuRes = menuClickFn();
    expect(menuRes.ok).toBe(true);
    expect(hoverExpanded).toBe(true);
    expect(clickExpanded).toBe(true);

    // 3. buildDomInteractiveScanScript captures role="menuitem" even when cursor:pointer is inherited from UL!
    const scanFn = new Function(
      "document",
      "window",
      "location",
      `return (${buildDomInteractiveScanScript()});`
    )(fakeDocument, fakeWindow, { href: "https://user.vulbox.com/management/submit/1841" }) as () => {
      ok: boolean;
      items: Array<{ role: string; name?: string }>;
    };
    const scanned = scanFn();
    expect(scanned.ok).toBe(true);
    expect(scanned.items.some((item) => item.role === "menuitem" && item.name === "移动客户端漏洞")).toBe(true);
  });
});
