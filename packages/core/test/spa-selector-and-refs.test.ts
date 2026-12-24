import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSnapshot, createMockRouter, type A11yNode } from "@any-use/core";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe("Core router selector support, batch forwarding, security boundaries, and SPA snapshot refs", () => {
  it("accepts --selector without --ref for browser actions while rejecting when both are missing", async () => {
    const router = createMockRouter();
    const target = "browser:chrome:1";

    for (const req of [
      { kind: "click", selector: ".el-select" },
      { kind: "dblclick", selector: ".item-row" },
      { kind: "hover", selector: ".tooltip-trigger" },
      { kind: "focus", selector: '[contenteditable="true"]' },
      { kind: "fill", selector: '[contenteditable="true"]', text: "漏洞详情第一行\n第二行" },
      { kind: "type", selector: '[contenteditable="true"]', text: "追加内容" },
      { kind: "select", selector: "select[name=severity]", text: "高危" },
      { kind: "check", selector: ".el-checkbox" },
      { kind: "uncheck", selector: ".el-checkbox" },
      { kind: "upload", selector: 'input[type="file"]', paths: [join(os.tmpdir(), "poc.png")] }
    ]) {
      const res = await router.act(target, req);
      expect(res.ok, `expected ${req.kind} with selector to succeed`).toBe(true);
      if (res.ok) {
        expect(res.data?.data).toMatchObject({ selector: req.selector });
      }
    }

    // Missing BOTH ref and selector must still fail with invalid_argument.
    for (const kind of [
      "click",
      "dblclick",
      "hover",
      "focus",
      "fill",
      "type",
      "select",
      "check",
      "uncheck",
      "upload"
    ]) {
      const missing = await router.act(target, {
        kind,
        ...(kind === "fill" || kind === "type" ? { text: "abc" } : {}),
        ...(kind === "upload" ? { paths: [join(os.tmpdir(), "poc.png")] } : {})
      });
      expect(missing.ok, `expected ${kind} without ref or selector to fail`).toBe(false);
      if (!missing.ok) {
        expect(missing.error.code).toBe("invalid_argument");
        expect(missing.error.message).toContain("--selector");
      }
    }
  });

  it("runs batch steps with selector while enforcing eval/upload fail-closed security", async () => {
    const allowedDir = mkdtempSync(join(os.tmpdir(), "any-use-core-sec-"));
    const outsideDir = mkdtempSync(join(os.tmpdir(), "any-use-core-out-"));
    cleanups.push(() => rmSync(allowedDir, { recursive: true, force: true }));
    cleanups.push(() => rmSync(outsideDir, { recursive: true, force: true }));
    const okFile = join(allowedDir, "evidence.png");
    const badFile = join(outsideDir, "secret.txt");
    writeFileSync(okFile, "png");
    writeFileSync(badFile, "secret");

    // Default-safe policy: eval denied, only allowedDir permitted for local upload.
    const router = createMockRouter({
      security: { allowEval: false, uploadDirs: [allowedDir] }
    });
    const target = "browser:chrome:1";

    // Selector actions (click, fill, upload inside allowedDir) work even with allowEval: false.
    const batch = await router.batch(target, {
      steps: [
        { op: "act", request: { kind: "click", selector: ".vue-dropdown" } },
        { op: "act", request: { kind: "fill", selector: '[contenteditable="true"]', text: "PoC body" } },
        { op: "act", request: { kind: "upload", selector: 'input[type="file"]', paths: [okFile] } }
      ]
    });
    expect(batch.ok).toBe(true);
    if (batch.ok) {
      expect(batch.data?.completed).toBe(3);
      expect(batch.data?.stoppedEarly).toBe(false);
    }

    // eval remains strictly denied.
    const deniedEval = await router.act(target, { kind: "eval", expression: "document.title" });
    expect(deniedEval.ok).toBe(false);
    if (!deniedEval.ok) expect(deniedEval.error.code).toBe("permission_denied");

    // Upload outside allowedDir remains strictly denied even with --selector.
    const deniedUpload = await router.act(target, {
      kind: "upload",
      selector: 'input[type="file"]',
      paths: [badFile]
    });
    expect(deniedUpload.ok).toBe(false);
    if (!deniedUpload.ok) expect(deniedUpload.error.code).toBe("permission_denied");

    const deniedBatchUpload = await router.batch(target, {
      steps: [{ op: "act", request: { kind: "upload", selector: 'input[type="file"]', paths: [badFile] } }]
    });
    expect(deniedBatchUpload.ok).toBe(false);
    if (!deniedBatchUpload.ok) expect(deniedBatchUpload.error.code).toBe("permission_denied");
  });

  it("assigns @eN refs to editable/focusable leaf generic nodes without bloating layout wrappers or StaticText", () => {
    const vueSpaTree: A11yNode[] = [
      {
        role: "RootWebArea",
        name: "OPPO 安全应急响应中心",
        children: [
          {
            role: "generic",
            key: "outer_wrapper",
            focusable: true,
            children: [
              { role: "StaticText", name: "提交漏洞", key: "heading_txt" },
              {
                role: "generic",
                key: "layout_div",
                children: [{ role: "StaticText", name: "请填写以下信息", key: "desc_txt" }]
              },
              {
                role: "generic",
                key: "vue_select_trigger",
                focusable: true,
                children: [{ role: "StaticText", name: "请选择漏洞类型", key: "select_txt" }]
              },
              {
                role: "generic",
                name: "漏洞详情",
                editable: true,
                focusable: true,
                key: "rich_editor",
                children: [{ role: "StaticText", name: "请输入详细复现步骤", key: "editor_txt" }]
              },
              {
                role: "button",
                name: "提交",
                key: "submit_btn"
              }
            ]
          }
        ]
      }
    ];

    const snap = buildSnapshot(vueSpaTree, { interactive: true });
    const refKeys = new Set(Object.values(snap.refs).map((info) => info.key));

    // Interactive Vue custom select, contenteditable rich editor, and Submit button get refs.
    expect(refKeys.has("vue_select_trigger")).toBe(true);
    expect(refKeys.has("rich_editor")).toBe(true);
    expect(refKeys.has("submit_btn")).toBe(true);

    // Outer focusable wrapper containing interactive descendants, plain layout divs, and StaticText do NOT get refs.
    expect(refKeys.has("outer_wrapper")).toBe(false);
    expect(refKeys.has("layout_div")).toBe(false);
    expect(refKeys.has("heading_txt")).toBe(false);
    expect(refKeys.has("desc_txt")).toBe(false);
    expect(refKeys.has("select_txt")).toBe(false);
    expect(refKeys.has("editor_txt")).toBe(false);

    // Unnamed interactive generic derives label from child StaticText, and editable shows [editable].
    const vueSelect = Object.values(snap.refs).find((info) => info.key === "vue_select_trigger");
    expect(vueSelect?.name).toBe("请选择漏洞类型");
    expect(snap.text).toContain('[editable]');
  });
});
