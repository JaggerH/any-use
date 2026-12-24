import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnyRouter, createMockRouter, type SnapshotView } from "@any-use/core";
import { createBrowserDriver } from "@any-use/driver-browser";
import { RemoteDriverProxy, RemoteRelayClient, startRelayServer } from "@any-use/relay";
import { RemoteAwareDriver, attachRelayTargetsProvider, runCli, type CliIO } from "../src/index.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function context(): { io: CliIO; stdout: () => string; stderr: () => string; run: (argv: string[]) => Promise<number> } {
  const dir = mkdtempSync(join(os.tmpdir(), "omni-cli-primitives-"));
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    cwd: dir,
    env: {
      ...process.env,
      ANY_USE_SESSIONS_FILE: join(dir, "sessions.json"),
      ANY_USE_MOCK_STATE_FILE: join(dir, "mock-state.json"),
      ANY_USE_SNAPSHOT_CACHE_FILE: join(dir, "snapshot-cache.json")
    },
    homeDir: dir
  };
  delete io.env.ANY_USE_RELAYS;
  delete io.env.ANY_USE_CDP_URL;
  delete io.env.ANY_USE_BROWSER_ENGINE;
  delete io.env.OMNI_USE_RELAYS;
  delete io.env.OMNI_USE_CDP_URL;
  delete io.env.OMNI_USE_BROWSER_ENGINE;
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { io, stdout: () => out.join(""), stderr: () => err.join(""), run: (argv) => { out.length = 0; err.length = 0; return runCli(argv, io); } };
}

function parse<T = Record<string, unknown>>(text: string): {
  ok: boolean;
  data?: T;
  snapshot?: SnapshotView;
  error?: { code: string; message: string };
} {
  return JSON.parse(text) as { ok: boolean; data?: T; snapshot?: SnapshotView; error?: { code: string; message: string } };
}

function refByName(snapshot: SnapshotView | undefined, role: string, name: string): string {
  if (!snapshot) throw new Error("missing snapshot");
  const entry = Object.entries(snapshot.refs).find(([, info]) => info.role === role && info.name === name);
  if (!entry) throw new Error(`no ref for ${role} "${name}"`);
  return entry[0];
}

describe("CLI act browser primitives (--expression, --file, --selector)", () => {
  it("runs tab-open, eval, upload and tab-close through the mock router", async () => {
    const ctx = context();
    expect(
      await ctx.run([
        "act",
        "browser:chrome:1",
        "tab-open",
        "--url",
        "https://example.com/new",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const opened = parse<{ data?: { tabId: string; target: string; url: string } }>(ctx.stdout());
    expect(opened.ok).toBe(true);
    expect(opened.data?.data).toMatchObject({
      tabId: "3",
      target: "browser:chrome:3",
      url: "https://example.com/new"
    });

    const evalCtx = ctx;
    expect(
      await evalCtx.run([
        "act",
        "browser:chrome:3",
        "eval",
        "--expression",
        "document.title",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const evaluated = parse<{ data?: { value?: string } }>(evalCtx.stdout());
    expect(evaluated.data?.data?.value).toBe("Mock Page — example.com");

    const uploadCtx = ctx;
    expect(await uploadCtx.run(["snapshot", "browser:chrome:1", "--full-tree", "--mock", "--json"])).toBe(0);
    const snap = parse(uploadCtx.stdout());
    const acceptRef = refByName(snap.snapshot, "button", "Accept cookies");
    expect(
      await uploadCtx.run([
        "act",
        "browser:chrome:1",
        "upload",
        "--ref",
        acceptRef,
        "--file",
        "/tmp/a.pdf",
        "--file",
        "/tmp/b.pdf",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const uploaded = parse<{ data?: { paths?: string[] } }>(uploadCtx.stdout());
    expect(uploaded.data).toMatchObject({ ref: acceptRef });
    expect(uploaded.data?.data).toMatchObject({ paths: ["/tmp/a.pdf", "/tmp/b.pdf"] });

    expect(
      await uploadCtx.run([
        "act",
        "browser:chrome:1",
        "upload",
        "--selector",
        "#file-input",
        "--file",
        "/tmp/only.pdf",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const bySelector = parse<{ data?: { paths?: string[]; selector?: string } }>(uploadCtx.stdout());
    expect(bySelector.data?.data).toMatchObject({ paths: ["/tmp/only.pdf"], selector: "#file-input" });

    expect(
      await uploadCtx.run([
        "act",
        "browser:chrome:1",
        "click",
        "--selector",
        '[contenteditable="true"]',
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const clickedBySelector = parse<{ data?: { selector?: string } }>(uploadCtx.stdout());
    expect(clickedBySelector.ok).toBe(true);
    expect(clickedBySelector.data?.data).toMatchObject({ selector: '[contenteditable="true"]' });

    expect(
      await uploadCtx.run([
        "act",
        "browser:chrome:1",
        "fill",
        "--selector",
        '[contenteditable="true"]',
        "--text",
        "复现步骤\n第二行",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const filledBySelector = parse<{ data?: { selector?: string; text?: string } }>(uploadCtx.stdout());
    expect(filledBySelector.ok).toBe(true);
    expect(filledBySelector.data?.data).toMatchObject({
      selector: '[contenteditable="true"]',
      text: "复现步骤\n第二行"
    });

    expect(
      await uploadCtx.run(["act", "browser:chrome:3", "tab-close", "--mock", "--json"])
    ).toBe(0);
    const closed = parse<{ data?: { closed?: boolean; tabId?: string } }>(uploadCtx.stdout());
    expect(closed.data?.data).toMatchObject({ closed: true, tabId: "3" });
  });

  it("reports invalid arguments for missing expression or files", async () => {
    const ctx = context();
    expect(await ctx.run(["act", "browser:chrome:1", "eval", "--mock", "--json"])).toBe(1);
    const missingExpr = parse(ctx.stdout());
    expect(missingExpr.ok).toBe(false);
    expect(missingExpr.error?.code).toBe("invalid_argument");

    const uploadCtx = ctx;
    expect(
      await uploadCtx.run([
        "act",
        "browser:chrome:1",
        "upload",
        "--selector",
        "#file",
        "--mock",
        "--json"
      ])
    ).toBe(1);
    const missingFiles = parse(uploadCtx.stdout());
    expect(missingFiles.error?.code).toBe("invalid_argument");
  });

  it("supports semantic locators (--text, --match-text, --value, --label, --placeholder, --near) without breaking fill/type --text", async () => {
    const ctx = context();

    // Pointer/toggle actions use --text, --placeholder, --near, --label directly as locators
    expect(await ctx.run(["act", "browser:chrome:1", "click", "--text", "提交", "--mock", "--json"])).toBe(0);
    expect(parse<{ data?: { text?: string } }>(ctx.stdout()).data?.data).toMatchObject({ text: "提交" });

    expect(
      await ctx.run(["act", "browser:chrome:1", "click", "--placeholder", "请选择业务名称", "--mock", "--json"])
    ).toBe(0);
    expect(parse<{ data?: { placeholder?: string } }>(ctx.stdout()).data?.data).toMatchObject({
      placeholder: "请选择业务名称"
    });

    expect(
      await ctx.run(["act", "browser:chrome:1", "check", "--near", "已阅读并同意遵守", "--mock", "--json"])
    ).toBe(0);
    expect(parse<{ data?: { near?: string; checked?: boolean } }>(ctx.stdout()).data?.data).toMatchObject({
      near: "已阅读并同意遵守",
      checked: true
    });

    // fill/type/select keep --text as input value when paired with --label/--placeholder/--near/--match-text
    expect(
      await ctx.run(["act", "browser:chrome:1", "fill", "--label", "漏洞标题", "--text", "越权读取", "--mock", "--json"])
    ).toBe(0);
    expect(parse<{ data?: { label?: string; text?: string } }>(ctx.stdout()).data?.data).toMatchObject({
      label: "漏洞标题",
      text: "越权读取"
    });

    expect(
      await ctx.run(["act", "browser:chrome:1", "fill", "--match-text", "请输入内容", "--text", "复现步骤", "--mock", "--json"])
    ).toBe(0);
    expect(parse<{ data?: { matchText?: string; text?: string } }>(ctx.stdout()).data?.data).toMatchObject({
      matchText: "请输入内容",
      text: "复现步骤"
    });

    // Passing BOTH --text and --value on fill/type/select disambiguates --text as locator and --value as input
    expect(
      await ctx.run(["act", "browser:chrome:1", "fill", "--text", "请输入内容", "--value", "Hello Value", "--mock", "--json"])
    ).toBe(0);
    expect(parse<{ data?: { matchText?: string; text?: string } }>(ctx.stdout()).data?.data).toMatchObject({
      matchText: "请输入内容",
      text: "Hello Value"
    });

    expect(
      await ctx.run(["act", "browser:chrome:1", "select", "--label", "危害等级", "--text", "高危", "--mock", "--json"])
    ).toBe(0);
    expect(parse<{ data?: { label?: string; value?: string } }>(ctx.stdout()).data?.data).toMatchObject({
      label: "危害等级",
      value: "高危"
    });

    expect(
      await ctx.run(["act", "browser:chrome:1", "upload", "--label", "附件", "--file", "/tmp/poc.png", "--mock", "--json"])
    ).toBe(0);
    expect(parse<{ data?: { label?: string; paths?: string[] } }>(ctx.stdout()).data?.data).toMatchObject({
      label: "附件",
      paths: ["/tmp/poc.png"]
    });

    // fill with ONLY --text (no locator) still fails with invalid_argument!
    expect(await ctx.run(["act", "browser:chrome:1", "fill", "--text", "orphan-value", "--mock", "--json"])).toBe(1);
    expect(parse(ctx.stdout()).error?.code).toBe("invalid_argument");
  });

  it("never invokes local BrowserDriver.detect() / capabilities() on remote:* snapshot, act, or batch", async () => {
    const running = await startRelayServer(createMockRouter({ asyncDelayMs: 1 }), {
      token: "phase-a-remote-token",
      host: "127.0.0.1",
      port: 0,
      env: {}
    });
    cleanups.push(() => {
      void running.close();
    });

    let detectCalls = 0;
    const localBrowser = createBrowserDriver({
      detect: async () => {
        detectCalls += 1;
        return { agentBrowser: false, chromeDevtoolsMcp: false };
      }
    });
    const client = new RemoteRelayClient({
      hosts: { cortana: { baseUrl: running.url, token: "phase-a-remote-token" } }
    });
    const proxy = new RemoteDriverProxy(client);
    const router = new AnyRouter();
    attachRelayTargetsProvider(router, { env: {} }, { cortana: { url: running.url, token: "phase-a-remote-token" } }, proxy);
    router.registerDriver(new RemoteAwareDriver(localBrowser, proxy));
    cleanups.push(() => {
      void router.close();
    });

    const remote = "remote:cortana/browser:chrome:1";
    const snap = await router.snapshot(remote, { fullTree: true });
    expect(snap.ok).toBe(true);
    const act = await router.act(remote, { kind: "click", text: "Accept cookies" });
    expect(act.ok).toBe(true);
    const batch = await router.batch(remote, {
      steps: [{ op: "act", request: { kind: "click", label: "Submit order" } }]
    });
    expect(batch.ok).toBe(true);
    expect(detectCalls).toBe(0);
  });
});
