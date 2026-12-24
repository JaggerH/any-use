import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnyRouter,
  buildSnapshot,
  createMockRouter,
  isRemoteTarget,
  parseTarget,
  type A11yNode,
  type AnyDriver,
  type DriverCapabilities,
  type ParsedTarget,
  type SnapshotBuildResult
} from "@any-use/core";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe("Phase A2: Remote target bypasses local driver.capabilities() / detect()", () => {
  it("recognizes remote targets from raw strings and ParsedTarget", () => {
    expect(isRemoteTarget("remote:cortana/browser:chrome:1")).toBe(true);
    expect(isRemoteTarget("  remote:cortana/desktop:app/Notes ")).toBe(true);
    expect(isRemoteTarget("browser:chrome:1")).toBe(false);
    expect(isRemoteTarget(parseTarget("remote:cortana/browser:chrome:1"))).toBe(true);
    expect(isRemoteTarget(parseTarget("browser:chrome:1"))).toBe(false);
  });

  it("never calls driver.capabilities() on remote:* for snapshot, act, wait, screenshot, or batch", async () => {
    let capabilitiesCalls = 0;
    let actCalls = 0;
    let snapshotCalls = 0;
    let waitCalls = 0;
    let screenshotCalls = 0;

    const fakeSnapshot: SnapshotBuildResult = {
      text: '- button "OK" [ref=@e1]',
      treeDiff: false,
      refs: { "@e1": { role: "button", name: "OK", key: "1_1" } },
      nodeCount: 1,
      truncated: false,
      state: { version: 1, entries: [] },
      hiddenCount: 0
    };

    const driver: AnyDriver = {
      surface: "browser",
      name: "spy-browser",
      async capabilities(): Promise<DriverCapabilities> {
        capabilitiesCalls += 1;
        return {
          snapshot: false,
          act: false,
          wait: false,
          screenshot: false,
          targets: false
        };
      },
      targets: () => [],
      async snapshot(_target: ParsedTarget): Promise<SnapshotBuildResult> {
        snapshotCalls += 1;
        return fakeSnapshot;
      },
      async act(_target: ParsedTarget, req) {
        actCalls += 1;
        return { kind: req.kind, sideEffectDelivered: "yes", message: "ok" };
      },
      async wait(_target: ParsedTarget) {
        waitCalls += 1;
        return { satisfied: true, elapsedMs: 1, conditions: ['text="done"'] };
      },
      async screenshot(_target: ParsedTarget) {
        screenshotCalls += 1;
        return { data: "", mimeType: "image/png", format: "png", width: 1, height: 1 };
      }
    };

    const router = new AnyRouter();
    router.registerDriver(driver);

    const remote = "remote:cortana/browser:chrome:1";
    const snapRes = await router.snapshot(remote, { noCache: true });
    expect(snapRes.ok).toBe(true);
    const actRes = await router.act(remote, { kind: "click", text: "提交" });
    expect(actRes.ok).toBe(true);
    const waitRes = await router.wait(remote, { text: "done" });
    expect(waitRes.ok).toBe(true);
    const shotRes = await router.screenshot(remote, {});
    expect(shotRes.ok).toBe(true);
    // Batch without remoteTargetsProvider.batch still runs per-step via router.act/snapshot/wait -> STILL zero capabilities() calls!
    const batchRes = await router.batch(remote, {
      steps: [
        { op: "snapshot", request: { noCache: true } },
        { op: "act", request: { kind: "click", label: "业务名称" } },
        { op: "wait", request: { text: "done" } }
      ]
    });
    expect(batchRes.ok).toBe(true);
    if (batchRes.ok) expect(batchRes.data?.completed).toBe(3);

    expect(capabilitiesCalls).toBe(0);
    // 1 standalone snapshot + 1 batch snapshot step + 1 automatic postSnapshot:"final" after the wait step.
    expect(snapshotCalls).toBe(3);
    expect(actCalls).toBe(2);
    expect(waitCalls).toBe(2);
    expect(screenshotCalls).toBe(1);

    // Local targets MUST still invoke driver.capabilities() and fail closed when unsupported!
    const localSnap = await router.snapshot("browser:chrome:1");
    expect(localSnap.ok).toBe(false);
    if (!localSnap.ok) expect(localSnap.error.code).toBe("unsupported_capability");
    const localAct = await router.act("browser:chrome:1", { kind: "click", ref: "@e1" });
    expect(localAct.ok).toBe(false);
    if (!localAct.ok) expect(localAct.error.code).toBe("unsupported_capability");
    expect(capabilitiesCalls).toBe(2);
  });
});

describe("Phase A3 & A4: Core tree interactive roles and semantic locator validation", () => {
  it("treats synthetic clickable and file-input roles as interactive in buildSnapshot", () => {
    const tree: A11yNode[] = [
      {
        role: "RootWebArea",
        name: "Form",
        children: [
          { role: "clickable", name: "请选择业务名称", key: "dom:dom-1" },
          { role: "file-input", name: "附件 (hidden)", key: "dom:dom-2" }
        ]
      }
    ];
    const snap = buildSnapshot(tree, { interactive: true });
    expect(Object.keys(snap.refs)).toEqual(["@e1", "@e2"]);
    expect(snap.refs["@e1"]).toMatchObject({ role: "clickable", name: "请选择业务名称", key: "dom:dom-1" });
    expect(snap.refs["@e2"]).toMatchObject({ role: "file-input", name: "附件 (hidden)", key: "dom:dom-2" });
  });

  it("accepts semantic locators on act & batch while enforcing value-kind disambiguation and strict security", async () => {
    const allowedDir = mkdtempSync(join(os.tmpdir(), "any-use-phase-a-sec-"));
    const outsideDir = mkdtempSync(join(os.tmpdir(), "any-use-phase-a-out-"));
    cleanups.push(() => rmSync(allowedDir, { recursive: true, force: true }));
    cleanups.push(() => rmSync(outsideDir, { recursive: true, force: true }));
    const okFile = join(allowedDir, "poc.png");
    const badFile = join(outsideDir, "secret.txt");
    writeFileSync(okFile, "png");
    writeFileSync(badFile, "secret");

    const router = createMockRouter({ security: { allowEval: false, uploadDirs: [allowedDir] } });
    const target = "browser:chrome:1";

    for (const req of [
      { kind: "click", text: "提交" },
      { kind: "click", matchText: "确定", near: "弹窗" },
      { kind: "click", placeholder: "请选择业务名称" },
      { kind: "click", near: "已阅读并同意遵守" },
      { kind: "check", near: "已阅读并同意遵守" },
      { kind: "fill", label: "漏洞标题", text: "越权读取" },
      { kind: "fill", placeholder: "请输入漏洞标题", text: "越权读取" },
      { kind: "fill", matchText: "请输入内容", text: "复现步骤" },
      { kind: "type", near: "补充说明", text: "追加" },
      { kind: "select", label: "危害等级", text: "高危" },
      { kind: "upload", label: "附件", paths: [okFile] }
    ]) {
      const res = await router.act(target, req);
      expect(res.ok, `expected ${JSON.stringify(req)} to succeed`).toBe(true);
    }

    // Value-carrying actions with ONLY `text` (no ref/selector/label/placeholder/near/matchText) must still fail!
    for (const kind of ["fill", "type", "select"]) {
      const res = await router.act(target, { kind, text: "only-value" });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("invalid_argument");
    }

    // Batch with semantic locators succeeds under allowEval: false
    const batch = await router.batch(target, {
      steps: [
        { op: "act", request: { kind: "click", placeholder: "请选择业务名称" } },
        { op: "act", request: { kind: "click", text: "OPPO商城" } },
        { op: "act", request: { kind: "fill", label: "漏洞标题", text: "SQLi" } },
        { op: "act", request: { kind: "check", near: "已阅读并同意遵守" } },
        { op: "act", request: { kind: "upload", label: "附件", paths: [okFile] } }
      ]
    });
    expect(batch.ok).toBe(true);
    if (batch.ok) expect(batch.data?.completed).toBe(5);

    // Security gates remain fail-closed even with semantic locators!
    const deniedEval = await router.act(target, { kind: "eval", expression: "1+1" });
    expect(deniedEval.ok).toBe(false);
    if (!deniedEval.ok) expect(deniedEval.error.code).toBe("permission_denied");

    const deniedUpload = await router.act(target, { kind: "upload", label: "附件", paths: [badFile] });
    expect(deniedUpload.ok).toBe(false);
    if (!deniedUpload.ok) expect(deniedUpload.error.code).toBe("permission_denied");
  });
});
