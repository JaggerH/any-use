import { describe, expect, it } from "vitest";
import { parseTarget } from "@any-use/core";
import {
  BrowserDriver,
  ChromeDevtoolsMcpUpstream,
  buildDomFillScript,
  buildPrepareUploadScript,
  buildRestoreUploadScript,
  buildSelectorPointerActionScript,
  parseSnapshotText,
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

const PAGES_RESULT = {
  pages: [{ id: 7, title: "OPPO SRC", url: "https://security.oppo.com/cn/add", selected: true }]
};

describe("Fix 1: --selector support & Vue/React SPA interactive snapshot refs", () => {
  it("parses editable/clickable/expandable/haspopup/focusable Vue SPA snapshot nodes cleanly", () => {
    const snapshotText = [
      "## Latest page snapshot",
      'uid=1_0 RootWebArea "提交漏洞 - OPPO安全应急响应中心"',
      "  uid=1_1 generic",
      '    uid=1_2 "漏洞标题"',
      '    uid=1_3 textbox "请输入漏洞标题" focusable',
      '    uid=1_4 generic "请选择产品" haspopup="listbox" expandable focusable',
      '    uid=1_5 generic "同意保密协议" clickable',
      '    uid=1_6 generic "漏洞详情" editable focusable multiline',
      '      uid=1_7 "请描述复现步骤"',
      "    uid=1_8 generic focusable",
      '      uid=1_9 "自定义下拉触发器"',
      "    uid=1_10 generic",
      '      uid=1_11 "普通说明文案"',
      '    uid=1_12 button "提交"'
    ].join("\n");

    const parsed = parseSnapshotText(snapshotText);
    const driver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: async (name) => {
        if (name === "list_pages") return textResult("7: OPPO SRC (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
        if (name === "select_page") return textResult("{}");
        if (name === "take_snapshot") return textResult(snapshotText);
        return textResult("{}");
      }
    });

    expect(parsed).toHaveLength(1);
    return driver.snapshot(parseTarget("browser:chrome:7"), { interactive: true }).then((snap) => {
      const refByKey = (key: string): string | undefined =>
        Object.entries(snap.refs).find(([, info]) => info.key === key)?.[0];

      expect(refByKey("1_3")).toBeDefined(); // textbox
      expect(refByKey("1_4")).toBeDefined(); // generic haspopup/expandable
      expect(refByKey("1_5")).toBeDefined(); // generic clickable
      expect(refByKey("1_6")).toBeDefined(); // generic editable multiline
      expect(refByKey("1_8")).toBeDefined(); // leaf focusable generic with child StaticText
      expect(refByKey("1_12")).toBeDefined(); // button
      expect(snap.refs[refByKey("1_8") as string]?.name).toBe("自定义下拉触发器");

      // Plain layout generic & StaticText nodes must NOT receive refs.
      expect(refByKey("1_1")).toBeUndefined();
      expect(refByKey("1_2")).toBeUndefined();
      expect(refByKey("1_7")).toBeUndefined();
      expect(refByKey("1_9")).toBeUndefined();
      expect(refByKey("1_10")).toBeUndefined();
      expect(refByKey("1_11")).toBeUndefined();
      return driver.close();
    });
  });

  it("executes click/dblclick/hover/focus/select/check/uncheck via --selector with click_at fallback caching and element_not_found errors", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let clickAtCalls = 0;

    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "click_at") {
        clickAtCalls += 1;
        return {
          isError: true,
          content: [{ type: "text", text: "Unknown tool: click_at (requires --experimentalVision)" }]
        };
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes('".missing"')) return jsonScriptResult({ ok: false, reason: "not_found" });
        if (fn.includes('"[bad"')) return jsonScriptResult({ ok: false, reason: "invalid_selector", message: "SyntaxError" });
        if (fn.includes("native_select")) return jsonScriptResult({ ok: true, kind: "native_select", value: "high", label: "高危" });
        if (fn.includes("readChecked")) return jsonScriptResult({ ok: true, changed: true, checked: fn.includes("const desired = true;"), tagName: "LABEL" });
        if (fn.includes('const action = "hover";')) return jsonScriptResult({ ok: true, action: "hover", x: 120, y: 80, tagName: "DIV" });
        if (fn.includes('const action = "focus";')) return jsonScriptResult({ ok: true, action: "focus", x: 120, y: 80, tagName: "DIV" });
        if (fn.includes("performClick")) return jsonScriptResult({ ok: true, action: "click", x: 120, y: 80, tagName: "DIV" });
        if (fn.includes("inViewport")) return jsonScriptResult({ ok: true, x: 120, y: 80, inViewport: true, tagName: "DIV" });
        return jsonScriptResult({ ok: true });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:7");

    // First selector click tries click_at, detects unavailable, falls back to DOM click helper.
    const click1 = await driver.act(target, { kind: "click", selector: ".el-select" });
    expect(click1.sideEffectDelivered).toBe("yes");
    expect(click1.data).toMatchObject({ selector: ".el-select", action: "click" });
    expect(clickAtCalls).toBe(1);

    // Second selector click skips click_at (cached unavailable) and runs directly in 1 evaluate_script call.
    const evalsBefore = calls.filter((c) => c.name === "evaluate_script").length;
    const click2 = await driver.act(target, { kind: "dblclick", selector: ".el-select-dropdown__item" });
    expect(click2.sideEffectDelivered).toBe("yes");
    expect(clickAtCalls).toBe(1);
    expect(calls.filter((c) => c.name === "evaluate_script").length - evalsBefore).toBe(1);

    // hover, focus, select, check, uncheck via --selector
    const hovered = await driver.act(target, { kind: "hover", selector: ".tip" });
    expect(hovered.data).toMatchObject({ action: "hover", selector: ".tip" });

    const focused = await driver.act(target, { kind: "focus", selector: '[contenteditable="true"]' });
    expect(focused.data).toMatchObject({ action: "focus", selector: '[contenteditable="true"]' });

    const selected = await driver.act(target, { kind: "select", selector: "select[name=level]", text: "高危" });
    expect(selected.data).toMatchObject({ action: "select", value: "high", label: "高危" });

    const checked = await driver.act(target, { kind: "check", selector: ".agree-checkbox" });
    expect(checked.data).toMatchObject({ action: "check", checked: true });

    const unchecked = await driver.act(target, { kind: "uncheck", selector: ".agree-checkbox" });
    expect(unchecked.data).toMatchObject({ action: "uncheck", checked: false });

    // Missing selector match -> clear not_found (element_not_found) error.
    await expect(driver.act(target, { kind: "click", selector: ".missing" })).rejects.toMatchObject({
      code: "not_found",
      message: expect.stringContaining("element_not_found")
    });

    // Invalid CSS selector -> invalid_argument.
    await expect(driver.act(target, { kind: "click", selector: "[bad" })).rejects.toMatchObject({
      code: "invalid_argument"
    });
    await driver.close();
  });

  it("uses click_at when available on chrome-devtools-mcp", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "evaluate_script") return jsonScriptResult({ ok: true, x: 240, y: 310, inViewport: true, tagName: "DIV" });
      if (name === "click_at") return textResult("Successfully clicked at the coordinates");
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const res = await driver.act(parseTarget("browser:chrome:7"), { kind: "click", selector: ".el-select" });
    expect(res.data).toMatchObject({ tool: "click_at", selector: ".el-select", x: 240, y: 310 });
    expect(calls.find((c) => c.name === "click_at")?.args).toEqual({
      pageId: 7,
      x: 240,
      y: 310,
      includeSnapshot: true
    });
    await driver.close();
  });

  it("strictly serializes selector/value as JSON data literals (zero arbitrary JS injection)", () => {
    const hostileSelector = `'); globalThis.__pwned = true; ('[data-x="1"]`;
    const hostileValue = "`${process.exit(1)}`\"; window.__xss = 1; //";
    const clickScript = buildSelectorPointerActionScript(hostileSelector, "click");
    const fillScript = buildDomFillScript(hostileSelector, hostileValue, "fill");
    expect(clickScript).toContain(`const selector = ${JSON.stringify(hostileSelector)};`);
    expect(fillScript).toContain(`const selector = ${JSON.stringify(hostileSelector)};`);
    expect(fillScript).toContain(`const value = ${JSON.stringify(hostileValue)};`);
    // Both must compile as valid JS function expressions without executing hostile code.
    expect(typeof new Function(`return (${clickScript})`)()).toBe("function");
    expect(typeof new Function(`return (${fillScript})`)()).toBe("function");
  });
});

describe("Fix 2: Reliable background fill on [contenteditable='true'] rich-text editors", () => {
  interface FakeNode {
    nodeType: number;
    tagName?: string;
    type?: string;
    isConnected?: boolean;
    isContentEditable?: boolean;
    value?: string;
    textContent: string;
    innerText?: string;
    firstChild: FakeNode | null;
    children: FakeNode[];
    attributes: Map<string, string>;
    events: Array<{ type: string; bubbles?: boolean; composed?: boolean }>;
    focused?: boolean;
    getAttribute(name: string): string | null;
    setAttribute(name: string, val: string): void;
    removeAttribute(name: string): void;
    hasAttribute(name: string): boolean;
    getBoundingClientRect(): { left: number; top: number; width: number; height: number };
    scrollIntoView(): void;
    focus(): void;
    appendChild(child: FakeNode): FakeNode;
    removeChild(child: FakeNode): FakeNode;
    dispatchEvent(event: { type: string; bubbles?: boolean; composed?: boolean }): boolean;
    querySelector(sel: string): FakeNode | null;
  }

  function makeFakeElement(tagName: string, opts: {
    type?: string;
    contentEditable?: boolean;
    initialText?: string;
    initialValue?: string;
    style?: string;
    child?: FakeNode;
  } = {}): FakeNode {
    const attrs = new Map<string, string>();
    if (opts.contentEditable) attrs.set("contenteditable", "true");
    if (opts.style !== undefined) attrs.set("style", opts.style);
    const children: FakeNode[] = opts.child ? [opts.child] : [];
    const el: FakeNode = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      ...(opts.type !== undefined ? { type: opts.type } : {}),
      isConnected: true,
      isContentEditable: opts.contentEditable === true,
      value: opts.initialValue ?? "",
      get textContent(): string {
        if (this.children.length > 0) return this.children.map((c) => c.textContent).join("\n");
        return this._text ?? "";
      },
      set textContent(val: string) {
        this.children.length = 0;
        this._text = val;
      },
      get innerText(): string {
        return this.textContent;
      },
      get firstChild(): FakeNode | null {
        return this.children[0] ?? null;
      },
      children,
      attributes: attrs,
      events: [],
      focused: false,
      getAttribute(name) { return this.attributes.get(name) ?? null; },
      setAttribute(name, val) { this.attributes.set(name, val); },
      removeAttribute(name) { this.attributes.delete(name); },
      hasAttribute(name) { return this.attributes.has(name); },
      getBoundingClientRect() { return { left: 10, top: 20, width: 400, height: 120 }; },
      scrollIntoView() {},
      focus() { this.focused = true; },
      appendChild(child) { this.children.push(child); return child; },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      dispatchEvent(ev) { this.events.push({ type: ev.type, bubbles: ev.bubbles, composed: ev.composed }); return true; },
      querySelector(sel) {
        if (opts.child && sel.includes("contenteditable") && opts.child.isContentEditable) return opts.child;
        if (opts.child && sel.includes('input[type="file"]') && opts.child.type === "file") return opts.child;
        return null;
      }
    } as FakeNode & { _text?: string };
    (el as unknown as { _text: string })._text = opts.initialText ?? "";
    return el;
  }

  function runHelperInFakeDom<T>(
    scriptSource: string,
    elements: Record<string, FakeNode>,
    options: { execCommandSucceeds?: boolean; rootArg?: FakeNode } = {}
  ): T {
    const makeTextNode = (text: string): FakeNode => ({
      nodeType: 3,
      textContent: text,
      firstChild: null,
      children: [],
      attributes: new Map(),
      events: [],
      getAttribute: () => null,
      setAttribute: () => {},
      removeAttribute: () => {},
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
      scrollIntoView: () => {},
      focus: () => {},
      appendChild: (c) => c,
      removeChild: (c) => c,
      dispatchEvent: () => true,
      querySelector: () => null
    });
    let activeTarget: FakeNode | null = null;
    const fakeDocument = {
      documentElement: { clientWidth: 1280, clientHeight: 800 },
      querySelectorAll(sel: string) {
        const hit = elements[sel];
        return hit ? [hit] : [];
      },
      querySelector(sel: string) {
        if (sel.startsWith('[data-any-use-upload-id="')) {
          const marker = sel.slice('[data-any-use-upload-id="'.length, -2);
          return Object.values(elements).find((el) => el.getAttribute("data-any-use-upload-id") === marker) ?? null;
        }
        return elements[sel] ?? null;
      },
      createRange() {
        return {
          selectNodeContents(node: FakeNode) { activeTarget = node; },
          collapse() {}
        };
      },
      createTextNode(text: string) { return makeTextNode(text); },
      createElement(tag: string) { return makeFakeElement(tag); },
      execCommand(cmd: string, _ui: boolean, value?: string) {
        if (!options.execCommandSucceeds) return false;
        if (cmd === "insertText" && activeTarget) {
          activeTarget.textContent = String(value ?? "");
          return true;
        }
        return false;
      }
    };
    const fakeWindow = {
      innerWidth: 1280,
      innerHeight: 800,
      getComputedStyle: (el: FakeNode) => {
        const style = el.getAttribute("style") ?? "";
        return {
          display: style.includes("display:none") || style.includes("display: none") ? "none" : "block",
          visibility: style.includes("visibility:hidden") ? "hidden" : "visible",
          opacity: "1"
        };
      },
      getSelection: () => ({ removeAllRanges() {}, addRange() {} })
    };
    class FakeEvent {
      bubbles: boolean;
      composed: boolean;
      constructor(readonly type: string, init: { bubbles?: boolean; composed?: boolean } = {}) {
        this.bubbles = Boolean(init.bubbles);
        this.composed = Boolean(init.composed);
      }
    }
    const compiled = new Function(
      "document",
      "window",
      "Event",
      "InputEvent",
      `return (${scriptSource});`
    )(fakeDocument, fakeWindow, FakeEvent, FakeEvent) as (arg?: FakeNode) => T;
    return options.rootArg !== undefined ? compiled(options.rootArg) : compiled();
  }

  it("fills [contenteditable='true'] with multi-line UTF-8 text via DOM fallback and dispatches Vue/React events", () => {
    const editor = makeFakeElement("div", { contentEditable: true, initialText: "旧草稿" });
    const utf8Report = "漏洞标题：越权读取用户数据\n复现步骤：\n1. 登录普通账号\n2. 修改 userId 参数 🚀";

    // Simulate background tab where execCommand returns false -> safe DOM <p> fallback kicks in.
    const result = runHelperInFakeDom<{ ok: boolean; kind: string; verified: boolean; usedFallback: boolean }>(
      buildDomFillScript('[contenteditable="true"]', utf8Report, "fill"),
      { '[contenteditable="true"]': editor },
      { execCommandSucceeds: false }
    );

    expect(result).toMatchObject({ ok: true, kind: "contenteditable", verified: true, usedFallback: true });
    expect(editor.focused).toBe(true);
    expect(editor.textContent).toContain("漏洞标题：越权读取用户数据");
    expect(editor.textContent).toContain("2. 修改 userId 参数 🚀");
    expect(editor.textContent).not.toContain("旧草稿");
    expect(editor.events.map((e) => e.type)).toEqual(["beforeinput", "input", "change"]);
    expect(editor.events.every((e) => e.bubbles && e.composed)).toBe(true);
  });

  it("fills <input> and wrapper-contained [contenteditable='true'] with input/change events", () => {
    const input = makeFakeElement("input", { type: "text", initialValue: "old" });
    const inputRes = runHelperInFakeDom<{ ok: boolean; kind: string; verified: boolean }>(
      buildDomFillScript('input[name="title"]', "XSS in Search", "fill"),
      { 'input[name="title"]': input }
    );
    expect(inputRes).toMatchObject({ ok: true, kind: "input", verified: true });
    expect(input.value).toBe("XSS in Search");
    expect(input.events.map((e) => e.type)).toEqual(["input", "change"]);

    const innerEditor = makeFakeElement("div", { contentEditable: true });
    const wrapper = makeFakeElement("div", { child: innerEditor });
    const wrapperRes = runHelperInFakeDom<{ ok: boolean; kind: string; verified: boolean }>(
      buildDomFillScript(".w-e-text-container", "Line 1\nLine 2", "fill"),
      { ".w-e-text-container": wrapper },
      { execCommandSucceeds: true }
    );
    expect(wrapperRes).toMatchObject({ ok: true, kind: "contenteditable", verified: true });
    expect(innerEditor.textContent).toBe("Line 1\nLine 2");
  });

  it("routes generic [editable] ref directly to DOM fill and falls back on non-input fill error", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        return textResult(
          [
            'uid=1_0 RootWebArea "Form"',
            '  uid=1_1 generic "详情" editable focusable multiline',
            '  uid=1_2 textbox "富文本"',
            '  uid=1_3 combobox "自定义下拉"'
          ].join("\n")
        );
      }
      if (name === "fill") {
        return {
          isError: true,
          content: [{ type: "text", text: "Failed to interact with element: Element is not an <input>, <textarea>" }]
        };
      }
      if (name === "evaluate_script") {
        return jsonScriptResult({ ok: true, kind: "contenteditable", verified: true, length: 12 });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:7");
    await driver.snapshot(target, {});

    // @e1 is generic [editable] -> goes straight to evaluate_script with args: ["1_1"] (no failing native fill).
    const r1 = await driver.act(target, { kind: "fill", ref: "@e1", text: "Hello 富文本" });
    expect(r1.sideEffectDelivered).toBe("yes");
    expect(r1.data).toMatchObject({ tool: "evaluate_script", fieldKind: "contenteditable", verified: true });
    expect(calls.filter((c) => c.name === "fill")).toHaveLength(0);
    expect(calls.filter((c) => c.name === "evaluate_script").at(-1)?.args).toMatchObject({ pageId: 7, args: ["1_1"] });

    // @e2 is textbox -> also goes straight to React-safe evaluate_script with args: ["1_2"] (0 failing fill calls).
    const r2 = await driver.act(target, { kind: "fill", ref: "@e2", text: "Fallback text" });
    expect(r2.sideEffectDelivered).toBe("yes");
    expect(r2.data).toMatchObject({ tool: "evaluate_script", fieldKind: "contenteditable", verified: true });
    expect(calls.filter((c) => c.name === "fill")).toHaveLength(0);
    expect(calls.filter((c) => c.name === "evaluate_script").at(-1)?.args).toMatchObject({
      pageId: 7,
      args: ["1_2"]
    });

    // @e3 is combobox -> tries native fill, gets non-input error, automatically falls back to evaluate_script with args: ["1_3"].
    const r3 = await driver.act(target, { kind: "fill", ref: "@e3", text: "Option A" });
    expect(r3.sideEffectDelivered).toBe("yes");
    expect(r3.data).toMatchObject({ tool: "evaluate_script", fieldKind: "contenteditable", verified: true });
    expect(calls.filter((c) => c.name === "fill")).toHaveLength(1);
    expect(calls.filter((c) => c.name === "evaluate_script").at(-1)?.args).toMatchObject({
      pageId: 7,
      args: ["1_3"]
    });
    await driver.close();
  });
});

describe("Fix 3: Bulletproof act upload with --selector and hidden <input type='file'>", () => {
  it("unhides display:none file input, resolves uid via verbose snapshot, calls upload_file, and restores original styles even on error", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let currentMarker = "";
    let failUpload = false;

    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        const markerMatch = /const marker = "(__any_use_upload_[^"]+)";/.exec(fn);
        if (fn.includes("data-any-use-upload-orig") && fn.includes("setAttribute")) {
          currentMarker = markerMatch?.[1] ?? "";
          return jsonScriptResult({ ok: true, marker: currentMarker, isFileInput: true, wasHidden: true, tagName: "INPUT" });
        }
        if (fn.includes("removeAttribute(\"data-any-use-upload-id\")")) {
          return jsonScriptResult({ ok: true, restored: true });
        }
        return jsonScriptResult({ ok: true });
      }
      if (name === "take_snapshot") {
        return textResult(`uid=2_0 RootWebArea "OPPO"\n  uid=2_9 button "${currentMarker}"`);
      }
      if (name === "upload_file") {
        if (failUpload) {
          return { isError: true, content: [{ type: "text", text: "Permission denied: outside filesystem-root" }] };
        }
        return textResult("File uploaded from /tmp/poc.png.");
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:7");

    const uploaded = await driver.act(target, {
      kind: "upload",
      selector: 'input[type="file"]',
      paths: ["/tmp/poc.png"]
    });
    expect(uploaded.sideEffectDelivered).toBe("yes");
    expect(uploaded.data).toMatchObject({
      tool: "upload_file",
      selector: 'input[type="file"]',
      uid: "2_9",
      unhidden: true,
      paths: ["/tmp/poc.png"]
    });
    expect(calls.find((c) => c.name === "take_snapshot")?.args).toEqual({ pageId: 7, verbose: true });
    expect(calls.find((c) => c.name === "upload_file")?.args).toEqual({
      pageId: 7,
      uid: "2_9",
      filePaths: ["/tmp/poc.png"],
      includeSnapshot: true
    });
    // Restore script ran in finally after upload_file.
    expect(calls.at(-1)?.name).toBe("evaluate_script");
    expect(String(calls.at(-1)?.args.function ?? "")).toContain("removeAttribute(\"data-any-use-upload-id\")");

    // Even when upload_file fails, finally STILL restores the hidden input's original inline styles!
    failUpload = true;
    const callsBefore = calls.length;
    await expect(
      driver.act(target, { kind: "upload", selector: 'input[type="file"]', paths: ["/etc/passwd"] })
    ).rejects.toMatchObject({ code: "permission_denied" });
    const tailCalls = calls.slice(callsBefore);
    expect(tailCalls.at(-1)?.name).toBe("evaluate_script");
    expect(String(tailCalls.at(-1)?.args.function ?? "")).toContain("removeAttribute(\"data-any-use-upload-id\")");
    await driver.close();
  });

  it("falls back to associated hidden <input type='file'> when --ref button upload_file does not trigger file chooser", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let currentMarker = "";
    let uploadAttempt = 0;

    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        if (currentMarker !== "") {
          return textResult(`uid=3_0 RootWebArea "OPPO"\n  uid=3_5 button "${currentMarker}"`);
        }
        return textResult('uid=1_0 RootWebArea "OPPO"\n  uid=1_29 button "上传文件"');
      }
      if (name === "upload_file") {
        uploadAttempt += 1;
        if (uploadAttempt === 1) {
          return {
            isError: true,
            content: [{ type: "text", text: "Failed to upload file. The element could not accept the file directly, and clicking it did not trigger a file chooser." }]
          };
        }
        return textResult("File uploaded from /tmp/poc.png.");
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        const markerMatch = /const marker = "(__any_use_upload_[^"]+)";/.exec(fn);
        if (markerMatch !== null && fn.includes("findFileInput")) {
          currentMarker = markerMatch[1] as string;
          return jsonScriptResult({ ok: true, marker: currentMarker, isFileInput: true, wasHidden: true, tagName: "INPUT" });
        }
        return jsonScriptResult({ ok: true, restored: true });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:7");
    await driver.snapshot(target, {});

    const res = await driver.act(target, { kind: "upload", ref: "@e1", paths: ["/tmp/poc.png"] });
    expect(res.sideEffectDelivered).toBe("yes");
    expect(res.data).toMatchObject({ tool: "upload_file", uid: "3_5", unhidden: true, paths: ["/tmp/poc.png"] });
    expect(uploadAttempt).toBe(2);
    expect(calls.filter((c) => c.name === "upload_file").map((c) => c.args.uid)).toEqual(["1_29", "3_5"]);
    await driver.close();
  });

  it("prepares and restores a hidden <input type='file'> preserving original inline style and attributes", () => {
    const attrs = new Map<string, string>([
      ["style", "display:none;color:red"],
      ["aria-label", "原附件"]
    ]);
    const styleProps = new Map<string, string>();
    const fakeInput = {
      tagName: "INPUT",
      type: "file",
      isConnected: true,
      style: {
        setProperty(k: string, v: string) { styleProps.set(k, v); attrs.set("style", `${k}:${v}`); }
      },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => { attrs.set(k, v); },
      removeAttribute: (k: string) => { attrs.delete(k); },
      hasAttribute: (k: string) => attrs.has(k),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 })
    };
    const fakeDoc = {
      querySelectorAll: () => [fakeInput],
      querySelector: (sel: string) => (sel.includes("marker-1") ? fakeInput : null)
    };
    const fakeWin = {
      getComputedStyle: () => ({ display: "none", visibility: "visible", opacity: "1" })
    };
    const prepFn = new Function("document", "window", `return (${buildPrepareUploadScript('input[type="file"]', "marker-1")})`)(fakeDoc, fakeWin) as () => { ok: boolean; wasHidden: boolean };
    const prep = prepFn();
    expect(prep).toMatchObject({ ok: true, wasHidden: true });
    expect(attrs.get("aria-label")).toBe("marker-1");
    expect(styleProps.get("display")).toBe("block");
    expect(styleProps.get("left")).toBe("0");
    expect(styleProps.get("top")).toBe("0");
    expect(styleProps.get("pointer-events")).toBe("none");

    const restoreFn = new Function("document", `return (${buildRestoreUploadScript("marker-1")})`)(fakeDoc) as () => { ok: boolean; restored: boolean };
    const restored = restoreFn();
    expect(restored).toEqual({ ok: true, restored: true });
    expect(attrs.get("style")).toBe("display:none;color:red");
    expect(attrs.get("aria-label")).toBe("原附件");
    expect(attrs.has("data-any-use-upload-id")).toBe(false);
    expect(attrs.has("data-any-use-upload-orig")).toBe(false);
  });
});

describe("Fix 4: Bounded select_page + take_screenshot timeouts never reset --autoConnect", () => {
  it("caps select_page at 5s and take_screenshot at 15s and returns wait_timeout without resetting caller when select_page stalls", async () => {
    let factoryCalls = 0;
    const closedFlags: boolean[] = [];

    const upstream = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: "node",
      args: [],
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      timeoutMs: 60,
      callerFactory: async () => {
        const idx = closedFlags.length;
        closedFlags.push(false);
        factoryCalls += 1;
        const call: McpToolCaller = async (name) => {
          if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add)", PAGES_RESULT);
          if (name === "select_page") {
            return new Promise<McpToolResult>(() => {
              /* simulates occluded Windows Chrome hanging on bringToFront */
            });
          }
          return textResult("{}");
        };
        return Object.assign(call, {
          close: async () => { closedFlags[idx] = true; }
        });
      }
    });

    await expect(
      upstream.screenshot({ surface: "browser", browser: "chrome", tabId: "7" }, {})
    ).rejects.toMatchObject({
      code: "wait_timeout",
      retryable: true,
      sideEffectDelivered: "no"
    });
    expect(factoryCalls).toBe(1);
    expect(closedFlags[0]).toBe(false);
    await upstream.close();
  });
});
