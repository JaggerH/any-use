import { describe, expect, it } from "vitest";
import { AnyRouter, parseTarget } from "@any-use/core";
import {
  BrowserDriver,
  buildDomChallengeCheckScript,
  buildDomFillScript,
  buildDomInteractiveScanScript,
  buildDomVerifyTextChallengeScript,
  type DomChallengeDetection,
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

class FakeEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly composed: boolean;
  target: unknown = null;

  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean; composed?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles === true;
    this.cancelable = init?.cancelable === true;
    this.composed = init?.composed === true;
  }
}

class FakeInputEvent extends FakeEvent {
  readonly inputType: string;
  readonly data: string | null;

  constructor(
    type: string,
    init?: {
      bubbles?: boolean;
      cancelable?: boolean;
      composed?: boolean;
      inputType?: string;
      data?: string | null;
    }
  ) {
    super(type, init);
    this.inputType = init?.inputType ?? "";
    this.data = init?.data ?? null;
  }
}

/**
 * Simulates native HTMLInputElement / HTMLTextAreaElement prototype value descriptors
 * plus React 16/17/18/19's exact `trackValueOnNode` own-property setter & `_valueTracker`
 * delta check (`updateValueIfChanged`).
 */
class FakeNativeInputElement {
  readonly nodeType = 1;
  readonly tagName: "INPUT" | "TEXTAREA";
  type: string;
  id: string;
  name: string;
  className = "";
  isConnected = true;
  focused = false;
  children: unknown[] = [];
  parentElement: unknown = null;
  ownerDocument: { defaultView: unknown } | null = null;
  _rawValue: string;
  declare value: string;
  _valueTracker?: {
    getValue: () => string;
    setValue: (val: string) => void;
    stopTracking: () => void;
  };
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Array<(ev: FakeEvent) => void>>();

  constructor(
    tagName: "INPUT" | "TEXTAREA",
    opts: { id?: string; name?: string; type?: string; value?: string; attrs?: Record<string, string> } = {}
  ) {
    this.tagName = tagName;
    this.type = tagName === "INPUT" ? (opts.type ?? "text") : "textarea";
    this.id = opts.id ?? "";
    this.name = opts.name ?? "";
    this._rawValue = opts.value ?? "";
    if (opts.id) this.attrs.set("id", opts.id);
    if (opts.name) this.attrs.set("name", opts.name);
    if (tagName === "INPUT") this.attrs.set("type", this.type);
    for (const [k, v] of Object.entries(opts.attrs ?? {})) {
      this.attrs.set(k, v);
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  getBoundingClientRect() {
    return { left: 20, top: 40, right: 620, bottom: 140, width: 600, height: 100 };
  }

  scrollIntoView(): void {}

  focus(): void {
    this.focused = true;
  }

  addEventListener(type: string, fn: (ev: FakeEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchEvent(ev: FakeEvent): boolean {
    ev.target = this;
    for (const fn of this.listeners.get(ev.type) ?? []) {
      fn(ev);
    }
    return true;
  }

  querySelector(): null {
    return null;
  }
}

class FakeHTMLInputElement extends FakeNativeInputElement {
  constructor(opts: { id?: string; name?: string; type?: string; value?: string; attrs?: Record<string, string> } = {}) {
    super("INPUT", opts);
  }
}

class FakeHTMLTextAreaElement extends FakeNativeInputElement {
  constructor(opts: { id?: string; name?: string; value?: string; attrs?: Record<string, string> } = {}) {
    super("TEXTAREA", opts);
  }
}

Object.defineProperty(FakeHTMLInputElement.prototype, "value", {
  configurable: true,
  get(this: FakeNativeInputElement) {
    return this._rawValue;
  },
  set(this: FakeNativeInputElement, next: unknown) {
    this._rawValue = String(next ?? "");
  }
});

Object.defineProperty(FakeHTMLTextAreaElement.prototype, "value", {
  configurable: true,
  get(this: FakeNativeInputElement) {
    return this._rawValue;
  },
  set(this: FakeNativeInputElement, next: unknown) {
    // HTML spec: textarea normalizes CRLF / CR to LF
    this._rawValue = String(next ?? "").replace(/\r\n?/g, "\n");
  }
});

/**
 * Attaches React 18+ controlled-input value tracking (`trackValueOnNode` +
 * `updateValueIfChanged`) to a FakeHTMLInputElement or FakeHTMLTextAreaElement.
 */
function attachReactControlledBinding(el: FakeHTMLInputElement | FakeHTMLTextAreaElement) {
  const proto = el.tagName === "TEXTAREA" ? FakeHTMLTextAreaElement.prototype : FakeHTMLInputElement.prototype;
  const nativeDesc = Object.getOwnPropertyDescriptor(proto, "value")!;
  let trackedValue = String(nativeDesc.get!.call(el));
  let reactState = trackedValue;
  let onChangeCalls = 0;
  let changeEventCalls = 0;
  let inputEventCalls = 0;

  // React's own-property value override updates tracker whenever raw `el.value = ...` is used!
  Object.defineProperty(el, "value", {
    configurable: true,
    get() {
      return nativeDesc.get!.call(this);
    },
    set(val: unknown) {
      trackedValue = String(val ?? "");
      nativeDesc.set!.call(this, val);
    }
  });

  el._valueTracker = {
    getValue: () => trackedValue,
    setValue: (val: string) => {
      trackedValue = String(val ?? "");
    },
    stopTracking: () => {
      delete el._valueTracker;
      delete (el as unknown as Record<string, unknown>).value;
    }
  };

  // React root delegated `input` listener calls `updateValueIfChanged(node)` before invoking `onChange`.
  el.addEventListener("input", () => {
    inputEventCalls += 1;
    const currentValue = String(nativeDesc.get!.call(el));
    if (currentValue !== trackedValue) {
      trackedValue = currentValue;
      reactState = currentValue;
      onChangeCalls += 1;
    }
  });

  el.addEventListener("change", () => {
    changeEventCalls += 1;
  });

  return {
    getReactState: () => reactState,
    getOnChangeCalls: () => onChangeCalls,
    getInputEventCalls: () => inputEventCalls,
    getChangeEventCalls: () => changeEventCalls,
    getTrackedValue: () => trackedValue
  };
}

function createReactFormEnv(elements: Array<FakeHTMLInputElement | FakeHTMLTextAreaElement>) {
  const bySelector = (sel: string): Array<FakeHTMLInputElement | FakeHTMLTextAreaElement> => {
    const trimmed = sel.trim();
    return elements.filter((el) => {
      if (trimmed.startsWith("#")) return el.id === trimmed.slice(1);
      const nameMatch = /^\[name=["']?([^"'\]]+)["']?\]$/.exec(trimmed);
      if (nameMatch !== null) return el.name === nameMatch[1];
      const refMatch = /^\[data-any-ref=["']?([^"'\]]+)["']?\]$/.exec(trimmed);
      if (refMatch !== null) return el.getAttribute("data-any-ref") === refMatch[1];
      return el.tagName.toLowerCase() === trimmed.toLowerCase();
    });
  };

  const fakeWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLTextAreaElement: FakeHTMLTextAreaElement,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", overflow: "visible" })
  };
  const fakeBody = {
    nodeType: 1,
    tagName: "BODY",
    isConnected: true,
    children: elements,
    innerText: "",
    textContent: "",
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 })
  };
  const fakeDocument = {
    body: fakeBody,
    documentElement: fakeBody,
    title: "Edit Submission",
    defaultView: fakeWindow,
    querySelectorAll: (sel: string) => bySelector(sel),
    querySelector: (sel: string) => bySelector(sel)[0] ?? null
  };
  for (const el of elements) {
    el.ownerDocument = fakeDocument;
    el.parentElement = fakeBody;
  }

  const runScript = <T>(script: string, rootEl?: FakeHTMLInputElement | FakeHTMLTextAreaElement): T => {
    const fn = new Function(
      "window",
      "document",
      "location",
      "Event",
      "InputEvent",
      "HTMLInputElement",
      "HTMLTextAreaElement",
      "rootEl",
      `const compiled = (${script}); return rootEl !== undefined ? compiled(rootEl) : compiled();`
    );
    return fn(
      fakeWindow,
      fakeDocument,
      { href: "https://app.example.com/submissions/123/edit" },
      FakeEvent,
      FakeInputEvent,
      FakeHTMLInputElement,
      FakeHTMLTextAreaElement,
      rootEl
    ) as T;
  };

  return { runScript, fakeDocument, fakeWindow };
}

describe("Defect 1: React 18+ controlled <input>/<textarea> & Vue v-model fill/type sync", () => {
  it("demonstrates raw .value assignment fails React _valueTracker, while buildDomFillScript syncs 124-char <input>, 190-char <textarea>, and 16 KB multiline Markdown", () => {
    const titleInput = new FakeHTMLInputElement({ id: "submission-title", name: "title" });
    const bioArea = new FakeHTMLTextAreaElement({ id: "bio", name: "biography" });
    const descArea = new FakeHTMLTextAreaElement({ id: "description", name: "description" });

    const titleReact = attachReactControlledBinding(titleInput);
    const bioReact = attachReactControlledBinding(bioArea);
    const descReact = attachReactControlledBinding(descArea);
    const env = createReactFormEnv([titleInput, bioArea, descArea]);

    const title124 =
      "Stored Cross-Site Scripting via Unsanitized Markdown Link Rendering in Team Workspace Settings Modal Component (PoC Included)";
    expect(title124.length).toBe(125);
    const titleExact124 = title124.slice(0, 124);
    expect(titleExact124.length).toBe(124);

    // Negative control: raw `el.value = ...` + `dispatchEvent(new Event("input"))` (upstream Puppeteer >=100 chars)
    // updates _valueTracker to the same value, so React NEVER fires onChange!
    (titleInput as unknown as { value: string }).value = titleExact124;
    titleInput.dispatchEvent(new FakeEvent("input", { bubbles: true }));
    expect(titleReact.getOnChangeCalls()).toBe(0);
    expect(titleReact.getReactState()).toBe("");

    // Now our React-synced buildDomFillScript runs on the ALREADY-mutated input (prevValue === nextValue!),
    // resets _valueTracker to "", calls native prototype setter, and dispatches InputEvent + change -> React syncs!
    const titleRes = env.runScript<{ ok: boolean; verified: boolean; length: number }>(
      buildDomFillScript("#submission-title", titleExact124, "fill")
    );
    expect(titleRes).toMatchObject({ ok: true, verified: true, length: 124 });
    expect(titleInput.focused).toBe(true);
    expect(titleReact.getOnChangeCalls()).toBe(1);
    expect(titleReact.getReactState()).toBe(titleExact124);
    expect(titleReact.getChangeEventCalls()).toBe(1);

    // 190-char <textarea> fill
    const bio190 =
      "Security researcher specializing in browser isolation, memory safety, and distributed web application protocols. Passionate about reproducible PoCs, clean triage notes, and verified fixes!!!";
    expect(bio190.length).toBe(190);
    const bioRes = env.runScript<{ ok: boolean; verified: boolean; length: number }>(
      buildDomFillScript("#bio", bio190, "fill")
    );
    expect(bioRes).toMatchObject({ ok: true, verified: true, length: 190 });
    expect(bioReact.getOnChangeCalls()).toBe(1);
    expect(bioReact.getReactState()).toBe(bio190);

    // 16 KB+ multiline Markdown <textarea> fill (with quotes, backticks, Unicode, and newlines)
    const block = [
      "### Reproduction Steps — 中文测试 & \"Quotes\" 'Single'",
      "```ts",
      'const payload = `<img src=x onerror="alert(\'xss\')">`;',
      "console.log(`line with \\backslashes\\ and ${payload}`);",
      "```",
      "- Step 1: Open `/settings/profile` and inspect `Authorization: Bearer ...`",
      "- Step 2: Observe state sync across controlled `<textarea>` components.\n"
    ].join("\n");
    const markdown16Kb = Array.from({ length: 60 }, (_, idx) => `## Section ${idx + 1}\n${block}`).join("\n");
    expect(Buffer.byteLength(markdown16Kb, "utf8")).toBeGreaterThan(16 * 1024);

    const descRes = env.runScript<{ ok: boolean; verified: boolean; length: number }>(
      buildDomFillScript(null, markdown16Kb, "fill"),
      descArea
    );
    expect(descRes).toMatchObject({ ok: true, verified: true, length: markdown16Kb.length });
    expect(descReact.getOnChangeCalls()).toBe(1);
    expect(descReact.getReactState()).toBe(markdown16Kb);
    expect(descArea.value).toBe(markdown16Kb);
  });

  it("supports type (append) > 120 chars, fill --append on <textarea>, clearing to empty string, and Vue v-model", () => {
    const reactArea = new FakeHTMLTextAreaElement({ id: "notes", value: "Existing summary:\n" });
    const reactBinding = attachReactControlledBinding(reactArea);

    const vueInput = new FakeHTMLInputElement({ id: "vue-field", value: "" });
    let vueModel = "";
    vueInput.addEventListener("input", (ev) => {
      vueModel = String((ev.target as FakeHTMLInputElement).value);
    });

    const env = createReactFormEnv([reactArea, vueInput]);

    // 1. `type` (append) > 120 chars preserves existing text and fires React onChange
    const append140 =
      "Appended 140-character detail line verifying that type mode NEVER silently clears existing textarea content and always syncs React 18 state!";
    expect(append140.length).toBeGreaterThan(120);
    const typeRes = env.runScript<{ ok: boolean; verified: boolean }>(
      buildDomFillScript("#notes", append140, "type")
    );
    expect(typeRes).toMatchObject({ ok: true, verified: true });
    expect(reactBinding.getOnChangeCalls()).toBe(1);
    expect(reactBinding.getReactState()).toBe(`Existing summary:\n${append140}`);

    // 2. `fill --append` on <textarea> appends cleanly and updates React state again
    const extraLine = "\nSecond appended paragraph with Unicode 漏洞详情 and `backticks`.";
    const appendRes = env.runScript<{ ok: boolean; verified: boolean }>(
      buildDomFillScript("#notes", extraLine, "fill", { append: true })
    );
    expect(appendRes).toMatchObject({ ok: true, verified: true });
    expect(reactBinding.getOnChangeCalls()).toBe(2);
    expect(reactBinding.getReactState()).toBe(`Existing summary:\n${append140}${extraLine}`);

    // 3. Clearing React controlled textarea to "" fires onChange("")
    const clearRes = env.runScript<{ ok: boolean; verified: boolean; length: number }>(
      buildDomFillScript("#notes", "", "fill")
    );
    expect(clearRes).toMatchObject({ ok: true, verified: true, length: 0 });
    expect(reactBinding.getOnChangeCalls()).toBe(3);
    expect(reactBinding.getReactState()).toBe("");

    // 4. Vue-style v-model listener receives input event with updated e.target.value
    const vuePayload = "Vue controlled payload exceeding 120 characters — ".repeat(3);
    const vueRes = env.runScript<{ ok: boolean; verified: boolean }>(
      buildDomFillScript("#vue-field", vuePayload, "fill")
    );
    expect(vueRes).toMatchObject({ ok: true, verified: true });
    expect(vueModel).toBe(vuePayload);
  });

  it("routes BrowserDriver act fill & type via atomic evaluate_script for --ref @eN (AXTree uid & dom:*), --selector, and arbitrary lengths without calling upstream fill", async () => {
    const titleEl = new FakeHTMLInputElement({ id: "title", attrs: { "data-any-ref": "dom-1" } });
    const descEl = new FakeHTMLTextAreaElement({ id: "desc", value: "Prefix: " });
    const titleReact = attachReactControlledBinding(titleEl);
    const descReact = attachReactControlledBinding(descEl);
    const env = createReactFormEnv([titleEl, descEl]);
    const uidToEl = new Map<string, FakeHTMLInputElement | FakeHTMLTextAreaElement>([
      ["1_1", titleEl],
      ["1_2", descEl]
    ]);

    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") {
        return textResult("10: Edit Form (https://app.example.com/edit) [selected]", {
          pages: [{ id: 10, title: "Edit Form", url: "https://app.example.com/edit", selected: true }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        return textResult(
          [
            'uid=1_0 RootWebArea "Edit Form"',
            '  uid=1_1 textbox "Submission title"',
            '  uid=1_2 textbox "Description" multiline'
          ].join("\n")
        );
      }
      if (name === "evaluate_script") {
        const fnSrc = String(args.function ?? "");
        const uids = Array.isArray(args.args) ? (args.args as string[]) : [];
        if (fnSrc.includes("detectVisibleChallenge") && fnSrc.includes("data-any-ref") && uids.length === 0 && !fnSrc.includes("const mode =")) {
          return jsonScriptResult({ ok: true, items: [], challenge: null, pageTitle: "Edit Form", pageUrl: "https://app.example.com/edit" });
        }
        const rootEl = uids.length > 0 ? uidToEl.get(uids[0]!) : undefined;
        const result = env.runScript<unknown>(fnSrc, rootEl);
        return jsonScriptResult(result);
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:10");
    await driver.snapshot(target, {});

    // 1. Long 124-char fill via --ref @e1 (AXTree uid) -> NEVER calls upstream `fill`, updates React state!
    const title124 = "A".repeat(124);
    const r1 = await driver.act(target, { kind: "fill", ref: "@e1", text: title124 });
    expect(r1.sideEffectDelivered).toBe("yes");
    expect(r1.data).toMatchObject({ tool: "evaluate_script", mode: "fill", verified: true, length: 124 });
    expect(titleReact.getReactState()).toBe(title124);
    expect(titleReact.getOnChangeCalls()).toBe(1);

    // 2. Long >120-char `type` via --ref @e2 (AXTree uid) -> APPENDS to "Prefix: ", updates React state!
    const typed150 = "B".repeat(150);
    const r2 = await driver.act(target, { kind: "type", ref: "@e2", text: typed150 });
    expect(r2.sideEffectDelivered).toBe("yes");
    expect(r2.data).toMatchObject({ tool: "evaluate_script", mode: "type", verified: true });
    expect(descReact.getReactState()).toBe(`Prefix: ${typed150}`);
    expect(descReact.getOnChangeCalls()).toBe(1);

    // 3. Long 16 KB fill via --selector -> updates React state cleanly!
    const big16Kb = `${"Line of markdown with `code` and 中文\n".repeat(450)}`;
    expect(Buffer.byteLength(big16Kb, "utf8")).toBeGreaterThan(16 * 1024);
    const r3 = await driver.act(target, { kind: "fill", selector: "#desc", text: big16Kb });
    expect(r3.sideEffectDelivered).toBe("yes");
    expect(r3.data).toMatchObject({ tool: "evaluate_script", mode: "fill", verified: true });
    expect(descReact.getReactState()).toBe(big16Kb);
    expect(descReact.getOnChangeCalls()).toBe(2);

    // Upstream chrome-devtools-mcp `fill` was NEVER called for any of these text inputs/textareas!
    expect(calls.filter((c) => c.name === "fill")).toHaveLength(0);
    await driver.close();
  });
});

interface MockDomEl {
  nodeType: number;
  tagName: string;
  id: string;
  className: string;
  isConnected: boolean;
  parentElement: MockDomEl | null;
  children: MockDomEl[];
  shadowRoot: { children: MockDomEl[]; host: MockDomEl } | null;
  attrs: Map<string, string>;
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  style: Record<string, string>;
  textContent: string;
  innerText: string;
  value?: string;
  type?: string;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number };
  getRootNode(): unknown;
}

function createChallengeDom(options: { title?: string; url?: string } = {}) {
  const makeEl = (
    tagName: string,
    opts: {
      id?: string;
      className?: string;
      attrs?: Record<string, string>;
      rect?: { left?: number; top?: number; width: number; height: number };
      style?: Record<string, string>;
      text?: string;
      type?: string;
      value?: string;
    } = {}
  ): MockDomEl => {
    const attrs = new Map<string, string>(Object.entries(opts.attrs ?? {}));
    if (opts.id !== undefined) attrs.set("id", opts.id);
    if (opts.className !== undefined) attrs.set("class", opts.className);
    if (opts.type !== undefined) attrs.set("type", opts.type);
    const left = opts.rect?.left ?? 10;
    const top = opts.rect?.top ?? 10;
    const width = opts.rect?.width ?? 300;
    const height = opts.rect?.height ?? 65;
    return {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      id: opts.id ?? "",
      className: opts.className ?? "",
      isConnected: true,
      parentElement: null,
      children: [],
      shadowRoot: null,
      attrs,
      rect: { left, top, right: left + width, bottom: top + height, width, height },
      style: {
        display: "block",
        visibility: "visible",
        opacity: "1",
        overflow: "visible",
        ...(opts.style ?? {})
      },
      textContent: opts.text ?? "",
      innerText: opts.text ?? "",
      ...(opts.type !== undefined ? { type: opts.type } : {}),
      ...(opts.value !== undefined ? { value: opts.value } : {}),
      getAttribute(name: string) {
        return this.attrs.get(name) ?? null;
      },
      hasAttribute(name: string) {
        return this.attrs.has(name);
      },
      getBoundingClientRect() {
        return this.rect;
      },
      getRootNode() {
        let cur: MockDomEl = this;
        while (cur.parentElement) cur = cur.parentElement;
        return cur;
      }
    };
  };

  const append = (parent: MockDomEl, child: MockDomEl): MockDomEl => {
    child.parentElement = parent;
    parent.children.push(child);
    return child;
  };

  const body = makeEl("body", { rect: { width: 1280, height: 800 } });

  const queryAll = (sel: string): MockDomEl[] => {
    const out: MockDomEl[] = [];
    const wantTurnstile = sel.includes("cf-turnstile-response");
    const walk = (node: MockDomEl) => {
      for (const child of node.children) {
        if (wantTurnstile && (child.tagName === "INPUT" || child.tagName === "TEXTAREA") && child.getAttribute("name") === "cf-turnstile-response") {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(body);
    return out;
  };

  const documentObj = {
    body,
    documentElement: body,
    title: options.title ?? "Edit Submission",
    querySelectorAll: queryAll,
    querySelector: (sel: string) => queryAll(sel)[0] ?? null
  };
  const windowObj = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: (el: MockDomEl) => el.style
  };
  const locationObj = { href: options.url ?? "https://app.example.com/submissions/123/edit" };

  const runScript = <T>(script: string): T => {
    const fn = new Function("window", "document", "location", `return (${script})();`);
    return fn(windowObj, documentObj, locationObj) as T;
  };

  return { body, makeEl, append, runScript, documentObj, locationObj };
}

describe("Defect 2: Hidden text_challenge false-positive suppression & real visible challenge non-regression", () => {
  it("suppresses hidden/0x0/opacity:0/display:none/collapsed Turnstile container text ('验证您是真人' / 'Verify you are human') in DOM verifier and wait --gone", async () => {
    const dom = createChallengeDom({
      title: "Edit Submission",
      url: "https://app.example.com/submissions/999/edit"
    });
    // Normal visible page content
    dom.append(dom.body, dom.makeEl("h1", { text: "Submit Vulnerability Report", rect: { width: 500, height: 40 } }));
    // Hidden / 0x0 / opacity:0 / display:none / visibility:hidden / sr-only challenge remnants
    dom.append(dom.body, dom.makeEl("div", { text: "验证您是真人", style: { display: "none" }, rect: { width: 300, height: 65 } }));
    dom.append(dom.body, dom.makeEl("div", { text: "Verify you are human", style: { visibility: "hidden" }, rect: { width: 300, height: 65 } }));
    dom.append(dom.body, dom.makeEl("div", { text: "验证您是真人", style: { opacity: "0" }, rect: { width: 300, height: 65 } }));
    dom.append(dom.body, dom.makeEl("div", { text: "验证您是真人", rect: { width: 0, height: 0 } }));
    dom.append(
      dom.body,
      dom.makeEl("span", {
        text: "Verify you are human",
        style: { overflow: "hidden", clip: "rect(0px, 0px, 0px, 0px)" },
        rect: { width: 1, height: 1 }
      })
    );
    // Collapsed 0x0 Turnstile widget container with hidden input and 0x0 iframe
    const tsWrap = dom.append(dom.body, dom.makeEl("div", { className: "cf-turnstile", rect: { width: 0, height: 0 } }));
    dom.append(tsWrap, dom.makeEl("input", { type: "hidden", attrs: { name: "cf-turnstile-response" }, value: "", rect: { width: 0, height: 0 } }));
    dom.append(
      tsWrap,
      dom.makeEl("iframe", {
        attrs: { src: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile" },
        rect: { width: 0, height: 0 }
      })
    );

    // 1. Standalone DOM challenge check -> null
    const domCheck = dom.runScript<{ ok: boolean; challenge: DomChallengeDetection | null }>(
      buildDomChallengeCheckScript()
    );
    expect(domCheck.challenge).toBeNull();

    // 2. DOM text-challenge visibility verifier -> verified: false (hidden_text_only)
    const verifyCn = dom.runScript<{ ok: boolean; verified: boolean; reason: string }>(
      buildDomVerifyTextChallengeScript("text:验证您是真人")
    );
    expect(verifyCn).toEqual({ ok: true, verified: false, reason: "hidden_text_only" });

    const verifyEn = dom.runScript<{ ok: boolean; verified: boolean; reason: string }>(
      buildDomVerifyTextChallengeScript("text:Verify you are human")
    );
    expect(verifyEn).toEqual({ ok: true, verified: false, reason: "hidden_text_only" });

    // 3. Full BrowserDriver + AnyRouter `snapshot` AND `wait --gone "Report vulnerability"`
    //    when take_snapshot AXTree leaks hidden "验证您是真人" text!
    let snapPoll = 0;
    const caller: McpToolCaller = async (name, args = {}) => {
      if (name === "list_pages") {
        return textResult("100: Edit Submission (https://app.example.com/submissions/999/edit) [selected]", {
          pages: [{ id: 100, title: "Edit Submission", url: "https://app.example.com/submissions/999/edit", selected: true }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        snapPoll += 1;
        const reportBtn = snapPoll <= 1 ? '  uid=1_2 button "Report vulnerability"\n' : "";
        return textResult(
          [
            "# take_snapshot response",
            "## Latest page snapshot",
            'uid=1_0 RootWebArea "Edit Submission" url="https://app.example.com/submissions/999/edit"',
            '  uid=1_1 heading "Submit Vulnerability Report" level="1"',
            reportBtn + '  uid=1_99 StaticText "验证您是真人"'
          ].join("\n")
        );
      }
      if (name === "evaluate_script") {
        const fnSrc = String(args.function ?? "");
        const result = dom.runScript<unknown>(fnSrc);
        return jsonScriptResult(result);
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: caller,
      sleep: async () => {}
    });
    const router = new AnyRouter();
    router.registerDriver(driver);

    // snapshot succeeds without false-positive challenge_detected!
    const snapEnv = await router.snapshot("browser:chrome:100", { fullTree: true, noCache: true });
    expect(snapEnv.ok).toBe(true);

    // wait --gone "Report vulnerability" succeeds cleanly on poll 2!
    const waitEnv = await router.wait("browser:chrome:100", {
      gone: "Report vulnerability",
      timeoutMs: 2_000,
      pollIntervalMs: 10
    });
    expect(waitEnv.ok).toBe(true);
    if (waitEnv.ok) {
      expect(waitEnv.data?.satisfied).toBe(true);
      expect(waitEnv.data?.matched).toEqual({ gone: "Report vulnerability" });
    }
    await router.close();
  });

  it("NON-REGRESSION: real visible text challenges, visible Turnstile iframes, and visible closed-shadow Turnstile hosts STILL immediately trigger challenge_detected", async () => {
    // Case A: Real visible Chinese text challenge banner
    const visibleTextDom = createChallengeDom({ title: "Account Verification", url: "https://target.test/verify" });
    visibleTextDom.append(
      visibleTextDom.body,
      visibleTextDom.makeEl("div", { text: "请验证您是真人以继续访问", rect: { width: 320, height: 48 } })
    );
    expect(
      visibleTextDom.runScript<{ ok: boolean; verified: boolean; reason: string }>(
        buildDomVerifyTextChallengeScript("text:验证您是真人")
      )
    ).toEqual({ ok: true, verified: true, reason: "visible_text" });

    // End-to-end BrowserDriver snapshot MUST reject with challenge_detected!
    const visibleTextDriver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: async (name, args = {}) => {
        if (name === "list_pages") {
          return textResult("1: Account Verification (https://target.test/verify) [selected]", {
            pages: [{ id: 1, title: "Account Verification", url: "https://target.test/verify", selected: true }]
          });
        }
        if (name === "select_page") return textResult("{}");
        if (name === "take_snapshot") {
          return textResult('uid=1_0 RootWebArea "Account Verification"\n  uid=1_1 StaticText "请验证您是真人以继续访问"');
        }
        if (name === "evaluate_script") {
          return jsonScriptResult(visibleTextDom.runScript<unknown>(String(args.function ?? "")));
        }
        return textResult("{}");
      }
    });
    await expect(visibleTextDriver.snapshot(parseTarget("browser:chrome:1"), {})).rejects.toMatchObject({
      code: "challenge_detected",
      details: { provider: "text_challenge", signal: "text:验证您是真人" }
    });
    await visibleTextDriver.close();

    // Case B: Real visible English text challenge ("Verify you are human")
    const visibleEnDom = createChallengeDom({ title: "Security Check", url: "https://target.test/gate" });
    visibleEnDom.append(
      visibleEnDom.body,
      visibleEnDom.makeEl("p", { text: "Verify you are human to proceed", rect: { width: 280, height: 24 } })
    );
    expect(
      visibleEnDom.runScript<{ ok: boolean; verified: boolean; reason: string }>(
        buildDomVerifyTextChallengeScript("text:Verify you are human")
      )
    ).toEqual({ ok: true, verified: true, reason: "visible_text" });

    // Case C: Real visible Cloudflare Turnstile iframe (>= 20x20)
    const visibleIframeDom = createChallengeDom({ title: "Checkout", url: "https://target.test/pay" });
    visibleIframeDom.append(
      visibleIframeDom.body,
      visibleIframeDom.makeEl("iframe", {
        attrs: { src: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile" },
        rect: { width: 300, height: 65 }
      })
    );
    expect(
      visibleIframeDom.runScript<{ ok: boolean; verified: boolean; reason: string; challenge?: DomChallengeDetection }>(
        buildDomVerifyTextChallengeScript("text:验证您是真人")
      )
    ).toMatchObject({
      ok: true,
      verified: true,
      reason: "visible_dom_challenge",
      challenge: { provider: "cloudflare_turnstile" }
    });
    expect(
      visibleIframeDom.runScript<{ ok: boolean; challenge: DomChallengeDetection | null }>(
        buildDomInteractiveScanScript()
      ).challenge
    ).toMatchObject({ provider: "cloudflare_turnstile" });

    // Case D: Real visible anonymous closed-shadow Turnstile host div (300x65) next to input[name="cf-turnstile-response"]
    const closedShadowDom = createChallengeDom({ title: "Submit Form", url: "https://target.test/form" });
    const widgetWrapper = closedShadowDom.append(closedShadowDom.body, closedShadowDom.makeEl("div", { rect: { width: 300, height: 65 } }));
    closedShadowDom.append(widgetWrapper, closedShadowDom.makeEl("div", { rect: { width: 300, height: 65 } }));
    closedShadowDom.append(
      widgetWrapper,
      closedShadowDom.makeEl("input", { type: "hidden", attrs: { name: "cf-turnstile-response" }, value: "", rect: { width: 0, height: 0 } })
    );
    expect(
      closedShadowDom.runScript<{ ok: boolean; verified: boolean; reason: string }>(
        buildDomVerifyTextChallengeScript("text:验证您是真人")
      )
    ).toEqual({ ok: true, verified: true, reason: "visible_turnstile_host" });
  });
});
