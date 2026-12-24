import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMockRouter, type AnyEnvelope, type AnySuccessEnvelope, type SnapshotView } from "@any-use/core";
import {
  RELAY_SCREENSHOT_TIMEOUT_MS,
  RemoteDriverProxy,
  RemoteRelayClient,
  startRelayServer,
  type RunningRelayServer
} from "@any-use/relay";

const TOKEN = "relay-primitives-token";
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

function unwrap<T>(envelope: AnyEnvelope<T>): AnySuccessEnvelope<T> {
  if (!envelope.ok) throw new Error(`expected ok envelope, got ${envelope.error.code}: ${envelope.error.message}`);
  return envelope;
}

function refByName(snapshot: SnapshotView | undefined, role: string, name: string): string {
  if (!snapshot) throw new Error("missing snapshot");
  const entry = Object.entries(snapshot.refs).find(([, info]) => info.role === role && info.name === name);
  if (!entry) throw new Error(`no ref for ${role} "${name}"`);
  return entry[0];
}

describe("relay forwarding of browser primitives", () => {
  it("forwards expression/paths/selector over /v1/act and preserves result.data", async () => {
    const running: RunningRelayServer = await startRelayServer(createMockRouter({ asyncDelayMs: 1 }), {
      token: TOKEN,
      host: "127.0.0.1",
      port: 0,
      env: {},
      security: { allowEval: true, uploadDirs: [tmpdir()] }
    });
    closers.push(() => running.close());
    const client = new RemoteRelayClient({ baseUrl: running.url, token: TOKEN });
    const proxy = new RemoteDriverProxy(client, { host: "cortana" });
    const remoteTarget = "remote:cortana/browser:chrome:1";

    const opened = unwrap(
      await proxy.act(remoteTarget, { kind: "tab-open", url: "https://example.com/relay" })
    );
    expect(opened.target).toBe("browser:chrome:1");
    expect(opened.data?.data).toMatchObject({
      upstream: "mock",
      tool: "tab-open",
      tabId: "3",
      target: "remote:cortana/browser:chrome:3",
      url: "https://example.com/relay"
    });

    const evaluated = unwrap(
      await proxy.act(remoteTarget, { kind: "eval", expression: "document.title" })
    );
    expect(evaluated.data?.data).toMatchObject({
      tool: "eval",
      value: "Mock Shop — Checkout"
    });

    const snap = unwrap(await proxy.snapshot(remoteTarget, { fullTree: true }));
    const acceptRef = refByName(snap.snapshot, "button", "Accept cookies");

    const uploaded = unwrap(
      await proxy.act(remoteTarget, {
        kind: "upload",
        ref: acceptRef,
        paths: [join(tmpdir(), "a.pdf"), join(tmpdir(), "b.pdf")]
      })
    );
    expect(uploaded.data?.data).toMatchObject({
      tool: "upload",
      paths: [join(tmpdir(), "a.pdf"), join(tmpdir(), "b.pdf")]
    });

    const uploadedBySelector = unwrap(
      await proxy.act(remoteTarget, {
        kind: "upload",
        selector: "#file-input",
        paths: [join(tmpdir(), "c.pdf")]
      })
    );
    expect(uploadedBySelector.data?.data).toMatchObject({
      selector: "#file-input",
      paths: [join(tmpdir(), "c.pdf")]
    });

    const closed = unwrap(
      await proxy.act("remote:cortana/browser:chrome:3", { kind: "tab-close" })
    );
    expect(closed.data?.data).toMatchObject({
      tool: "tab-close",
      closed: true,
      tabId: "3",
      target: "remote:cortana/browser:chrome:3"
    });

    // Direct client call also forwards the raw fields.
    const direct = unwrap(
      await client.act("cortana", "browser:chrome:1", {
        kind: "upload",
        selector: "#direct",
        paths: [join(tmpdir(), "direct.pdf")]
      })
    );
    expect(direct.data?.data).toMatchObject({ selector: "#direct", paths: [join(tmpdir(), "direct.pdf")] });

    // Non-upload CSS selector actions (click, fill, select, check) forward cleanly over /v1/act & /v1/batch.
    const selectorClick = unwrap(
      await proxy.act(remoteTarget, { kind: "click", selector: ".el-select" })
    );
    expect(selectorClick.data?.data).toMatchObject({ selector: ".el-select" });

    const selectorFill = unwrap(
      await proxy.act(remoteTarget, { kind: "fill", selector: '[contenteditable="true"]', text: "多行内容\n第二行" })
    );
    expect(selectorFill.data?.data).toMatchObject({ selector: '[contenteditable="true"]', text: "多行内容\n第二行" });

    const selectorBatch = unwrap(
      await proxy.batch(remoteTarget, {
        steps: [
          { op: "act", request: { kind: "click", selector: ".vue-dropdown" } },
          { op: "act", request: { kind: "fill", selector: '[contenteditable="true"]', text: "batch body" } },
          { op: "act", request: { kind: "click", placeholder: "请选择业务名称" } },
          { op: "act", request: { kind: "fill", label: "漏洞标题", text: "Relay Semantic Title" } },
          { op: "act", request: { kind: "check", near: "已阅读并同意遵守" } }
        ]
      })
    );
    expect(selectorBatch.data?.completed).toBe(5);

    const semanticAct = unwrap(
      await proxy.act(remoteTarget, { kind: "click", text: "确定", near: "删除确认" })
    );
    expect(semanticAct.data?.data).toMatchObject({ text: "确定", near: "删除确认" });

    const semanticMatchText = unwrap(
      await proxy.act(remoteTarget, { kind: "fill", matchText: "请输入详情", text: "内容" })
    );
    expect(semanticMatchText.data?.data).toMatchObject({ matchText: "请输入详情", text: "内容" });
  });

  it("gives /v1/screenshot a generous 40s default timeout and classifies HTTP timeouts as wait_timeout instead of target_offline", async () => {
    expect(RELAY_SCREENSHOT_TIMEOUT_MS).toBe(40_000);

    // Simulate an online Relay server whose /v1/screenshot handler hangs past the client timeout.
    const hangingServer = http.createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, host: "cortana", surfaces: ["browser"], version: "0.1.0" }));
        return;
      }
      // Intentionally leave /v1/screenshot open without replying.
    });
    await new Promise<void>((resolve) => hangingServer.listen(0, "127.0.0.1", resolve));
    const addr = hangingServer.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          hangingServer.close(() => resolve());
          hangingServer.closeAllConnections();
        })
    );

    const client = new RemoteRelayClient({ baseUrl, timeoutMs: 80 });
    closers.push(async () => client.close());

    // Host IS healthy.
    const health = await client.health("cortana");
    expect(health.ok).toBe(true);

    // Timed-out /v1/screenshot over keep-alive pool reports wait_timeout (NOT target_offline).
    await expect(client.screenshot("cortana", "browser:chrome:1")).rejects.toMatchObject({
      code: "wait_timeout",
      retryable: true,
      sideEffectDelivered: "no"
    });

    // Timed-out /v1/screenshot over custom fetch also reports wait_timeout (NOT target_offline).
    const fetchClient = new RemoteRelayClient({
      baseUrl,
      timeoutMs: 80,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("This operation was aborted");
            err.name = "AbortError";
            reject(err);
          });
        })
    });
    await expect(fetchClient.screenshot("cortana", "browser:chrome:1")).rejects.toMatchObject({
      code: "wait_timeout",
      retryable: true,
      sideEffectDelivered: "no"
    });
  });
});
