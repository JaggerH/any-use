import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AnyError, AnyRouter, buildSnapshot, createMockRouter, type AnyEnvelope, type AnySuccessEnvelope, type SnapshotView } from "@any-use/core";
import {
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
  ANY_MCP_TOOL_NAMES,
  createAnyMcpServer,
  createAnyHttpServer,
  startHttpServer,
  type AnyMcpToolResult
} from "@any-use/mcp";

interface ParsedToolCall {
  envelope: AnyEnvelope<Record<string, unknown>>;
  isError: boolean;
}

function parseToolResult(result: unknown): ParsedToolCall {
  const typed = result as AnyMcpToolResult;
  expect(Array.isArray(typed.content)).toBe(true);
  expect(typed.content.length).toBeGreaterThan(0);
  const textBlock = typed.content[0];
  expect(textBlock?.type).toBe("text");
  return {
    envelope: JSON.parse(textBlock?.text ?? "") as AnyEnvelope<Record<string, unknown>>,
    isError: typed.isError === true
  };
}

function expectOk(parsed: ParsedToolCall): AnySuccessEnvelope<Record<string, unknown>> {
  expect(parsed.isError).toBe(false);
  expect(parsed.envelope.ok).toBe(true);
  if (!parsed.envelope.ok) throw new Error(`expected ok envelope, got ${parsed.envelope.error.code}`);
  return parsed.envelope;
}

async function connectClient(router: ReturnType<typeof createMockRouter>): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createAnyMcpServer(router);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "any-use-test-client", version: "0.1.0" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    }
  };
}

function refByName(snapshot: SnapshotView | undefined, name: string): string {
  if (!snapshot) throw new Error("missing snapshot");
  for (const [ref, info] of Object.entries(snapshot.refs)) {
    if (info.name === name) return ref;
  }
  throw new Error(`no ref for ${name}`);
}

describe("any-use MCP server (in-memory transport)", () => {
  it("registers exactly the six any_* tools with clear schemas", async () => {
    const { client, close } = await connectClient(createMockRouter());
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);
      expect(names).toHaveLength(6);
      expect([...names].sort()).toEqual([...ANY_MCP_TOOL_NAMES].sort());
      for (const tool of listed.tools) {
        expect(tool.description?.length ?? 0).toBeGreaterThan(20);
        expect(tool.inputSchema.type).toBe("object");
      }
      const snapshotTool = listed.tools.find((tool) => tool.name === "any_snapshot");
      expect(snapshotTool?.inputSchema.required).toContain("target");
      const snapshotSchema = snapshotTool?.inputSchema as {
        properties?: Record<string, { type?: string }>;
      };
      expect(snapshotSchema.properties?.rootRef).toBeDefined();
      expect(snapshotSchema.properties?.rootRef?.type).toBe("string");
      const actTool = listed.tools.find((tool) => tool.name === "any_act");
      expect(actTool?.inputSchema.required).toEqual(expect.arrayContaining(["target", "kind"]));
      const actSchema = actTool?.inputSchema as {
        properties?: Record<string, { type?: string }>;
      };
      expect(actSchema.properties?.x).toBeDefined();
      expect(actSchema.properties?.y).toBeDefined();
      expect(actSchema.properties?.x?.type).toBe("number");
      expect(actSchema.properties?.y?.type).toBe("number");
      const sessionTool = listed.tools.find((tool) => tool.name === "any_session");
      expect(sessionTool?.inputSchema.required).toContain("op");
      const sessionSchema = sessionTool?.inputSchema as {
        properties?: Record<string, { type?: string; enum?: string[] }>;
      };
      expect(sessionSchema.properties?.foreground).toBeDefined();
      expect(sessionSchema.properties?.foreground?.type).toBe("boolean");
      expect(Object.keys(sessionSchema.properties ?? {}).sort()).toEqual([
        "foreground",
        "op",
        "owner",
        "sessionId",
        "target",
        "ttlMs"
      ]);
      expect(ANY_MCP_TOOL_NAMES).toHaveLength(6);

      const prompts = await client.listPrompts().catch(() => ({ prompts: [] }));
      expect(prompts.prompts).toEqual([]);
      const resources = await client.listResources().catch(() => ({ resources: [] }));
      expect(resources.resources).toEqual([]);
    } finally {
      await close();
    }
  });

  it("calls all six tools over the protocol and returns JSON envelopes", async () => {
    const router = createMockRouter({ asyncDelayMs: 20 });
    const { client, close } = await connectClient(router);
    try {
      // 1. any_targets
      const targets = expectOk(parseToolResult(await client.callTool({ name: "any_targets", arguments: {} })));
      const targetsData = targets.data as { targets: Array<{ target: string; surface: string }> };
      expect(targetsData.targets.map((t) => t.target)).toContain("browser:chrome:1");
      expect(targetsData.targets.map((t) => t.target)).toContain("desktop:app/Notes");

      const browserTargets = expectOk(parseToolResult(await client.callTool({
        name: "any_targets",
        arguments: { surface: "browser", includeCapabilities: true }
      })));
      const capsData = browserTargets.data as {
        targets: Array<{ target: string; surface: string }>;
        capabilities: { browser: { snapshot: boolean; permissions?: Record<string, boolean> } };
      };
      expect(capsData.targets.every((t) => t.surface === "browser")).toBe(true);
      expect(capsData.capabilities.browser.snapshot).toBe(true);

      // 2. any_snapshot
      const snap = expectOk(parseToolResult(await client.callTool({
        name: "any_snapshot",
        arguments: { target: "browser:chrome:1" }
      })));
      const snapshot = snap.snapshot as SnapshotView;
      expect(snapshot.text).toContain('dialog "Cookie banner"');
      expect(snapshot.treeDiff).toBe(false);

      const filtered = expectOk(parseToolResult(await client.callTool({
        name: "any_snapshot",
        arguments: { target: "browser:chrome:1", interactive: true, query: "order", maxNodes: 5 }
      })));
      expect(filtered.snapshot?.text).toContain('button "Submit order"');

      const unchanged = expectOk(parseToolResult(await client.callTool({
        name: "any_snapshot",
        arguments: { target: "browser:chrome:1" }
      })));
      expect((unchanged.data as { meta?: { cacheHit?: boolean } })?.meta?.cacheHit).toBe(true);
      expect(unchanged.snapshot?.text).toContain('dialog "Cookie banner"');

      // 3. any_act (covered error envelope first, then dismiss + submit)
      const covered = parseToolResult(await client.callTool({
        name: "any_act",
        arguments: { target: "browser:chrome:1", kind: "click", ref: refByName(snapshot, "Submit order") }
      }));
      expect(covered.isError).toBe(true);
      expect(covered.envelope.ok).toBe(false);
      if (!covered.envelope.ok) {
        expect(covered.envelope.error.code).toBe("covered");
        expect(covered.envelope.error.retryable).toBe(false);
        expect(covered.envelope.error.sideEffectDelivered).toBe("no");
        expect(covered.envelope.target).toBe("browser:chrome:1");
      }

      expectOk(parseToolResult(await client.callTool({
        name: "any_act",
        arguments: { target: "browser:chrome:1", kind: "click", ref: refByName(snapshot, "Accept cookies") }
      })));

      const afterAccept = expectOk(parseToolResult(await client.callTool({
        name: "any_snapshot",
        arguments: { target: "browser:chrome:1", fullTree: true }
      })));
      const fresh = afterAccept.snapshot as SnapshotView;
      const emailRef = refByName(fresh, "Email");
      expectOk(parseToolResult(await client.callTool({
        name: "any_act",
        arguments: { target: "browser:chrome:1", kind: "type", ref: emailRef, text: "mcp@example.com" }
      })));

      const submit = expectOk(parseToolResult(await client.callTool({
        name: "any_act",
        arguments: { target: "browser:chrome:1", kind: "click", ref: refByName(fresh, "Submit order") }
      })));
      expect((submit.data as { sideEffectDelivered: string }).sideEffectDelivered).toBe("yes");

      // 4. any_wait
      expectOk(parseToolResult(await client.callTool({
        name: "any_wait",
        arguments: { target: "browser:chrome:1", text: "Order placed", timeoutMs: 500 }
      })));

      const timeout = parseToolResult(await client.callTool({
        name: "any_wait",
        arguments: { target: "browser:chrome:1", text: "never going to happen", timeoutMs: 40 }
      }));
      expect(timeout.isError).toBe(true);
      expect(timeout.envelope.ok).toBe(false);
      if (!timeout.envelope.ok) expect(timeout.envelope.error.code).toBe("wait_timeout");

      // 5. any_screenshot
      const shot = expectOk(parseToolResult(await client.callTool({
        name: "any_screenshot",
        arguments: { target: "browser:chrome:1", format: "png" }
      })));
      const shotData = shot.data as { data: string; mimeType: string; format: string };
      expect(shotData.mimeType).toBe("image/png");
      expect(shotData.format).toBe("png");
      expect(Buffer.from(shotData.data, "base64").subarray(0, 4).toString("hex")).toBe("89504e47");

      // 6. any_session
      const acquired = expectOk(parseToolResult(await client.callTool({
        name: "any_session",
        arguments: { op: "acquire", target: "browser:edge", owner: "mcp-test", ttlMs: 60_000 }
      })));
      const lease = (acquired.data as { lease: { sessionId: string; target: string } }).lease;
      expect(lease.target).toBe("browser:edge");
      expect(lease.sessionId).toMatch(/^s_/);

      const conflict = parseToolResult(await client.callTool({
        name: "any_session",
        arguments: { op: "acquire", target: "browser:edge", owner: "other-agent" }
      }));
      expect(conflict.isError).toBe(true);
      if (!conflict.envelope.ok) expect(conflict.envelope.error.code).toBe("session_conflict");

      const blocked = parseToolResult(await client.callTool({
        name: "any_snapshot",
        arguments: { target: "browser:edge" }
      }));
      expect(blocked.isError).toBe(true);
      if (!blocked.envelope.ok) expect(blocked.envelope.error.code).toBe("session_conflict");

      expectOk(parseToolResult(await client.callTool({
        name: "any_snapshot",
        arguments: { target: "browser:edge", sessionId: lease.sessionId }
      })));

      const listed = expectOk(parseToolResult(await client.callTool({ name: "any_session", arguments: { op: "list" } })));
      expect((listed.data as { leases: unknown[] }).leases).toHaveLength(1);

      const status = expectOk(parseToolResult(await client.callTool({
        name: "any_session",
        arguments: { op: "status", target: "browser:edge" }
      })));
      expect((status.data as { active: boolean }).active).toBe(true);

      expectOk(parseToolResult(await client.callTool({
        name: "any_session",
        arguments: { op: "release", sessionId: lease.sessionId }
      })));
    } finally {
      await close();
    }
  }, 15_000);

  it("passes foreground session leases through any_session and inherits them in any_act", async () => {
    const router = createMockRouter();
    const { client, close } = await connectClient(router);
    try {
      const acquired = expectOk(parseToolResult(await client.callTool({
        name: "any_session",
        arguments: {
          op: "acquire",
          target: "desktop:app/Notes",
          sessionId: "s_mcp_fg",
          foreground: true,
          ttlMs: 60_000
        }
      })));
      const lease = (acquired.data as { lease: { sessionId: string; foreground: boolean } }).lease;
      expect(lease.foreground).toBe(true);

      const snap = expectOk(parseToolResult(await client.callTool({
        name: "any_snapshot",
        arguments: { target: "desktop:app/Notes", sessionId: "s_mcp_fg", fullTree: true }
      })));
      const saveRef = refByName(snap.snapshot as SnapshotView, "Save");

      const inherited = expectOk(parseToolResult(await client.callTool({
        name: "any_act",
        arguments: {
          target: "desktop:app/Notes",
          kind: "right-click",
          ref: saveRef,
          sessionId: "s_mcp_fg"
        }
      })));
      expect(inherited.data).toMatchObject({
        kind: "right-click",
        ref: saveRef,
        delivery: "foreground"
      });

      const overridden = expectOk(parseToolResult(await client.callTool({
        name: "any_act",
        arguments: {
          target: "desktop:app/Notes",
          kind: "right-click",
          ref: saveRef,
          foreground: false,
          sessionId: "s_mcp_fg"
        }
      })));
      expect((overridden.data as { delivery: string }).delivery).toBe("background");

      const released = expectOk(parseToolResult(await client.callTool({
        name: "any_session",
        arguments: { op: "release", sessionId: "s_mcp_fg" }
      })));
      expect((released.data as { active: boolean }).active).toBe(false);
    } finally {
      await close();
    }
  });

  it("serializes window_not_focused errors with retryable false and sideEffectDelivered no", async () => {
    const router = new AnyRouter();
    router.registerDriver({
      surface: "desktop",
      capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
      targets: () => [{ target: "desktop:app/Notes", surface: "desktop" }],
      snapshot: async () => {
        throw new Error("unused");
      },
      act: async () => {
        throw new AnyError("window_not_focused", "The target window is not focused.", {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Bring the target window to the foreground (click it on the taskbar) and retry once."
        });
      },
      wait: async () => {
        throw new Error("unused");
      },
      screenshot: async () => {
        throw new Error("unused");
      }
    });
    const { client, close } = await connectClient(router);
    try {
      const failed = parseToolResult(await client.callTool({
        name: "any_act",
        arguments: { target: "desktop:app/Notes", kind: "right-click", ref: "@e1" }
      }));
      expect(failed.isError).toBe(true);
      expect(failed.envelope.ok).toBe(false);
      if (!failed.envelope.ok) {
        expect(failed.envelope.error).toEqual({
          code: "window_not_focused",
          message: "The target window is not focused.",
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Bring the target window to the foreground (click it on the taskbar) and retry once."
        });
      }
    } finally {
      await close();
    }
  });

  it("serializes invalid target and validation errors as machine-readable enums", async () => {
    const { client, close } = await connectClient(createMockRouter());
    try {
      const invalid = parseToolResult(await client.callTool({
        name: "any_snapshot",
        arguments: { target: "browser:firefox" }
      }));
      expect(invalid.isError).toBe(true);
      expect(invalid.envelope.ok).toBe(false);
      if (!invalid.envelope.ok) {
        expect(invalid.envelope.error).toEqual({
          code: "invalid_argument",
          message: expect.stringContaining("browser:firefox"),
          retryable: false,
          sideEffectDelivered: "no",
          hint: expect.stringContaining("browser:chrome")
        });
      }

      const unsupported = parseToolResult(await client.callTool({
        name: "any_snapshot",
        arguments: { target: "android:emulator-5554" }
      }));
      expect(unsupported.isError).toBe(true);
      if (!unsupported.envelope.ok) {
        expect(unsupported.envelope.error.code).toBe("unsupported_capability");
        expect(unsupported.envelope.target).toBe("android:emulator-5554");
      }

      const unknownTool = (await client.callTool({ name: "any_eval", arguments: {} })) as AnyMcpToolResult;
      expect(unknownTool.isError).toBe(true);
    } finally {
      await close();
    }
  });
});

describe("any-use MCP server (Streamable HTTP)", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const closer = closers.pop();
      if (closer) await closer();
    }
  });

  it("sets keepAliveTimeout=120s and headersTimeout=125s on the Node HTTP server", () => {
    const server = createAnyHttpServer(createMockRouter());
    expect(server.keepAliveTimeout).toBe(120_000);
    expect(server.headersTimeout).toBe(125_000);
    expect(HTTP_KEEP_ALIVE_TIMEOUT_MS).toBe(120_000);
    expect(HTTP_HEADERS_TIMEOUT_MS).toBe(125_000);
    expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
  });

  it("serves initialize, listTools and all six tools over Streamable HTTP", async () => {
    const router = createMockRouter();
    const running = await startHttpServer(router, { host: "127.0.0.1", port: 0 });
    closers.push(() => running.close());

    const transport = new StreamableHTTPClientTransport(new URL(running.url));
    const client = new Client({ name: "any-use-http-test", version: "0.1.0" });
    await client.connect(transport);
    closers.push(async () => {
      await client.close();
    });

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual([...ANY_MCP_TOOL_NAMES].sort());

    expectOk(parseToolResult(await client.callTool({ name: "any_targets", arguments: {} })));

    const snap = expectOk(parseToolResult(await client.callTool({
      name: "any_snapshot",
      arguments: { target: "browser:chrome:1", interactive: true }
    })));
    expect(snap.snapshot?.text).toContain("Accept cookies");

    const bad = parseToolResult(await client.callTool({
      name: "any_snapshot",
      arguments: { target: "not-a-target" }
    }));
    expect(bad.isError).toBe(true);
    expect(bad.envelope.ok).toBe(false);
    if (!bad.envelope.ok) expect(bad.envelope.error.code).toBe("invalid_argument");

    expectOk(parseToolResult(await client.callTool({ name: "any_session", arguments: { op: "list" } })));
  });

  it("rejects unknown sessions and bad methods cleanly", async () => {
    const running = await startHttpServer(createMockRouter(), { host: "127.0.0.1", port: 0 });
    closers.push(() => running.close());

    const unknown = await fetch(running.url, {
      method: "POST",
      headers: { "content-type": "application/json", "mcp-session-id": "does-not-exist" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: { message: string } }).error.message).toBe("Session not found");

    const missingSession = await fetch(running.url, { method: "GET" });
    expect(missingSession.status).toBe(400);

    const wrongPath = await fetch(`${running.url.replace(/\/mcp$/, "")}/other`);
    expect(wrongPath.status).toBe(404);

    const put = await fetch(running.url, { method: "PUT" });
    expect(put.status).toBe(405);
  });

  it("passes rootRef and x/y coordinates through any_snapshot and any_act", async () => {
    const captured: Array<{
      verb: string;
      opts?: Record<string, unknown>;
      req?: Record<string, unknown>;
    }> = [];
    const router = new AnyRouter();
    router.registerDriver({
      surface: "desktop",
      capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
      targets: () => [{ target: "desktop:app/Notes", surface: "desktop" }],
      snapshot: async (_target, opts) => {
        captured.push({ verb: "snapshot", ...(opts ? { opts: opts as unknown as Record<string, unknown> } : {}) });
        return buildSnapshot([]);
      },
      act: async (_target, req) => {
        captured.push({ verb: "act", req: req as unknown as Record<string, unknown> });
        return {
          kind: req.kind,
          sideEffectDelivered: "yes",
          message: "ok",
          delivery: req.foreground === true ? "foreground" : "background"
        };
      },
      wait: async () => {
        throw new Error("unused");
      },
      screenshot: async (_target, req) => {
        captured.push({ verb: "screenshot", req: req as unknown as Record<string, unknown> });
        return {
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
          mimeType: "image/png",
          format: "png",
          width: 1,
          height: 1
        };
      }
    });
    const { client, close } = await connectClient(router);
    try {
      const snap = parseToolResult(await client.callTool({
        name: "any_snapshot",
        arguments: {
          target: "desktop:app/Notes",
          rootRef: "@e1",
          sessionId: "s_mcp_root"
        }
      }));
      expect(expectOk(snap).ok).toBe(true);

      const acted = parseToolResult(await client.callTool({
        name: "any_act",
        arguments: {
          target: "desktop:app/Notes",
          kind: "click",
          x: 12,
          y: 34,
          foreground: true,
          sessionId: "s_mcp_root"
        }
      }));
      expect(expectOk(acted).ok).toBe(true);

      const shot = parseToolResult(await client.callTool({
        name: "any_screenshot",
        arguments: {
          target: "desktop:app/Notes",
          format: "png",
          foreground: true,
          annotate: true,
          sessionId: "s_mcp_root"
        }
      }));
      expect(expectOk(shot).ok).toBe(true);

      const snapshotCall = captured.find((entry) => entry.verb === "snapshot");
      expect(snapshotCall?.opts).toMatchObject({ rootRef: "@e1", sessionId: "s_mcp_root" });
      const actCall = captured.find((entry) => entry.verb === "act");
      expect(actCall?.req).toMatchObject({
        kind: "click",
        x: 12,
        y: 34,
        foreground: true,
        sessionId: "s_mcp_root"
      });
      const shotCall = captured.find((entry) => entry.verb === "screenshot");
      expect(shotCall?.req).toMatchObject({
        format: "png",
        foreground: true,
        annotate: true,
        sessionId: "s_mcp_root"
      });
    } finally {
      await close();
    }
  });
});
