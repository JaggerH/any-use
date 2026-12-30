import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnyRouter,
  createMockRouter,
  type BrowserMcpProcessAuditEvent,
  type RelayBrowserRequestAuditEvent
} from "@any-use/core";
import { BrowserDriver, type McpToolCaller, type McpToolResult } from "@any-use/driver-browser";
import {
  RemoteRelayClient,
  createRelayServer,
  isLoopbackRemoteAddress,
  startRelayServer,
  type RelayHttpServer,
  type RunningRelayServer
} from "@any-use/relay";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readJsonl<T>(filePath: string): T[] {
  const raw = readFileSync(filePath, "utf8").trim();
  if (raw === "") return [];
  return raw.split(/\r?\n/).map((line) => JSON.parse(line) as T);
}

/**
 * Invoke a RelayHttpServer's request handler directly with a controlled TCP
 * `socket.remoteAddress` (testing strict non-loopback rejection without
 * weakening production code with test-only hooks).
 */
async function invokeServerWithRemoteAddress(
  server: RelayHttpServer,
  options: {
    method: string;
    url: string;
    remoteAddress: string;
    headers?: Record<string, string>;
    body?: Record<string, unknown>;
  }
): Promise<{ status: number; json: Record<string, unknown> }> {
  const req = new EventEmitter() as IncomingMessage;
  req.method = options.method;
  req.url = options.url;
  req.headers = Object.fromEntries(
    Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
  );
  Object.defineProperty(req, "socket", {
    value: { remoteAddress: options.remoteAddress },
    configurable: true
  });

  const payloadText = options.body !== undefined ? JSON.stringify(options.body) : "";
  (req as unknown as { [Symbol.asyncIterator]: () => AsyncGenerator<Buffer> })[Symbol.asyncIterator] =
    async function* () {
      if (payloadText !== "") yield Buffer.from(payloadText, "utf8");
    };

  return new Promise((resolve) => {
    const resHeaders = new Map<string, string | number>();
    const chunks: Buffer[] = [];
    const resObj = {
      statusCode: 200,
      writableEnded: false,
      headersSent: false,
      setHeader(name: string, value: string | number) {
        resHeaders.set(name.toLowerCase(), value);
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
        }
        resObj.writableEnded = true;
        resObj.headersSent = true;
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          status: resObj.statusCode,
          json: text.trim() !== "" ? (JSON.parse(text) as Record<string, unknown>) : {}
        });
      }
    };

    server.emit("request", req, resObj as unknown as ServerResponse);
  });
}

describe("Relay X-Any-Use-Caller propagation and browser request audit logging", () => {
  it("propagates X-Any-Use-Caller from RemoteRelayClient and writes structured relay_browser_request + browser_mcp_spawn JSONL without leaking tokens", async () => {
    const dir = makeTempDir("any-use-relayAudit-");
    const auditLogPath = join(dir, "browser-connect.jsonl");
    const stderrLines: string[] = [];
    const secretToken = "relay-super-secret-token-999";

    const driver = new BrowserDriver({
      browser: "chrome",
      auditLogPath,
      auditStderr: (line) => stderrLines.push(line),
      detect: () => ({ agentBrowser: false, chromeDevtoolsMcp: true }),
      mcpCallerFactory: async () => {
        const call: McpToolCaller = async (name): Promise<McpToolResult> => {
          if (name === "list_pages") {
            return {
              content: [{ type: "text", text: "1: Dashboard (https://example.com) [selected]" }],
              structuredContent: {
                pages: [{ id: 1, title: "Dashboard", url: "https://example.com", selected: true }]
              }
            };
          }
          if (name === "select_page") return { content: [{ type: "text", text: "{}" }] };
          if (name === "take_snapshot") {
            return {
              content: [{ type: "text", text: 'uid=1_0 RootWebArea "Dashboard"\n  uid=1_1 button "Go"' }]
            };
          }
          return { content: [{ type: "text", text: "{}" }] };
        };
        return Object.assign(call, { pid: 81_234, isClosed: () => false, close: async () => {} });
      }
    });
    const router = new AnyRouter();
    router.registerDriver(driver);

    const running: RunningRelayServer = await startRelayServer(router, {
      host: "127.0.0.1",
      port: 0,
      token: secretToken,
      auditLogPath,
      auditStderr: (line) => stderrLines.push(line)
    });
    cleanups.push(async () => {
      await running.close();
      await router.close();
    });

    const client = new RemoteRelayClient({
      baseUrl: running.url,
      token: secretToken,
      caller: "agent-alpha@relayB (pid=4242)"
    });
    cleanups.push(() => client.close());

    const targetsRes = await client.targets("localhost", { surface: "browser" });
    expect(targetsRes.ok).toBe(true);
    const snapRes = await client.snapshot("localhost", "browser:chrome:1", { interactive: true });
    expect(snapRes.ok).toBe(true);
    // Denied eval should still be audited with ok=false, errorCode=permission_denied.
    const evalRes = await client.act("localhost", "browser:chrome:1", {
      kind: "eval",
      expression: "document.title"
    });
    expect(evalRes.ok).toBe(false);
    // Non-browser targets query must NOT emit relay_browser_request.
    await client.targets("localhost", { surface: "desktop" });

    const allEvents = readJsonl<RelayBrowserRequestAuditEvent | BrowserMcpProcessAuditEvent>(auditLogPath);
    const spawnEvents = allEvents.filter((e): e is BrowserMcpProcessAuditEvent => e.event === "browser_mcp_spawn");
    const reqEvents = allEvents.filter((e): e is RelayBrowserRequestAuditEvent => e.event === "relay_browser_request");

    expect(spawnEvents).toHaveLength(1);
    expect(spawnEvents[0]).toMatchObject({
      event: "browser_mcp_spawn",
      pid: 81_234,
      spawnCount: 1,
      reason: "initial",
      triggerOp: "targets",
      triggerTarget: "browser:*",
      caller: "agent-alpha@relayB (pid=4242)"
    });

    expect(reqEvents).toHaveLength(3);
    expect(reqEvents[0]).toMatchObject({
      event: "relay_browser_request",
      port: running.port,
      caller: "agent-alpha@relayB (pid=4242)",
      op: "targets",
      target: "browser:*",
      ok: true,
      errorCode: null
    });
    expect(reqEvents[1]).toMatchObject({
      event: "relay_browser_request",
      port: running.port,
      caller: "agent-alpha@relayB (pid=4242)",
      op: "snapshot",
      target: "browser:chrome:1",
      ok: true,
      errorCode: null
    });
    expect(reqEvents[2]).toMatchObject({
      event: "relay_browser_request",
      port: running.port,
      caller: "agent-alpha@relayB (pid=4242)",
      op: "act",
      target: "browser:chrome:1",
      ok: false,
      errorCode: "permission_denied"
    });
    for (const ev of reqEvents) {
      expect(typeof ev.ts).toBe("string");
      expect(typeof ev.durationMs).toBe("number");
      expect(isLoopbackRemoteAddress(ev.remoteAddr)).toBe(true);
    }

    const rawLog = readFileSync(auditLogPath, "utf8");
    const rawStderr = stderrLines.join("");
    expect(rawLog).not.toContain(secretToken);
    expect(rawStderr).not.toContain(secretToken);
    expect(rawStderr).toContain("[any-use-audit] relay_browser_request");
    expect(rawStderr).toContain("[any-use-audit] browser_mcp_spawn");
  });

  it("reads default X-Any-Use-Caller from ANY_USE_CALLER env or client@<host> (pid=<pid>)", async () => {
    const observedHeaders: Array<string | undefined> = [];
    const running = await startRelayServer(createMockRouter({ asyncDelayMs: 1 }), {
      host: "127.0.0.1",
      port: 0,
      allowInsecureLocalhost: true,
      auditLogPath: false,
      auditStderr: false,
      onAuditEvent: (ev) => observedHeaders.push(ev.caller)
    });
    cleanups.push(() => running.close());

    const envClient = new RemoteRelayClient({
      baseUrl: running.url,
      env: { ANY_USE_CALLER: "cron-bot@relayA" }
    });
    cleanups.push(() => envClient.close());
    await envClient.targets("localhost", { surface: "browser" });

    const defaultClient = new RemoteRelayClient({
      baseUrl: running.url,
      env: {}
    });
    cleanups.push(() => defaultClient.close());
    await defaultClient.targets("localhost", { surface: "browser" });

    expect(observedHeaders[0]).toBe("cron-bot@relayA");
    expect(observedHeaders[1]).toMatch(/^client@.+ \(pid=\d+\)$/);
  });
});

describe("Single-Relay loopback-only --eval-token (ANY_USE_EVAL_TOKEN)", () => {
  const NORMAL_TOKEN = "normal-relay-token-aaa";
  const EVAL_TOKEN = "loopback-eval-token-bbb";

  it("strictly validates loopback TCP remoteAddress values", () => {
    expect(isLoopbackRemoteAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("::1")).toBe(true);
    expect(isLoopbackRemoteAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("::FFFF:127.0.0.1")).toBe(true);
    expect(isLoopbackRemoteAddress("10.0.0.1")).toBe(false);
    expect(isLoopbackRemoteAddress("192.168.1.50")).toBe(false);
    expect(isLoopbackRemoteAddress("100.64.0.1")).toBe(false);
    expect(isLoopbackRemoteAddress("2001:db8::1")).toBe(false);
    expect(isLoopbackRemoteAddress("localhost")).toBe(false);
    expect(isLoopbackRemoteAddress(undefined)).toBe(false);
  });

  it("allows eval (/v1/act and /v1/batch) on loopback with matching evalToken while denying eval with normal token", async () => {
    const dir = makeTempDir("any-use-eval-token-");
    const auditLogPath = join(dir, "audit.jsonl");
    const stderrLines: string[] = [];

    const running = await startRelayServer(createMockRouter({ asyncDelayMs: 1 }), {
      host: "127.0.0.1",
      port: 0,
      token: NORMAL_TOKEN,
      evalToken: EVAL_TOKEN,
      auditLogPath,
      auditStderr: (line) => stderrLines.push(line)
    });
    cleanups.push(() => running.close());

    const normalClient = new RemoteRelayClient({
      baseUrl: running.url,
      token: NORMAL_TOKEN,
      caller: "normal-client"
    });
    const evalClient = new RemoteRelayClient({
      baseUrl: running.url,
      token: EVAL_TOKEN,
      caller: "eval-client"
    });
    cleanups.push(() => normalClient.close());
    cleanups.push(() => evalClient.close());

    // Normal token on loopback: non-eval works, eval (/v1/act + /v1/batch) is strictly denied.
    expect((await normalClient.targets("localhost", { surface: "browser" })).ok).toBe(true);
    const normalActEval = await normalClient.act("localhost", "browser:chrome:1", {
      kind: "eval",
      expression: "document.title"
    });
    expect(normalActEval.ok).toBe(false);
    if (!normalActEval.ok) expect(normalActEval.error.code).toBe("permission_denied");

    const normalBatchEval = await normalClient.batch("localhost", "browser:chrome:1", {
      steps: [{ op: "act", request: { kind: "eval", expression: "document.title" } }]
    });
    expect(normalBatchEval.ok).toBe(false);
    if (!normalBatchEval.ok) expect(normalBatchEval.error.code).toBe("permission_denied");

    // Eval token on loopback: eval (/v1/act + /v1/batch) is allowed!
    const allowedActEval = await evalClient.act("localhost", "browser:chrome:1", {
      kind: "eval",
      expression: "document.title"
    });
    expect(allowedActEval.ok).toBe(true);
    if (allowedActEval.ok) {
      expect(allowedActEval.data?.data).toMatchObject({ tool: "eval", value: "Mock Shop — Checkout" });
    }

    const allowedBatchEval = await evalClient.batch("localhost", "browser:chrome:1", {
      steps: [{ op: "act", request: { kind: "eval", expression: "document.title" } }]
    });
    expect(allowedBatchEval.ok).toBe(true);

    // Upload whitelist is STILL enforced even with evalToken.
    const uploadDenied = await evalClient.act("localhost", "browser:chrome:1", {
      kind: "upload",
      selector: "#file",
      paths: ["/tmp/escape.txt"]
    });
    expect(uploadDenied.ok).toBe(false);
    if (!uploadDenied.ok) expect(uploadDenied.error.code).toBe("permission_denied");

    // Neither normal token nor evalToken may ever leak into audit log or stderr!
    const rawLog = readFileSync(auditLogPath, "utf8");
    const rawStderr = stderrLines.join("");
    expect(rawLog).not.toContain(NORMAL_TOKEN);
    expect(rawLog).not.toContain(EVAL_TOKEN);
    expect(rawStderr).not.toContain(NORMAL_TOKEN);
    expect(rawStderr).not.toContain(EVAL_TOKEN);
  });

  it("denies eval from non-loopback remoteAddress even with matching evalToken and spoofed X-Forwarded-For", async () => {
    const serverWithAuth = createRelayServer(createMockRouter({ asyncDelayMs: 1 }), {
      host: "0.0.0.0",
      port: 0,
      token: NORMAL_TOKEN,
      evalToken: EVAL_TOKEN,
      auditLogPath: false,
      auditStderr: false
    });

    // Remote IP with evalToken + spoofed X-Forwarded-For: 127.0.0.1 -> strictly rejected!
    for (const remoteAddress of ["10.0.0.42", "192.168.1.99", "100.64.0.9", "2001:db8::5"]) {
      const actDenied = await invokeServerWithRemoteAddress(serverWithAuth, {
        method: "POST",
        url: "/v1/act",
        remoteAddress,
        headers: {
          Authorization: `Bearer ${EVAL_TOKEN}`,
          "X-Forwarded-For": "127.0.0.1",
          "X-Real-IP": "127.0.0.1"
        },
        body: { target: "browser:chrome:1", kind: "eval", expression: "document.title" }
      });
      expect(actDenied.status).toBe(401);
      expect(actDenied.json).toMatchObject({
        ok: false,
        error: { code: "permission_denied" }
      });

      const batchDenied = await invokeServerWithRemoteAddress(serverWithAuth, {
        method: "POST",
        url: "/v1/batch",
        remoteAddress,
        headers: {
          Authorization: `Bearer ${EVAL_TOKEN}`,
          "X-Forwarded-For": "127.0.0.1"
        },
        body: {
          target: "browser:chrome:1",
          steps: [{ op: "act", request: { kind: "eval", expression: "document.title" } }]
        }
      });
      expect(batchDenied.status).toBe(401);
      expect(batchDenied.json).toMatchObject({
        ok: false,
        error: { code: "permission_denied" }
      });
    }

    // Loopback IPv6 (::1 and ::ffff:127.0.0.1) with evalToken -> allowed!
    for (const loopbackAddr of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      const allowed = await invokeServerWithRemoteAddress(serverWithAuth, {
        method: "POST",
        url: "/v1/act",
        remoteAddress: loopbackAddr,
        headers: { Authorization: `Bearer ${EVAL_TOKEN}` },
        body: { target: "browser:chrome:1", kind: "eval", expression: "document.title" }
      });
      expect(allowed.status).toBe(200);
      expect(allowed.json).toMatchObject({ ok: true });
    }

    // Even in allowInsecureLocalhost mode (no normal token), non-loopback IP with evalToken STILL gets permission_denied on eval.
    const insecureServer = createRelayServer(createMockRouter({ asyncDelayMs: 1 }), {
      host: "127.0.0.1",
      port: 0,
      allowInsecureLocalhost: true,
      evalToken: EVAL_TOKEN,
      auditLogPath: false,
      auditStderr: false
    });
    const remoteEval = await invokeServerWithRemoteAddress(insecureServer, {
      method: "POST",
      url: "/v1/act",
      remoteAddress: "192.168.1.50",
      headers: {
        Authorization: `Bearer ${EVAL_TOKEN}`,
        "X-Forwarded-For": "127.0.0.1"
      },
      body: { target: "browser:chrome:1", kind: "eval", expression: "document.title" }
    });
    expect(remoteEval.json).toMatchObject({
      ok: false,
      error: { code: "permission_denied" }
    });
  });

  it("keeps eval denied by default when evalToken is not configured", async () => {
    const running = await startRelayServer(createMockRouter({ asyncDelayMs: 1 }), {
      host: "127.0.0.1",
      port: 0,
      token: NORMAL_TOKEN,
      auditLogPath: false,
      auditStderr: false
    });
    cleanups.push(() => running.close());

    const client = new RemoteRelayClient({ baseUrl: running.url, token: NORMAL_TOKEN });
    cleanups.push(() => client.close());

    const res = await client.act("localhost", "browser:chrome:1", {
      kind: "eval",
      expression: "document.title"
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("permission_denied");
  });
});
