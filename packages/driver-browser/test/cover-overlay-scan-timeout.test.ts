import { describe, expect, it } from "vitest";
import { parseTarget } from "@any-use/core";
import {
  BrowserDriver,
  buildDomInteractiveScanScript,
  buildSelectorLocateScript,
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

interface MockRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

interface MockStyle {
  display: string;
  visibility: string;
  opacity: string;
  cursor: string;
  pointerEvents: string;
  backgroundImage: string;
  overflow: string;
  overflowX: string;
  overflowY: string;
}

interface MockEl {
  nodeType: number;
  tagName: string;
  id: string;
  className: string;
  type?: string;
  isConnected: boolean;
  isContentEditable: boolean;
  parentElement: MockEl | null;
  children: MockEl[];
  attributes: Map<string, string>;
  rect: MockRect;
  style: MockStyle;
  ownText: string;
  zIndex: number;
  scrollCalls: number;
  readonly textContent: string;
  readonly innerText: string;
  nextElementSibling: MockEl | null;
  previousElementSibling: MockEl | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  getBoundingClientRect(): MockRect;
  scrollIntoView(): void;
  getRootNode(): unknown;
  closest(sel: string): MockEl | null;
  querySelectorAll(sel: string): MockEl[];
}

function makeRect(left: number, top: number, width: number, height: number): MockRect {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function createMediaMockDom(options: {
  viewportWidth?: number;
  viewportHeight?: number;
  enableElementFromPoint?: boolean;
  /** When true, innerText omits opacity:0 / display:none / visibility:hidden subtrees. */
  strictInnerText?: boolean;
} = {}) {
  const allElements: MockEl[] = [];
  const vw = options.viewportWidth ?? 1280;
  const vh = options.viewportHeight ?? 800;
  const strictInnerText = options.strictInnerText ?? true;
  let querySelectorAllCalls = 0;

  function isStyleHidden(el: MockEl): boolean {
    if (el.style.display === "none" || el.style.visibility === "hidden") return true;
    const op = Number.parseFloat(el.style.opacity || "1");
    return !Number.isNaN(op) && op <= 0;
  }

  function makeEl(
    tagName: string,
    opts: {
      parent?: MockEl | null;
      id?: string;
      className?: string;
      type?: string;
      text?: string;
      attrs?: Record<string, string>;
      rect?: MockRect;
      cursor?: string;
      display?: string;
      visibility?: string;
      opacity?: string;
      pointerEvents?: string;
      backgroundImage?: string;
      zIndex?: number;
    } = {}
  ): MockEl {
    const attrs = new Map<string, string>(Object.entries(opts.attrs ?? {}));
    if (opts.className !== undefined) attrs.set("class", opts.className);
    if (opts.id !== undefined) attrs.set("id", opts.id);
    if (opts.type !== undefined) attrs.set("type", opts.type);

    const el: MockEl = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      id: opts.id ?? "",
      className: opts.className ?? "",
      ...(opts.type !== undefined ? { type: opts.type } : {}),
      isConnected: true,
      isContentEditable: false,
      parentElement: opts.parent ?? null,
      children: [],
      attributes: attrs,
      rect: opts.rect ?? makeRect(0, 0, 120, 40),
      style: {
        display: opts.display ?? "block",
        visibility: opts.visibility ?? "visible",
        opacity: opts.opacity ?? "1",
        cursor: opts.cursor ?? "auto",
        pointerEvents: opts.pointerEvents ?? "auto",
        backgroundImage: opts.backgroundImage ?? "none",
        overflow: "visible",
        overflowX: "visible",
        overflowY: "visible"
      },
      ownText: opts.text ?? "",
      zIndex: opts.zIndex ?? 0,
      scrollCalls: 0,
      get textContent(): string {
        return [this.ownText, ...this.children.map((c) => c.textContent)]
          .filter((s) => s.length > 0)
          .join(" ");
      },
      get innerText(): string {
        if (strictInnerText && isStyleHidden(this)) return "";
        return [this.ownText, ...this.children.map((c) => c.innerText)]
          .filter((s) => s.length > 0)
          .join(" ");
      },
      get nextElementSibling(): MockEl | null {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx >= 0 && idx + 1 < this.parentElement.children.length
          ? (this.parentElement.children[idx + 1] ?? null)
          : null;
      },
      get previousElementSibling(): MockEl | null {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx > 0 ? (this.parentElement.children[idx - 1] ?? null) : null;
      },
      getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
      },
      setAttribute(name: string, value: string): void {
        this.attributes.set(name, value);
        if (name === "class") this.className = value;
        if (name === "id") this.id = value;
      },
      removeAttribute(name: string): void {
        this.attributes.delete(name);
      },
      hasAttribute(name: string): boolean {
        return this.attributes.has(name);
      },
      getBoundingClientRect(): MockRect {
        return this.rect;
      },
      scrollIntoView(): void {
        this.scrollCalls += 1;
        if (this.rect.top < 0 || this.rect.top >= vh) {
          this.rect = makeRect(this.rect.left, 240, this.rect.width, this.rect.height);
        }
      },
      getRootNode(): unknown {
        return fakeDocument;
      },
      closest(sel: string): MockEl | null {
        let cur: MockEl | null = this;
        while (cur) {
          if (matchesSimple(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel: string): MockEl[] {
        const out: MockEl[] = [];
        const walk = (kids: MockEl[]) => {
          for (const k of kids) {
            if (matchesSimple(k, sel)) out.push(k);
            walk(k.children);
          }
        };
        walk(this.children);
        return out;
      }
    };
    if (opts.parent) opts.parent.children.push(el);
    allElements.push(el);
    return el;
  }

  function matchesSingle(el: MockEl, sel: string): boolean {
    const t = sel.trim();
    if (!t) return false;
    const hasMatch = /^([a-z0-9_.*#-]*):has\((.+)\)$/i.exec(t);
    if (hasMatch !== null) {
      const base = hasMatch[1] ?? "";
      const inner = hasMatch[2] ?? "";
      if (base !== "" && !matchesSingle(el, base)) return false;
      return el.querySelectorAll(inner).length > 0;
    }
    const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/.exec(t);
    if (attrEq !== null) return el.getAttribute(attrEq[1] ?? "") === (attrEq[2] ?? "");
    const attrContains = /^\[([^=\]*]+)\*="([^"]*)"\]$/.exec(t);
    if (attrContains !== null) {
      const val = el.getAttribute(attrContains[1] ?? "") ?? "";
      return val.includes(attrContains[2] ?? "");
    }
    if (t.startsWith("#")) return el.id === t.slice(1);
    if (t.startsWith(".")) {
      const classes = t.slice(1).split(".");
      const elClasses = el.className.split(/\s+/);
      return classes.every((c) => elClasses.includes(c));
    }
    return el.tagName.toLowerCase() === t.toLowerCase();
  }

  function matchesSimple(el: MockEl, sel: string): boolean {
    return sel.split(",").some((part) => matchesSingle(el, part));
  }

  const body = makeEl("body", { rect: makeRect(0, 0, vw, vh) });

  function isRenderedForHitTest(el: MockEl): boolean {
    let cur: MockEl | null = el;
    while (cur) {
      if (cur.hasAttribute("hidden")) return false;
      if (cur.style.display === "none" || cur.style.visibility === "hidden") return false;
      cur = cur.parentElement;
    }
    return el.style.pointerEvents !== "none";
  }

  function effectiveZ(el: MockEl): number {
    let z = 0;
    let cur: MockEl | null = el;
    while (cur) {
      if (cur.zIndex > z) z = cur.zIndex;
      cur = cur.parentElement;
    }
    return z;
  }

  const fakeDocument: Record<string, unknown> = {
    body,
    documentElement: body,
    title: "Creator Studio",
    querySelector(sel: string): MockEl | null {
      return allElements.find((el) => el !== body && matchesSimple(el, sel)) ?? null;
    },
    querySelectorAll(sel: string): MockEl[] {
      querySelectorAllCalls += 1;
      return allElements.filter((el) => el !== body && matchesSimple(el, sel));
    },
    getElementById(id: string): MockEl | null {
      return allElements.find((el) => el.id === id) ?? null;
    }
  };

  if (options.enableElementFromPoint !== false) {
    fakeDocument.elementFromPoint = (px: number, py: number): MockEl | null => {
      let best: MockEl | null = null;
      let bestZ = -Infinity;
      for (const el of allElements) {
        if (el === body || !isRenderedForHitTest(el)) continue;
        const r = el.rect;
        if (r.width <= 0 || r.height <= 0) continue;
        if (px >= r.left && px <= r.right && py >= r.top && py <= r.bottom) {
          const z = effectiveZ(el);
          if (z >= bestZ) {
            bestZ = z;
            best = el;
          }
        }
      }
      return best;
    };
  }

  const fakeWindow = {
    innerWidth: vw,
    innerHeight: vh,
    getComputedStyle(el: MockEl): MockStyle {
      return el.style;
    }
  };

  function run<T>(script: string): T {
    const fn = new Function(
      "document",
      "window",
      "location",
      `return (${script});`
    )(fakeDocument, fakeWindow, { href: "https://creator.example.com/publish/update" }) as () => T;
    return fn();
  }

  return {
    body,
    makeEl,
    run,
    getQuerySelectorAllCalls: () => querySelectorAllCalls,
    resetQuerySelectorAllCalls: () => {
      querySelectorAllCalls = 0;
    }
  };
}

describe("Generic clickable media/cover thumbnail overlay discovery in snapshot -i", () => {
  it("discovers cursor:pointer thumbnail <div> containing <img> + opacity:0 hover overlay <span>修改封面</span> and surfaces it in snapshot -i --query '修改封面'", async () => {
    const dom = createMediaMockDom();

    const section = dom.makeEl("div", { parent: dom.body, className: "cover-section", rect: makeRect(40, 80, 600, 260) });
    dom.makeEl("div", { parent: section, className: "section-title", text: "设置封面", rect: makeRect(40, 80, 120, 24) });

    // Clickable cover card with <img> + opacity:0 hover overlay (strictInnerText => card.innerText === "")
    const coverCard = dom.makeEl("div", {
      parent: section,
      className: "cover-card",
      cursor: "pointer",
      rect: makeRect(40, 120, 144, 192)
    });
    dom.makeEl("img", {
      parent: coverCard,
      className: "cover-preview-img",
      cursor: "pointer",
      rect: makeRect(40, 120, 144, 192)
    });
    const hoverMask = dom.makeEl("div", {
      parent: coverCard,
      className: "cover-mask",
      opacity: "0",
      cursor: "pointer",
      rect: makeRect(40, 120, 144, 192)
    });
    dom.makeEl("span", {
      parent: hoverMask,
      text: "修改封面",
      cursor: "pointer",
      rect: makeRect(72, 200, 80, 24)
    });

    const scanRes = dom.run<{ ok: boolean; items: DomInteractiveCandidate[] }>(
      buildDomInteractiveScanScript({ maxNodes: 200 })
    );
    expect(scanRes.ok).toBe(true);
    // Exactly ONE clickable ref for the cover card (zero duplicate for inner mask/span)
    expect(scanRes.items).toHaveLength(1);
    expect(scanRes.items[0]).toMatchObject({
      role: "clickable",
      name: "修改封面",
      tagName: "DIV"
    });
    expect(coverCard.getAttribute("data-any-ref")).toBe(scanRes.items[0]?.refId);

    // End-to-end BrowserDriver.snapshot -i --query "修改封面" returns the ref cleanly
    const caller: McpToolCaller = async (name) => {
      if (name === "list_pages") {
        return textResult("4: Creator Studio (https://creator.example.com/publish/update) [selected]", {
          pages: [{ id: 4, title: "Creator Studio", url: "https://creator.example.com/publish/update", selected: true }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        return textResult(
          'uid=1_0 RootWebArea "Creator Studio"\n' +
          '  uid=1_1 StaticText "设置封面"\n' +
          '  uid=1_2 generic\n' +
          '  uid=1_3 button "发布"'
        );
      }
      if (name === "evaluate_script") {
        return jsonScriptResult({ ok: true, items: scanRes.items, challenge: null });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:4");
    const snap = await driver.snapshot(target, { interactive: true, query: "修改封面" });
    expect(snap.text).toContain('clickable "修改封面"');
    const coverRef = Object.entries(snap.refs).find(([, info]) => info.name === "修改封面");
    expect(coverRef).toBeDefined();
    expect(coverRef?.[1].role).toBe("clickable");
    await driver.close();
  });

  it("discovers opacity:0 cursor:pointer hover overlay inside a non-pointer media wrapper while ignoring unrelated opacity:0 elements", () => {
    const dom = createMediaMockDom();

    // Tailwind/Vue pattern: non-pointer wrapper + <img> + opacity:0 cursor:pointer overlay
    const wrapper = dom.makeEl("div", {
      parent: dom.body,
      className: "relative group",
      cursor: "auto",
      rect: makeRect(60, 100, 160, 210)
    });
    dom.makeEl("img", {
      parent: wrapper,
      cursor: "auto",
      rect: makeRect(60, 100, 160, 210)
    });
    const overlay = dom.makeEl("div", {
      parent: wrapper,
      className: "hover-overlay",
      opacity: "0",
      cursor: "pointer",
      rect: makeRect(60, 100, 160, 210)
    });
    dom.makeEl("span", {
      parent: overlay,
      text: "Edit cover",
      cursor: "pointer",
      rect: makeRect(90, 190, 100, 24)
    });

    // Unrelated opacity:0 dropdown item (NO media wrapper) MUST remain ignored!
    const hiddenDropdown = dom.makeEl("div", {
      parent: dom.body,
      className: "dropdown-panel",
      opacity: "0",
      rect: makeRect(400, 100, 160, 80)
    });
    dom.makeEl("div", {
      parent: hiddenDropdown,
      text: "Hidden menu action",
      cursor: "pointer",
      rect: makeRect(400, 100, 160, 40)
    });

    const scanRes = dom.run<{ ok: boolean; items: DomInteractiveCandidate[] }>(
      buildDomInteractiveScanScript({ maxNodes: 200 })
    );
    expect(scanRes.ok).toBe(true);
    expect(scanRes.items).toHaveLength(1);
    expect(scanRes.items[0]).toMatchObject({
      role: "clickable",
      name: "Edit cover"
    });
    expect(overlay.getAttribute("data-any-ref")).toBe(scanRes.items[0]?.refId);
  });

  it("discovers empty-text cursor:pointer <canvas>/<img> thumbnail under '设置封面' heading without grabbing helper sentences or sibling cards", () => {
    const dom = createMediaMockDom();

    // Mirrors real SPA cover section: heading -> helper description -> row(canvas thumbnail, sibling AI card with button)
    const section = dom.makeEl("div", { parent: dom.body, className: "cover-area", rect: makeRect(40, 80, 760, 280) });
    const headerWrap = dom.makeEl("div", { parent: section, rect: makeRect(40, 80, 200, 24) });
    dom.makeEl("span", { parent: headerWrap, text: "设置封面", rect: makeRect(40, 80, 80, 24) });

    const descWrap = dom.makeEl("div", { parent: section, rect: makeRect(40, 110, 560, 24) });
    dom.makeEl("span", {
      parent: descWrap,
      text: "默认截取第一帧作为封面。优质的封面会吸引更多人浏览笔记",
      rect: makeRect(40, 110, 420, 24)
    });
    dom.makeEl("span", { parent: descWrap, text: "优质封面示例", rect: makeRect(470, 110, 90, 24) });

    const contentRow = dom.makeEl("div", { parent: section, className: "content-row", rect: makeRect(40, 144, 720, 200) });
    const canvasThumb = dom.makeEl("div", {
      parent: contentRow,
      className: "cover-thumb",
      cursor: "pointer",
      rect: makeRect(40, 144, 144, 192)
    });
    dom.makeEl("canvas", {
      parent: canvasThumb,
      cursor: "pointer",
      rect: makeRect(40, 144, 144, 192)
    });

    const siblingCard = dom.makeEl("div", { parent: contentRow, className: "ai-card", rect: makeRect(210, 144, 420, 192) });
    dom.makeEl("h3", { parent: siblingCard, text: "智能推荐封面", rect: makeRect(220, 160, 140, 24) });
    dom.makeEl("button", { parent: siblingCard, text: "一键生成", rect: makeRect(220, 240, 100, 36) });

    const scanRes = dom.run<{ ok: boolean; items: DomInteractiveCandidate[] }>(
      buildDomInteractiveScanScript({ maxNodes: 200 })
    );
    expect(scanRes.ok).toBe(true);
    const thumbItem = scanRes.items.find((it) => it.refId === canvasThumb.getAttribute("data-any-ref"));
    expect(thumbItem).toBeDefined();
    expect(thumbItem?.role).toBe("clickable");
    expect(thumbItem?.name).toBe("设置封面");
  });

  it("extracts img[alt] fallback label, discovers large clickable <img> thumbnails (>36px), skips tiny unlabeled icon <img> (<=36px), and surfaces cover modal hidden file-input", () => {
    const dom = createMediaMockDom();

    // 1. Clickable container with img[alt] (no hover overlay)
    const altCard = dom.makeEl("div", {
      parent: dom.body,
      cursor: "pointer",
      rect: makeRect(40, 60, 160, 120)
    });
    dom.makeEl("img", {
      parent: altCard,
      cursor: "pointer",
      attrs: { alt: "Video thumbnail" },
      rect: makeRect(40, 60, 160, 120)
    });

    // 2. Direct clickable large <img> with overlapping opacity:0 sibling overlay
    const imgWrap = dom.makeEl("div", { parent: dom.body, rect: makeRect(240, 60, 160, 120) });
    const directImg = dom.makeEl("img", {
      parent: imgWrap,
      cursor: "pointer",
      rect: makeRect(240, 60, 160, 120)
    });
    const siblingOverlay = dom.makeEl("div", {
      parent: imgWrap,
      opacity: "0",
      rect: makeRect(240, 60, 160, 120)
    });
    dom.makeEl("span", { parent: siblingOverlay, text: "Change photo", rect: makeRect(270, 110, 100, 20) });

    // 3. Small decorative 16x16 unlabeled icon <img> must still be skipped
    dom.makeEl("img", {
      parent: dom.body,
      cursor: "pointer",
      rect: makeRect(440, 60, 16, 16)
    });

    // 4. Cover upload modal with custom non-.upload wrapper around hidden <input type="file"> + clickable upload trigger + confirm
    const modal = dom.makeEl("div", {
      parent: dom.body,
      className: "cover-modal",
      rect: makeRect(480, 60, 500, 400),
      zIndex: 100
    });
    const uploadZone = dom.makeEl("div", {
      parent: modal,
      className: "custom-picker",
      cursor: "pointer",
      rect: makeRect(520, 120, 140, 60),
      zIndex: 100
    });
    dom.makeEl("span", { parent: uploadZone, text: "上传封面图片", cursor: "pointer", rect: makeRect(530, 140, 120, 20), zIndex: 100 });
    const fileInput = dom.makeEl("input", {
      parent: uploadZone,
      type: "file",
      display: "none",
      rect: makeRect(0, 0, 0, 0),
      zIndex: 100
    });
    dom.makeEl("div", {
      parent: modal,
      className: "confirm-btn",
      text: "确定",
      cursor: "pointer",
      rect: makeRect(860, 400, 80, 36),
      zIndex: 100
    });

    const scanRes = dom.run<{ ok: boolean; items: DomInteractiveCandidate[] }>(
      buildDomInteractiveScanScript({ maxNodes: 200 })
    );
    expect(scanRes.ok).toBe(true);

    const byName = new Map(scanRes.items.map((it) => [it.name, it]));
    expect(byName.get("Video thumbnail")?.refId).toBe(altCard.getAttribute("data-any-ref"));
    expect(byName.get("Change photo")?.refId).toBe(directImg.getAttribute("data-any-ref"));
    expect(byName.get("上传封面图片")?.role).toBe("clickable");
    expect(byName.get("上传封面图片 (hidden)")).toMatchObject({
      role: "file-input",
      hidden: true,
      refId: fileInput.getAttribute("data-any-ref")
    });
    expect(byName.get("确定")?.role).toBe("clickable");
    // Tiny decorative 16x16 unlabeled <img> must NOT be emitted
    expect(scanRes.items.filter((it) => it.tagName === "IMG")).toHaveLength(1);
  });

  it("merges hidden v-show/display:none hover overlay label with short visible badge on media cards, and hides background cover overlays occluded behind an open modal", () => {
    const dom = createMediaMockDom();

    // 1. Visible media card with short duration badge "00:15" + display:none hover overlay "修改封面"
    const videoCard = dom.makeEl("div", {
      parent: dom.body,
      cursor: "pointer",
      rect: makeRect(40, 80, 144, 192),
      zIndex: 1
    });
    dom.makeEl("img", { parent: videoCard, cursor: "pointer", rect: makeRect(40, 80, 144, 192), zIndex: 1 });
    dom.makeEl("span", { parent: videoCard, text: "00:15", cursor: "pointer", rect: makeRect(130, 240, 44, 20), zIndex: 1 });
    const vShowMask = dom.makeEl("div", {
      parent: videoCard,
      display: "none",
      rect: makeRect(0, 0, 0, 0),
      zIndex: 1
    });
    dom.makeEl("span", { parent: vShowMask, text: "修改封面", zIndex: 1 });

    // 2. Background cover thumbnail with opacity:0 pointer overlay, fully covered by an opaque modal
    const bgWrap = dom.makeEl("div", {
      parent: dom.body,
      rect: makeRect(300, 100, 144, 192),
      zIndex: 1
    });
    dom.makeEl("img", { parent: bgWrap, rect: makeRect(300, 100, 144, 192), zIndex: 1 });
    const bgOverlay = dom.makeEl("div", {
      parent: bgWrap,
      opacity: "0",
      cursor: "pointer",
      rect: makeRect(300, 100, 144, 192),
      zIndex: 1
    });
    dom.makeEl("span", { parent: bgOverlay, text: "Background cover", cursor: "pointer", rect: makeRect(310, 180, 120, 20), zIndex: 1 });

    // Opaque modal covering (260..760, 60..460)
    const modal = dom.makeEl("div", {
      parent: dom.body,
      className: "modal-dialog",
      rect: makeRect(260, 60, 500, 400),
      zIndex: 50
    });
    dom.makeEl("div", {
      parent: modal,
      text: "保存封面",
      cursor: "pointer",
      rect: makeRect(640, 400, 90, 36),
      zIndex: 50
    });

    const scanRes = dom.run<{ ok: boolean; items: DomInteractiveCandidate[] }>(
      buildDomInteractiveScanScript({ maxNodes: 200 })
    );
    expect(scanRes.ok).toBe(true);
    const names = scanRes.items.map((it) => it.name);
    expect(names).toContain("修改封面 · 00:15");
    expect(names).toContain("保存封面");
    expect(names).not.toContain("Background cover");
  });
});

describe("Selector locate timeout >= 6000ms and non-redundant O(N) DOM locate for complex :has(...) selectors", () => {
  it("uses >= 6000ms (8000ms) evaluate_script timeout for complex :has(...) CSS selector locate in clickByLocator", async () => {
    const locateTimeouts: Array<number | undefined> = [];

    const caller: McpToolCaller = async (name, args = {}, callOpts) => {
      if (name === "list_pages") {
        return textResult("4: Creator Studio (https://creator.example.com/publish/update) [selected]", {
          pages: [{ id: 4, title: "Creator Studio", url: "https://creator.example.com/publish/update", selected: true }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("inViewport")) {
          locateTimeouts.push(callOpts?.timeoutMs);
          return jsonScriptResult({
            ok: true,
            x: 112,
            y: 216,
            inViewport: true,
            hitTested: true,
            occluded: false,
            tagName: "DIV",
            text: "修改封面",
            matchCount: 1,
            matchedIndex: 0
          });
        }
        return jsonScriptResult({ ok: true, items: [], challenge: null });
      }
      if (name === "click_at") {
        return textResult('uid=1_0 RootWebArea "Creator Studio"');
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:4");

    const res = await driver.act(target, {
      kind: "click",
      selector: 'div:has(img[src^="blob:"])',
      skipPostSnapshot: true
    });

    expect(res.sideEffectDelivered).toBe("yes");
    expect(locateTimeouts).toHaveLength(1);
    expect(locateTimeouts[0]).toBeGreaterThanOrEqual(6_000);
    expect(locateTimeouts[0]).toBe(8_000);
    await driver.close();
  });

  it("evaluates complex :has(...) querySelectorAll at most once and deduplicates deeply nested matches without O(N^2) scans", () => {
    const dom = createMediaMockDom({ viewportWidth: 1280, viewportHeight: 800 });

    // Build 150 nested wrapper divs around a single cover <img> to exercise O(M * depth) dedupe
    let cur = dom.body;
    for (let i = 0; i < 40; i += 1) {
      cur = dom.makeEl("div", {
        parent: cur,
        className: `wrap-${i}`,
        rect: makeRect(40, 1200, 144, 192) // starts off-viewport to trigger scrollAndCenter
      });
    }
    const targetCard = dom.makeEl("div", {
      parent: cur,
      className: "cover-target",
      cursor: "pointer",
      text: "修改封面",
      rect: makeRect(40, 1200, 144, 192)
    });
    dom.makeEl("img", {
      parent: targetCard,
      rect: makeRect(40, 1200, 144, 192)
    });

    dom.resetQuerySelectorAllCalls();
    const located = dom.run<{
      ok: boolean;
      x: number;
      y: number;
      inViewport: boolean;
      occluded: boolean;
      tagName: string;
    }>(buildSelectorLocateScript({ selector: "div:has(img)" }, "click"));

    expect(located.ok).toBe(true);
    expect(located.inViewport).toBe(true);
    expect(located.occluded).toBe(false);
    expect(located.tagName).toBe("DIV");
    // Even after scrollAndCenter, selectorCache guarantees querySelectorAll ran ONCE!
    expect(dom.getQuerySelectorAllCalls()).toBe(1);

    // Also verify single-match occluded selector never redundantly re-runs querySelectorAll
    const dom2 = createMediaMockDom({ viewportWidth: 1280, viewportHeight: 800 });
    const single = dom2.makeEl("div", {
      parent: dom2.body,
      className: "unique-cover",
      rect: makeRect(40, 1200, 144, 192),
      zIndex: 1
    });
    dom2.makeEl("img", { parent: single, rect: makeRect(40, 1200, 144, 192), zIndex: 1 });
    // High-z-index blocker covering the scrolled position too
    dom2.makeEl("div", {
      parent: dom2.body,
      className: "modal-blocker",
      rect: makeRect(0, 0, 1280, 800),
      zIndex: 999
    });
    dom2.resetQuerySelectorAllCalls();
    const occludedRes = dom2.run<{ ok: boolean; occluded: boolean }>(
      buildSelectorLocateScript({ selector: ".unique-cover:has(img)" }, "click")
    );
    expect(occludedRes.ok).toBe(true);
    expect(occludedRes.occluded).toBe(true);
    expect(dom2.getQuerySelectorAllCalls()).toBe(1);

    // Mode 1 (--selector + --nth 0) also evaluates querySelectorAll only once without full-DOM scan
    dom.resetQuerySelectorAllCalls();
    const nthRes = dom.run<{ ok: boolean; matchedIndex: number }>(
      buildSelectorLocateScript({ selector: "div:has(img)", nth: 0 }, "click")
    );
    expect(nthRes.ok).toBe(true);
    expect(nthRes.matchedIndex).toBe(0);
    expect(dom.getQuerySelectorAllCalls()).toBe(1);
  });
});
