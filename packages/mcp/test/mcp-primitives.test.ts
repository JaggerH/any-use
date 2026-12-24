import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMockRouter, type AnyEnvelope, type SnapshotView } from "@any-use/core";
import { createAnyMcpServer, type AnyMcpToolResult } from "@any-use/mcp";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

async function connect(): Promise<Client> {
  const uploadDir = tmpdir();
  const server = createAnyMcpServer(createMockRouter({ asyncDelayMs: 1 }), {
    security: { allowEval: true, uploadDirs: [uploadDir] }
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "any-use-primitives-test", version: "0.1.0" });
  await client.connect(clientTransport);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

interface ParsedToolEnvelope {
  ok: boolean;
  data?: {
    kind?: string;
    ref?: string;
    data?: Record<string, unknown>;
    matched?: Record<string, unknown>;
    format?: string;
  };
  snapshot?: SnapshotView;
  error?: { code: string; message: string };
}

function parseToolResult(result: unknown): ParsedToolEnvelope {
  const typed = result as AnyMcpToolResult;
  const text = typed.content[0]?.text ?? "{}";
  return JSON.parse(text) as ParsedToolEnvelope;
}

function refByName(snapshot: SnapshotView | undefined, role: string, name: string): string {
  if (!snapshot) throw new Error("missing snapshot");
  const entry = Object.entries(snapshot.refs).find(([, info]) => info.role === role && info.name === name);
  if (!entry) throw new Error(`no ref for ${role} "${name}"`);
  return entry[0];
}

describe("any_act browser primitive parameters (MCP)", () => {
  it("exposes expression/paths/selector on any_act while keeping six tools", async () => {
    const client = await connect();
    const listed = await client.listTools();
    expect(listed.tools).toHaveLength(6);
    const act = listed.tools.find((tool) => tool.name === "any_act");
    const properties = (act?.inputSchema as { properties?: Record<string, { type?: string }> }).properties;
    expect(properties?.expression?.type).toBe("string");
    expect(properties?.selector?.type).toBe("string");
    expect(properties?.matchText?.type).toBe("string");
    expect(properties?.label?.type).toBe("string");
    expect(properties?.placeholder?.type).toBe("string");
    expect(properties?.near?.type).toBe("string");
    expect(properties?.paths?.type).toBe("array");
  });

  it("forwards semantic locators (text/matchText/label/placeholder/near) on any_act", async () => {
    const client = await connect();
    const target = "browser:chrome:1";

    const clickText = parseToolResult(
      await client.callTool({ name: "any_act", arguments: { target, kind: "click", text: "提交" } })
    );
    expect(clickText.ok).toBe(true);
    expect(clickText.data?.data).toMatchObject({ text: "提交" });

    const fillLabel = parseToolResult(
      await client.callTool({
        name: "any_act",
        arguments: { target, kind: "fill", label: "漏洞标题", text: "越权读取" }
      })
    );
    expect(fillLabel.ok).toBe(true);
    expect(fillLabel.data?.data).toMatchObject({ label: "漏洞标题", text: "越权读取" });

    const clickPlaceholder = parseToolResult(
      await client.callTool({
        name: "any_act",
        arguments: { target, kind: "click", placeholder: "请选择业务名称" }
      })
    );
    expect(clickPlaceholder.ok).toBe(true);
    expect(clickPlaceholder.data?.data).toMatchObject({ placeholder: "请选择业务名称" });

    const checkNear = parseToolResult(
      await client.callTool({
        name: "any_act",
        arguments: { target, kind: "check", near: "已阅读并同意遵守", matchText: "同意" }
      })
    );
    expect(checkNear.ok).toBe(true);
    expect(checkNear.data?.data).toMatchObject({ near: "已阅读并同意遵守", matchText: "同意" });
  });

  it("forwards tab-open, eval, upload and tab-close end-to-end", async () => {
    const client = await connect();
    const target = "browser:chrome:1";

    const opened = parseToolResult(
      await client.callTool({
        name: "any_act",
        arguments: { target, kind: "tab-open", url: "https://example.com/mcp" }
      })
    );
    expect(opened.ok).toBe(true);
    expect(opened.data?.data).toMatchObject({
      tool: "tab-open",
      tabId: "3",
      target: "browser:chrome:3",
      url: "https://example.com/mcp"
    });

    const evaluated = parseToolResult(
      await client.callTool({
        name: "any_act",
        arguments: { target, kind: "eval", expression: "document.title" }
      })
    );
    expect(evaluated.ok).toBe(true);
    expect(evaluated.data?.data).toMatchObject({ tool: "eval", value: "Mock Shop — Checkout" });

    const snap = parseToolResult(
      await client.callTool({ name: "any_snapshot", arguments: { target, fullTree: true } })
    );
    const acceptRef = refByName(snap.snapshot, "button", "Accept cookies");

    const uploaded = parseToolResult(
      await client.callTool({
        name: "any_act",
        arguments: {
          target,
          kind: "upload",
          ref: acceptRef,
          paths: [join(tmpdir(), "a.pdf"), join(tmpdir(), "b.pdf")]
        }
      })
    );
    expect(uploaded.ok).toBe(true);
    expect(uploaded.data).toMatchObject({ ref: acceptRef });
    expect(uploaded.data?.data).toMatchObject({
      tool: "upload",
      paths: [join(tmpdir(), "a.pdf"), join(tmpdir(), "b.pdf")]
    });

    const uploadedBySelector = parseToolResult(
      await client.callTool({
        name: "any_act",
        arguments: {
          target,
          kind: "upload",
          selector: "#file-input",
          paths: [join(tmpdir(), "c.pdf")]
        }
      })
    );
    expect(uploadedBySelector.ok).toBe(true);
    expect(uploadedBySelector.data?.data).toMatchObject({
      selector: "#file-input",
      paths: [join(tmpdir(), "c.pdf")]
    });

    const selectorClick = parseToolResult(
      await client.callTool({
        name: "any_act",
        arguments: { target, kind: "click", selector: ".el-select" }
      })
    );
    expect(selectorClick.ok).toBe(true);
    expect(selectorClick.data?.data).toMatchObject({ selector: ".el-select" });

    const selectorFill = parseToolResult(
      await client.callTool({
        name: "any_act",
        arguments: { target, kind: "fill", selector: '[contenteditable="true"]', text: "UTF-8 漏洞报告" }
      })
    );
    expect(selectorFill.ok).toBe(true);
    expect(selectorFill.data?.data).toMatchObject({
      selector: '[contenteditable="true"]',
      text: "UTF-8 漏洞报告"
    });

    const closed = parseToolResult(
      await client.callTool({
        name: "any_act",
        arguments: { target: "browser:chrome:3", kind: "tab-close" }
      })
    );
    expect(closed.ok).toBe(true);
    expect(closed.data?.data).toMatchObject({ closed: true, tabId: "3" });

    const waitedSelector = parseToolResult(
      await client.callTool({
        name: "any_wait",
        arguments: { target, selector: ".option-list", timeoutMs: 200 }
      })
    );
    expect(waitedSelector.ok).toBe(true);
    expect(waitedSelector.data?.matched).toMatchObject({ selector: ".option-list" });

    const waitedDelay = parseToolResult(
      await client.callTool({
        name: "any_wait",
        arguments: { target, delayMs: 5 }
      })
    );
    expect(waitedDelay.ok).toBe(true);
    expect(waitedDelay.data?.matched).toMatchObject({ delayMs: 5 });

    const annotatedShot = parseToolResult(
      await client.callTool({
        name: "any_screenshot",
        arguments: { target, annotate: true }
      })
    );
    expect(annotatedShot.ok).toBe(true);
    expect(annotatedShot.data?.format).toBe("png");
  });
});
