import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { OMNI_ERROR_CODES, OmniError, createMockRouter } from "@omni-use/core";
import {
  RemoteDriverProxy,
  RemoteRelayClient,
  createRelayServer,
  envelopeToOmniError,
  startRelayServer,
  type RunningRelayServer
} from "../src/index.js";

const TOKEN = "tok-secure";
const EMPTY_ENV: NodeJS.ProcessEnv = { OMNI_USE_RELAY_TOKEN: "" };
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length > 0) await (closers.pop() as () => Promise<void>)(); });

describe("relay security invariants", () => {
  it("enforces auth across randomized headers and rejects raw non-loopback listen bypass", async () => {
    const running = await startRelayServer(createMockRouter({ asyncDelayMs: 0 }), { token: TOKEN, host: "127.0.0.1", port: 0, env: EMPTY_ENV });
    closers.push(() => running.close());
    const headers = [undefined,, "", "Bearer", `Bearer ${TOKEN}x`, `Basic ${TOKEN}`, `Bearer ${TOKEN}`, `bearer ${TOKEN}`, `Bearer  ${TOKEN}`, `Bearer ${TOKEN} extra`];
    for (const header of headers) {
      const h: Record<string, string> = { "content-type": "application/json" };
      if (header !== undefined) h.authorization = header;
      const res = await fetch(`${running.url}/v1/targets`, { method: "POST", headers: h, body: "{}" });
      const expected = header !== undefined && /^Bearer[ \t]+/i.test(header) && header.replace(/^Bearer[ \t]+/i, "").trim() === TOKEN;
      expect(res.status).toBe(expected ? 200 : 401);
    }
    const server = createRelayServer(createMockRouter(), { host: "127.0.0.1", port: 0, allowInsecureLocalhost: true, env: EMPTY_ENV });
    expect(() => server.listen(0, "0.0.0.0")).toThrowError(OmniError);
    expect(server.listening).toBe(false);
  });

  it("normalizes untrusted remote error codes and sideEffectDelivered", async () => {
    const fake = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: "evil_code", message: "remote", retryable: false, sideEffectDelivered: "sometimes" } }));
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", () => resolve()));
    try {
      const address = fake.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const client = new RemoteRelayClient({ baseUrl: `http://127.0.0.1:${port}` });
      const envelope = await client.snapshot("host", "browser:chrome:1");
      expect(envelope.ok).toBe(false);
      if (!envelope.ok) {
        expect(envelope.error.code).toBe("internal_error");
        expect(["no", "maybe", "yes"]).toContain(envelope.error.sideEffectDelivered);
      }
      const rebuilt = envelopeToOmniError({ ok: false, error: { code: "evil_code" as never, message: "x", retryable: false, sideEffectDelivered: "sometimes" as never } });
      expect(rebuilt?.code).toBe("internal_error");
      expect(["no", "maybe", "yes"]).toContain(rebuilt?.sideEffectDelivered);
      const proxy = new RemoteDriverProxy(client, { host: "host" });
      const proxied = await proxy.snapshot("remote:host/browser:chrome:1");
      expect(proxied.ok).toBe(false);
      if (!proxied.ok) expect(proxied.error.code).toBe("internal_error");
    } finally {
      await new Promise<void>((resolve) => fake.close(() => resolve()));
    }
  });

  it("keeps call options (token/timeoutMs) out of the forwarded JSON body and preserves all 16 error codes", async () => {
    let captured: RequestInit | undefined;
    const client = new RemoteRelayClient({
      baseUrl: "http://relay.invalid",
      fetch: async (_input, init) => {
        captured = init;
        return new Response(JSON.stringify({ ok: true, data: { kind: "click", sideEffectDelivered: "yes" } }), { status: 200, headers: { "content-type": "application/json" } });
      }
    });
    await client.act("host", "browser:chrome:1", { kind: "click", token: "secret-token", timeoutMs: 123 });
    const body = JSON.parse(String(captured?.body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty("token");
    expect(body).not.toHaveProperty("timeoutMs");

    let nextError: Record<string, unknown> | undefined;
    const fakeRouter = {
      registeredSurfaces: () => ["browser" as const],
      targets: async () => ({ ok: true as const, data: { targets: [] } }),
      snapshot: async () => nextError ? { ok: false as const, target: "browser:chrome:1", error: nextError } : { ok: true as const, snapshot: { text: "x", treeDiff: false, refs: {}, nodeCount: 1, truncated: false } },
      act: async () => ({ ok: true as const, data: { kind: "click", sideEffectDelivered: "yes" as const } }),
      wait: async () => ({ ok: true as const, data: { satisfied: true as const, elapsedMs: 0, conditions: [] } }),
      screenshot: async () => ({ ok: true as const, data: { data: "", mimeType: "image/png", format: "png" as const, width: 0, height: 0 } }),
      session: async () => ({ ok: true as const, data: { active: false, lease: null } })
    };
    const relay = await startRelayServer(fakeRouter as never, { token: TOKEN, host: "127.0.0.1", port: 0, env: EMPTY_ENV });
    closers.push(() => relay.close());
    const proxy = new RemoteDriverProxy(new RemoteRelayClient({ baseUrl: relay.url, token: TOKEN }), { host: "local" });
    for (const code of OMNI_ERROR_CODES) {
      nextError = { code, message: `m-${code}`, retryable: true, sideEffectDelivered: "maybe", hint: "h" };
      const env = await proxy.snapshot("remote:local/browser:chrome:1");
      expect(env.ok).toBe(false);
      if (!env.ok) expect(env.error).toEqual({ code, message: `m-${code}`, retryable: true, sideEffectDelivered: "maybe", hint: "h" });
    }
  });
});
