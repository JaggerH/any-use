import { describe, expect, it } from "vitest";
import { parseTarget } from "@any-use/core";
import {
  BrowserDriver,
  buildDomFillScript,
  htmlToPlainText,
  type McpToolCaller,
  type McpToolResult
} from "../src/index.js";

function textResult(text: string, structuredContent?: unknown): McpToolResult {
  return {
    content: [{ type: "text", text }],
    ...(structuredContent !== undefined ? { structuredContent } : {})
  };
}

function jsonScriptResult(value: unknown): McpToolResult {
  return textResult(`# evaluate_script response\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``);
}

const PAGES_RESULT = {
  pages: [
    { pageId: 9, title: "Write Article / X", url: "https://x.com/compose/articles/edit/12345", selected: true }
  ]
};

class FakeDataTransfer {
  readonly store = new Map<string, string>();
  readonly setCalls: Array<{ type: string; value: string }> = [];
  setData(type: string, value: string): void {
    this.store.set(type, value);
    this.setCalls.push({ type, value });
  }
  getData(type: string): string {
    return this.store.get(type) ?? "";
  }
}

class FakeDomEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly composed: boolean;
  readonly clipboardData?: FakeDataTransfer;
  readonly inputType?: string;
  readonly data?: string | null;
  defaultPrevented = false;

  constructor(
    type: string,
    init?: {
      bubbles?: boolean;
      cancelable?: boolean;
      composed?: boolean;
      clipboardData?: FakeDataTransfer;
      inputType?: string;
      data?: string | null;
    }
  ) {
    this.type = type;
    this.bubbles = init?.bubbles === true;
    this.cancelable = init?.cancelable === true;
    this.composed = init?.composed === true;
    if (init?.clipboardData !== undefined) this.clipboardData = init.clipboardData;
    if (init?.inputType !== undefined) this.inputType = init.inputType;
    if (init?.data !== undefined) this.data = init.data;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

interface FakeChild {
  nodeType: number;
  tagName?: string;
  textContent: string;
  children: FakeChild[];
  appendChild: (child: FakeChild) => FakeChild;
}

function makeTextNode(text: string): FakeChild {
  return {
    nodeType: 3,
    textContent: text,
    children: [],
    appendChild(c: FakeChild) {
      this.children.push(c);
      return c;
    }
  };
}

function makeChildEl(tag: string): FakeChild {
  const el: FakeChild = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    children: [],
    get textContent(): string {
      return this.children.map((c) => c.textContent).join("");
    },
    set textContent(val: string) {
      this.children = val === "" ? [] : [makeTextNode(val)];
    },
    appendChild(c: FakeChild) {
      this.children.push(c);
      return c;
    }
  };
  return el;
}

interface EditableHarnessOptions {
  initialText?: string;
  initialChildren?: FakeChild[];
  onPaste?: (ev: FakeDomEvent, editor: { textContent: string; children: FakeChild[] }) => void;
  onBeforeInput?: (ev: FakeDomEvent, editor: { textContent: string; children: FakeChild[] }) => void;
  execCommand?: (cmd: string, val: string | undefined, editor: { textContent: string; children: FakeChild[] }) => boolean;
}

function makeEditableHarness(options: EditableHarnessOptions = {}) {
  let rawText = options.initialText ?? "";
  const children: FakeChild[] = options.initialChildren
    ? [...options.initialChildren]
    : rawText !== ""
      ? [makeTextNode(rawText)]
      : [];
  const dispatched: string[] = [];
  const pasteEvents: FakeDomEvent[] = [];
  const execCalls: Array<{ cmd: string; val?: string }> = [];
  const rangeOps: string[] = [];
  let selectAllCalled = false;
  let removeAllRangesCalled = 0;
  let addRangeCalled = 0;
  let selectionChangeCount = 0;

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
      return { left: 10, top: 20, width: 700, height: 320 };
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
      if (ev.type === "paste") {
        pasteEvents.push(ev);
        if (options.onPaste) options.onPaste(ev, editor);
      }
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
        selectNodeContents(node: unknown) {
          rangeOps.push(node === editor ? "selectNodeContents(editor)" : "selectNodeContents(other)");
        },
        collapse(toStart: boolean) {
          rangeOps.push(`collapse(${String(toStart)})`);
        }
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
      removeAllRanges() {
        removeAllRangesCalled += 1;
      },
      addRange() {
        addRangeCalled += 1;
      }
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
    pasteEvents,
    execCalls,
    rangeOps,
    get selectAllCalled() {
      return selectAllCalled;
    },
    get removeAllRangesCalled() {
      return removeAllRangesCalled;
    },
    get addRangeCalled() {
      return addRangeCalled;
    },
    get selectionChangeCount() {
      return selectionChangeCount;
    },
    run
  };
}

describe("htmlToPlainText", () => {
  it("derives clean single-newline plain text from rich HTML blocks and decodes entities safely", () => {
    const html = [
      "<h2>Section Heading</h2>",
      "<p>First paragraph with <strong>bold</strong>, <em>italic</em>, and &amp;lt;escaped&amp;gt; &amp; &quot;quotes&quot;.</p>",
      "<ul><li>Point 1</li><li>Point 2</li></ul>",
      "<blockquote>Line A<br/>Line B</blockquote>",
      "<script>alert(1)</script><style>.x{display:none}</style>",
      "<table><tr><td>Cell 1</td><td>Cell 2</td></tr></table>"
    ].join("\n\n");

    expect(htmlToPlainText(html)).toBe(
      [
        "Section Heading",
        'First paragraph with bold, italic, and &lt;escaped&gt; & "quotes".',
        "Point 1",
        "Point 2",
        "Line A",
        "Line B",
        "Cell 1 Cell 2"
      ].join("\n")
    );
  });
});

describe("Rich HTML paste & non-clearing --append on [contenteditable='true']", () => {
  it("sets BOTH text/html and derived single-newline text/plain on ClipboardEvent('paste') DataTransfer when html is passed without text", () => {
    const captured: { html?: string; plain?: string } = {};
    const html = "<h2>Key Takeaways</h2><p>Paragraph <strong>one</strong></p><ul><li>Item A</li><li>Item B</li></ul>";
    const harness = makeEditableHarness({
      onPaste(ev, el) {
        ev.preventDefault();
        captured.html = ev.clipboardData?.getData("text/html");
        captured.plain = ev.clipboardData?.getData("text/plain");
        el.textContent = captured.plain ?? "";
      }
    });

    const result = harness.run<{
      ok: boolean;
      kind: string;
      astSync: string;
      verified: boolean;
      usedFallback: boolean;
      hasHtml: boolean;
    }>(buildDomFillScript('[contenteditable="true"]', "", "fill", { html }));

    expect(result).toMatchObject({
      ok: true,
      kind: "contenteditable",
      astSync: "paste",
      verified: true,
      usedFallback: false,
      hasHtml: true
    });
    expect(captured.html).toBe(html);
    expect(captured.plain).toBe("Key Takeaways\nParagraph one\nItem A\nItem B");
    expect(harness.dispatched).toEqual(["paste"]);
    expect(harness.execCalls).toHaveLength(0);
  });

  it("preserves explicit text/plain alongside text/html when both text and html are provided", () => {
    const captured: { html?: string; plain?: string } = {};
    const html = "<h2>Title</h2><p>Rich body</p>";
    const harness = makeEditableHarness({
      onPaste(ev, el) {
        ev.preventDefault();
        captured.html = ev.clipboardData?.getData("text/html");
        captured.plain = ev.clipboardData?.getData("text/plain");
        el.textContent = captured.plain ?? "";
      }
    });

    const result = harness.run<{ ok: boolean; astSync: string }>(
      buildDomFillScript('[contenteditable="true"]', "Custom Plain Title\nCustom Plain Body", "fill", { html })
    );

    expect(result).toMatchObject({ ok: true, astSync: "paste" });
    expect(captured.html).toBe(html);
    expect(captured.plain).toBe("Custom Plain Title\nCustom Plain Body");
  });

  it("does NOT selectAll or request CDP clear on append:true, collapses caret to end, and appends after existing content/figure blocks", () => {
    const existingFigure = makeChildEl("figure");
    existingFigure.textContent = "[Inline Figure]";
    const existingPara = makeChildEl("p");
    existingPara.textContent = "Intro paragraph";

    const pastedPayloads: Array<{ html: string; plain: string }> = [];
    const harness = makeEditableHarness({
      initialChildren: [existingPara, existingFigure],
      onPaste(ev, el) {
        ev.preventDefault();
        const html = ev.clipboardData?.getData("text/html") ?? "";
        const plain = ev.clipboardData?.getData("text/plain") ?? "";
        pastedPayloads.push({ html, plain });
        const appended = makeChildEl("p");
        appended.textContent = plain;
        el.children.push(appended);
      }
    });

    const segmentHtml = "<h2>Part 2</h2><p>After image text</p>";
    const result = harness.run<{
      ok: boolean;
      kind: string;
      astSync: string;
      needsCdpClear?: boolean;
      append?: boolean;
      hasHtml?: boolean;
    }>(
      buildDomFillScript('[contenteditable="true"]', "", "fill", {
        html: segmentHtml,
        append: true,
        deferClearToCdp: true
      })
    );

    expect(result).toMatchObject({
      ok: true,
      kind: "contenteditable",
      astSync: "paste",
      append: true,
      hasHtml: true
    });
    expect(result.needsCdpClear).toBeUndefined();
    expect(harness.editor.focused).toBe(true);
    expect(harness.selectAllCalled).toBe(false);
    expect(harness.rangeOps).toEqual(["selectNodeContents(editor)", "collapse(false)"]);
    expect(harness.removeAllRangesCalled).toBe(1);
    expect(harness.addRangeCalled).toBe(1);
    expect(harness.selectionChangeCount).toBe(1);
    expect(pastedPayloads).toEqual([{ html: segmentHtml, plain: "Part 2\nAfter image text" }]);
    expect(harness.editor.textContent).toBe("Intro paragraph\n[Inline Figure]\nPart 2\nAfter image text");
    expect(harness.dispatched).toEqual(["paste"]);
  });

  it("falls back safely on plain contenteditable without a paste listener using insertHTML and without clearing on append:true", () => {
    const harness = makeEditableHarness({
      initialText: "Existing line",
      execCommand(cmd, val, el) {
        if (cmd === "insertHTML" && el) {
          const p = makeChildEl("p");
          p.textContent = htmlToPlainText(String(val ?? ""));
          el.children.push(p);
          return true;
        }
        return false;
      }
    });

    const result = harness.run<{ ok: boolean; astSync: string; usedFallback: boolean }>(
      buildDomFillScript('[contenteditable="true"]', "", "fill", {
        html: "<p>Appended rich line</p>",
        append: true
      })
    );

    expect(result).toMatchObject({ ok: true, astSync: "execCommand", usedFallback: false });
    expect(harness.execCalls).toEqual([{ cmd: "insertHTML", val: "<p>Appended rich line</p>" }]);
    expect(harness.editor.textContent).toBe("Existing line\nAppended rich line");
    expect(harness.selectAllCalled).toBe(false);
  });

  it("never wipes existing children during DOM fallback when append:true and execCommand returns false", () => {
    const harness = makeEditableHarness({
      initialText: "Existing line",
      execCommand: () => false
    });

    const result = harness.run<{ ok: boolean; astSync: string; usedFallback: boolean }>(
      buildDomFillScript('[contenteditable="true"]', "Appended text", "fill", { append: true })
    );

    expect(result).toMatchObject({ ok: true, astSync: "dom_fallback", usedFallback: true });
    expect(harness.editor.textContent).toBe("Existing line\nAppended text");
    expect(harness.selectAllCalled).toBe(false);
  });

  it("keeps plain-text replace fill 100% identical (sets only text/plain, calls selectAllChildren)", () => {
    const harness = makeEditableHarness({
      onPaste(ev, el) {
        ev.preventDefault();
        el.textContent = ev.clipboardData?.getData("text/plain") ?? "";
      }
    });

    const result = harness.run<{ ok: boolean; astSync: string; hasHtml?: boolean; append?: boolean }>(
      buildDomFillScript('[contenteditable="true"]', "Plain text only", "fill")
    );

    expect(result).toMatchObject({ ok: true, astSync: "paste" });
    expect(result.hasHtml).toBeUndefined();
    expect(result.append).toBeUndefined();
    expect(harness.selectAllCalled).toBe(true);
    expect(harness.pasteEvents[0]?.clipboardData?.setCalls).toEqual([
      { type: "text/plain", value: "Plain text only" }
    ]);
  });

  it("BrowserDriver.act fill with append:true NEVER sends CDP press_key Backspace and passes html without text", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const evalScripts: string[] = [];

    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return textResult("9: Write Article / X (https://x.com/compose/articles/edit/12345) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        return textResult(
          [
            'uid=1_0 RootWebArea "Write Article / X"',
            '  uid=1_5 textbox "Article body" focusable multiline'
          ].join("\n")
        );
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("MAX_VISIT")) return jsonScriptResult({ ok: true, items: [] });
        evalScripts.push(fn);
        return jsonScriptResult({
          ok: true,
          kind: "contenteditable",
          astSync: "paste",
          verified: true,
          usedFallback: false,
          hasHtml: true,
          append: true,
          length: 42,
          tagName: "DIV"
        });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:9");
    await driver.snapshot(target, {});

    // Note: uid=1_5 does NOT have `editable` flag in AXTree, yet html/append MUST still route to domFill (never native `fill`).
    const html = "<h2>Next Section</h2><p>Appended after image</p>";
    const res = await driver.act(target, {
      kind: "fill",
      ref: "@e1",
      html,
      append: true
    });

    expect(res.sideEffectDelivered).toBe("yes");
    expect(res.data).toMatchObject({
      tool: "evaluate_script",
      fieldKind: "contenteditable",
      astSync: "paste",
      verified: true,
      hasHtml: true,
      append: true
    });
    expect(calls.filter((c) => c.name === "fill")).toHaveLength(0);
    expect(calls.filter((c) => c.name === "press_key")).toHaveLength(0);
    expect(evalScripts).toHaveLength(1);
    expect(evalScripts[0]).toContain("const append = true;");
    expect(evalScripts[0]).toContain("const deferClearToCdp = false;");
    expect(evalScripts[0]).toContain(JSON.stringify(html));
    expect(evalScripts[0]).toContain(JSON.stringify("Next Section\nAppended after image"));
    await driver.close();
  });

  it("BrowserDriver.act fill in replace mode with html clears via CDP Backspace then pastes html on pass 2", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const evalScripts: string[] = [];
    let evalPass = 0;

    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return textResult("9: Write Article / X (https://x.com/compose/articles/edit/12345) [selected]", PAGES_RESULT);
      if (name === "select_page") return textResult("{}");
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        evalScripts.push(fn);
        evalPass += 1;
        if (evalPass === 1) {
          return jsonScriptResult({ ok: true, kind: "contenteditable", needsCdpClear: true, length: 15, tagName: "DIV" });
        }
        return jsonScriptResult({
          ok: true,
          kind: "contenteditable",
          astSync: "paste",
          verified: true,
          usedFallback: false,
          hasHtml: true,
          length: 25,
          tagName: "DIV"
        });
      }
      if (name === "press_key") return textResult("Successfully pressed key: Backspace");
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:9");
    const html = "<h2>Fresh Article</h2><p>Clean body</p>";
    const res = await driver.act(target, {
      kind: "fill",
      selector: '[contenteditable="true"]',
      html
    });

    expect(res.sideEffectDelivered).toBe("yes");
    expect(res.data).toMatchObject({ astSync: "paste", hasHtml: true });
    expect(calls.filter((c) => c.name === "press_key")).toHaveLength(1);
    expect(evalScripts).toHaveLength(2);
    expect(evalScripts[0]).toContain("const deferClearToCdp = true;");
    expect(evalScripts[1]).toContain("const deferClearToCdp = false;");
    expect(evalScripts[1]).toContain(JSON.stringify(html));
    await driver.close();
  });
});
