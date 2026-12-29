import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  AnyRouter,
  type ActRequest,
  type ActResult,
  type AnyDriver,
  type ParsedTarget
} from "@any-use/core";
import { createAnyMcpServer, type AnyMcpToolResult } from "@any-use/mcp";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

function parseToolResult(result: unknown): {
  ok: boolean;
  data?: { kind?: string; data?: Record<string, unknown> };
  error?: { code: string; message: string };
} {
  const typed = result as AnyMcpToolResult;
  const text = typed.content[0]?.text ?? "{}";
  return JSON.parse(text) as {
    ok: boolean;
    data?: { kind?: string; data?: Record<string, unknown> };
    error?: { code: string; message: string };
  };
}

describe("MCP any_act html and append wiring", () => {
  it("exposes html and append on any_act schema (still strictly 6 tools) and forwards them cleanly", async () => {
    const received: ActRequest[] = [];
    const router = new AnyRouter();
    const driver: AnyDriver = {
      surface: "browser",
      capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
      targets: () => [{ target: "browser:chrome:1", surface: "browser", title: "Editor" }],
      snapshot: async () => ({
        text: '- textbox "Editor" [ref=@e1]',
        treeDiff: false,
        refs: { "@e1": { role: "textbox", name: "Editor" } },
        nodeCount: 1,
        truncated: false,
        hiddenCount: 0,
        state: { version: 1, entries: [] }
      }),
      act: async (_target: ParsedTarget, req: ActRequest): Promise<ActResult> => {
        received.push(req);
        return {
          kind: req.kind,
          sideEffectDelivered: "yes",
          data: {
            ...(req.html !== undefined ? { html: req.html } : {}),
            ...(req.append !== undefined ? { append: req.append } : {}),
            ...(req.text !== undefined ? { text: req.text } : {})
          }
        };
      },
      wait: async () => ({ satisfied: true, elapsedMs: 0, conditions: [] }),
      screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 1, height: 1 })
    };
    router.registerDriver(driver);

    const server = createAnyMcpServer(router);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "any-use-mcp-html-test", version: "0.1.0" });
    await client.connect(clientTransport);
    closers.push(async () => {
      await client.close();
      await server.close();
    });

    const listed = await client.listTools();
    expect(listed.tools).toHaveLength(6);
    const actTool = listed.tools.find((t) => t.name === "any_act");
    const props = (actTool?.inputSchema as { properties?: Record<string, { type?: string }> }).properties;
    expect(props?.html?.type).toBe("string");
    expect(props?.append?.type).toBe("boolean");

    const htmlOnly = parseToolResult(
      await client.callTool({
        name: "any_act",
        arguments: {
          target: "browser:chrome:1",
          kind: "fill",
          selector: '[contenteditable="true"]',
          html: "<h2>Heading</h2><p>Body</p>"
        }
      })
    );
    expect(htmlOnly.ok).toBe(true);
    expect(htmlOnly.data?.data).toMatchObject({ html: "<h2>Heading</h2><p>Body</p>" });

    const htmlAppend = parseToolResult(
      await client.callTool({
        name: "any_act",
        arguments: {
          target: "browser:chrome:1",
          kind: "fill",
          selector: '[contenteditable="true"]',
          html: "<p>Appended segment</p>",
          append: true
        }
      })
    );
    expect(htmlAppend.ok).toBe(true);
    expect(htmlAppend.data?.data).toMatchObject({ html: "<p>Appended segment</p>", append: true });

    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      kind: "fill",
      selector: '[contenteditable="true"]',
      html: "<h2>Heading</h2><p>Body</p>"
    });
    expect(received[0]?.append).toBeUndefined();
    expect(received[1]).toMatchObject({
      kind: "fill",
      selector: '[contenteditable="true"]',
      html: "<p>Appended segment</p>",
      append: true
    });
  });
});
