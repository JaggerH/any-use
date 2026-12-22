import { afterEach, describe, expect, it } from "vitest";
import { createMockRouter, type OmniEnvelope } from "@omni-use/core";
import {
  RemoteRelayClient,
  startRelayServer,
  type RunningRelayServer
} from "../src/index.js";

const TOKEN = "keep-alive-test-token";
const EMPTY_ENV: NodeJS.ProcessEnv = { OMNI_USE_RELAY_TOKEN: "" };
const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

async function start(): Promise<{ running: RunningRelayServer; router: ReturnType<typeof createMockRouter> }> {
  const router = createMockRouter({ asyncDelayMs: 0 });
  const running = await startRelayServer(router, {
    token: TOKEN,
    host: "127.0.0.1",
    port: 0,
    env: EMPTY_ENV
  });
  closers.push(async () => {
    await running.close();
    await router.close();
  });
  return { running, router };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("relay HTTP keep-alive connection reuse", () => {
  it("reuses a single TCP socket across 10 sequential requests and frees it on close()", async () => {
    const { running } = await start();
    let connections = 0;
    let closedConnections = 0;
    let requests = 0;
    running.server.on("connection", (socket) => {
      connections += 1;
      socket.on("close", () => {
        closedConnections += 1;
      });
    });
    running.server.on("request", () => {
      requests += 1;
    });

    const client = new RemoteRelayClient({ baseUrl: running.url, token: TOKEN });
    try {
      for (let i = 0; i < 10; i += 1) {
        const envelope = await client.snapshot("local", "desktop:app/Notes", { fullTree: true });
        expect(envelope.ok).toBe(true);
      }
      expect(requests).toBe(10);
      expect(connections).toBe(1);
      expect(client.poolStats().activeRequests).toBe(0);
    } finally {
      client.close();
    }
    expect(client.poolStats().freeSockets).toBe(0);
    for (let i = 0; i < 50 && closedConnections === 0; i += 1) {
      await sleep(10);
    }
    expect(closedConnections).toBeGreaterThanOrEqual(1);
    // close is idempotent and reusable.
    client.close();
  });

  it("revalidates read probes with ETag/304 and supports short-window dedupe", async () => {
    const { running } = await start();
    const statuses: number[] = [];
    let requests = 0;
    running.server.on("request", (req, res) => {
      requests += 1;
      res.on("finish", () => statuses.push(res.statusCode));
    });
    const client = new RemoteRelayClient({ baseUrl: running.url, token: TOKEN });
    closers.push(() => client.close());
    const first = await client.health("local");
    const second = await client.health("local");
    expect(second).toEqual(first);
    expect(requests).toBe(2);
    expect(statuses).toEqual([200, 304]);
    expect(client.poolStats().freeSockets).toBeLessThanOrEqual(1);

    const deduped = new RemoteRelayClient({
      baseUrl: running.url,
      token: TOKEN,
      readCacheTtlMs: 60_000
    });
    closers.push(() => deduped.close());
    const before = requests;
    const targetsA = await deduped.targets("local", { surface: "desktop" });
    const targetsB = await deduped.targets("local", { surface: "desktop" });
    expect(targetsB).toEqual(targetsA);
    expect(requests).toBe(before + 1);
  });

  it("closes cleanly even when the relay is unreachable", async () => {
    const client = new RemoteRelayClient({ baseUrl: "http://127.0.0.1:1", token: TOKEN, timeoutMs: 500 });
    await expect(client.health("ghost")).rejects.toMatchObject({ code: "target_offline" });
    expect(() => client.close()).not.toThrow();
  });
});

describe("relay persistent WebSocket duplex channel /v1/ws", () => {
  it("reuses one upgraded socket for requests and routes via transport:websocket", async () => {
    const { running } = await start();
    let connections = 0;
    running.server.on("connection", () => {
      connections += 1;
    });
    const client = new RemoteRelayClient({ baseUrl: running.url, token: TOKEN });
    closers.push(() => client.close());

    const channel = await client.openWebSocket("local");
    expect(channel.isOpen).toBe(false);
    const health = await channel.request("/health", {});
    expect(health.status).toBe(200);
    expect(health.payload).toMatchObject({ ok: true });
    const targets = await channel.request("/v1/targets", { surface: "desktop" });
    expect((targets.payload as OmniEnvelope<unknown>).ok).toBe(true);
    const snap = await channel.request("/v1/snapshot", {
      target: "desktop:app/Notes",
      fullTree: true
    });
    expect((snap.payload as OmniEnvelope<unknown>).ok).toBe(true);
    expect(channel.isOpen).toBe(true);
    expect(running.server.relayWebSocket?.connectionCount()).toBe(1);

    const wsClient = new RemoteRelayClient({
      baseUrl: running.url,
      token: TOKEN,
      transport: "websocket"
    });
    closers.push(() => wsClient.close());
    const viaTransport = await wsClient.act("local", "desktop:app/Notes", {
      kind: "click",
      ref: "@e1"
    });
    expect(viaTransport.ok).toBe(true);

    wsClient.close();
    client.close();
    for (let i = 0; i < 50 && (running.server.relayWebSocket?.connectionCount() ?? 0) > 0; i += 1) {
      await sleep(10);
    }
    expect(running.server.relayWebSocket?.connectionCount()).toBe(0);
    expect(connections).toBeGreaterThanOrEqual(1);
  });

  it("auto-reconnects the persistent WebSocket channel after the relay restarts", async () => {
    const first = await start();
    const port = first.running.port;
    const client = new RemoteRelayClient({ baseUrl: first.running.url, token: TOKEN });
    closers.push(() => client.close());
    const channel = await client.openWebSocket("local");
    const hello = await channel.request("/health", {});
    expect(hello.status).toBe(200);
    expect(channel.isOpen).toBe(true);

    await first.running.close();
    await first.router.close();
    for (let i = 0; i < 50 && channel.isOpen; i += 1) await sleep(10);
    expect(channel.isOpen).toBe(false);

    const router2 = createMockRouter({ asyncDelayMs: 0 });
    const running2 = await startRelayServer(router2, {
      token: TOKEN,
      host: "127.0.0.1",
      port,
      env: EMPTY_ENV
    });
    closers.push(async () => {
      await running2.close();
      await router2.close();
    });
    for (let i = 0; i < 100 && !channel.isOpen; i += 1) await sleep(20);
    expect(channel.isOpen).toBe(true);
    const after = await channel.request("/health", {});
    expect(after.status).toBe(200);
    expect((after.payload as OmniEnvelope<unknown>).ok).toBe(true);
    expect(channel.connections).toBeGreaterThanOrEqual(2);
    channel.close();
  });

  it("rejects unauthenticated /v1/ws upgrades", async () => {
    const { running } = await start();
    const client = new RemoteRelayClient({ baseUrl: running.url, token: "wrong" });
    closers.push(() => client.close());
    const channel = await client.openWebSocket("local");
    await expect(channel.request("/health", {})).rejects.toMatchObject({ code: "target_offline" });
    client.close();
  });
});
