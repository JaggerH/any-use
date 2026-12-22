import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMockRouter, type OmniEnvelope, type OmniSuccessEnvelope, type SnapshotView } from "@omni-use/core";
import {
  RemoteDriverProxy,
  RemoteRelayClient,
  startRelayServer,
  type RunningRelayServer
} from "@omni-use/relay";

const TOKEN = "relay-primitives-token";
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

function unwrap<T>(envelope: OmniEnvelope<T>): OmniSuccessEnvelope<T> {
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
  });
});
