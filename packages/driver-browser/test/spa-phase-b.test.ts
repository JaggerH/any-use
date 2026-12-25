import { describe, expect, it } from "vitest";
import {
  AnyRouter,
  computeAddedInteractiveRefs,
  parseTarget,
  type A11yNode
} from "@any-use/core";
import {
  BrowserDriver,
  ChromeDevtoolsMcpUpstream,
  SOM_OVERLAY_ID,
  buildDomFillScript,
  buildDomSelectorCheckScript,
  buildSomOverlayInjectScript,
  buildSomOverlayRemoveScript,
  normalizeBrowserKey,
  type McpToolCaller,
  type McpToolResult
} from "../src/index.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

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

describe("Phase B1: Slate.js / WangEditor [contenteditable='true'] AST sync & zero type duplication", () => {
  interface FakeEventInit {
    bubbles?: boolean;
    cancelable?: boolean;
    composed?: boolean;
    inputType?: string;
    data?: string | null;
    clipboardData?: FakeDataTransfer;
  }

  class FakeDataTransfer {
    private readonly store = new Map<string, string>();
    setData(type: string, val: string): void {
      this.store.set(type, val);
    }
    getData(type: string): string {
      return this.store.get(type) ?? "";
    }
  }

  class FakeDomEvent {
    readonly bubbles: boolean;
    readonly cancelable: boolean;
    readonly composed: boolean;
    readonly inputType?: string;
    readonly data?: string | null;
    readonly clipboardData?: FakeDataTransfer;
    defaultPrevented = false;
    constructor(readonly type: string, init: FakeEventInit = {}) {
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.composed = Boolean(init.composed);
      if (init.inputType !== undefined) this.inputType = init.inputType;
      if (init.data !== undefined) this.data = init.data;
      if (init.clipboardData !== undefined) this.clipboardData = init.clipboardData;
    }
    preventDefault(): void {
      if (this.cancelable) this.defaultPrevented = true;
    }
  }

  function makeEditableHarness(options: {
    initialText?: string;
    onPaste?: (ev: FakeDomEvent, el: ReturnType<typeof makeEditableHarness>["editor"]) => void;
    onBeforeInput?: (ev: FakeDomEvent, el: ReturnType<typeof makeEditableHarness>["editor"]) => void;
    execCommand?: (cmd: string, val?: string, el?: ReturnType<typeof makeEditableHarness>["editor"]) => boolean;
  } = {}) {
    const dispatched: string[] = [];
    const execCalls: Array<{ cmd: string; val?: string }> = [];
    let selectAllCalled = false;
    let selectionChangeCount = 0;

    interface FakeChild {
      nodeType: number;
      tagName?: string;
      textContent: string;
      children: FakeChild[];
      appendChild(c: FakeChild): FakeChild;
    }

    const makeTextNode = (text: string): FakeChild => ({
      nodeType: 3,
      textContent: text,
      children: [],
      appendChild(c) {
        this.children.push(c);
        return c;
      }
    });

    const makeChildEl = (tag: string): FakeChild => ({
      nodeType: 1,
      tagName: tag.toUpperCase(),
      children: [],
      get textContent(): string {
        return this.children.map((c) => c.textContent).join("");
      },
      set textContent(v: string) {
        this.children = [makeTextNode(v)];
      },
      appendChild(c) {
        this.children.push(c);
        return c;
      }
    });

    let rawText = options.initialText ?? "";
    const children: FakeChild[] = rawText !== "" ? [makeTextNode(rawText)] : [];

    const editor = {
      nodeType: 1,
      tagName: "DIV",
      isConnected: true,
      isContentEditable: true,
      children,
      focused: false,
      get firstChild(): FakeChild | null {
        return this.children[0] ?? null;
      },
      get textContent(): string {
        if (this.children.length > 0) return this.children.map((c) => c.textContent).join("\n");
        return rawText;
      },
      set textContent(val: string) {
        rawText = val;
        this.children.length = 0;
        if (val !== "") this.children.push(makeTextNode(val));
      },
      get innerText(): string {
        return this.textContent;
      },
      getAttribute(name: string): string | null {
        return name === "contenteditable" ? "true" : null;
      },
      hasAttribute(name: string): boolean {
        return name === "contenteditable";
      },
      getBoundingClientRect() {
        return { left: 10, top: 20, width: 600, height: 200 };
      },
      scrollIntoView() {},
      focus() {
        this.focused = true;
      },
      appendChild(c: FakeChild) {
        this.children.push(c);
        return c;
      },
      removeChild(c: FakeChild) {
        const idx = this.children.indexOf(c);
        if (idx >= 0) this.children.splice(idx, 1);
        return c;
      },
      querySelector: () => null,
      dispatchEvent(ev: FakeDomEvent): boolean {
        dispatched.push(ev.type);
        if (ev.type === "paste" && options.onPaste) options.onPaste(ev, editor);
        if (ev.type === "beforeinput" && options.onBeforeInput) options.onBeforeInput(ev, editor);
        return !ev.defaultPrevented;
      }
    };

    const fakeDocument = {
      documentElement: { clientWidth: 1280, clientHeight: 800 },
      querySelectorAll(sel: string) {
        return sel === '[contenteditable="true"]' ? [editor] : [];
      },
      querySelector(sel: string) {
        return sel === '[contenteditable="true"]' ? editor : null;
      },
      createRange() {
        return {
          selectNodeContents() {},
          collapse() {}
        };
      },
      createTextNode: makeTextNode,
      createElement: makeChildEl,
      dispatchEvent(ev: FakeDomEvent) {
        if (ev.type === "selectionchange") selectionChangeCount += 1;
        return true;
      },
      execCommand(cmd: string, _ui: boolean, val?: string): boolean {
        execCalls.push({ cmd, ...(val !== undefined ? { val } : {}) });
        if (options.execCommand) return options.execCommand(cmd, val, editor);
        return false;
      }
    };

    const fakeWindow = {
      innerWidth: 1280,
      innerHeight: 800,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      getSelection: () => ({
        selectAllChildren() {
          selectAllCalled = true;
        },
        removeAllRanges() {},
        addRange() {}
      })
    };

    function run<T>(script: string): T {
      const fn = new Function(
        "document",
        "window",
        "Event",
        "InputEvent",
        "ClipboardEvent",
        "DataTransfer",
        `return (${script});`
      )(fakeDocument, fakeWindow, FakeDomEvent, FakeDomEvent, FakeDomEvent, FakeDataTransfer) as () => T;
      return fn();
    }

    return {
      editor,
      dispatched,
      execCalls,
      get selectAllCalled() {
        return selectAllCalled;
      },
      get selectionChangeCount() {
        return selectionChangeCount;
      },
      run
    };
  }

  it("syncs Slate.js / WangEditor internal AST via ClipboardEvent('paste') with real DataTransfer and ignores raw DOM mutations", () => {
    const slateModel = { text: "", pasteCount: 0 };
    const harness = makeEditableHarness({
      onPaste(ev, el) {
        ev.preventDefault();
        slateModel.pasteCount += 1;
        const pasted = ev.clipboardData?.getData("text/plain") ?? "";
        slateModel.text = pasted;
        // Slate reconciles DOM from its internal AST model.
        el.textContent = slateModel.text;
      }
    });

    const pocText = "漏洞类型：逻辑越权\n复现步骤：\n1. 请求 /api/v1/user\n2. 替换 uid 参数";
    const result = harness.run<{
      ok: boolean;
      kind: string;
      astSync: string;
      verified: boolean;
      usedFallback: boolean;
    }>(buildDomFillScript('[contenteditable="true"]', pocText, "fill"));

    expect(result).toMatchObject({
      ok: true,
      kind: "contenteditable",
      astSync: "paste",
      verified: true,
      usedFallback: false
    });
    expect(harness.editor.focused).toBe(true);
    expect(harness.selectAllCalled).toBe(true);
    expect(harness.selectionChangeCount).toBe(1);
    expect(slateModel.pasteCount).toBe(1);
    expect(slateModel.text).toBe(pocText);
    expect(harness.editor.textContent).toBe(pocText);
    // Must NOT fall through to beforeinput or execCommand after paste was consumed!
    expect(harness.dispatched).toEqual(["paste"]);
    expect(harness.execCalls).toHaveLength(0);
  });

  it("falls back cleanly on plain [contenteditable='true'] without a paste listener", () => {
    const harness = makeEditableHarness({
      execCommand(cmd, val, el) {
        if (cmd === "insertText" && el) {
          el.textContent = String(val ?? "");
          return true;
        }
        return false;
      }
    });

    const result = harness.run<{
      ok: boolean;
      kind: string;
      astSync: string;
      verified: boolean;
      usedFallback: boolean;
    }>(buildDomFillScript('[contenteditable="true"]', "Plain editor body", "fill"));

    expect(result).toMatchObject({
      ok: true,
      kind: "contenteditable",
      astSync: "execCommand",
      verified: true,
      usedFallback: false
    });
    expect(harness.editor.textContent).toBe("Plain editor body");
    expect(harness.execCalls).toEqual([{ cmd: "insertText", val: "Plain editor body" }]);
  });

  it("never duplicates text on act type across paste-listening, beforeinput-listening, and plain contenteditable editors", () => {
    // 1) Slate/WangEditor handling paste
    const slate = { text: "Hello " };
    const pasteHarness = makeEditableHarness({
      initialText: "Hello ",
      onPaste(ev, el) {
        ev.preventDefault();
        slate.text += ev.clipboardData?.getData("text/plain") ?? "";
        el.textContent = slate.text;
      }
    });
    const r1 = pasteHarness.run<{ ok: boolean; astSync: string }>(
      buildDomFillScript('[contenteditable="true"]', "World", "type")
    );
    expect(r1).toMatchObject({ ok: true, astSync: "paste" });
    expect(slate.text).toBe("Hello World");
    expect(pasteHarness.execCalls).toHaveLength(0);

    // 2) Editor handling beforeinput (no paste handler): must NOT also run execCommand!
    const biHarness = makeEditableHarness({
      initialText: "Step 1: ",
      onBeforeInput(ev, el) {
        ev.preventDefault();
        el.textContent = el.textContent + String(ev.data ?? "");
      },
      execCommand(_cmd, val, el) {
        if (el) el.textContent = el.textContent + String(val ?? "");
        return true;
      }
    });
    const r2 = biHarness.run<{ ok: boolean; astSync: string }>(
      buildDomFillScript('[contenteditable="true"]', "login", "type")
    );
    expect(r2).toMatchObject({ ok: true, astSync: "beforeinput" });
    expect(biHarness.editor.textContent).toBe("Step 1: login");
    expect(biHarness.execCalls).toHaveLength(0);

    // 3) Plain contenteditable handled by execCommand: must NOT also run DOM fallback!
    const plainHarness = makeEditableHarness({
      initialText: "Note: ",
      execCommand(cmd, val, el) {
        if (cmd === "insertText" && el) {
          el.textContent = el.textContent + String(val ?? "");
          return true;
        }
        return false;
      }
    });
    const r3 = plainHarness.run<{ ok: boolean; astSync: string; usedFallback: boolean }>(
      buildDomFillScript('[contenteditable="true"]', "once only", "type")
    );
    expect(r3).toMatchObject({ ok: true, astSync: "execCommand", usedFallback: false });
    expect(plainHarness.editor.textContent).toBe("Note: once only");
  });

  it("clears non-empty contenteditable via cross-OS selectAllChildren + real CDP Backspace before paste, and routes textbox [editable] refs directly to domFill", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let evalPass = 0;

    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        return textResult(
          [
            'uid=1_0 RootWebArea "OPPO"',
            '  uid=1_6 textbox "漏洞详情" editable focusable multiline'
          ].join("\n")
        );
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("buildDomInteractiveScanScript") || fn.includes("MAX_VISIT")) {
          return jsonScriptResult({ ok: true, items: [] });
        }
        evalPass += 1;
        if (evalPass === 1) {
          return jsonScriptResult({ ok: true, kind: "contenteditable", needsCdpClear: true, length: 9, tagName: "DIV" });
        }
        return jsonScriptResult({ ok: true, kind: "contenteditable", astSync: "paste", verified: true, usedFallback: false, length: 24, tagName: "DIV" });
      }
      if (name === "press_key") return textResult("Successfully pressed key: Backspace");
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:7");
    await driver.snapshot(target, {});

    const res = await driver.act(target, { kind: "fill", ref: "@e1", text: "Clean replacement report" });
    expect(res.sideEffectDelivered).toBe("yes");
    expect(res.data).toMatchObject({ tool: "evaluate_script", fieldKind: "contenteditable", astSync: "paste", verified: true });
    // Must NEVER call native fill on WangEditor's textbox [editable] ref.
    expect(calls.filter((c) => c.name === "fill")).toHaveLength(0);
    // Must clear via real CDP Backspace (cross-OS) between selectAll pass and paste pass.
    const pressCall = calls.find((c) => c.name === "press_key");
    expect(pressCall?.args).toEqual({ pageId: 7, key: "Backspace", includeSnapshot: false });
    await driver.close();
  });
});

describe("Phase B2: Modifier key normalization & bounded press_key timeout", () => {
  it("normalizes modifier aliases and fixes uppercase single-letter combos without breaking Shift combos or standalone keys", () => {
    expect(normalizeBrowserKey("Ctrl+a")).toBe("Control+a");
    expect(normalizeBrowserKey("Control+A")).toBe("Control+a");
    expect(normalizeBrowserKey("Ctrl+V")).toBe("Control+v");
    expect(normalizeBrowserKey("Control+v")).toBe("Control+v");
    expect(normalizeBrowserKey("Cmd+C")).toBe("Meta+c");
    expect(normalizeBrowserKey("Command+a")).toBe("Meta+a");
    expect(normalizeBrowserKey("Super+L")).toBe("Meta+l");
    expect(normalizeBrowserKey("Win+R")).toBe("Meta+r");
    expect(normalizeBrowserKey("Opt+Backspace")).toBe("Alt+Backspace");
    expect(normalizeBrowserKey("Option+F")).toBe("Alt+f");
    expect(normalizeBrowserKey("Cmd+Shift+Z")).toBe("Meta+Shift+Z");
    expect(normalizeBrowserKey("Control+Shift+A")).toBe("Control+Shift+A");
    expect(normalizeBrowserKey("Shift+A")).toBe("Shift+A");
    expect(normalizeBrowserKey("A")).toBe("A");
    expect(normalizeBrowserKey("esc")).toBe("Escape");
    expect(normalizeBrowserKey("ESC")).toBe("Escape");
    expect(normalizeBrowserKey("del")).toBe("Delete");
    expect(normalizeBrowserKey("return")).toBe("Enter");
    expect(normalizeBrowserKey("space")).toBe("Space");
    expect(normalizeBrowserKey("spacebar")).toBe("Space");
    expect(normalizeBrowserKey("Control++")).toBe("Control++");
  });

  it("sends normalized key to press_key with bounded <=10s timeout", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown>; timeoutMs?: number }> = [];
    const caller: McpToolCaller = async (name, args = {}, opts) => {
      calls.push({ name, args, ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "press_key") return textResult("Successfully pressed key: Control+a");
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller, timeoutMs: 30_000 });
    const target = parseTarget("browser:chrome:7");

    await driver.act(target, { kind: "press", key: "Ctrl+A" });
    await driver.act(target, { kind: "press", key: "esc" });
    await driver.act(target, { kind: "press", key: "Cmd+Shift+Z" });

    const pressCalls = calls.filter((c) => c.name === "press_key");
    expect(pressCalls.map((c) => c.args.key)).toEqual(["Control+a", "Escape", "Meta+Shift+Z"]);
    for (const pc of pressCalls) {
      expect(pc.timeoutMs).toBe(10_000);
    }
    await driver.close();
  });
});

describe("Phase B3: Batch postSnapshot modes, wait --selector, and lightweight delayMs", () => {
  it("skips intermediate post-snapshots and waitForStableDom in batch (postSnapshot:'final' vs 'none' vs 'each')", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        return textResult('uid=1_0 RootWebArea "OPPO"\n  uid=1_1 textbox "标题" value="Filled"\n  uid=1_2 button "提交"');
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("MAX_VISIT")) return jsonScriptResult({ ok: true, items: [] });
        return jsonScriptResult({ ok: true, kind: "input", verified: true, length: 6, tagName: "INPUT" });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const router = new AnyRouter({ sleep: async () => {} });
    router.registerDriver(driver);

    const steps = [
      { op: "act" as const, request: { kind: "fill", selector: 'input[name="title"]', text: "Vuln 1" } },
      { op: "act" as const, request: { kind: "fill", selector: 'input[name="product"]', text: "ColorOS" } },
      { op: "wait" as const, delayMs: 120 },
      { op: "act" as const, request: { kind: "fill", selector: '[contenteditable="true"]', text: "PoC body" } }
    ];

    // 1. Default postSnapshot: "final"
    const finalBatch = await router.batch("browser:chrome:7", { steps });
    expect(finalBatch.ok).toBe(true);
    if (!finalBatch.ok) return;
    expect(finalBatch.data?.completed).toBe(4);
    expect(finalBatch.snapshot?.text).toContain('button "提交"');
    expect(finalBatch.data?.snapshot?.text).toContain('button "提交"');
    const fillEvals = calls.filter((c) => c.name === "evaluate_script" && !String(c.args.function ?? "").includes("MAX_VISIT"));
    expect(fillEvals).toHaveLength(3);
    // Intermediate fills skip waitForStableDom; final step runs normally and triggers 1 post-batch snapshot!
    expect(fillEvals[0]?.args.waitForStableDom).toBe(false);
    expect(fillEvals[1]?.args.waitForStableDom).toBe(false);
    expect(fillEvals[2]?.args.waitForStableDom).toBe(true);
    expect(calls.filter((c) => c.name === "take_snapshot")).toHaveLength(1);

    // 2. Explicit postSnapshot: "none" -> zero take_snapshot calls and waitForStableDom:false on ALL acts!
    calls.length = 0;
    const noneBatch = await router.batch("browser:chrome:7", { postSnapshot: "none", steps });
    expect(noneBatch.ok).toBe(true);
    if (noneBatch.ok) {
      expect(noneBatch.snapshot).toBeUndefined();
      expect(noneBatch.data?.snapshot).toBeUndefined();
    }
    const noneFillEvals = calls.filter((c) => c.name === "evaluate_script");
    expect(noneFillEvals.every((c) => c.args.waitForStableDom === false)).toBe(true);
    expect(calls.filter((c) => c.name === "take_snapshot")).toHaveLength(0);

    // 3. Reject delayMs > 10_000ms
    const tooLong = await router.batch("browser:chrome:7", {
      steps: [{ op: "wait", delayMs: 25_000 }]
    });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error.code).toBe("invalid_argument");

    await router.close();
  });

  it("polls wait --selector cheaply via evaluate_script without taking any take_snapshot", async () => {
    let now = 0;
    let pollCount = 0;
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "evaluate_script") {
        pollCount += 1;
        if (String(args.function ?? "").includes("[bad")) {
          return jsonScriptResult({ ok: false, reason: "invalid_selector", message: "SyntaxError" });
        }
        return jsonScriptResult({ ok: true, matched: pollCount >= 3, visible: pollCount >= 3 });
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

    const res = await driver.wait(target, { selector: ".option-list .option", timeoutMs: 1_000, pollIntervalMs: 50 });
    expect(res).toMatchObject({
      satisfied: true,
      matched: { selector: ".option-list .option" }
    });
    expect(pollCount).toBe(3);
    expect(calls.filter((c) => c.name === "take_snapshot")).toHaveLength(0);
    expect(calls.filter((c) => c.name === "evaluate_script").every((c) => c.args.waitForStableDom === false)).toBe(true);

    // Invalid CSS selector fails fast with invalid_argument.
    await expect(driver.wait(target, { selector: "[bad", timeoutMs: 500 })).rejects.toMatchObject({
      code: "invalid_argument"
    });

    // Verify helper script compiles cleanly as a valid JS function.
    expect(typeof new Function(`return (${buildDomSelectorCheckScript(".option-list .option")})`)()).toBe("function");
    await driver.close();
  });
});

describe("Phase B4: Custom dropdown click incremental new-options diff (* markers & addedRefs)", () => {
  it("computes addedRefs and tags newly revealed interactive lines with * in computeAddedInteractiveRefs", () => {
    const before: A11yNode[] = [
      {
        role: "RootWebArea",
        name: "OPPO",
        children: [
          { role: "textbox", name: "漏洞标题", key: "1_1" },
          { role: "clickable", name: "请选择严重程度", key: "dom:dom-1", interactive: true }
        ]
      }
    ];
    const after: A11yNode[] = [
      {
        role: "RootWebArea",
        name: "OPPO",
        children: [
          { role: "textbox", name: "漏洞标题", key: "1_1" },
          { role: "clickable", name: "请选择严重程度", key: "dom:dom-1", interactive: true },
          { role: "clickable", name: "高危", key: "dom:dom-2", interactive: true },
          { role: "clickable", name: "中危", key: "dom:dom-3", interactive: true }
        ]
      }
    ];

    const driver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: async () => textResult("{}")
    });
    void driver;

    // Directly test pure diff function via BrowserDriver end-to-end below + unit check here:
    const prevSnap = {
      version: 1 as const,
      entries: [
        { id: "k0", parentId: null, depth: 1, text: '- RootWebArea "OPPO"', role: "RootWebArea", name: "OPPO" },
        { id: "key:1_1", parentId: "k0", depth: 2, text: '- textbox "漏洞标题" [ref=@e1]', role: "textbox", name: "漏洞标题", key: "1_1", ref: "@e1" },
        { id: "key:dom:dom-1", parentId: "k0", depth: 2, text: '- clickable "请选择严重程度" [ref=@e2]', role: "clickable", name: "请选择严重程度", key: "dom:dom-1", ref: "@e2" }
      ]
    };
    const curBuilt = {
      text: [
        '- RootWebArea "OPPO"',
        '  - textbox "漏洞标题" [ref=@e1]',
        '  - clickable "请选择严重程度" [ref=@e2]',
        '  - clickable "高危" [ref=@e3]',
        '  - clickable "中危" [ref=@e4]'
      ].join("\n"),
      treeDiff: false,
      refs: {
        "@e1": { role: "textbox", name: "漏洞标题", key: "1_1" },
        "@e2": { role: "clickable", name: "请选择严重程度", key: "dom:dom-1" },
        "@e3": { role: "clickable", name: "高危", key: "dom:dom-2" },
        "@e4": { role: "clickable", name: "中危", key: "dom:dom-3" }
      },
      nodeCount: 5,
      truncated: false,
      hiddenCount: 0,
      state: {
        version: 1 as const,
        entries: [
          { id: "k0", parentId: null, depth: 1, text: '- RootWebArea "OPPO"', role: "RootWebArea", name: "OPPO" },
          { id: "key:1_1", parentId: "k0", depth: 2, text: '- textbox "漏洞标题" [ref=@e1]', role: "textbox", name: "漏洞标题", key: "1_1", ref: "@e1" },
          { id: "key:dom:dom-1", parentId: "k0", depth: 2, text: '- clickable "请选择严重程度" [ref=@e2]', role: "clickable", name: "请选择严重程度", key: "dom:dom-1", ref: "@e2" },
          { id: "key:dom:dom-2", parentId: "k0", depth: 2, text: '- clickable "高危" [ref=@e3]', role: "clickable", name: "高危", key: "dom:dom-2", ref: "@e3" },
          { id: "key:dom:dom-3", parentId: "k0", depth: 2, text: '- clickable "中危" [ref=@e4]', role: "clickable", name: "中危", key: "dom:dom-3", ref: "@e4" }
        ]
      }
    };
    void before;
    void after;
    const { addedRefs, annotatedText } = computeAddedInteractiveRefs(prevSnap, curBuilt);
    expect(Object.keys(addedRefs)).toEqual(["@e3", "@e4"]);
    expect(addedRefs["@e3"]?.name).toBe("高危");
    expect(addedRefs["@e4"]?.name).toBe("中危");
    expect(annotatedText).toContain('  - clickable "请选择严重程度" [ref=@e2]');
    expect(annotatedText).toContain('  * clickable "高危" [ref=@e3]');
    expect(annotatedText).toContain('  * clickable "中危" [ref=@e4]');
  });

  it("surfaces newly revealed Vue dropdown options inside click result with ZERO extra snapshot round-trips", async () => {
    let dropdownOpen = false;
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        return textResult('uid=1_0 RootWebArea "OPPO"\n  uid=1_1 textbox "漏洞标题"\n  uid=1_2 button "提交"');
      }
      if (name === "click_at") {
        return { isError: true, content: [{ type: "text", text: "MCP error -32602: Tool click_at disabled" }] };
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("MAX_VISIT")) {
          const base = [
            { refId: "dom-1", role: "clickable", name: "请选择产品线", rect: { x: 100, y: 120, width: 240, height: 36 } }
          ];
          const options = dropdownOpen
            ? [
                { refId: "dom-2", role: "clickable", name: "ColorOS", rect: { x: 100, y: 160, width: 240, height: 32 } },
                { refId: "dom-3", role: "clickable", name: "OPPO商城", rect: { x: 100, y: 192, width: 240, height: 32 } }
              ]
            : [];
          return jsonScriptResult({ ok: true, items: [...base, ...options] });
        }
        if (fn.includes("performClick")) {
          dropdownOpen = true;
          return jsonScriptResult({ ok: true, action: "click", x: 220, y: 138, tagName: "DIV" });
        }
        if (fn.includes("inViewport")) {
          return jsonScriptResult({ ok: true, x: 220, y: 138, inViewport: true, tagName: "DIV" });
        }
        return jsonScriptResult({ ok: true });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:7");
    const snap = await driver.snapshot(target, { interactive: true });
    const triggerRef = Object.entries(snap.refs).find(([, info]) => info.name === "请选择产品线")?.[0];
    expect(triggerRef).toBeDefined();
    expect(calls.filter((c) => c.name === "take_snapshot")).toHaveLength(1);

    // Click dropdown trigger -> immediately discovers ColorOS & OPPO商城 with * markers and addedRefs!
    const clicked = await driver.act(target, { kind: "click", ref: triggerRef });
    expect(clicked.sideEffectDelivered).toBe("yes");
    expect(calls.filter((c) => c.name === "take_snapshot")).toHaveLength(1); // ZERO extra take_snapshot!
    expect(clicked.addedRefs).toBeDefined();
    const addedNames = Object.values(clicked.addedRefs ?? {}).map((r) => r.name);
    expect(addedNames).toEqual(["ColorOS", "OPPO商城"]);
    expect(clicked.snapshot?.text).toContain('* clickable "ColorOS"');
    expect(clicked.snapshot?.text).toContain('* clickable "OPPO商城"');
    expect(clicked.snapshot?.text).not.toContain('* clickable "请选择产品线"');
    await driver.close();
  });
});

describe("Phase B5: Hard screenshot wall-clock deadline & opt-in Set-of-Mark (--annotate)", () => {
  it("enforces hard wall-clock deadline across list_pages + select_page + take_screenshot without ever resetting --autoConnect", async () => {
    let factoryCalls = 0;
    const closedFlags: boolean[] = [];

    const upstream = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: "node",
      args: [],
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      timeoutMs: 120,
      callerFactory: async () => {
        const idx = closedFlags.length;
        closedFlags.push(false);
        factoryCalls += 1;
        const call: McpToolCaller = async (name) => {
          if (name === "list_pages") {
            await new Promise((r) => setTimeout(r, 50));
            return textResult("7: OPPO (https://security.oppo.com/cn/add)", PAGES_RESULT);
          }
          if (name === "select_page") {
            await new Promise((r) => setTimeout(r, 50));
            return textResult("{}");
          }
          if (name === "take_screenshot") {
            // Hangs indefinitely like occluded Windows Chrome compositor!
            return new Promise<McpToolResult>(() => {});
          }
          return textResult("{}");
        };
        return Object.assign(call, {
          close: async () => {
            closedFlags[idx] = true;
          }
        });
      }
    });

    const started = Date.now();
    await expect(
      upstream.screenshot({ surface: "browser", browser: "chrome", tabId: "7" }, {})
    ).rejects.toMatchObject({
      code: "background_unavailable",
      retryable: true,
      sideEffectDelivered: "no"
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(500);
    // Owned --autoConnect caller MUST NOT be closed or recreated!
    expect(factoryCalls).toBe(1);
    expect(closedFlags[0]).toBe(false);
    await upstream.close();
  });

  it("injects non-interactive Set-of-Mark overlay when annotate:true and ALWAYS cleans it up in finally (success and error)", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let failShot = false;

    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        return textResult('uid=1_0 RootWebArea "OPPO"\n  uid=1_1 button "提交"');
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("MAX_VISIT")) {
          return jsonScriptResult({
            ok: true,
            items: [{ refId: "dom-1", role: "clickable", name: "产品线", rect: { x: 20, y: 40, width: 120, height: 32 } }]
          });
        }
        if (fn.includes("data-any-use-som")) return jsonScriptResult({ ok: true, count: 1 });
        if (fn.includes("removed")) return jsonScriptResult({ ok: true, removed: true });
        return jsonScriptResult({ ok: true });
      }
      if (name === "take_screenshot") {
        if (failShot) throw new Error("Compositor timeout");
        return { content: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/jpeg" }] };
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:7");
    await driver.snapshot(target, {});

    // 1. Default screenshot (annotate omitted/false): ZERO overlay evaluate_script calls!
    calls.length = 0;
    const cleanShot = await driver.screenshot(target, { format: "jpeg" });
    expect(cleanShot.format).toBe("jpeg");
    expect(calls.filter((c) => c.name === "evaluate_script")).toHaveLength(0);
    expect(calls.find((c) => c.name === "take_screenshot")?.args).toEqual({
      pageId: 7,
      format: "jpeg",
      quality: 80
    });

    // 2. annotate: true on success -> inject overlay, take screenshot, remove overlay in finally!
    calls.length = 0;
    const annotated = await driver.screenshot(target, { annotate: true });
    expect(annotated.data).toBe(TINY_PNG_BASE64);
    const seq = calls.map((c) =>
      c.name === "evaluate_script"
        ? String(c.args.function ?? "").includes("data-any-use-som")
          ? "som_inject"
          : "som_remove"
        : c.name
    );
    expect(seq).toContain("som_inject");
    expect(seq.indexOf("som_inject")).toBeLessThan(seq.indexOf("take_screenshot"));
    expect(seq.indexOf("take_screenshot")).toBeLessThan(seq.indexOf("som_remove"));

    // 3. annotate: true on background timeout -> returns background_unavailable, NEVER brings to front, and STILL removes overlay in finally!
    calls.length = 0;
    failShot = true;
    await expect(driver.screenshot(target, { annotate: true })).rejects.toMatchObject({
      code: "background_unavailable",
      sideEffectDelivered: "no"
    });
    const errSeq = calls.map((c) =>
      c.name === "evaluate_script"
        ? String(c.args.function ?? "").includes("data-any-use-som")
          ? "som_inject"
          : "som_remove"
        : c.name
    );
    expect(errSeq).toEqual(["som_inject", "take_screenshot", "som_remove"]);
    expect(calls.some((c) => c.name === "select_page" && c.args.bringToFront === true)).toBe(false);

    await driver.close();
  });

  it("injects and removes #__any_use_som_overlay__ with pointer-events:none and z-index:2147483647 in DOM", () => {
    interface FakeEl {
      tagName: string;
      attrs: Map<string, string>;
      style: { cssText: string };
      textContent: string;
      children: FakeEl[];
      parentNode: FakeEl | null;
      setAttribute(k: string, v: string): void;
      getAttribute(k: string): string | null;
      appendChild(c: FakeEl): FakeEl;
      remove(): void;
    }
    const makeEl = (tag: string): FakeEl => ({
      tagName: tag.toUpperCase(),
      attrs: new Map(),
      style: { cssText: "" },
      textContent: "",
      children: [],
      parentNode: null,
      setAttribute(k, v) {
        this.attrs.set(k, v);
      },
      getAttribute(k) {
        return this.attrs.get(k) ?? null;
      },
      appendChild(c) {
        c.parentNode = this;
        this.children.push(c);
        return c;
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
    });

    const docEl = makeEl("html");
    const fakeDocument = {
      documentElement: docEl,
      createElement: makeEl,
      getElementById(id: string): FakeEl | null {
        return docEl.children.find((c) => c.getAttribute("id") === id) ?? null;
      },
      querySelector: () => null
    };

    const injectFn = new Function(
      "document",
      `return (${buildSomOverlayInjectScript([
        { ref: "@e1", rect: { x: 10, y: 20, width: 100, height: 32 } },
        { ref: "@e2", rect: { x: 10, y: 70, width: 200, height: 40 } }
      ])});`
    )(fakeDocument) as () => { ok: boolean; count: number };

    const injected = injectFn();
    expect(injected).toEqual({ ok: true, count: 2 });
    const overlay = fakeDocument.getElementById(SOM_OVERLAY_ID);
    expect(overlay).not.toBeNull();
    expect(overlay?.style.cssText).toContain("pointer-events:none");
    expect(overlay?.style.cssText).toContain("z-index:2147483647");
    expect(overlay?.children).toHaveLength(2);
    expect(overlay?.children[0]?.children[0]?.textContent).toBe("@e1");
    expect(overlay?.children[1]?.children[0]?.textContent).toBe("@e2");

    const removeFn = new Function(
      "document",
      `return (${buildSomOverlayRemoveScript()});`
    )(fakeDocument) as () => { ok: boolean; removed: boolean };
    expect(removeFn()).toEqual({ ok: true, removed: true });
    expect(fakeDocument.getElementById(SOM_OVERLAY_ID)).toBeNull();
  });
});
