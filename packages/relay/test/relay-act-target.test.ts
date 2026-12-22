import { afterEach, describe, expect, it } from "vitest";
import { createMockRouter } from "@omni-use/core";
import {
  RemoteDriverProxy,
  RemoteRelayClient,
  startRelayServer,
  type RunningRelayServer
} from "../src/index.js";

const TOKEN = "relay-act-target-test-token";
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

async function startLocal(): Promise<RunningRelayServer> {
  const running = await startRelayServer(createMockRouter({ asyncDelayMs: 0 }), {
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    env: {}
  });
  closers.push(() => running.close());
  return running;
}

function actTarget(envelope: { ok: boolean; data?: unknown }): string | undefined {
  if (!envelope.ok || typeof envelope.data !== "object" || envelope.data === null) return undefined;
  const data = (envelope.data as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) return undefined;
  const target = (data as { target?: unknown }).target;
  return typeof target === "string" ? target : undefined;
}

describe("RelayClient.act() remote target prefixing", () => {
  it("prefixes remote:<host>/ on tab-open data.target through proxy and direct client", async () => {
    const running = await startLocal();
    const client = new RemoteRelayClient({ baseUrl: running.url, token: TOKEN });
    const proxy = new RemoteDriverProxy(client, { host: "cortana" });

    const proxied = await proxy.act("remote:cortana/browser:chrome:1", {
      kind: "tab-open",
      url: "https://example.com/proxied"
    });
    expect(proxied.ok).toBe(true);
    if (!proxied.ok) return;
    expect(actTarget(proxied)).toBe("remote:cortana/browser:chrome:3");
    expect(proxied.data?.data).toMatchObject({
      upstream: "mock",
      tool: "tab-open",
      tabId: "3",
      target: "remote:cortana/browser:chrome:3"
    });

    const direct = await client.act("cortana", "browser:chrome:1", {
      kind: "tab-open",
      url: "https://example.com/direct"
    });
    expect(direct.ok).toBe(true);
    expect(actTarget(direct)).toBe("remote:cortana/browser:chrome:4");
    expect(actTarget(direct)?.startsWith("remote:remote:")).toBe(false);
  });

  it("keeps /v1/act server responses local for direct HTTP callers", async () => {
    const running = await startLocal();
    const response = await fetch(`${running.url}/v1/act`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({
        target: "browser:chrome:1",
        kind: "tab-open",
        url: "https://example.com/local-http"
      })
    });
    const envelope = (await response.json()) as {
      ok: boolean;
      data?: { data?: { tabId?: string; target?: string } };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.data?.data).toMatchObject({
      tabId: "3",
      target: "browser:chrome:3"
    });
  });

  it("does not double-prefix a target that is already remote", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          target: "browser:chrome:t13",
          data: {
            kind: "tab-open",
            sideEffectDelivered: "yes",
            data: {
              upstream: "agent-browser",
              tool: "tab",
              tabId: "t14",
              target: "remote:cortana/browser:chrome:t14",
              url: "https://example.com"
            }
          }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;
    const client = new RemoteRelayClient({ baseUrl: "http://relay.invalid", token: TOKEN, fetch: fetchImpl });
    const result = await client.act("cortana", "browser:chrome:t13", { kind: "tab-open" });
    expect(result.ok).toBe(true);
    expect(actTarget(result)).toBe("remote:cortana/browser:chrome:t14");
  });

  it("prefixes a direct target string on the act result when present", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: { kind: "tab-open", sideEffectDelivered: "yes", target: "browser:chrome:t14" }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;
    const client = new RemoteRelayClient({ baseUrl: "http://relay.invalid", token: TOKEN, fetch: fetchImpl });
    const result = await client.act("cortana", "browser:chrome:t13", { kind: "tab-open" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.data as { target?: string } | undefined)?.target).toBe("remote:cortana/browser:chrome:t14");
  });
});
