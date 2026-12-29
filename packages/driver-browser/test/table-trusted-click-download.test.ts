import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnyError,
  AnyRouter,
  assertActSecurity,
  defaultDownloadDir,
  parseTarget,
  resolveServerActSecurity,
  type A11yNode
} from "@any-use/core";
import {
  BrowserDriver,
  buildDomInteractiveScanScript,
  buildSelectorLocateScript,
  extractContentDispositionHeader,
  mergeDomInteractiveNodes,
  parseNetworkRequestsOutput,
  resolveChromeDevtoolsMcpBin,
  snapshotDownloadDir,
  waitForDownloads,
  type DomInteractiveCandidate,
  type McpToolCaller,
  type McpToolResult
} from "../src/index.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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

interface MockEl {
  nodeType: number;
  tagName: string;
  id?: string;
  className: string;
  isConnected: boolean;
  isContentEditable: boolean;
  parentElement: MockEl | null;
  children: MockEl[];
  attributes: Map<string, string>;
  rect: MockRect;
  style: {
    display: string;
    visibility: string;
    opacity: string;
    cursor: string;
    pointerEvents: string;
  };
  ownText: string;
  zIndex: number;
  scrollCalls: number;
  clicked: number;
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
  focus(): void;
  click(): void;
  dispatchEvent(): boolean;
  getRootNode(): unknown;
  closest(sel: string): MockEl | null;
  querySelectorAll(sel: string): MockEl[];
}

function makeRect(left: number, top: number, width: number, height: number): MockRect {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function createElementUiTableDom(options: {
  rowCursorPointer?: boolean;
  bodyWrapperUsesIsHidden?: boolean;
  viewportWidth?: number;
  viewportHeight?: number;
  offViewportRows?: boolean;
  enableElementFromPoint?: boolean;
} = {}) {
  const allElements: MockEl[] = [];
  const vw = options.viewportWidth ?? 1280;
  const vh = options.viewportHeight ?? 800;

  function matchesSingle(el: MockEl, sel: string): boolean {
    const t = sel.trim();
    if (!t) return false;
    if (t.includes(" ")) {
      const parts = t.split(/\s+/);
      const leaf = parts[parts.length - 1] as string;
      if (!matchesSingle(el, leaf)) return false;
      let cur = el.parentElement;
      for (let p = parts.length - 2; p >= 0; p -= 1) {
        let matched = false;
        while (cur) {
          if (matchesSingle(cur, parts[p] as string)) {
            matched = true;
            cur = cur.parentElement;
            break;
          }
          cur = cur.parentElement;
        }
        if (!matched) return false;
      }
      return true;
    }
    const attrRef = /^\[data-any-ref="([^"]+)"\]$/.exec(t);
    if (attrRef !== null) return el.getAttribute("data-any-ref") === attrRef[1];
    if (t.startsWith(".")) {
      const classes = t.slice(1).split(".");
      const elClasses = el.className.split(/\s+/);
      return classes.every((c) => elClasses.includes(c));
    }
    return el.tagName.toLowerCase() === t.toLowerCase();
  }

  function matchesSelector(el: MockEl, sel: string): boolean {
    return sel.split(",").some((part) => matchesSingle(el, part));
  }

  function subtree(root: MockEl): MockEl[] {
    const out: MockEl[] = [];
    const walk = (kids: MockEl[]) => {
      for (const k of kids) {
        out.push(k);
        walk(k.children);
      }
    };
    walk(root.children);
    return out;
  }

  function makeEl(
    tagName: string,
    opts: {
      parent?: MockEl | null;
      className?: string;
      text?: string;
      attrs?: Record<string, string>;
      rect?: MockRect;
      cursor?: string;
      display?: string;
      visibility?: string;
      opacity?: string;
      zIndex?: number;
    } = {}
  ): MockEl {
    const attrs = new Map<string, string>(Object.entries(opts.attrs ?? {}));
    if (opts.className !== undefined) attrs.set("class", opts.className);
    const el: MockEl = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      className: opts.className ?? "",
      isConnected: true,
      isContentEditable: false,
      parentElement: opts.parent ?? null,
      children: [],
      attributes: attrs,
      rect: opts.rect ?? makeRect(0, 0, 100, 24),
      style: {
        display: opts.display ?? "block",
        visibility: opts.visibility ?? "visible",
        opacity: opts.opacity ?? "1",
        cursor: opts.cursor ?? "auto",
        pointerEvents: "auto"
      },
      ownText: opts.text ?? "",
      zIndex: opts.zIndex ?? 0,
      scrollCalls: 0,
      clicked: 0,
      get textContent(): string {
        if (this.children.length === 0) return this.ownText;
        return [this.ownText, ...this.children.map((c) => c.textContent)].filter(Boolean).join(" ");
      },
      get innerText(): string {
        return this.textContent;
      },
      get nextElementSibling(): MockEl | null {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx >= 0 && idx + 1 < this.parentElement.children.length
          ? (this.parentElement.children[idx + 1] as MockEl)
          : null;
      },
      get previousElementSibling(): MockEl | null {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx > 0 ? (this.parentElement.children[idx - 1] as MockEl) : null;
      },
      getAttribute(name: string): string | null {
        if (name === "class") return this.className || null;
        return this.attributes.get(name) ?? null;
      },
      setAttribute(name: string, value: string): void {
        if (name === "class") this.className = value;
        this.attributes.set(name, value);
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
        // Bring off-viewport element into center of viewport when scrolled.
        if (this.rect.top > vh || this.rect.bottom < 0) {
          this.rect = makeRect(this.rect.left, 300, this.rect.width, this.rect.height);
        }
      },
      focus(): void {},
      click(): void {
        this.clicked += 1;
      },
      dispatchEvent(): boolean {
        return true;
      },
      getRootNode(): unknown {
        return doc;
      },
      closest(sel: string): MockEl | null {
        let cur: MockEl | null = this;
        while (cur) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel: string): MockEl[] {
        return subtree(this).filter((n) => matchesSelector(n, sel));
      }
    };
    if (opts.parent) opts.parent.children.push(el);
    allElements.push(el);
    return el;
  }

  const body = makeEl("body", { rect: makeRect(0, 0, vw, vh) });
  const elTable = makeEl("div", { parent: body, className: "el-table", rect: makeRect(20, 80, 1000, 300) });

  const bodyWrapper = makeEl("div", {
    parent: elTable,
    className: "el-table__body-wrapper",
    rect: makeRect(20, 120, 1000, 240),
    zIndex: 1
  });
  const mainTable = makeEl("table", { parent: bodyWrapper, rect: makeRect(20, 120, 1000, 240), zIndex: 1 });
  const mainTbody = makeEl("tbody", { parent: mainTable, rect: makeRect(20, 120, 1000, 240), zIndex: 1 });

  const fixedRight = makeEl("div", {
    parent: elTable,
    className: "el-table__fixed-right",
    rect: makeRect(880, 120, 140, 240),
    zIndex: 10
  });
  const fixedBodyWrapper = makeEl("div", {
    parent: fixedRight,
    className: "el-table__fixed-body-wrapper",
    rect: makeRect(880, 120, 140, 240),
    zIndex: 10
  });
  const fixedTable = makeEl("table", { parent: fixedBodyWrapper, rect: makeRect(880, 120, 140, 240), zIndex: 10 });
  const fixedTbody = makeEl("tbody", { parent: fixedTable, rect: makeRect(880, 120, 140, 240), zIndex: 10 });

  const rowsData = [
    { device: "OPPO Find X7", status: "已通过" },
    { device: "Xiaomi 14", status: "已通过" },
    { device: "Pixel 8", status: "未通过" }
  ];

  const baseY = options.offViewportRows ? 1200 : 120;
  const bodySpans: MockEl[] = [];
  const fixedSpans: MockEl[] = [];

  rowsData.forEach((rowInfo, idx) => {
    const y = baseY + idx * 48;
    const rowCursor = options.rowCursorPointer ? "pointer" : "auto";

    // Underlying main table row (covered on the right by .el-table__fixed-right)
    const trMain = makeEl("tr", {
      parent: mainTbody,
      className: "el-table__row",
      rect: makeRect(20, y, 1000, 48),
      cursor: rowCursor,
      zIndex: 1
    });
    const tdDevice = makeEl("td", { parent: trMain, rect: makeRect(20, y, 300, 48), cursor: rowCursor, zIndex: 1 });
    makeEl("div", { parent: tdDevice, className: "cell", text: rowInfo.device, rect: makeRect(30, y + 12, 200, 20), cursor: rowCursor, zIndex: 1 });
    const tdStatus = makeEl("td", { parent: trMain, rect: makeRect(320, y, 200, 48), cursor: rowCursor, zIndex: 1 });
    makeEl("div", { parent: tdStatus, className: "cell", text: rowInfo.status, rect: makeRect(330, y + 12, 100, 20), cursor: rowCursor, zIndex: 1 });

    // Underlying occluded clone of the action cell in .el-table__body-wrapper
    const tdActionMain = makeEl("td", {
      parent: trMain,
      className: options.bodyWrapperUsesIsHidden ? "el-table__cell is-hidden" : "el-table__cell",
      rect: makeRect(880, y, 140, 48),
      cursor: rowCursor,
      zIndex: 1
    });
    const cellMain = makeEl("div", {
      parent: tdActionMain,
      className: "cell",
      rect: makeRect(890, y + 10, 120, 28),
      cursor: rowCursor,
      zIndex: 1
    });
    const spanMain = makeEl("span", {
      parent: cellMain,
      className: "download-btn",
      text: "下载日志",
      rect: makeRect(910, y + 14, 64, 20),
      cursor: "pointer",
      zIndex: 1
    });
    bodySpans.push(spanMain);

    // Topmost visible fixed-right overlay row
    const trFixed = makeEl("tr", {
      parent: fixedTbody,
      className: "el-table__row",
      rect: makeRect(880, y, 140, 48),
      cursor: rowCursor,
      zIndex: 10
    });
    const tdActionFixed = makeEl("td", {
      parent: trFixed,
      className: "el-table__cell",
      rect: makeRect(880, y, 140, 48),
      cursor: rowCursor,
      zIndex: 10
    });
    const cellFixed = makeEl("div", {
      parent: tdActionFixed,
      className: "cell",
      rect: makeRect(890, y + 10, 120, 28),
      cursor: rowCursor,
      zIndex: 10
    });
    const spanFixed = makeEl("span", {
      parent: cellFixed,
      className: "download-btn",
      text: "下载日志",
      rect: makeRect(910, y + 14, 64, 20),
      cursor: "pointer",
      zIndex: 10
    });
    fixedSpans.push(spanFixed);
  });

  // Paint-order topmost elementFromPoint simulation (highest zIndex, deepest DOM node wins)
  const hitTestStack = (px: number, py: number): MockEl[] => {
    if (px < 0 || py < 0 || px > vw || py > vh) return [];
    const hits = allElements.filter((el) => {
      if (el === body) return false;
      if (el.style.display === "none" || el.style.visibility === "hidden" || parseFloat(el.style.opacity) <= 0) {
        return false;
      }
      const r = el.rect;
      return px >= r.left && px <= r.right && py >= r.top && py <= r.bottom;
    });
    hits.sort((a, b) => {
      if (a.zIndex !== b.zIndex) return b.zIndex - a.zIndex;
      return allElements.indexOf(b) - allElements.indexOf(a);
    });
    return hits;
  };

  const doc: Record<string, unknown> = {
    body,
    documentElement: { clientWidth: vw, clientHeight: vh },
    title: "云测报告 - TapTap 开发者中心",
    querySelectorAll(sel: string): MockEl[] {
      return allElements.filter((el) => matchesSelector(el, sel));
    },
    querySelector(sel: string): MockEl | null {
      return allElements.find((el) => matchesSelector(el, sel)) ?? null;
    },
    getElementById(id: string): MockEl | null {
      return allElements.find((el) => el.id === id) ?? null;
    }
  };
  if (options.enableElementFromPoint !== false) {
    doc.elementFromPoint = (px: number, py: number): MockEl | null => hitTestStack(px, py)[0] ?? null;
    doc.elementsFromPoint = (px: number, py: number): MockEl[] => hitTestStack(px, py);
  }

  const win = {
    innerWidth: vw,
    innerHeight: vh,
    getComputedStyle(el: MockEl) {
      return el.style;
    }
  };

  const run = <T>(script: string): T => {
    const fn = new Function("window", "document", "location", `return (${script})();`) as (
      w: unknown,
      d: unknown,
      loc: unknown
    ) => T;
    return fn(win, doc, { href: "https://developer.taptap.cn/app/123/tap-mini-app-package" });
  };

  return { body, bodySpans, fixedSpans, allElements, run };
}

describe("Deliverable 1: ElementUI fixed-column DOM scan, occlusion hit-test & row disambiguation", () => {
  it("skips occluded .el-table__body-wrapper clones, discovers topmost .el-table__fixed-right cursor:pointer spans, and disambiguates duplicate labels with paired row context", () => {
    const dom = createElementUiTableDom({ rowCursorPointer: true, bodyWrapperUsesIsHidden: false });
    const res = dom.run<{ ok: boolean; items: DomInteractiveCandidate[] }>(
      buildDomInteractiveScanScript({ maxNodes: 200 })
    );

    expect(res.ok).toBe(true);
    const downloadItems = res.items.filter((item) => (item.name ?? "").includes("下载日志"));
    expect(downloadItems).toHaveLength(3);
    expect(downloadItems.map((i) => i.name)).toEqual([
      "下载日志 [row 1: OPPO Find X7 已通过]",
      "下载日志 [row 2: Xiaomi 14 已通过]",
      "下载日志 [row 3: Pixel 8 未通过]"
    ]);
    expect(downloadItems.map((i) => i.rowIndex)).toEqual([0, 1, 2]);

    // Only the topmost .el-table__fixed-right spans received data-any-ref; occluded body clones did NOT!
    for (const span of dom.fixedSpans) {
      expect(span.getAttribute("data-any-ref")).toMatch(/^dom-\d+$/);
    }
    for (const occluded of dom.bodySpans) {
      expect(occluded.getAttribute("data-any-ref")).toBeNull();
    }
  });

  it("deduplicates off-viewport .el-table__body-wrapper clones against .el-table__fixed-right even when elementFromPoint cannot test below the fold", () => {
    const dom = createElementUiTableDom({ offViewportRows: true, bodyWrapperUsesIsHidden: false });
    const res = dom.run<{ ok: boolean; items: DomInteractiveCandidate[] }>(
      buildDomInteractiveScanScript({ maxNodes: 200 })
    );

    const downloadItems = res.items.filter((item) => (item.name ?? "").includes("下载日志"));
    expect(downloadItems).toHaveLength(3);
    for (const span of dom.fixedSpans) {
      expect(span.getAttribute("data-any-ref")).toMatch(/^dom-\d+$/);
    }
    for (const occluded of dom.bodySpans) {
      expect(occluded.getAttribute("data-any-ref")).toBeNull();
    }
  });

  it("never deduplicates small clickable <span> inside AXTree [role='row'] or gridcell in mergeDomInteractiveNodes", () => {
    const axNodes: A11yNode[] = [
      {
        role: "RootWebArea",
        name: "云测报告",
        children: [
          {
            role: "table",
            children: [
              {
                role: "row",
                name: "OPPO Find X7 已通过 下载日志",
                key: "1_10",
                rect: { x: 20, y: 120, width: 1000, height: 48 },
                children: [
                  {
                    role: "gridcell",
                    name: "下载日志",
                    key: "1_11",
                    rect: { x: 880, y: 120, width: 140, height: 48 },
                    children: [{ role: "StaticText", name: "下载日志" }]
                  }
                ]
              }
            ]
          },
          // True native button outside table: MUST still dedupe a duplicate DOM button with same rect/name
          {
            role: "button",
            name: "刷新报告",
            key: "1_99",
            rect: { x: 20, y: 20, width: 90, height: 32 }
          }
        ]
      }
    ];

    const domCandidates: DomInteractiveCandidate[] = [
      {
        refId: "dom-1",
        role: "clickable",
        name: "下载日志",
        rect: { x: 910, y: 134, width: 64, height: 20 },
        tagName: "SPAN",
        inTableCell: true,
        rowIndex: 0
      },
      {
        refId: "dom-2",
        role: "button",
        name: "刷新报告",
        rect: { x: 20, y: 20, width: 90, height: 32 },
        tagName: "DIV"
      }
    ];

    const merged = mergeDomInteractiveNodes(axNodes, domCandidates);
    const flatDom = (merged[0]?.children ?? []).filter((n) => n.key?.startsWith("dom:"));
    expect(flatDom).toHaveLength(1);
    expect(flatDom[0]).toMatchObject({
      key: "dom:dom-1",
      role: "clickable",
      name: "下载日志"
    });
  });

  it("filters occluded clones before applying --nth across --text, --selector, and --role, and scrolls only when outside viewport", () => {
    const dom = createElementUiTableDom({ rowCursorPointer: true, bodyWrapperUsesIsHidden: false });

    // --text "下载日志" without --nth picks row 0 of topmost .el-table__fixed-right, matchCount=3 (not 6!)
    const first = dom.run<Record<string, unknown>>(
      buildSelectorLocateScript({ text: "下载日志" }, "click")
    );
    expect(first).toMatchObject({
      ok: true,
      x: 942,
      y: 144,
      inViewport: true,
      hitTested: true,
      occluded: false,
      matchCount: 3,
      matchedIndex: 0
    });
    // Already in viewport -> must NOT scroll needlessly!
    expect(dom.fixedSpans[0]?.scrollCalls).toBe(0);

    // --nth 1 picks row 1 (y = 168 + 14 + 10 = 192)
    const second = dom.run<Record<string, unknown>>(
      buildSelectorLocateScript({ text: "下载日志", nth: 1 }, "click")
    );
    expect(second).toMatchObject({ ok: true, x: 942, y: 192, matchCount: 3, matchedIndex: 1 });

    // --nth 2 via --selector skips occluded .el-table__body-wrapper clones!
    const thirdBySel = dom.run<Record<string, unknown>>(
      buildSelectorLocateScript({ selector: ".download-btn", nth: 2 }, "click")
    );
    expect(thirdBySel).toMatchObject({ ok: true, x: 942, y: 240, matchCount: 3, matchedIndex: 2 });

    // --role clickable + --text + --nth 1
    const byRole = dom.run<Record<string, unknown>>(
      buildSelectorLocateScript({ role: "clickable", text: "下载日志", nth: 1 }, "click")
    );
    expect(byRole).toMatchObject({ ok: true, x: 942, y: 192, matchCount: 3, matchedIndex: 1 });

    // Out-of-range --nth 3 reports nth_out_of_range with matchCount: 3 (only counting non-occluded matches!)
    const oob = dom.run<Record<string, unknown>>(
      buildSelectorLocateScript({ text: "下载日志", nth: 3 }, "click")
    );
    expect(oob).toEqual({ ok: false, reason: "nth_out_of_range", matchCount: 3, nth: 3 });

    // Off-viewport target DOES scroll into view before returning coordinates
    const offDom = createElementUiTableDom({ offViewportRows: true });
    const scrolled = offDom.run<Record<string, unknown>>(
      buildSelectorLocateScript({ text: "下载日志", nth: 0 }, "click")
    );
    expect(scrolled).toMatchObject({ ok: true, inViewport: true });
    expect(offDom.fixedSpans[0]?.scrollCalls).toBe(1);
  });
});

describe("Deliverable 2: Trusted background click (click_at via --experimentalVision, clickMethod, zero bringToFront)", () => {
  it("enables --experimentalVision by default in resolveChromeDevtoolsMcpBin so click_at is registered", () => {
    const bin = resolveChromeDevtoolsMcpBin({ env: {} });
    expect(bin.args).toContain("--experimentalVision");
  });

  it("prefers trusted click_at(x, y) over synthetic el.click(), records clickMethod, and never calls bringToFront", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") {
        return textResult("1: 云测报告 (https://developer.taptap.cn/report) [selected]", {
          pages: [{ id: 1, title: "云测报告", url: "https://developer.taptap.cn/report", selected: true }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("probeHitPoint")) {
          return jsonScriptResult({
            ok: true,
            x: 942,
            y: 192,
            inViewport: true,
            hitTested: true,
            occluded: false,
            tagName: "SPAN",
            text: "下载日志",
            hitTagName: "SPAN",
            hitText: "下载日志",
            matchCount: 3,
            matchedIndex: 1
          });
        }
        return jsonScriptResult({ ok: true, items: [] });
      }
      if (name === "click_at") {
        return textResult("Successfully clicked at the coordinates");
      }
      if (name === "click") {
        return textResult("Successfully clicked on the element");
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller, sleep: async () => {} });
    const target = parseTarget("browser:chrome:1");

    // 1. Semantic locator click -> click_at (trusted CDP mouse click)
    const trusted = await driver.act(target, { kind: "click", text: "下载日志", nth: 1, skipPostSnapshot: true });
    expect(trusted.sideEffectDelivered).toBe("yes");
    expect(trusted.data).toMatchObject({
      tool: "click_at",
      clickMethod: "cdp_click_at",
      x: 942,
      y: 192,
      hitTested: true,
      matchCount: 3,
      matchedIndex: 1
    });
    expect(calls.some((c) => c.name === "click_at" && c.args.x === 942 && c.args.y === 192)).toBe(true);
    expect(calls.some((c) => c.name === "select_page" && c.args.bringToFront === true)).toBe(false);

    // 2. Native AX uid click -> clickMethod: "ax_click"
    const axClick = await driver.act(target, { kind: "click", ref: "1_55", skipPostSnapshot: true });
    expect(axClick.data).toMatchObject({ tool: "click", clickMethod: "ax_click" });

    await driver.close();
  });

  it("falls back to synthetic_dom_click only when click_at is unavailable and explicitly records clickMethod", async () => {
    const caller: McpToolCaller = async (name, args = {}) => {
      if (name === "list_pages") {
        return textResult("1: Report (https://developer.taptap.cn/report) [selected]", {
          pages: [{ id: 1, title: "Report", url: "https://developer.taptap.cn/report", selected: true }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "click_at") {
        return { isError: true, content: [{ type: "text", text: "Tool click_at requires --experimentalVision and is currently disabled" }] };
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("probeHitPoint")) {
          return jsonScriptResult({ ok: true, x: 942, y: 192, inViewport: true, tagName: "SPAN", text: "下载日志" });
        }
        return jsonScriptResult({ ok: true, action: "click", x: 942, y: 192, tagName: "SPAN" });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller, sleep: async () => {} });
    const res = await driver.act(parseTarget("browser:chrome:1"), {
      kind: "click",
      text: "下载日志",
      skipPostSnapshot: true
    });
    expect(res.data).toMatchObject({
      tool: "evaluate_script",
      clickMethod: "synthetic_dom_click"
    });
    await driver.close();
  });
});

describe("Deliverable 3: Browser download observability & verification", () => {
  it("detects a simulated .crdownload -> .zip completion, ignores pre-existing files, and reports downloads[] + attachment diagnostics", async () => {
    const downloadDir = makeTmpDir("any-use-dl-ok-");
    writeFileSync(join(downloadDir, "existing-report.pdf"), "old-file");

    let clickDispatched = false;
    let pollStep = 0;

    const caller: McpToolCaller = async (name, args = {}) => {
      if (name === "list_pages") {
        return textResult("1: 云测报告 (https://developer.taptap.cn/report) [selected]", {
          pages: [{ id: 1, title: "云测报告", url: "https://developer.taptap.cn/report", selected: true }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "list_network_requests") {
        if (!clickDispatched) {
          return textResult("reqid=10 GET https://developer.taptap.cn/api/report [status=200]");
        }
        return textResult(
          [
            "reqid=10 GET https://developer.taptap.cn/api/report [status=200]",
            "reqid=11 GET https://oss.taptap.cn/logs/taptap-device-1.zip?signature=abc [status=200]"
          ].join("\n")
        );
      }
      if (name === "get_network_request") {
        return textResult(
          [
            "Response Headers:",
            'content-disposition: attachment; filename="taptap-device-1.zip"',
            "content-type: application/zip"
          ].join("\n")
        );
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("probeHitPoint")) {
          return jsonScriptResult({
            ok: true,
            x: 942,
            y: 144,
            inViewport: true,
            hitTested: true,
            tagName: "SPAN",
            text: "下载日志"
          });
        }
        return jsonScriptResult({ ok: true, items: [] });
      }
      if (name === "click_at") {
        clickDispatched = true;
        // Chrome begins writing .crdownload immediately after trusted click
        writeFileSync(join(downloadDir, "taptap-device-1.zip.crdownload"), Buffer.alloc(1024, 0x50));
        return textResult("Successfully clicked at the coordinates");
      }
      return textResult("{}");
    };

    let fakeNow = 10_000;
    const driver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: caller,
      downloadPollIntervalMs: 10,
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
        pollStep += 1;
        if (pollStep === 2) {
          // Transfer finishes: Chrome atomically renames .crdownload -> .zip
          writeFileSync(join(downloadDir, "taptap-device-1.zip.crdownload"), Buffer.alloc(4096, 0x50));
          renameSync(
            join(downloadDir, "taptap-device-1.zip.crdownload"),
            join(downloadDir, "taptap-device-1.zip")
          );
        }
      }
    });

    const result = await driver.act(parseTarget("browser:chrome:1"), {
      kind: "click",
      text: "下载日志",
      expectDownload: true,
      downloadDir,
      downloadTimeoutMs: 5_000,
      skipPostSnapshot: true
    });

    expect(result.sideEffectDelivered).toBe("yes");
    expect(result.downloads).toEqual([
      {
        filename: "taptap-device-1.zip",
        path: join(downloadDir, "taptap-device-1.zip"),
        sizeBytes: 4096,
        state: "completed"
      }
    ]);
    expect(result.data).toMatchObject({
      clickMethod: "cdp_click_at",
      downloadDir,
      downloads: result.downloads
    });
    expect(result.data?.attachmentRequests).toEqual([
      expect.objectContaining({
        reqid: 11,
        contentDisposition: 'attachment; filename="taptap-device-1.zip"',
        looksLikeDownload: true
      })
    ]);
    await driver.close();
  });

  it("returns ok:false with download_not_triggered and diagnostics when 0 files land within downloadTimeoutMs", async () => {
    const downloadDir = makeTmpDir("any-use-dl-none-");
    let fakeNow = 20_000;

    const caller: McpToolCaller = async (name, args = {}) => {
      if (name === "list_pages") {
        return textResult("1: 云测报告 (https://developer.taptap.cn/report) [selected]", {
          pages: [{ id: 1, title: "云测报告", url: "https://developer.taptap.cn/report", selected: true }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "list_network_requests") return textResult("");
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("probeHitPoint")) {
          return jsonScriptResult({
            ok: true,
            x: 942,
            y: 144,
            inViewport: true,
            hitTested: true,
            tagName: "SPAN",
            text: "下载日志"
          });
        }
        return jsonScriptResult({ ok: true, items: [] });
      }
      if (name === "click_at") {
        return textResult("Successfully clicked at the coordinates");
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: caller,
      downloadPollIntervalMs: 50,
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
      }
    });

    const router = new AnyRouter();
    router.registerDriver(driver);

    const env = await router.act("browser:chrome:1", {
      kind: "click",
      text: "下载日志",
      expectDownload: true,
      downloadDir,
      downloadTimeoutMs: 500,
      skipPostSnapshot: true
    });

    expect(env.ok).toBe(false);
    if (!env.ok) {
      expect(env.error.code).toBe("download_not_triggered");
      expect(env.error.retryable).toBe(true);
      expect(env.error.sideEffectDelivered).toBe("maybe");
      expect(env.error.details).toMatchObject({
        clickMethod: "cdp_click_at",
        downloadDir,
        downloadTimeoutMs: 500,
        hitElement: { tagName: "SPAN", text: "下载日志", x: 942, y: 144 },
        pageNavigated: false,
        popupOpened: false,
        networkActivity: 0
      });
    }
    await router.close();
  });

  it("reports in_progress state when a .crdownload transfer is still active at timeout", async () => {
    const downloadDir = makeTmpDir("any-use-dl-inprog-");
    const baseline = snapshotDownloadDir(downloadDir);
    writeFileSync(join(downloadDir, "large-build.zip.crdownload"), Buffer.alloc(2048));

    let fakeNow = 0;
    const monitored = await waitForDownloads(baseline, {
      downloadDir,
      timeoutMs: 200,
      pollIntervalMs: 50,
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
      }
    });

    expect(monitored.downloads).toEqual([
      {
        filename: "large-build.zip.crdownload",
        path: join(downloadDir, "large-build.zip.crdownload"),
        sizeBytes: 2048,
        state: "in_progress"
      }
    ]);
    expect(monitored.sawPartialTransfer).toBe(true);
  });

  it("parses chrome-devtools-mcp network output and enforces downloadDir security boundaries", () => {
    const parsed = parseNetworkRequestsOutput(
      [
        "reqid=5 GET https://cdn.example.com/app.js [status=200]",
        "reqid=6 GET https://oss.example.com/archive/build-logs.tar.gz?token=1 [status=200]"
      ].join("\n")
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.looksLikeDownload).toBe(false);
    expect(parsed[1]).toMatchObject({ reqid: 6, method: "GET", status: 200, looksLikeDownload: true });
    expect(
      extractContentDispositionHeader("status: 200\nContent-Disposition: attachment; filename=logs.zip\n")
    ).toBe("attachment; filename=logs.zip");

    // Server security boundary: default ~/Downloads and allowed uploadDirs pass; arbitrary dirs fail closed!
    const allowedUploadDir = makeTmpDir("any-use-allowed-ul-");
    const policy = resolveServerActSecurity({ uploadDirs: [allowedUploadDir] });

    expect(() =>
      assertActSecurity(policy, { kind: "click", downloadDir: defaultDownloadDir() })
    ).not.toThrow();
    expect(() =>
      assertActSecurity(policy, { kind: "click", downloadDir: join(defaultDownloadDir(), "taptap-logs") })
    ).not.toThrow();
    expect(() =>
      assertActSecurity(policy, { kind: "click", downloadDir: allowedUploadDir })
    ).not.toThrow();
    expect(() =>
      assertActSecurity(policy, { kind: "click", downloadDir: join(defaultDownloadDir(), "..", "..", "etc") })
    ).toThrowError(AnyError);
    try {
      assertActSecurity(policy, { kind: "click", downloadDir: join(os.tmpdir(), "unlisted-secret-dir") });
    } catch (err) {
      expect(err).toBeInstanceOf(AnyError);
      expect((err as AnyError).code).toBe("permission_denied");
    }
    // Remote targets delegate downloadDir validation to the remote relay host
    expect(() =>
      assertActSecurity(
        policy,
        { kind: "click", downloadDir: "C:\\Users\\Jagger\\Downloads" },
        { remoteTarget: true }
      )
    ).not.toThrow();
  });
});

function createTapTap5RowElementUiDom(options: {
  leadingChromeButtons?: number;
  tdCursorPointer?: boolean;
  rowCursorPointer?: boolean;
  offViewport?: boolean;
  bodyActionOffsetX?: number;
  customTableClasses?: boolean;
} = {}) {
  const allElements: MockEl[] = [];
  const vw = 1920;
  const vh = 1000;

  function matchesSingle(el: MockEl, sel: string): boolean {
    const t = sel.trim();
    if (!t) return false;
    if (t.includes(" ")) {
      const parts = t.split(/\s+/);
      const leaf = parts[parts.length - 1] as string;
      if (!matchesSingle(el, leaf)) return false;
      let cur = el.parentElement;
      for (let p = parts.length - 2; p >= 0; p -= 1) {
        let matched = false;
        while (cur) {
          if (matchesSingle(cur, parts[p] as string)) {
            matched = true;
            cur = cur.parentElement;
            break;
          }
          cur = cur.parentElement;
        }
        if (!matched) return false;
      }
      return true;
    }
    const attrRef = /^\[data-any-ref="([^"]+)"\]$/.exec(t);
    if (attrRef !== null) return el.getAttribute("data-any-ref") === attrRef[1];
    if (t.startsWith(".")) {
      const classes = t.slice(1).split(".");
      const elClasses = el.className.split(/\s+/);
      return classes.every((c) => elClasses.includes(c));
    }
    return el.tagName.toLowerCase() === t.toLowerCase();
  }

  function matchesSelector(el: MockEl, sel: string): boolean {
    return sel.split(",").some((part) => matchesSingle(el, part));
  }

  function subtree(root: MockEl): MockEl[] {
    const out: MockEl[] = [];
    const walk = (kids: MockEl[]) => {
      for (const k of kids) {
        out.push(k);
        walk(k.children);
      }
    };
    walk(root.children);
    return out;
  }

  let scrollOffsetY = 0;

  function makeEl(
    tagName: string,
    opts: {
      parent?: MockEl | null;
      className?: string;
      text?: string;
      attrs?: Record<string, string>;
      rect?: MockRect;
      cursor?: string;
      zIndex?: number;
    } = {}
  ): MockEl {
    const attrs = new Map<string, string>(Object.entries(opts.attrs ?? {}));
    if (opts.className !== undefined) attrs.set("class", opts.className);
    const baseRect = opts.rect ?? makeRect(0, 0, 100, 24);
    const el: MockEl = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      className: opts.className ?? "",
      isConnected: true,
      isContentEditable: false,
      parentElement: opts.parent ?? null,
      children: [],
      attributes: attrs,
      rect: baseRect,
      style: {
        display: "block",
        visibility: "visible",
        opacity: "1",
        cursor: opts.cursor ?? "auto",
        pointerEvents: "auto"
      },
      ownText: opts.text ?? "",
      zIndex: opts.zIndex ?? 0,
      scrollCalls: 0,
      clicked: 0,
      get textContent(): string {
        if (this.children.length === 0) return this.ownText;
        return [this.ownText, ...this.children.map((c) => c.textContent)].filter(Boolean).join(" ");
      },
      get innerText(): string {
        return this.textContent;
      },
      get nextElementSibling(): MockEl | null {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx >= 0 && idx + 1 < this.parentElement.children.length
          ? (this.parentElement.children[idx + 1] as MockEl)
          : null;
      },
      get previousElementSibling(): MockEl | null {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx > 0 ? (this.parentElement.children[idx - 1] as MockEl) : null;
      },
      getAttribute(name: string): string | null {
        if (name === "class") return this.className || null;
        return this.attributes.get(name) ?? null;
      },
      setAttribute(name: string, value: string): void {
        if (name === "class") this.className = value;
        this.attributes.set(name, value);
      },
      removeAttribute(name: string): void {
        this.attributes.delete(name);
      },
      hasAttribute(name: string): boolean {
        return this.attributes.has(name);
      },
      getBoundingClientRect(): MockRect {
        return makeRect(
          this.rect.left,
          this.rect.top - scrollOffsetY,
          this.rect.width,
          this.rect.height
        );
      },
      scrollIntoView(): void {
        this.scrollCalls += 1;
        const current = this.getBoundingClientRect();
        if (current.top < 0 || current.bottom > vh) {
          scrollOffsetY = Math.max(0, this.rect.top - 400);
        }
      },
      focus(): void {},
      click(): void {
        this.clicked += 1;
      },
      dispatchEvent(): boolean {
        return true;
      },
      getRootNode(): unknown {
        return doc;
      },
      closest(sel: string): MockEl | null {
        let cur: MockEl | null = this;
        while (cur) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel: string): MockEl[] {
        return subtree(this).filter((n) => matchesSelector(n, sel));
      }
    };
    if (opts.parent) opts.parent.children.push(el);
    allElements.push(el);
    return el;
  }

  const body = makeEl("body", { rect: makeRect(0, 0, vw, vh) });

  // Leading clickable page-chrome controls (header/sidebar/tabs/filters) BEFORE .el-table
  const chromeCount = options.leadingChromeButtons ?? 0;
  for (let i = 0; i < chromeCount; i += 1) {
    makeEl("div", {
      parent: body,
      className: "nav-chip",
      text: `筛选标签 ${i + 1}`,
      cursor: "pointer",
      rect: makeRect(20 + (i % 10) * 110, 20 + Math.floor(i / 10) * 28, 96, 22),
      zIndex: 1
    });
  }

  const baseY = options.offViewport ? 1400 : 320;
  const tableCls = options.customTableClasses ? "custom-grid" : "el-table";
  const bodyWrapCls = options.customTableClasses ? "custom-grid-body" : "el-table__body-wrapper";
  const fixedCls = options.customTableClasses ? "custom-grid-overlay" : "el-table__fixed-right";
  const fixedBodyCls = options.customTableClasses ? "custom-grid-overlay-body" : "el-table__fixed-body-wrapper";

  const elTable = makeEl("div", { parent: body, className: tableCls, rect: makeRect(40, baseY - 40, 1600, 320) });
  const bodyWrapper = makeEl("div", {
    parent: elTable,
    className: bodyWrapCls,
    rect: makeRect(40, baseY, 1600, 280),
    zIndex: 1
  });
  const mainTable = makeEl("table", { parent: bodyWrapper, rect: makeRect(40, baseY, 1600, 280), zIndex: 1 });
  const mainTbody = makeEl("tbody", { parent: mainTable, rect: makeRect(40, baseY, 1600, 280), zIndex: 1 });

  const fixedRight = makeEl("div", {
    parent: elTable,
    className: fixedCls,
    rect: makeRect(1300, baseY, 340, 280),
    zIndex: 10
  });
  const fixedBodyWrapper = makeEl("div", {
    parent: fixedRight,
    className: fixedBodyCls,
    rect: makeRect(1300, baseY, 340, 280),
    zIndex: 10
  });
  const fixedTable = makeEl("table", { parent: fixedBodyWrapper, rect: makeRect(1300, baseY, 340, 280), zIndex: 10 });
  const fixedTbody = makeEl("tbody", { parent: fixedTable, rect: makeRect(1300, baseY, 340, 280), zIndex: 10 });

  const devices = [
    { device: "OPPO Find X7", status: "已通过" },
    { device: "Xiaomi 14", status: "已通过" },
    { device: "Pixel 8", status: "已通过" },
    { device: "OnePlus 12", status: "未通过" },
    { device: "Vivo X100", status: "已通过" }
  ];

  const bodyActionOffsetX = options.bodyActionOffsetX ?? 0;
  const rowCursor = options.rowCursorPointer ? "pointer" : "auto";
  const tdCursor = options.tdCursorPointer || options.rowCursorPointer ? "pointer" : "auto";

  const bodyActionSpans: MockEl[] = [];
  const bodyInnerSpans: MockEl[] = [];
  const fixedActionSpans: MockEl[] = [];
  const fixedInnerSpans: MockEl[] = [];

  devices.forEach((rowInfo, idx) => {
    const y = baseY + idx * 52;

    // Main table row in .el-table__body-wrapper
    const trMain = makeEl("tr", {
      parent: mainTbody,
      className: "el-table__row",
      rect: makeRect(40, y, 1600, 52),
      cursor: rowCursor,
      zIndex: 1
    });
    const tdDev = makeEl("td", { parent: trMain, className: "el-table__cell", rect: makeRect(40, y, 280, 52), cursor: rowCursor, zIndex: 1 });
    makeEl("div", { parent: tdDev, className: "cell", text: rowInfo.device, rect: makeRect(52, y + 14, 220, 22), cursor: rowCursor, zIndex: 1 });

    // Underlying action cell in .el-table__body-wrapper (covered by .el-table__fixed-right)
    const bx = 1520 + bodyActionOffsetX;
    const tdActMain = makeEl("td", {
      parent: trMain,
      className: "el-table__cell",
      rect: makeRect(bx, y, 120, 52),
      cursor: tdCursor,
      zIndex: 1
    });
    const cellMain = makeEl("div", {
      parent: tdActMain,
      className: "cell",
      rect: makeRect(bx + 10, y + 10, 100, 32),
      cursor: tdCursor,
      zIndex: 1
    });
    const actionMain = makeEl("span", {
      parent: cellMain,
      className: "action",
      rect: makeRect(bx + 18, y + 16, 82, 20),
      cursor: "pointer",
      zIndex: 1
    });
    makeEl("svg", { parent: actionMain, rect: makeRect(bx + 18, y + 18, 14, 14), cursor: "pointer", zIndex: 1 });
    const innerSpanMain = makeEl("span", {
      parent: actionMain,
      text: "下载日志",
      rect: makeRect(bx + 36, y + 16, 60, 20),
      cursor: "pointer",
      zIndex: 1
    });
    bodyActionSpans.push(actionMain);
    bodyInnerSpans.push(innerSpanMain);

    // Fixed-right overlay row with 3 fixed columns: 已通过, -, 下载日志 (matching live TapTap AXTree!)
    const trFixed = makeEl("tr", {
      parent: fixedTbody,
      className: "el-table__row",
      rect: makeRect(1300, y, 340, 52),
      cursor: rowCursor,
      zIndex: 10
    });
    const tdFixedStatus = makeEl("td", { parent: trFixed, className: "el-table__cell", rect: makeRect(1300, y, 120, 52), cursor: rowCursor, zIndex: 10 });
    makeEl("div", { parent: tdFixedStatus, className: "cell", text: rowInfo.status, rect: makeRect(1310, y + 14, 90, 22), cursor: rowCursor, zIndex: 10 });
    const tdFixedDash = makeEl("td", { parent: trFixed, className: "el-table__cell", rect: makeRect(1420, y, 100, 52), cursor: rowCursor, zIndex: 10 });
    makeEl("div", { parent: tdFixedDash, className: "cell", text: "-", rect: makeRect(1430, y + 14, 40, 22), cursor: rowCursor, zIndex: 10 });
    const tdActFixed = makeEl("td", {
      parent: trFixed,
      className: "el-table__cell",
      rect: makeRect(1520, y, 120, 52),
      cursor: tdCursor,
      zIndex: 10
    });
    const cellFixed = makeEl("div", {
      parent: tdActFixed,
      className: "cell",
      rect: makeRect(1530, y + 10, 100, 32),
      cursor: tdCursor,
      zIndex: 10
    });
    const actionFixed = makeEl("span", {
      parent: cellFixed,
      className: "action",
      rect: makeRect(1538, y + 16, 82, 20),
      cursor: "pointer",
      zIndex: 10
    });
    makeEl("svg", { parent: actionFixed, rect: makeRect(1538, y + 18, 14, 14), cursor: "pointer", zIndex: 10 });
    const innerSpanFixed = makeEl("span", {
      parent: actionFixed,
      text: "下载日志",
      rect: makeRect(1556, y + 16, 60, 20),
      cursor: "pointer",
      zIndex: 10
    });
    fixedActionSpans.push(actionFixed);
    fixedInnerSpans.push(innerSpanFixed);
  });

  const hitTestStack = (px: number, py: number): MockEl[] => {
    if (px < 0 || py < 0 || px > vw || py > vh) return [];
    const hits = allElements.filter((el) => {
      if (el === body) return false;
      const r = el.getBoundingClientRect();
      return px >= r.left && px <= r.right && py >= r.top && py <= r.bottom;
    });
    hits.sort((a, b) => {
      if (a.zIndex !== b.zIndex) return b.zIndex - a.zIndex;
      return allElements.indexOf(b) - allElements.indexOf(a);
    });
    return hits;
  };

  const doc: Record<string, unknown> = {
    body,
    documentElement: { clientWidth: vw, clientHeight: vh },
    title: "云测报告 - TapTap 开发者中心",
    querySelectorAll(sel: string): MockEl[] {
      return allElements.filter((el) => matchesSelector(el, sel));
    },
    querySelector(sel: string): MockEl | null {
      return allElements.find((el) => matchesSelector(el, sel)) ?? null;
    },
    getElementById(id: string): MockEl | null {
      return allElements.find((el) => el.id === id) ?? null;
    },
    elementFromPoint(px: number, py: number): MockEl | null {
      return hitTestStack(px, py)[0] ?? null;
    },
    elementsFromPoint(px: number, py: number): MockEl[] {
      return hitTestStack(px, py);
    }
  };

  const win = {
    innerWidth: vw,
    innerHeight: vh,
    getComputedStyle(el: MockEl) {
      return el.style;
    }
  };

  const run = <T>(script: string): T => {
    const fn = new Function("window", "document", "location", `return (${script})();`) as (
      w: unknown,
      d: unknown,
      loc: unknown
    ) => T;
    return fn(win, doc, { href: "https://developer.taptap.cn/app/123/tap-mini-app-package?taskID=85118&store=cn" });
  };

  return {
    body,
    bodyActionSpans,
    bodyInnerSpans,
    fixedActionSpans,
    fixedInnerSpans,
    run
  };
}

describe("PR #36 TapTap ElementUI fixed-column polish: snapshot -i & occluded matchCount 10 -> 5", () => {
  it("returns all 5 下载日志 @eN refs in snapshot -i --query '下载日志' (and snapshot -i) with paired main-table row context even behind 250 leading chrome buttons", async () => {
    const dom = createTapTap5RowElementUiDom({
      leadingChromeButtons: 250,
      tdCursorPointer: true,
      rowCursorPointer: true
    });

    // Exact TapTap compact AXTree (no interactive button refs for 下载日志 inside table cells)
    const compactAxSnapshot = [
      'uid=1_0 RootWebArea "云测报告 - TapTap 开发者中心" url="https://developer.taptap.cn/app/123/tap-mini-app-package?taskID=85118&store=cn"',
      '  uid=1_1 button "返回列表"',
      '  uid=1_2 table',
      '    uid=1_10 row "已通过 -"',
      '    uid=1_11 row "已通过 -"',
      '    uid=1_12 row "已通过 -"',
      '    uid=1_13 row "未通过 -"',
      '    uid=1_14 row "已通过 -"'
    ].join("\n");

    const caller: McpToolCaller = async (name, args = {}) => {
      if (name === "list_pages") {
        return textResult("1: 云测报告 (https://developer.taptap.cn/app/123/tap-mini-app-package?taskID=85118&store=cn) [selected]", {
          pages: [
            {
              id: 1,
              title: "云测报告 - TapTap 开发者中心",
              url: "https://developer.taptap.cn/app/123/tap-mini-app-package?taskID=85118&store=cn",
              selected: true
            }
          ]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") return textResult(compactAxSnapshot);
      if (name === "evaluate_script") {
        const scriptResult = dom.run<unknown>(String(args.function ?? ""));
        return jsonScriptResult(scriptResult);
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller, sleep: async () => {} });
    const target = parseTarget("browser:chrome:1");

    // 1. snapshot -i --query '下载日志' MUST return 5 @eN refs (NOT 0!) with paired main-table row context
    const queried = await driver.snapshot(target, { interactive: true, query: "下载日志" });
    const queriedRefs = Object.values(queried.refs);
    expect(queriedRefs).toHaveLength(5);
    expect(queriedRefs.map((r) => r.name)).toEqual([
      "下载日志 [row 1: OPPO Find X7 · 已通过]",
      "下载日志 [row 2: Xiaomi 14 · 已通过]",
      "下载日志 [row 3: Pixel 8 · 已通过]",
      "下载日志 [row 4: OnePlus 12 · 未通过]",
      "下载日志 [row 5: Vivo X100 · 已通过]"
    ]);
    expect(queriedRefs.every((r) => r.role === "clickable" && r.key?.startsWith("dom:dom-"))).toBe(true);

    // 2. snapshot -i (WITHOUT --query) MUST ALSO preserve all 5 fixed-right 下载日志 refs despite 250 leading chrome buttons!
    const fullInteractive = await driver.snapshot(target, { interactive: true });
    const dlInFull = Object.values(fullInteractive.refs).filter((r) => (r.name ?? "").includes("下载日志"));
    expect(dlInFull).toHaveLength(5);
    expect(dlInFull[0]?.name).toContain("row 1: OPPO Find X7");
    expect(dlInFull[4]?.name).toContain("row 5: Vivo X100");

    // Only the 5 topmost .el-table__fixed-right action spans were stamped; ZERO occluded body clones were stamped
    for (const span of dom.fixedActionSpans) {
      expect(span.getAttribute("data-any-ref")).toMatch(/^dom-\d+$/);
    }
    for (const inner of dom.fixedInnerSpans) {
      expect(inner.getAttribute("data-any-ref")).toBeNull();
    }
    for (const occluded of [...dom.bodyActionSpans, ...dom.bodyInnerSpans]) {
      expect(occluded.getAttribute("data-any-ref")).toBeNull();
    }

    // 3. Also verify when cursor:pointer is set ONLY on <span class="action"> (not on <tr>/<td>)
    //    and when set on <td> only: both emit exactly 5 clean non-duplicate fixed-right items!
    for (const cursorOpts of [
      { tdCursorPointer: false, rowCursorPointer: false },
      { tdCursorPointer: true, rowCursorPointer: false }
    ]) {
      const variant = createTapTap5RowElementUiDom({ ...cursorOpts, leadingChromeButtons: 220 });
      const scan = variant.run<{ ok: boolean; items: DomInteractiveCandidate[] }>(
        buildDomInteractiveScanScript({ maxNodes: 200 })
      );
      const dlItems = scan.items.filter((i) => (i.name ?? "").includes("下载日志"));
      expect(dlItems).toHaveLength(5);
      expect(dlItems[0]?.name).toBe("下载日志 [row 1: OPPO Find X7 · 已通过]");
      expect(dlItems[4]?.name).toBe("下载日志 [row 5: Vivo X100 · 已通过]");
    }

    await driver.close();
  });

  it("reports matchCount: 5 (not 10), occluded: false, and selects visible .el-table__fixed-right SPAN (not occluded TD) for click --text '下载日志'", async () => {
    const scenarios = [
      { label: "in-viewport + td cursor:pointer", opts: { tdCursorPointer: true } },
      { label: "off-viewport + td cursor:pointer", opts: { tdCursorPointer: true, offViewport: true } },
      { label: "off-viewport + horizontal scroll offset + td cursor:pointer", opts: { tdCursorPointer: true, offViewport: true, bodyActionOffsetX: 280 } },
      { label: "off-viewport + custom non-ElementUI overlay classes", opts: { tdCursorPointer: true, offViewport: true, customTableClasses: true } }
    ];

    for (const sc of scenarios) {
      const dom = createTapTap5RowElementUiDom(sc.opts);
      const located0 = dom.run<Record<string, unknown>>(
        buildSelectorLocateScript({ text: "下载日志", nth: 0 }, "click")
      );
      expect(located0, sc.label).toMatchObject({
        ok: true,
        tagName: "SPAN",
        text: "下载日志",
        hitTested: true,
        occluded: false,
        matchCount: 5,
        matchedIndex: 0
      });

      const located4 = dom.run<Record<string, unknown>>(
        buildSelectorLocateScript({ text: "下载日志", nth: 4 }, "click")
      );
      expect(located4, sc.label).toMatchObject({
        ok: true,
        tagName: "SPAN",
        text: "下载日志",
        hitTested: true,
        occluded: false,
        matchCount: 5,
        matchedIndex: 4
      });
      expect(Number(located4.y), sc.label).toBeGreaterThan(Number(located0.y));

      const oob = dom.run<Record<string, unknown>>(
        buildSelectorLocateScript({ text: "下载日志", nth: 5 }, "click")
      );
      expect(oob, sc.label).toEqual({ ok: false, reason: "nth_out_of_range", matchCount: 5, nth: 5 });
    }

    // Also verify end-to-end BrowserDriver.act click --text '下载日志' --nth 0
    const liveDom = createTapTap5RowElementUiDom({ tdCursorPointer: true, offViewport: true, bodyActionOffsetX: 220 });
    const caller: McpToolCaller = async (name, args = {}) => {
      if (name === "list_pages") {
        return textResult("1: 云测报告 (https://developer.taptap.cn/report) [selected]", {
          pages: [{ id: 1, title: "云测报告", url: "https://developer.taptap.cn/report", selected: true }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "evaluate_script") {
        return jsonScriptResult(liveDom.run<unknown>(String(args.function ?? "")));
      }
      if (name === "click_at") {
        return textResult("Successfully clicked at coordinates");
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller, sleep: async () => {} });
    const clicked = await driver.act(parseTarget("browser:chrome:1"), {
      kind: "click",
      text: "下载日志",
      nth: 0,
      skipPostSnapshot: true
    });
    expect(clicked.sideEffectDelivered).toBe("yes");
    expect(clicked.data).toMatchObject({
      tool: "click_at",
      clickMethod: "cdp_click_at",
      tagName: "SPAN",
      text: "下载日志",
      hitTested: true,
      matchCount: 5,
      matchedIndex: 0
    });
    expect(clicked.data?.occluded).toBeUndefined();
    await driver.close();
  });

  it("prefers the innermost clickable SPAN over container TD/DIV when both match the same text in --selector / --role", () => {
    const dom = createTapTap5RowElementUiDom({ tdCursorPointer: true });

    // Selector matching BOTH <td>, <div class="cell">, <span class="action">, and inner <span> with identical text "下载日志"
    const bySel = dom.run<Record<string, unknown>>(
      buildSelectorLocateScript({ selector: "td, div.cell, span", text: "下载日志", nth: 0 }, "click")
    );
    expect(bySel).toMatchObject({
      ok: true,
      tagName: "SPAN",
      text: "下载日志",
      occluded: false,
      matchCount: 5,
      matchedIndex: 0
    });

    // --role clickable + --text "下载日志" returns 5 visible fixed-right SPANs (never 10, never TD)
    const byRole = dom.run<Record<string, unknown>>(
      buildSelectorLocateScript({ role: "clickable", text: "下载日志", nth: 2 }, "click")
    );
    expect(byRole).toMatchObject({
      ok: true,
      tagName: "SPAN",
      text: "下载日志",
      occluded: false,
      matchCount: 5,
      matchedIndex: 2
    });
  });
});
