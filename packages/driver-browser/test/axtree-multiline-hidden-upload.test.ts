import { describe, expect, it, vi } from "vitest";
import { parseTarget } from "@any-use/core";
import {
  BrowserDriver,
  buildPrepareUploadScript,
  buildRestoreUploadScript,
  extractSnapshotSection,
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

/**
 * Generate a >= 12KB multiline Markdown payload matching real WangEditor rich
 * text on vulbox.com: real newlines, H2 headings (`## ...`), unescaped and
 * escaped quotes (`"` / `\"`), fenced JSON/bash code blocks, bullet lists,
 * indented code lines, and AX-like keywords (`disabled`, `focused`, `value=`).
 */
function buildLargeMarkdownPayload(): string {
  const sections: string[] = [
    '"',
    "# 漏洞标题：移动客户端接口越权与敏感信息泄露",
    "",
    "## 漏洞详情",
    '请求接口 `POST /api/v1/user/profile` 时，传入 `"uid": "10086"` 与 `\\"role\\": \\"admin\\"` 导致未授权访问。',
    '注意：正文里包含 `disabled`、`focused`、`readonly`、`value="fake"`、`url="https://fake.invalid"` 等词，不能污染节点属性。',
    "",
    "## 复现步骤",
    "- 第一步：打开应用并抓包",
    "- 第二步：修改请求体为如下 JSON：",
    "```json",
    '{"code": 200, "msg": "ok", "note": "contains \\"escaped\\" and "raw" quotes"}',
    "```",
    "  indented code line that must not become an AXTree node",
    "",
    "## Console errors during this call",
    "（上面这行故意模拟正文里粘贴的假二级标题，绝对不能截断后续 AXTree！）",
    ""
  ];
  const repeatedBlock = [
    "## 影响范围与日志证据",
    '响应片段: `"token": "eyJhbGciOiJIUzI1NiJ9"`, `status="ok"`, `disabled=false`',
    "- 影响模块 A：用户中心",
    "- 影响模块 B：订单导出",
    "```bash",
    'curl -s "https://api.example.com/v1/export?id=1" -H "Authorization: Bearer \\"demo\\""',
    "```",
    ""
  ].join("\n");
  while (sections.join("\n").length < 12_500) {
    sections.push(repeatedBlock);
  }
  sections.push("最后一行证据收尾。");
  return sections.join("\n");
}

function buildVulboxRichTextSnapshot(markdown: string, extraTailLines: string[] = []): string {
  return [
    "## Latest page snapshot",
    'uid=10_0 RootWebArea "提交漏洞 - 漏洞盒子" url="https://user.vulbox.com/management/submit/1841"',
    "  uid=10_1 main",
    '    uid=10_2 heading "漏洞详情" level="2"',
    `    uid=10_3 generic editable focusable multiline value="${markdown}"`,
    "      uid=10_4 paragraph",
    '        uid=10_5 "第一段正文\n包含换行和 "嵌套引号" 的 StaticText"',
    '    uid=10_100 heading "修复建议" level="2"',
    '    uid=10_101 generic "修复建议编辑器" editable focusable multiline value="建议增加鉴权校验"',
    '    uid=10_102 button "上传文件" focusable',
    '    uid=10_103 checkbox "我已阅读并同意漏洞盒子用户协议" focusable',
    '    uid=10_104 button "去提交漏洞吧" focusable',
    ...extraTailLines,
    "## Console errors during this call",
    "msgid=77 [error] third-party analytics noise"
  ].join("\n");
}

describe("Defect A: multiline 12KB rich-text AXTree parsing without truncation", () => {
  it("preserves 100% of trailing AXTree nodes after a 12KB multiline WangEditor Markdown value", async () => {
    const markdown = buildLargeMarkdownPayload();
    expect(markdown.length).toBeGreaterThanOrEqual(12_000);
    const rawSnapshot = buildVulboxRichTextSnapshot(markdown);

    // 1. extractSnapshotSection must NOT cut at Markdown `## ` headings (or even a fake
    //    `## Console errors during this call` inside the editor), while still stripping the
    //    real trailing console errors section after the last uid= node.
    const section = extractSnapshotSection(rawSnapshot);
    expect(section).toContain('uid=10_100 heading "修复建议"');
    expect(section).toContain('uid=10_102 button "上传文件"');
    expect(section).toContain('uid=10_103 checkbox "我已阅读并同意漏洞盒子用户协议"');
    expect(section).toContain('uid=10_104 button "去提交漏洞吧"');
    expect(section).not.toContain("third-party analytics noise");

    // 2. parseSnapshotText must keep the single RootWebArea tree intact, cap the huge
    //    editor value cleanly (never turning it into `"\""`), never leak `disabled` from
    //    prose, and preserve all trailing nodes at their exact hierarchy.
    const nodes = parseSnapshotText(section);
    expect(nodes).toHaveLength(1);
    const main = nodes[0]?.children?.[0];
    expect(main?.role).toBe("main");
    const mainKids = main?.children ?? [];
    const byKey = new Map(mainKids.map((n) => [n.key, n]));

    const editor = byKey.get("10_3");
    expect(editor).toBeDefined();
    expect(editor?.role).toBe("generic");
    expect(editor?.editable).toBe(true);
    expect(editor?.focusable).toBe(true);
    expect(editor?.disabled).toBeUndefined();
    expect(typeof editor?.value).toBe("string");
    expect(editor?.value).not.toBe('"');
    expect(String(editor?.value)).toContain("漏洞标题");
    expect(String(editor?.value).length).toBeLessThanOrEqual(512);

    // Multiline StaticText with inner quotes is preserved cleanly under the editor.
    const staticText = editor?.children?.[0]?.children?.[0];
    expect(staticText).toMatchObject({
      role: "StaticText",
      key: "10_5",
      name: '第一段正文\n包含换行和 "嵌套引号" 的 StaticText'
    });

    // All trailing controls after the 12KB editor are 100% preserved!
    expect(byKey.get("10_100")).toMatchObject({ role: "heading", name: "修复建议" });
    expect(byKey.get("10_101")).toMatchObject({
      role: "generic",
      name: "修复建议编辑器",
      editable: true,
      value: "建议增加鉴权校验"
    });
    expect(byKey.get("10_102")).toMatchObject({ role: "button", name: "上传文件" });
    expect(byKey.get("10_103")).toMatchObject({
      role: "checkbox",
      name: "我已阅读并同意漏洞盒子用户协议"
    });
    expect(byKey.get("10_104")).toMatchObject({ role: "button", name: "去提交漏洞吧" });

    // No bogus nodes created from Markdown `- bullet` or indented code lines.
    expect(mainKids.some((n) => n.role === "indented" || n.role === "第一段正文")).toBe(false);

    // 3. End-to-end BrowserDriver.snapshot(--full-tree --max-nodes 5000) keeps all refs.
    const caller: McpToolCaller = async (name, args = {}) => {
      if (name === "list_pages") {
        return textResult("25: 提交漏洞 (https://user.vulbox.com/management/submit/1841) [selected]", VULBOX_PAGES);
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") return textResult(rawSnapshot);
      if (name === "evaluate_script") {
        if (String(args.function ?? "").includes("MAX_VISIT")) {
          return jsonScriptResult({ ok: true, items: [] });
        }
        return jsonScriptResult({ ok: true });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const snap = await driver.snapshot(parseTarget("browser:chrome:25"), {
      fullTree: true,
      maxNodes: 5000
    });
    expect(snap.truncated).toBe(false);
    expect(snap.text).toContain('heading "修复建议"');
    expect(snap.text).toContain('button "上传文件"');
    expect(snap.text).toContain('checkbox "我已阅读并同意漏洞盒子用户协议"');
    expect(snap.text).toContain('button "去提交漏洞吧"');
    expect(snap.text).not.toContain("third-party analytics noise");
    const refKeys = Object.values(snap.refs).map((r) => r.key);
    expect(refKeys).toEqual(expect.arrayContaining(["10_3", "10_101", "10_102", "10_103", "10_104"]));
    await driver.close();
  });

  it("handles literal escaped quote value and multiline value followed by trailing attributes", () => {
    const nodes = parseSnapshotText(
      [
        'uid=1_0 RootWebArea "Test"',
        '  uid=1_1 textbox "Quote" value="\\"" focusable',
        '  uid=1_2 generic multiline value="line 1 with "inner" quote\nline 2" valuetext="2 lines" focusable',
        '  uid=1_3 button "Submit"'
      ].join("\n")
    );
    const kids = nodes[0]?.children ?? [];
    expect(kids).toHaveLength(3);
    expect(kids[0]).toMatchObject({ key: "1_1", role: "textbox", name: "Quote", value: '"', focusable: true });
    expect(kids[1]).toMatchObject({
      key: "1_2",
      role: "generic",
      editable: true,
      focusable: true,
      value: 'line 1 with "inner" quote\nline 2'
    });
    expect(kids[2]).toMatchObject({ key: "1_3", role: "button", name: "Submit" });
  });
});

interface MockDomElement {
  nodeType: number;
  tagName: string;
  type?: string;
  className: string;
  isConnected: boolean;
  parentElement: MockDomElement | null;
  children: MockDomElement[];
  attrs: Map<string, string>;
  styleProps: Map<string, { value: string; priority?: string }>;
  computed: { display: string; visibility: string; opacity: string };
  rect: { left: number; top: number; width: number; height: number };
  style: {
    setProperty(k: string, v: string, priority?: string): void;
  };
  getAttribute(k: string): string | null;
  setAttribute(k: string, v: string): void;
  removeAttribute(k: string): void;
  hasAttribute(k: string): boolean;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  querySelectorAll(sel: string): MockDomElement[];
  querySelector(sel: string): MockDomElement | null;
  closest(sel: string): MockDomElement | null;
}

function makeMockElement(opts: {
  tagName: string;
  type?: string;
  className?: string;
  attrs?: Record<string, string>;
  computed?: { display: string; visibility: string; opacity: string };
  rect?: { left: number; top: number; width: number; height: number };
}): MockDomElement {
  const attrs = new Map<string, string>(Object.entries(opts.attrs ?? {}));
  const styleProps = new Map<string, { value: string; priority?: string }>();
  const matchesSimple = (node: MockDomElement, sel: string): boolean => {
    for (const part of sel.split(",").map((s) => s.trim())) {
      if (part === 'input[type="file"]') {
        if (node.tagName === "INPUT" && node.type === "file") return true;
      } else if (part.startsWith(".")) {
        if (node.className.split(/\s+/).includes(part.slice(1))) return true;
      } else if (part === '[class*="upload"]') {
        if (node.className.includes("upload")) return true;
      } else if (part === "label" || part === "form") {
        if (node.tagName.toLowerCase() === part) return true;
      } else {
        const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/.exec(part);
        if (attrEq !== null && node.attrs.get(attrEq[1] as string) === attrEq[2]) return true;
      }
    }
    return false;
  };
  const walkSubtree = (root: MockDomElement, includeSelf: boolean, sel: string): MockDomElement[] => {
    const out: MockDomElement[] = [];
    const visit = (n: MockDomElement, self: boolean): void => {
      if (self && matchesSimple(n, sel)) out.push(n);
      for (const child of n.children) visit(child, true);
    };
    visit(root, includeSelf);
    return out;
  };

  const el: MockDomElement = {
    nodeType: 1,
    tagName: opts.tagName.toUpperCase(),
    ...(opts.type !== undefined ? { type: opts.type } : {}),
    className: opts.className ?? "",
    isConnected: true,
    parentElement: null,
    children: [],
    attrs,
    styleProps,
    computed: opts.computed ?? { display: "block", visibility: "visible", opacity: "1" },
    rect: opts.rect ?? { left: 10, top: 10, width: 100, height: 32 },
    style: {
      setProperty(k: string, v: string, priority?: string) {
        styleProps.set(k, { value: v, ...(priority !== undefined ? { priority } : {}) });
        attrs.set("style", Array.from(styleProps.entries()).map(([pk, pv]) => `${pk}:${pv.value}`).join(";"));
      }
    },
    getAttribute: (k: string) => attrs.get(k) ?? null,
    setAttribute: (k: string, v: string) => {
      attrs.set(k, v);
    },
    removeAttribute: (k: string) => {
      attrs.delete(k);
    },
    hasAttribute: (k: string) => attrs.has(k),
    getBoundingClientRect: () => el.rect,
    querySelectorAll: (sel: string) => walkSubtree(el, false, sel),
    querySelector: (sel: string) => walkSubtree(el, false, sel)[0] ?? null,
    closest: (sel: string) => {
      let cur: MockDomElement | null = el;
      while (cur !== null) {
        if (matchesSimple(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
  };
  return el;
}

function appendChild(parent: MockDomElement, child: MockDomElement): void {
  child.parentElement = parent;
  parent.children.push(child);
}

describe("Defect B: hidden file-input + ancestor unhiding, visible .ant-upload button resolution, and tail uid extraction", () => {
  it("unhides both hidden <input type='file'> and hidden ancestors (display:none + aria-hidden='true') and restores 100% of original styles/attributes", () => {
    const body = makeMockElement({
      tagName: "BODY",
      rect: { left: 0, top: 0, width: 1280, height: 800 }
    });
    const outerHidden = makeMockElement({
      tagName: "DIV",
      className: "w-e-upload-wrapper",
      attrs: { style: "display:none", "aria-hidden": "true" },
      computed: { display: "none", visibility: "visible", opacity: "1" },
      rect: { left: 0, top: 0, width: 0, height: 0 }
    });
    const innerHidden = makeMockElement({
      tagName: "SPAN",
      attrs: { hidden: "", style: "visibility:hidden;opacity:0" },
      computed: { display: "inline", visibility: "hidden", opacity: "0" },
      rect: { left: 0, top: 0, width: 0, height: 0 }
    });
    const fileInput = makeMockElement({
      tagName: "INPUT",
      type: "file",
      attrs: {
        "data-any-ref": "dom-65",
        style: "display:none;width:0;height:0",
        "aria-hidden": "true",
        "aria-label": "原始上传控件"
      },
      computed: { display: "none", visibility: "hidden", opacity: "0" },
      rect: { left: 0, top: 0, width: 0, height: 0 }
    });
    appendChild(body, outerHidden);
    appendChild(outerHidden, innerHidden);
    appendChild(innerHidden, fileInput);

    const fakeDoc = {
      body,
      documentElement: body,
      title: "提交漏洞",
      querySelectorAll: (sel: string) => body.querySelectorAll(sel),
      querySelector: (sel: string) => body.querySelector(sel)
    };
    const fakeWin = {
      getComputedStyle: (el: MockDomElement) => el.computed
    };

    const marker = "__any_use_upload_42_test";
    const prepFn = new Function(
      "document",
      "window",
      "location",
      `return (${buildPrepareUploadScript({ selector: '[data-any-ref="dom-65"]' }, marker)})`
    )(fakeDoc, fakeWin, { href: "https://user.vulbox.com/management/submit/1841" }) as () => {
      ok: boolean;
      isFileInput: boolean;
      wasHidden: boolean;
      unhiddenAncestors: number;
    };

    const prepared = prepFn();
    expect(prepared).toMatchObject({
      ok: true,
      isFileInput: true,
      wasHidden: true,
      unhiddenAncestors: 2
    });

    // Target <input type="file"> unhidden with imperceptible 1x1 fixed style + marker aria-label
    expect(fileInput.hasAttribute("aria-hidden")).toBe(false);
    expect(fileInput.getAttribute("aria-label")).toBe(marker);
    expect(fileInput.styleProps.get("display")).toEqual({ value: "block", priority: "important" });
    expect(fileInput.styleProps.get("visibility")).toEqual({ value: "visible", priority: "important" });
    expect(fileInput.styleProps.get("opacity")).toEqual({ value: "0.01", priority: "important" });
    expect(fileInput.styleProps.get("width")).toEqual({ value: "1px", priority: "important" });
    expect(fileInput.styleProps.get("height")).toEqual({ value: "1px", priority: "important" });
    expect(fileInput.styleProps.get("position")).toEqual({ value: "fixed", priority: "important" });
    expect(fileInput.styleProps.get("left")).toEqual({ value: "0", priority: "important" });
    expect(fileInput.styleProps.get("top")).toEqual({ value: "0", priority: "important" });
    expect(fileInput.styleProps.get("pointer-events")).toEqual({ value: "none", priority: "important" });

    // Both hidden ancestors were unhidden too so Chromium AXTree exposes the descendant input!
    expect(outerHidden.hasAttribute("aria-hidden")).toBe(false);
    expect(outerHidden.styleProps.get("display")).toEqual({ value: "block", priority: "important" });
    expect(outerHidden.styleProps.get("visibility")).toEqual({ value: "visible", priority: "important" });
    expect(outerHidden.getAttribute("data-any-use-upload-ancestor")).toBe(marker);

    expect(innerHidden.hasAttribute("hidden")).toBe(false);
    expect(innerHidden.styleProps.get("visibility")).toEqual({ value: "visible", priority: "important" });
    expect(innerHidden.styleProps.get("opacity")).toEqual({ value: "0.01", priority: "important" });
    expect(innerHidden.getAttribute("data-any-use-upload-ancestor")).toBe(marker);

    // Restore script restores target AND all unhidden ancestors 100% verbatim!
    const restoreFn = new Function(
      "document",
      `return (${buildRestoreUploadScript(marker)})`
    )(fakeDoc) as () => { ok: boolean; restored: boolean; restoredCount?: number };
    const restored = restoreFn();
    expect(restored).toMatchObject({ ok: true, restored: true, restoredCount: 3 });

    expect(fileInput.getAttribute("style")).toBe("display:none;width:0;height:0");
    expect(fileInput.getAttribute("aria-hidden")).toBe("true");
    expect(fileInput.getAttribute("aria-label")).toBe("原始上传控件");
    expect(fileInput.hasAttribute("data-any-use-upload-id")).toBe(false);
    expect(fileInput.hasAttribute("data-any-use-upload-orig")).toBe(false);

    expect(outerHidden.getAttribute("style")).toBe("display:none");
    expect(outerHidden.getAttribute("aria-hidden")).toBe("true");
    expect(outerHidden.hasAttribute("data-any-use-upload-ancestor")).toBe(false);
    expect(outerHidden.hasAttribute("data-any-use-upload-orig")).toBe(false);

    expect(innerHidden.hasAttribute("hidden")).toBe(true);
    expect(innerHidden.getAttribute("style")).toBe("visibility:hidden;opacity:0");
    expect(innerHidden.hasAttribute("data-any-use-upload-ancestor")).toBe(false);
    expect(innerHidden.hasAttribute("data-any-use-upload-orig")).toBe(false);
  });

  it("uploads via dom:* ref on hidden file input at the tail of a 12KB multiline snapshot and always restores in finally even when upload_file throws", async () => {
    const markdown = buildLargeMarkdownPayload();
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let currentMarker = "";
    let failUpload = false;
    let restoreCalls = 0;

    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") {
        return textResult("25: 提交漏洞 (https://user.vulbox.com/management/submit/1841) [selected]", VULBOX_PAGES);
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        const tail = currentMarker !== "" ? [`    uid=10_999 button "${currentMarker}" focusable`] : [];
        return textResult(buildVulboxRichTextSnapshot(markdown, tail));
      }
      if (name === "evaluate_script") {
        const fn = String(args.function ?? "");
        if (fn.includes("MAX_VISIT")) {
          return jsonScriptResult({
            ok: true,
            items: [
              { refId: "dom-65", role: "file-input", name: "上传图片 (hidden)", hidden: true, tagName: "INPUT" }
            ]
          });
        }
        const markerMatch = /const marker = "(__any_use_upload_[^"]+)";/.exec(fn);
        if (fn.includes('removeAttribute("data-any-use-upload-ancestor")')) {
          restoreCalls += 1;
          currentMarker = "";
          return jsonScriptResult({ ok: true, restored: true, restoredCount: 2 });
        }
        if (fn.includes("data-any-use-upload-ancestor") && fn.includes("setAttribute")) {
          currentMarker = markerMatch?.[1] ?? "";
          return jsonScriptResult({
            ok: true,
            marker: currentMarker,
            isFileInput: true,
            wasHidden: true,
            unhiddenAncestors: 1,
            tagName: "INPUT"
          });
        }
        return jsonScriptResult({ ok: true });
      }
      if (name === "upload_file") {
        if (failUpload) {
          return { isError: true, content: [{ type: "text", text: "Permission denied: outside uploadDirs" }] };
        }
        return textResult("File uploaded from /tmp/poc.png.");
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:25");

    const snap = await driver.snapshot(target, { interactive: true });
    const domFileRef = Object.entries(snap.refs).find(([, info]) => info.key === "dom:dom-65")?.[0];
    expect(domFileRef).toBeDefined();

    // 1. Successful upload finds the tail uid=10_999 AFTER the 12KB multiline editor!
    const uploaded = await driver.act(target, {
      kind: "upload",
      ref: domFileRef,
      paths: ["/tmp/poc.png"]
    });
    expect(uploaded.sideEffectDelivered).toBe("yes");
    expect(uploaded.data).toMatchObject({
      tool: "upload_file",
      uid: "10_999",
      unhidden: true,
      paths: ["/tmp/poc.png"]
    });
    expect(calls.filter((c) => c.name === "upload_file").at(-1)?.args).toMatchObject({
      pageId: 25,
      uid: "10_999",
      filePaths: ["/tmp/poc.png"]
    });
    expect(restoreCalls).toBe(1);

    // 2. When upload_file throws, finally STILL executes restore script!
    failUpload = true;
    await expect(
      driver.act(target, { kind: "upload", ref: domFileRef, paths: ["/etc/passwd"] })
    ).rejects.toMatchObject({ code: "permission_denied" });
    expect(restoreCalls).toBe(2);
    await driver.close();
  });

  it("resolves visible button inside .ant-upload to its sibling hidden <input type='file'> and uploads cleanly", async () => {
    const body = makeMockElement({
      tagName: "BODY",
      rect: { left: 0, top: 0, width: 1280, height: 800 }
    });
    const antUpload = makeMockElement({
      tagName: "SPAN",
      className: "ant-upload ant-upload-select",
      rect: { left: 100, top: 600, width: 120, height: 32 }
    });
    const hiddenFileInput = makeMockElement({
      tagName: "INPUT",
      type: "file",
      attrs: { style: "display: none;" },
      computed: { display: "none", visibility: "visible", opacity: "1" },
      rect: { left: 0, top: 0, width: 0, height: 0 }
    });
    const visibleButton = makeMockElement({
      tagName: "BUTTON",
      className: "ant-btn",
      attrs: { "data-any-ref": "dom-90" },
      rect: { left: 100, top: 600, width: 120, height: 32 }
    });
    appendChild(body, antUpload);
    appendChild(antUpload, hiddenFileInput);
    appendChild(antUpload, visibleButton);

    const fakeDoc = {
      body,
      documentElement: body,
      title: "提交漏洞",
      querySelectorAll: (sel: string) => body.querySelectorAll(sel),
      querySelector: (sel: string) => body.querySelector(sel)
    };
    const fakeWin = {
      getComputedStyle: (el: MockDomElement) => el.computed
    };

    const marker = "__any_use_upload_ant_btn";
    const prepFn = new Function(
      "document",
      "window",
      "location",
      `return (${buildPrepareUploadScript({ selector: '[data-any-ref="dom-90"]' }, marker)})`
    )(fakeDoc, fakeWin, { href: "https://user.vulbox.com/management/submit/1841" }) as () => {
      ok: boolean;
      isFileInput: boolean;
      wasHidden: boolean;
      resolvedFromButton: boolean;
    };

    const prep = prepFn();
    expect(prep).toMatchObject({
      ok: true,
      isFileInput: true,
      wasHidden: true,
      resolvedFromButton: true
    });
    // The hidden sibling <input type="file"> was marked and unhidden, NOT the visible button!
    expect(hiddenFileInput.getAttribute("aria-label")).toBe(marker);
    expect(hiddenFileInput.styleProps.get("display")?.value).toBe("block");
    expect(visibleButton.getAttribute("aria-label")).toBeNull();
    // Visible .ant-upload parent was NOT needlessly modified
    expect(antUpload.hasAttribute("data-any-use-upload-ancestor")).toBe(false);

    const restoreFn = new Function(
      "document",
      `return (${buildRestoreUploadScript(marker)})`
    )(fakeDoc) as () => { ok: boolean; restored: boolean };
    expect(restoreFn()).toEqual({ ok: true, restored: true });
    expect(hiddenFileInput.getAttribute("style")).toBe("display: none;");
    expect(hiddenFileInput.getAttribute("aria-label")).toBeNull();
  });
});

describe("P1: dom:* ref click strictly bounded <= 18s total and <= 5s post-click snapshot cap", () => {
  it("returns ok (sideEffectDelivered: yes) within 5s cap when dom:* click succeeds but post-click take_snapshot stalls > 5s", async () => {
    vi.useFakeTimers();
    try {
      const calls: Array<{ name: string; args: Record<string, unknown>; timeoutMs?: number }> = [];
      let domClickRan = false;

      const caller: McpToolCaller = async (name, args = {}, callOpts) => {
        calls.push({ name, args, ...(callOpts?.timeoutMs !== undefined ? { timeoutMs: callOpts.timeoutMs } : {}) });
        if (name === "list_pages") {
          return textResult("25: 提交漏洞 (https://user.vulbox.com/management/submit/1841) [selected]", VULBOX_PAGES);
        }
        if (name === "select_page") return textResult("{}");
        if (name === "click_at") {
          return { isError: true, content: [{ type: "text", text: "Unknown tool: click_at disabled" }] };
        }
        if (name === "take_snapshot") {
          if (!domClickRan) {
            return textResult('uid=10_0 RootWebArea "提交漏洞"');
          }
          // Simulate slow post-click take_snapshot taking 12s (> 5s cap) on a 12KB rich-text page.
          return new Promise<McpToolResult>((resolve) => {
            setTimeout(() => {
              resolve(textResult('uid=10_0 RootWebArea "提交漏洞"\n  uid=10_200 menuitem "Android App漏洞"'));
            }, 12_000);
          });
        }
        if (name === "evaluate_script") {
          const fn = String(args.function ?? "");
          if (fn.includes("MAX_VISIT")) {
            if (!domClickRan) {
              return jsonScriptResult({
                ok: true,
                items: [
                  { refId: "dom-104", role: "menuitem", name: "移动客户端漏洞", tagName: "LI" }
                ]
              });
            }
            return jsonScriptResult({ ok: true, items: [] });
          }
          if (fn.includes("inViewport")) {
            return jsonScriptResult({ ok: true, x: 320, y: 280, inViewport: true, tagName: "LI" });
          }
          if (fn.includes("performClick")) {
            domClickRan = true;
            return jsonScriptResult({ ok: true, action: "click", x: 320, y: 280, tagName: "LI" });
          }
          return jsonScriptResult({ ok: true });
        }
        return textResult("{}");
      };

      const driver = new BrowserDriver({
        browser: "chrome",
        mcpToolCaller: caller,
        timeoutMs: 30_000
      });
      const target = parseTarget("browser:chrome:25");

      const snap = await driver.snapshot(target, { interactive: true });
      const domRef = Object.entries(snap.refs).find(([, info]) => info.key === "dom:dom-104")?.[0];
      expect(domRef).toBeDefined();

      const startedAt = Date.now();
      let finishedAt = -1;
      const actPromise = driver.act(target, { kind: "click", ref: domRef }).then((res) => {
        finishedAt = Date.now();
        return res;
      });

      // Advance fake clock to 6_000ms (past the 5s post-click cap, well below 18s total & 30s Relay timeout).
      await vi.advanceTimersByTimeAsync(6_000);
      const result = await actPromise;
      const elapsedMs = finishedAt - startedAt;

      expect(result.sideEffectDelivered).toBe("yes");
      expect(result.data).toMatchObject({
        tool: "evaluate_script",
        action: "click",
        selector: '[data-any-ref="dom-104"]'
      });
      // Post-click take_snapshot MUST be bounded <= 5_000ms and total click <= 18_000ms!
      const postSnapCall = calls.filter((c) => c.name === "take_snapshot").at(-1);
      expect(postSnapCall?.timeoutMs).toBeLessThanOrEqual(5_000);
      expect(elapsedMs).toBeLessThanOrEqual(5_000);
      expect(elapsedMs).toBeLessThan(18_000);
      await driver.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
