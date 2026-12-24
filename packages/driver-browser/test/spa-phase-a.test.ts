import { describe, expect, it } from "vitest";
import { parseTarget, type A11yNode } from "@any-use/core";
import {
  BrowserDriver,
  buildDomFillScript,
  buildDomInteractiveScanScript,
  buildDomSelectScript,
  buildDomToggleScript,
  buildPrepareUploadScript,
  buildSelectorPointerActionScript,
  mergeDomInteractiveNodes,
  type DomInteractiveCandidate,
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

interface MockRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

interface MockDomElement {
  nodeType: number;
  tagName: string;
  type?: string;
  id?: string;
  className: string;
  value: string;
  checked?: boolean;
  isConnected: boolean;
  isContentEditable: boolean;
  parentElement: MockDomElement | null;
  children: MockDomElement[];
  shadowRoot: { children: MockDomElement[]; host: MockDomElement; querySelectorAll(sel: string): MockDomElement[]; getElementById(id: string): MockDomElement | null } | null;
  attributes: Map<string, string>;
  rect: MockRect;
  computedStyle: { display: string; visibility: string; opacity: string; cursor: string };
  ownText: string;
  clicked: number;
  focused: number;
  events: string[];
  nextElementSibling: MockDomElement | null;
  previousElementSibling: MockDomElement | null;
  readonly textContent: string;
  readonly innerText: string;
  readonly firstChild: MockDomElement | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  getBoundingClientRect(): MockRect;
  scrollIntoView(): void;
  focus(): void;
  click(): void;
  dispatchEvent(ev: { type: string }): boolean;
  getRootNode(): unknown;
  closest(sel: string): MockDomElement | null;
  querySelector(sel: string): MockDomElement | null;
  querySelectorAll(sel: string): MockDomElement[];
  appendChild(child: MockDomElement): MockDomElement;
  removeChild(child: MockDomElement): MockDomElement;
  style: { setProperty(k: string, v: string): void };
}

function makeRect(left: number, top: number, width: number, height: number): MockRect {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function createFakeDom() {
  const allElements: MockDomElement[] = [];

  function matchesSimpleSelector(el: MockDomElement, sel: string): boolean {
    const trimmed = sel.trim();
    if (trimmed === "") return false;
    if (trimmed.includes(",")) {
      return trimmed.split(",").some((part) => matchesSimpleSelector(el, part));
    }
    const attrRef = /^\[data-any-ref="([^"]+)"\]$/.exec(trimmed);
    if (attrRef !== null) return el.getAttribute("data-any-ref") === attrRef[1];
    const attrPlaceholder = /^\[placeholder="([^"]+)"\]$/.exec(trimmed);
    if (attrPlaceholder !== null) return el.getAttribute("placeholder") === attrPlaceholder[1];
    const attrCe = /^\[contenteditable="(true|)"\]$/.exec(trimmed);
    if (attrCe !== null) return el.getAttribute("contenteditable") === attrCe[1];
    if (trimmed === 'input[type="file"]') return el.tagName === "INPUT" && el.type === "file";
    if (trimmed === 'input[type="checkbox"], input[type="radio"]') {
      return el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio");
    }
    const labelFor = /^label\[for="([^"]+)"\]$/.exec(trimmed);
    if (labelFor !== null) return el.tagName === "LABEL" && el.getAttribute("for") === labelFor[1];
    if (trimmed.startsWith("#")) return el.id === trimmed.slice(1);
    if (trimmed.startsWith(".")) {
      const classes = trimmed.slice(1).split(".");
      const elClasses = el.className.split(/\s+/);
      return classes.every((c) => elClasses.includes(c));
    }
    if (trimmed === "[role]") return el.hasAttribute("role");
    if (trimmed === '[class*="upload"]') return el.className.includes("upload");
    return el.tagName.toLowerCase() === trimmed.toLowerCase();
  }

  function subtreeElements(root: { children: MockDomElement[] }): MockDomElement[] {
    const out: MockDomElement[] = [];
    const walk = (kids: MockDomElement[]) => {
      for (const kid of kids) {
        out.push(kid);
        walk(kid.children);
      }
    };
    walk(root.children);
    return out;
  }

  function makeEl(
    tagName: string,
    opts: {
      id?: string;
      type?: string;
      className?: string;
      text?: string;
      attrs?: Record<string, string>;
      rect?: MockRect;
      cursor?: string;
      display?: string;
      visibility?: string;
      opacity?: string;
      contentEditable?: boolean;
      value?: string;
      checked?: boolean;
      parent?: MockDomElement | null;
      inShadowOf?: MockDomElement;
    } = {}
  ): MockDomElement {
    const attributes = new Map<string, string>(Object.entries(opts.attrs ?? {}));
    if (opts.id !== undefined) attributes.set("id", opts.id);
    if (opts.contentEditable) attributes.set("contenteditable", "true");
    let rootRef: unknown = null;
    const el: MockDomElement = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      ...(opts.type !== undefined ? { type: opts.type } : {}),
      ...(opts.id !== undefined ? { id: opts.id } : {}),
      className: opts.className ?? "",
      value: opts.value ?? "",
      ...(opts.checked !== undefined ? { checked: opts.checked } : {}),
      isConnected: true,
      isContentEditable: opts.contentEditable === true,
      parentElement: opts.parent ?? null,
      children: [],
      shadowRoot: null,
      attributes,
      rect: opts.rect ?? makeRect(0, 0, 100, 32),
      computedStyle: {
        display: opts.display ?? "block",
        visibility: opts.visibility ?? "visible",
        opacity: opts.opacity ?? "1",
        cursor: opts.cursor ?? (opts.parent?.computedStyle.cursor ?? "auto")
      },
      ownText: opts.text ?? "",
      clicked: 0,
      focused: 0,
      events: [],
      nextElementSibling: null,
      previousElementSibling: null,
      get textContent(): string {
        if (this.children.length === 0) return this.ownText;
        const parts = [this.ownText, ...this.children.map((c) => c.textContent)].filter((s) => s !== "");
        return parts.join(" ");
      },
      get innerText(): string {
        return this.textContent;
      },
      get firstChild(): MockDomElement | null {
        return this.children[0] ?? null;
      },
      getAttribute(name) {
        return this.attributes.get(name) ?? null;
      },
      setAttribute(name, value) {
        this.attributes.set(name, value);
        if (name === "id") this.id = value;
      },
      removeAttribute(name) {
        this.attributes.delete(name);
      },
      hasAttribute(name) {
        return this.attributes.has(name);
      },
      getBoundingClientRect() {
        return this.rect;
      },
      scrollIntoView() {},
      focus() {
        this.focused += 1;
      },
      click() {
        this.clicked += 1;
        if (this.tagName === "INPUT" && (this.type === "checkbox" || this.type === "radio")) {
          this.checked = !this.checked;
        }
        if (this.hasAttribute("aria-checked")) {
          this.setAttribute("aria-checked", this.getAttribute("aria-checked") === "true" ? "false" : "true");
        }
      },
      dispatchEvent(ev) {
        this.events.push(ev.type);
        return true;
      },
      getRootNode() {
        return rootRef ?? fakeDocument;
      },
      closest(sel) {
        let cur: MockDomElement | null = this;
        while (cur) {
          if (matchesSimpleSelector(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        return subtreeElements(this).find((node) => matchesSimpleSelector(node, sel)) ?? null;
      },
      querySelectorAll(sel) {
        return subtreeElements(this).filter((node) => matchesSimpleSelector(node, sel));
      },
      appendChild(child) {
        const prev = this.children[this.children.length - 1] ?? null;
        if (prev) {
          prev.nextElementSibling = child;
          child.previousElementSibling = prev;
        }
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      style: {
        setProperty() {}
      }
    };

    if (opts.parent) {
      opts.parent.appendChild(el);
    } else if (opts.inShadowOf) {
      if (!opts.inShadowOf.shadowRoot) {
        const sr = {
          host: opts.inShadowOf,
          children: [] as MockDomElement[],
          querySelectorAll(sel: string) {
            return subtreeElements(sr).filter((node) => matchesSimpleSelector(node, sel));
          },
          getElementById(id: string) {
            return subtreeElements(sr).find((node) => node.id === id) ?? null;
          }
        };
        opts.inShadowOf.shadowRoot = sr;
      }
      rootRef = opts.inShadowOf.shadowRoot;
      opts.inShadowOf.shadowRoot.children.push(el);
    }
    allElements.push(el);
    return el;
  }

  const body = makeEl("body", { rect: makeRect(0, 0, 1280, 900) });
  const fakeDocument = {
    body,
    documentElement: { clientWidth: 1280, clientHeight: 900, children: [body] },
    querySelectorAll(sel: string) {
      return subtreeElements(body).filter((node) => matchesSimpleSelector(node, sel));
    },
    querySelector(sel: string) {
      return subtreeElements(body).find((node) => matchesSimpleSelector(node, sel)) ?? null;
    },
    getElementById(id: string) {
      return subtreeElements(body).find((node) => node.id === id) ?? null;
    },
    createTextNode(text: string) {
      return makeEl("#text", { text });
    },
    createElement(tag: string) {
      return makeEl(tag);
    }
  };
  const fakeWindow = {
    innerWidth: 1280,
    innerHeight: 900,
    getComputedStyle(el: MockDomElement) {
      return el.computedStyle;
    }
  };
  class FakeEvent {
    constructor(readonly type: string) {}
  }

  function run<T>(scriptSource: string): T {
    const fn = new Function(
      "document",
      "window",
      "Event",
      "InputEvent",
      `return (${scriptSource});`
    )(fakeDocument, fakeWindow, FakeEvent, FakeEvent) as () => T;
    return fn();
  }

  return { body, makeEl, run };
}

describe("Phase A1: click --selector fallback on MCP error -32602: Tool click_at disabled", () => {
  it("falls back to DOM click on exact 'MCP error -32602: Tool click_at disabled' and caches clickAtAvailable=false", async () => {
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
          content: [{ type: "text", text: "MCP error -32602: Tool click_at disabled" }]
        };
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("performClick")) return jsonScriptResult({ ok: true, action: "click", x: 140, y: 90, tagName: "DIV" });
        if (fn.includes("inViewport")) return jsonScriptResult({ ok: true, x: 140, y: 90, inViewport: true, tagName: "DIV" });
        return jsonScriptResult({ ok: true });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:7");

    // 1st click: tries click_at -> receives exact disabled error -> caches false & falls back to DOM click!
    const first = await driver.act(target, { kind: "click", selector: ".select.relative" });
    expect(first.sideEffectDelivered).toBe("yes");
    expect(first.data).toMatchObject({ tool: "evaluate_script", action: "click", selector: ".select.relative" });
    expect(clickAtCalls).toBe(1);

    // 2nd click: skips click_at completely (zero wasted round-trip) and executes in 1 evaluate_script call!
    const evalsBeforeSecond = calls.filter((c) => c.name === "evaluate_script").length;
    const second = await driver.act(target, { kind: "click", selector: ".option-list .option" });
    expect(second.sideEffectDelivered).toBe("yes");
    expect(second.data).toMatchObject({ tool: "evaluate_script", action: "click", selector: ".option-list .option" });
    expect(clickAtCalls).toBe(1);
    expect(calls.filter((c) => c.name === "evaluate_script").length - evalsBeforeSecond).toBe(1);
    await driver.close();
  });

  it("also handles rejected Error('MCP error -32602: Tool click_at disabled')", async () => {
    let clickAtCalls = 0;
    const caller: McpToolCaller = async (name, args = {}) => {
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "click_at") {
        clickAtCalls += 1;
        throw new Error("MCP error -32602: Tool click_at disabled");
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("performClick")) return jsonScriptResult({ ok: true, action: "click", x: 100, y: 80, tagName: "DIV" });
        return jsonScriptResult({ ok: true, x: 100, y: 80, inViewport: true, tagName: "DIV" });
      }
      return textResult("{}");
    };
    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:7");
    const r1 = await driver.act(target, { kind: "click", selector: ".checkbox" });
    const r2 = await driver.act(target, { kind: "click", selector: ".checkbox" });
    expect(r1.sideEffectDelivered).toBe("yes");
    expect(r2.sideEffectDelivered).toBe("yes");
    expect(clickAtCalls).toBe(1);
    await driver.close();
  });
});

describe("Phase A3: Hybrid cursor-interactive DOM scan, anti-bloat pruning & dom: ref routing", () => {
  it("discovers non-ARIA Vue widgets, contenteditable & hidden file inputs while pruning 99%-contained wrappers and inherited cursor:pointer", () => {
    const dom = createFakeDom();

    // 1. Vue custom select with 100%-contained inner cursor:pointer wrapper + inherited span
    const selectTrigger = dom.makeEl("div", {
      parent: dom.body,
      className: "select relative",
      cursor: "pointer",
      rect: makeRect(100, 100, 300, 40)
    });
    const innerWrapper = dom.makeEl("div", {
      parent: selectTrigger,
      className: "select-inner",
      cursor: "pointer", // inherited -> skipped AND 100% contained
      rect: makeRect(100, 100, 300, 40)
    });
    dom.makeEl("span", {
      parent: innerWrapper,
      text: "请选择业务名称",
      cursor: "pointer",
      rect: makeRect(108, 110, 140, 20)
    });
    // Explicitly clickable child >=99% inside selectTrigger (via tabindex) must STILL be pruned!
    dom.makeEl("div", {
      parent: selectTrigger,
      attrs: { tabindex: "0" },
      cursor: "auto",
      rect: makeRect(100, 100, 299, 40)
    });
    // Open dropdown .option positioned BELOW selectTrigger (0% overlap -> KEPT!)
    const optionList = dom.makeEl("div", {
      parent: selectTrigger,
      className: "option-list",
      cursor: "auto",
      rect: makeRect(100, 145, 300, 80)
    });
    const opt1 = dom.makeEl("div", {
      parent: optionList,
      className: "option",
      cursor: "pointer",
      text: "OPPO商城",
      rect: makeRect(100, 145, 300, 36)
    });
    const opt2 = dom.makeEl("div", {
      parent: optionList,
      className: "option",
      cursor: "pointer",
      text: "ColorOS",
      rect: makeRect(100, 185, 300, 36)
    });

    // 2. Custom Vue checkbox with adjacent label text
    const agreeRow = dom.makeEl("div", { parent: dom.body, rect: makeRect(100, 260, 400, 24) });
    const checkbox = dom.makeEl("div", {
      parent: agreeRow,
      className: "checkbox",
      cursor: "pointer",
      rect: makeRect(100, 264, 16, 16)
    });
    dom.makeEl("span", {
      parent: agreeRow,
      text: "已阅读并同意遵守保密协议",
      cursor: "auto",
      rect: makeRect(124, 262, 220, 20)
    });

    // 3. ContentEditable rich-text editor
    const editor = dom.makeEl("div", {
      parent: dom.body,
      contentEditable: true,
      attrs: { "data-placeholder": "请输入漏洞详情" },
      rect: makeRect(100, 320, 600, 180)
    });

    // 4. Hidden <input type="file"> (display:none) -> MUST be included and tagged (hidden)!
    const uploadWrap = dom.makeEl("div", { parent: dom.body, className: "el-upload", rect: makeRect(100, 520, 120, 36) });
    dom.makeEl("span", { parent: uploadWrap, text: "上传附件", rect: makeRect(110, 528, 80, 20) });
    const hiddenFile = dom.makeEl("input", {
      parent: uploadWrap,
      type: "file",
      display: "none",
      rect: makeRect(0, 0, 0, 0)
    });

    // 5. Native <button> with cursor:pointer -> skipped (AXTree already covers it)
    dom.makeEl("button", {
      parent: dom.body,
      text: "提交",
      cursor: "pointer",
      rect: makeRect(100, 580, 100, 36)
    });

    // 6. Plain non-interactive layout div -> skipped
    dom.makeEl("div", {
      parent: dom.body,
      text: "普通提示文案",
      cursor: "auto",
      rect: makeRect(100, 640, 300, 20)
    });

    // 7. Open Shadow DOM clickable widget -> pierced & discovered
    const shadowHost = dom.makeEl("div", { parent: dom.body, rect: makeRect(100, 680, 200, 40) });
    const shadowBtn = dom.makeEl("div", {
      inShadowOf: shadowHost,
      cursor: "pointer",
      text: "Shadow动作",
      rect: makeRect(100, 680, 120, 32)
    });

    const scanResult = dom.run<{ ok: boolean; items: DomInteractiveCandidate[] }>(
      buildDomInteractiveScanScript({ maxNodes: 200 })
    );

    expect(scanResult.ok).toBe(true);
    const names = scanResult.items.map((item) => `${item.role}:${item.name ?? ""}`);
    expect(names).toContain("clickable:请选择业务名称");
    expect(names).toContain("clickable:OPPO商城");
    expect(names).toContain("clickable:ColorOS");
    expect(names).toContain("clickable:已阅读并同意遵守保密协议");
    expect(names).toContain("textbox:请输入漏洞详情");
    expect(names).toContain("file-input:上传附件 (hidden)");
    expect(names).toContain("clickable:Shadow动作");

    // Native button, plain div, and redundant 99%-contained inner wrappers must NOT bloat output!
    expect(names).not.toContain("clickable:提交");
    expect(names).not.toContain("clickable:普通提示文案");
    expect(scanResult.items.filter((i) => i.name === "请选择业务名称")).toHaveLength(1);

    // Every surviving element was stamped with data-any-ref="dom-N"
    expect(selectTrigger.getAttribute("data-any-ref")).toMatch(/^dom-\d+$/);
    expect(opt1.getAttribute("data-any-ref")).toMatch(/^dom-\d+$/);
    expect(opt2.getAttribute("data-any-ref")).toMatch(/^dom-\d+$/);
    expect(checkbox.getAttribute("data-any-ref")).toMatch(/^dom-\d+$/);
    expect(editor.getAttribute("data-any-ref")).toMatch(/^dom-\d+$/);
    expect(hiddenFile.getAttribute("data-any-ref")).toMatch(/^dom-\d+$/);
    expect(shadowBtn.getAttribute("data-any-ref")).toMatch(/^dom-\d+$/);
    expect(innerWrapper.getAttribute("data-any-ref")).toBeNull();
  });

  it("caps synthetic DOM nodes cleanly via maxNodes and deduplicates against interactive AXTree nodes", () => {
    const dom = createFakeDom();
    for (let i = 0; i < 10; i += 1) {
      dom.makeEl("div", {
        parent: dom.body,
        cursor: "pointer",
        text: `Item ${i}`,
        rect: makeRect(10, i * 40, 120, 30)
      });
    }
    const capped = dom.run<{ ok: boolean; items: DomInteractiveCandidate[] }>(
      buildDomInteractiveScanScript({ maxNodes: 3 })
    );
    expect(capped.items).toHaveLength(3);

    const axNodes: A11yNode[] = [
      {
        role: "RootWebArea",
        name: "OPPO",
        children: [
          { role: "button", name: "提交", key: "1_1" },
          { role: "StaticText", name: "请选择业务名称", key: "1_2" }, // non-interactive -> must NOT suppress DOM candidate!
          { role: "generic", name: "漏洞详情", editable: true, interactive: true, key: "1_3" }
        ]
      }
    ];
    const candidates: DomInteractiveCandidate[] = [
      { refId: "dom-1", role: "button", name: "提交" }, // duplicate of AX button -> pruned
      { refId: "dom-2", role: "clickable", name: "请选择业务名称" }, // StaticText is not interactive -> KEPT
      { refId: "dom-3", role: "textbox", name: "漏洞详情", editable: true }, // duplicate of AX editable -> pruned
      { refId: "dom-4", role: "file-input", name: "附件 (hidden)", hidden: true } // KEPT
    ];
    const merged = mergeDomInteractiveNodes(axNodes, candidates);
    const children = merged[0]?.children ?? [];
    const domKeys = children.filter((n) => n.key?.startsWith("dom:")).map((n) => `${n.key}:${n.role}:${n.name}`);
    expect(domKeys).toEqual([
      "dom:dom-2:clickable:请选择业务名称",
      "dom:dom-4:file-input:附件 (hidden)"
    ]);
  });

  it("surfaces hybrid dom: refs in snapshot -i and dispatches click/fill/check/upload cleanly via act --ref @eN", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let uploadMarker = "";
    let staleDomRef = false;

    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "click_at") {
        return { isError: true, content: [{ type: "text", text: "MCP error -32602: Tool click_at disabled" }] };
      }
      if (name === "take_snapshot") {
        if (uploadMarker !== "") {
          return textResult(`uid=2_0 RootWebArea "OPPO"\n  uid=2_8 button "${uploadMarker}"`);
        }
        return textResult(
          [
            'uid=1_0 RootWebArea "OPPO SRC"',
            '  uid=1_1 "请选择业务名称"',
            '  uid=1_2 button "提交"'
          ].join("\n")
        );
      }
      if (name === "upload_file") {
        return textResult("Uploaded /tmp/poc.png");
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("data-any-ref") && fn.includes("selectedRects")) {
          return jsonScriptResult({
            ok: true,
            items: [
              { refId: "dom-1", role: "clickable", name: "请选择业务名称", rect: { x: 100, y: 100, width: 300, height: 40 } },
              { refId: "dom-2", role: "clickable", name: "OPPO商城", rect: { x: 100, y: 145, width: 300, height: 36 } },
              { refId: "dom-3", role: "clickable", name: "已阅读并同意遵守", rect: { x: 100, y: 260, width: 16, height: 16 } },
              { refId: "dom-4", role: "textbox", name: "漏洞详情", editable: true, rect: { x: 100, y: 320, width: 600, height: 180 } },
              { refId: "dom-5", role: "file-input", name: "上传附件 (hidden)", hidden: true }
            ]
          });
        }
        if (staleDomRef) return jsonScriptResult({ ok: false, reason: "not_found" });
        const markerMatch = /const marker = "(__any_use_upload_[^"]+)";/.exec(fn);
        if (markerMatch !== null && fn.includes("data-any-use-upload-orig")) {
          uploadMarker = markerMatch[1] as string;
          return jsonScriptResult({ ok: true, marker: uploadMarker, isFileInput: true, wasHidden: true, tagName: "INPUT" });
        }
        if (fn.includes('removeAttribute("data-any-use-upload-id")')) {
          return jsonScriptResult({ ok: true, restored: true });
        }
        if (fn.includes("isContentEditableEl")) {
          return jsonScriptResult({ ok: true, kind: "contenteditable", verified: true, length: 12 });
        }
        if (fn.includes("readChecked")) {
          return jsonScriptResult({ ok: true, changed: true, checked: true, tagName: "DIV" });
        }
        if (fn.includes("performClick")) {
          return jsonScriptResult({ ok: true, action: "click", x: 150, y: 120, tagName: "DIV" });
        }
        return jsonScriptResult({ ok: true, x: 150, y: 120, inViewport: true, tagName: "DIV" });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:7");
    const snap = await driver.snapshot(target, { interactive: true });

    const refFor = (key: string): string => {
      const entry = Object.entries(snap.refs).find(([, info]) => info.key === key);
      if (!entry) throw new Error(`missing ref for ${key} in ${JSON.stringify(snap.refs)}`);
      return entry[0];
    };

    const selectRef = refFor("dom:dom-1");
    const optionRef = refFor("dom:dom-2");
    const checkboxRef = refFor("dom:dom-3");
    const editorRef = refFor("dom:dom-4");
    const fileRef = refFor("dom:dom-5");

    expect(snap.text).toContain(`[ref=${selectRef}]`);
    expect(snap.text).toContain(`[ref=${optionRef}]`);
    expect(snap.text).toContain(`[ref=${checkboxRef}]`);
    expect(snap.text).toContain(`[ref=${editorRef}]`);
    expect(snap.text).toContain(`[ref=${fileRef}]`);

    // click on dom:dom-1 routes through [data-any-ref="dom-1"]
    const clicked = await driver.act(target, { kind: "click", ref: selectRef });
    expect(clicked.ref).toBe(selectRef);
    expect(clicked.data).toMatchObject({ selector: '[data-any-ref="dom-1"]' });

    // fill on dom:dom-4 routes through [data-any-ref="dom-4"]
    const filled = await driver.act(target, { kind: "fill", ref: editorRef, text: "PoC details" });
    expect(filled.ref).toBe(editorRef);
    expect(filled.data).toMatchObject({ selector: '[data-any-ref="dom-4"]', fieldKind: "contenteditable" });

    // check on dom:dom-3 routes through [data-any-ref="dom-3"]
    const checked = await driver.act(target, { kind: "check", ref: checkboxRef });
    expect(checked.ref).toBe(checkboxRef);
    expect(checked.data).toMatchObject({ selector: '[data-any-ref="dom-3"]', checked: true });

    // upload on dom:dom-5 routes through [data-any-ref="dom-5"] -> unhide -> upload_file -> restore!
    const uploaded = await driver.act(target, { kind: "upload", ref: fileRef, paths: ["/tmp/poc.png"] });
    expect(uploaded.ref).toBe(fileRef);
    expect(uploaded.data).toMatchObject({
      tool: "upload_file",
      selector: '[data-any-ref="dom-5"]',
      unhidden: true,
      paths: ["/tmp/poc.png"]
    });

    // If a dom: ref disappears from DOM, driver reports stale_ref (retryable: true, sideEffectDelivered: "no")
    staleDomRef = true;
    await expect(driver.act(target, { kind: "hover", ref: optionRef })).rejects.toMatchObject({
      code: "stale_ref",
      retryable: true,
      sideEffectDelivered: "no"
    });
    await driver.close();
  });

  it("gracefully ignores DOM scan failures/timeouts so snapshot never breaks", async () => {
    const caller: McpToolCaller = async (name) => {
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") return textResult('uid=1_0 RootWebArea "OPPO"\n  uid=1_1 button "提交"');
      if (name === "evaluate_script") throw new Error("Execution context was destroyed");
      return textResult("{}");
    };
    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const snap = await driver.snapshot(parseTarget("browser:chrome:7"), { interactive: true });
    expect(snap.text).toContain('button "提交" [ref=@e1]');
    await driver.close();
  });
});

describe("Phase A4: Deterministic semantic & geometry locators (--text, --label, --placeholder, --near)", () => {
  it("resolves --text (exact > substring, promotes clickable ancestor) and --near disambiguation in fake DOM", () => {
    const dom = createFakeDom();
    // Substring match appears first, exact match appears second -> exact wins!
    const btnPartial = dom.makeEl("div", {
      parent: dom.body,
      cursor: "pointer",
      text: "提交草稿",
      rect: makeRect(50, 50, 120, 36)
    });
    const btnExact = dom.makeEl("div", {
      parent: dom.body,
      cursor: "pointer",
      rect: makeRect(200, 50, 100, 36)
    });
    dom.makeEl("span", { parent: btnExact, text: "提交", cursor: "pointer", rect: makeRect(210, 58, 60, 20) });

    const rExact = dom.run<{ ok: boolean }>(buildSelectorPointerActionScript({ text: "提交" }, "click"));
    expect(rExact.ok).toBe(true);
    expect(btnExact.clicked).toBe(1);
    expect(btnPartial.clicked).toBe(0);

    // Two identical "删除" buttons in different rows -> --near disambiguates!
    const row1 = dom.makeEl("div", { parent: dom.body, rect: makeRect(50, 150, 500, 40) });
    dom.makeEl("span", { parent: row1, text: "记录A", rect: makeRect(60, 160, 80, 20) });
    const del1 = dom.makeEl("div", { parent: row1, cursor: "pointer", text: "删除", rect: makeRect(450, 155, 60, 30) });

    const row2 = dom.makeEl("div", { parent: dom.body, rect: makeRect(50, 240, 500, 40) });
    dom.makeEl("span", { parent: row2, text: "记录B", rect: makeRect(60, 250, 80, 20) });
    const del2 = dom.makeEl("div", { parent: row2, cursor: "pointer", text: "删除", rect: makeRect(450, 245, 60, 30) });

    const rNear = dom.run<{ ok: boolean }>(buildSelectorPointerActionScript({ text: "删除", near: "记录B" }, "click"));
    expect(rNear.ok).toBe(true);
    expect(del2.clicked).toBe(1);
    expect(del1.clicked).toBe(0);
  });

  it("resolves --label via <label for>, aria-label, AND visual proximity (right & below within 120px) for unlinked Vue/React labels", () => {
    const dom = createFakeDom();

    // 1. Standard <label for="title-input">
    dom.makeEl("label", { parent: dom.body, attrs: { for: "title-input" }, text: "标准标题", rect: makeRect(40, 40, 80, 24) });
    const linkedInput = dom.makeEl("input", { parent: dom.body, id: "title-input", type: "text", rect: makeRect(140, 36, 300, 32) });

    // 2. Unlinked Vue form row: label on left, input 30px to the right
    const rowRight = dom.makeEl("div", { parent: dom.body, className: "form-item", rect: makeRect(40, 100, 500, 40) });
    dom.makeEl("span", { parent: rowRight, text: "* 漏洞标题：", rect: makeRect(40, 110, 90, 20) });
    const rightInput = dom.makeEl("input", { parent: rowRight, type: "text", rect: makeRect(160, 104, 320, 32) });

    // 3. Unlinked stacked Vue form field: label on top, contenteditable 12px below
    const rowBelow = dom.makeEl("div", { parent: dom.body, className: "form-item", rect: makeRect(40, 180, 500, 160) });
    dom.makeEl("div", { parent: rowBelow, text: "复现步骤", rect: makeRect(40, 180, 120, 24) });
    const belowEditor = dom.makeEl("div", { parent: rowBelow, contentEditable: true, rect: makeRect(40, 216, 480, 100) });

    // 4. Far-away label (>120px from any control) -> must NOT false-match!
    dom.makeEl("span", { parent: dom.body, text: "孤立标签", rect: makeRect(40, 700, 80, 20) });

    const r1 = dom.run<{ ok: boolean }>(buildDomFillScript({ label: "标准标题" }, "Linked Title", "fill"));
    expect(r1.ok).toBe(true);
    expect(linkedInput.value).toBe("Linked Title");

    const r2 = dom.run<{ ok: boolean }>(buildDomFillScript({ label: "漏洞标题" }, "越权读取漏洞", "fill"));
    expect(r2.ok).toBe(true);
    expect(rightInput.value).toBe("越权读取漏洞");

    const r3 = dom.run<{ ok: boolean; kind: string }>(buildDomFillScript({ label: "复现步骤" }, "Step 1\nStep 2", "fill"));
    expect(r3.ok).toBe(true);
    expect(r3.kind).toBe("contenteditable");
    expect(belowEditor.textContent).toContain("Step 1");

    const rMissing = dom.run<{ ok: boolean; reason: string }>(buildDomFillScript({ label: "孤立标签" }, "nope", "fill"));
    expect(rMissing).toMatchObject({ ok: false, reason: "not_found" });
  });

  it("resolves --placeholder on native [placeholder], [data-placeholder], and custom Vue dropdown placeholder text", () => {
    const dom = createFakeDom();
    const nativeInput = dom.makeEl("input", {
      parent: dom.body,
      type: "text",
      attrs: { placeholder: "请输入邮箱" },
      rect: makeRect(50, 40, 260, 32)
    });
    const vueSelect = dom.makeEl("div", {
      parent: dom.body,
      className: "select relative",
      cursor: "pointer",
      rect: makeRect(50, 100, 260, 36)
    });
    dom.makeEl("span", { parent: vueSelect, text: "请选择业务名称", cursor: "pointer", rect: makeRect(60, 108, 140, 20) });

    const r1 = dom.run<{ ok: boolean }>(buildDomFillScript({ placeholder: "请输入邮箱" }, "sec@example.com", "fill"));
    expect(r1.ok).toBe(true);
    expect(nativeInput.value).toBe("sec@example.com");

    const r2 = dom.run<{ ok: boolean }>(buildSelectorPointerActionScript({ placeholder: "请选择业务名称" }, "click"));
    expect(r2.ok).toBe(true);
    expect(vueSelect.clicked).toBe(1);
  });

  it("resolves standalone --near, selector+--near, and Shadow DOM controls", () => {
    const dom = createFakeDom();

    // Standalone --near for custom Vue agreement checkbox
    const agreeWrap = dom.makeEl("div", { parent: dom.body, rect: makeRect(50, 60, 400, 24) });
    const vueCheckbox = dom.makeEl("div", {
      parent: agreeWrap,
      className: "checkbox",
      attrs: { "aria-checked": "false" },
      cursor: "pointer",
      rect: makeRect(50, 64, 16, 16)
    });
    dom.makeEl("span", { parent: agreeWrap, text: "已阅读并同意遵守《OPPO SRC协议》", rect: makeRect(74, 62, 260, 20) });

    // Distant unrelated button
    dom.makeEl("button", { parent: dom.body, text: "取消", rect: makeRect(50, 420, 80, 32) });

    const rCheck = dom.run<{ ok: boolean; checked: boolean }>(
      buildDomToggleScript({ near: "已阅读并同意遵守" }, true)
    );
    expect(rCheck).toMatchObject({ ok: true, checked: true });
    expect(vueCheckbox.clicked).toBe(1);

    // Shadow DOM button resolved via --text
    const host = dom.makeEl("div", { parent: dom.body, rect: makeRect(50, 500, 200, 40) });
    const shadowConfirm = dom.makeEl("button", {
      inShadowOf: host,
      text: "确认Shadow提交",
      rect: makeRect(60, 505, 140, 30)
    });
    const rShadow = dom.run<{ ok: boolean }>(buildSelectorPointerActionScript({ text: "确认Shadow提交" }, "click"));
    expect(rShadow.ok).toBe(true);
    expect(shadowConfirm.clicked).toBe(1);
  });

  it("serializes hostile locator strings strictly as JSON literals and returns element_not_found when unmatched", async () => {
    const hostile = `'); globalThis.__pwn = 1; ("`;
    const script = buildSelectorPointerActionScript(
      { text: hostile, label: hostile, placeholder: hostile, near: hostile },
      "click"
    );
    expect(typeof new Function(`return (${script})`)()).toBe("function");
    expect(typeof new Function(`return (${buildDomSelectScript({ label: hostile }, hostile)})`)()).toBe("function");
    expect(typeof new Function(`return (${buildPrepareUploadScript({ label: hostile }, "m1")})`)()).toBe("function");

    const caller: McpToolCaller = async (name) => {
      if (name === "list_pages") return textResult("7: OPPO (https://security.oppo.com/cn/add) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "evaluate_script") return jsonScriptResult({ ok: false, reason: "not_found" });
      return textResult("{}");
    };
    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    await expect(
      driver.act(parseTarget("browser:chrome:7"), { kind: "click", text: "不存在的按钮" })
    ).rejects.toMatchObject({
      code: "not_found",
      message: expect.stringContaining("element_not_found")
    });
    await driver.close();
  });
});
