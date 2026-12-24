import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMockRouter, type BatchResult, type AnyEnvelope } from "@any-use/core";
import {
  RemoteDriverProxy,
  RemoteRelayClient,
  batchTimeoutMs,
  startRelayServer,
  type RunningRelayServer
} from "../src/index.js";

const TOKEN = "relay-batch-token";
const EMPTY_ENV: NodeJS.ProcessEnv = { ANY_USE_RELAY_TOKEN: "" };
const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

async function start(
  options: Parameters<typeof startRelayServer>[1] = {},
  router = createMockRouter({ asyncDelayMs: 0 })
): Promise<{ running: RunningRelayServer; client: RemoteRelayClient; router: ReturnType<typeof createMockRouter> }> {
  const running = await startRelayServer(router, {
    token: TOKEN,
    host: "127.0.0.1",
    port: 0,
    env: EMPTY_ENV,
    ...options
  });
  closers.push(async () => {
    await running.close();
    await router.close();
  });
  return { running, client: new RemoteRelayClient({ baseUrl: running.url, token: TOKEN }), router };
}

describe("relay POST /v1/batch", () => {
  it("executes deterministic steps in order and reports per-step data and timings", async () => {
    const { client } = await start();
    const envelope = await client.batch("localhost", "desktop:app/Notes", {
      steps: [
        { op: "snapshot", request: { fullTree: true } },
        { op: "act", request: { kind: "click", ref: "@e2" } },
        { op: "wait", request: { text: "Saved", timeoutMs: 100 } },
        { op: "snapshot", request: {} }
      ]
    });
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.target).toBe("desktop:app/Notes");
    const data = envelope.data as BatchResult;
    expect(data).toMatchObject({ completed: 4, total: 4, stoppedEarly: false });
    expect(data.results.map((step) => step.op)).toEqual(["snapshot", "act", "wait", "snapshot"]);
    expect(data.results[0]?.snapshot?.text).toContain('button "Save"');
    expect(data.results[1]?.data).toMatchObject({ kind: "click", sideEffectDelivered: "yes" });
    expect(data.results[1]?.snapshot?.text).toContain("Saved");
    expect(data.results[2]?.data).toMatchObject({ satisfied: true });
    expect(typeof data.totalDurationMs).toBe("number");
    for (const step of data.results) expect(typeof step.durationMs).toBe("number");
  });

  it("stops on the first error by default and keeps going with stopOnError:false", async () => {
    const { client } = await start();
    const stopped = await client.batch("localhost", "desktop:app/Notes", {
      steps: [
        { op: "snapshot", request: {} },
        { op: "act", request: { kind: "teleport" } },
        { op: "snapshot", request: {} }
      ]
    });
    expect(stopped.ok).toBe(true);
    if (stopped.ok) {
      const data = stopped.data as BatchResult;
      expect(data.stoppedEarly).toBe(true);
      expect(data.completed).toBe(1);
      expect(data.results).toHaveLength(2);
      expect(data.results[1]?.error?.code).toBe("invalid_argument");
    }

    const continued = await client.batch("localhost", "desktop:app/Notes", {
      stopOnError: false,
      steps: [
        { op: "snapshot", request: {} },
        { op: "act", request: { kind: "teleport" } },
        { op: "snapshot", request: {} }
      ]
    });
    expect(continued.ok).toBe(true);
    if (continued.ok) {
      const data = continued.data as BatchResult;
      expect(data.stoppedEarly).toBe(false);
      expect(data.completed).toBe(2);
      expect(data.results).toHaveLength(3);
    }
  });

  it("requires bearer auth on /v1/batch and accepts it with the configured token", async () => {
    const { running, client } = await start();
    const unauthorized = await fetch(`${running.url}/v1/batch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        target: "desktop:app/Notes",
        steps: [{ op: "snapshot", request: {} }]
      })
    });
    expect(unauthorized.status).toBe(401);
    const denied = (await unauthorized.json()) as AnyEnvelope<unknown>;
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe("permission_denied");

    const authorized = await client.batch("localhost", "desktop:app/Notes", {
      steps: [{ op: "snapshot", request: {} }]
    });
    expect(authorized.ok).toBe(true);
  });

  it("forwards remote:<host>/<target> batches in one /v1/batch request and prefixes targets", async () => {
    const running = await startRelayServer(createMockRouter({ asyncDelayMs: 0 }), {
      token: TOKEN,
      host: "127.0.0.1",
      port: 0,
      hostName: "cortana-batch",
      env: EMPTY_ENV
    });
    closers.push(() => running.close());

    const urls: string[] = [];
    const client = new RemoteRelayClient({
      baseUrl: running.url,
      token: TOKEN,
      fetch: async (input, init) => {
        urls.push(String(input));
        return fetch(input, init);
      }
    });
    const proxy = new RemoteDriverProxy(client, { host: "cortana" });
    const envelope = await proxy.batch("remote:cortana/browser:chrome:1", {
      steps: [
        { op: "snapshot", request: { fullTree: true } },
        { op: "act", request: { kind: "tab-open", url: "https://example.com/batch-tab" } },
        { op: "snapshot", request: {} }
      ]
    });
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    const data = envelope.data as BatchResult;
    expect(data).toMatchObject({ completed: 3, total: 3, stoppedEarly: false });
    expect(urls).toHaveLength(1);
    expect(urls[0]?.endsWith("/v1/batch")).toBe(true);
    expect(urls.some((url) => url.includes("/v1/act"))).toBe(false);
    const opened = data.results[1]?.data as { data?: { target?: string } };
    expect(opened.data?.target).toMatch(/^remote:cortana\/browser:chrome:/);
  });

  it("denies eval/upload in batches by default and allows configured policies", async () => {
    const defaultServer = await start();
    const target = "browser:chrome:1";
    const deniedEval = await defaultServer.client.batch("localhost", target, {
      steps: [{ op: "act", request: { kind: "eval", expression: "document.title" } }]
    });
    expect(deniedEval.ok).toBe(false);
    if (!deniedEval.ok) expect(deniedEval.error.code).toBe("permission_denied");
    const deniedUpload = await defaultServer.client.batch("localhost", target, {
      steps: [{ op: "act", request: { kind: "upload", selector: "#file", paths: ["/tmp/a.pdf"] } }]
    });
    expect(deniedUpload.ok).toBe(false);
    if (!deniedUpload.ok) expect(deniedUpload.error.code).toBe("permission_denied");

    const root = mkdtempSync(join(os.tmpdir(), "omni-relay-batch-security-"));
    closers.push(() => rmSync(root, { recursive: true, force: true }));
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    mkdirSync(allowed);
    mkdirSync(outside);
    const okFile = join(allowed, "ok.pdf");
    const badFile = join(outside, "secret.pdf");
    writeFileSync(okFile, "ok");
    writeFileSync(badFile, "secret");

    const enabled = await start({ security: { allowEval: true, uploadDirs: [allowed] } });
    const allowedBatch = await enabled.client.batch("localhost", target, {
      steps: [
        { op: "act", request: { kind: "eval", expression: "document.title" } },
        { op: "act", request: { kind: "upload", selector: "#file", paths: [okFile] } }
      ]
    });
    expect(allowedBatch.ok).toBe(true);
    if (allowedBatch.ok) expect((allowedBatch.data as BatchResult).completed).toBe(2);

    const outsideBatch = await enabled.client.batch("localhost", target, {
      steps: [{ op: "act", request: { kind: "upload", selector: "#file", paths: [badFile] } }]
    });
    expect(outsideBatch.ok).toBe(false);
    if (!outsideBatch.ok) expect(outsideBatch.error.code).toBe("permission_denied");
  });

  it("scales /v1/batch HTTP timeout dynamically with step count and forwards postSnapshot & delayMs", async () => {
    expect(batchTimeoutMs(1)).toBe(30_000);
    expect(batchTimeoutMs(5)).toBe(30_000);
    expect(batchTimeoutMs(6)).toBe(36_000);
    expect(batchTimeoutMs(10)).toBe(60_000);
    expect(batchTimeoutMs(20)).toBe(120_000);
    expect(batchTimeoutMs(50)).toBe(120_000);

    const { running } = await start();
    const sentBodies: Array<Record<string, unknown>> = [];
    const client = new RemoteRelayClient({
      baseUrl: running.url,
      token: TOKEN,
      fetch: async (input, init) => {
        if (typeof init?.body === "string") {
          sentBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return fetch(input, init);
      }
    });

    const envelope = await client.batch("localhost", "browser:chrome:1", {
      postSnapshot: "final",
      steps: [
        { op: "act", request: { kind: "fill", selector: 'input[name="title"]', text: "Bug" } },
        { op: "wait", delayMs: 5 },
        { op: "wait", request: { selector: ".ready", timeoutMs: 200 } }
      ]
    });
    expect(envelope.ok).toBe(true);
    if (envelope.ok) {
      expect(envelope.data?.completed).toBe(3);
      expect(envelope.snapshot?.text).toContain("Mock Shop");
    }
    expect(sentBodies[0]?.postSnapshot).toBe("final");
  });
});
