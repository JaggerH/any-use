import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMockRouter, type OmniEnvelope, type SnapshotView } from "@omni-use/core";
import { createOmniMcpServer, type OmniMcpToolResult } from "@omni-use/mcp";

function parseToolResult(result: unknown): { envelope: OmniEnvelope<Record<string, unknown>>; isError: boolean } {
  const typed = result as OmniMcpToolResult;
  return {
    envelope: JSON.parse(typed.content[0]?.text ?? "{}") as OmniEnvelope<Record<string, unknown>>,
    isError: typed.isError === true
  };
}

async function connectClient(): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const router = createMockRouter({ asyncDelayMs: 1 });
  const server = createOmniMcpServer(router);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "omni-fast-test", version: "0.1.0" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
      await router.close();
    }
  };
}

function refFor(snapshot: SnapshotView | undefined, name: string): string {
  if (!snapshot) throw new Error("missing snapshot");
  for (const [ref, info] of Object.entries(snapshot.refs)) {
    if (info.name === name) return ref;
  }
  throw new Error(`no ref for ${name}`);
}

describe("MCP fast path schema and pass-through", () => {
  it("exposes maxDepth and passes it to snapshot plus act snapshot/timings back", async () => {
    const { client, close } = await connectClient();
    try {
      const listed = await client.listTools();
      const snapshotTool = listed.tools.find((tool) => tool.name === "omni_snapshot");
      const schema = snapshotTool?.inputSchema as { properties?: Record<string, { type?: string }> };
      expect(schema.properties?.maxDepth).toBeDefined();
      expect(schema.properties?.maxDepth?.type).toBe("integer");

      const prunedResult = parseToolResult(await client.callTool({
        name: "omni_snapshot",
        arguments: { target: "browser:chrome:1", maxDepth: 1 }
      }));
      expect(prunedResult.isError).toBe(false);
      expect(prunedResult.envelope.ok).toBe(true);
      if (prunedResult.envelope.ok) {
        expect(prunedResult.envelope.data).toMatchObject({ truncated: true });
      }

      const snapResult = parseToolResult(await client.callTool({
        name: "omni_snapshot",
        arguments: { target: "desktop:app/Notes", fullTree: true }
      }));
      if (!snapResult.envelope.ok) throw new Error("expected snapshot");
      const saveRef = refFor(snapResult.envelope.snapshot, "Save");

      const actedResult = parseToolResult(await client.callTool({
        name: "omni_act",
        arguments: { target: "desktop:app/Notes", kind: "click", ref: saveRef }
      }));
      expect(actedResult.isError).toBe(false);
      if (!actedResult.envelope.ok) throw new Error("expected act ok");
      const data = actedResult.envelope.data as {
        snapshot?: SnapshotView;
        timingsMs?: { total: number; upstream?: number };
      };
      expect(data.snapshot?.text).toContain('button "Save"');
      expect(typeof data.timingsMs?.total).toBe("number");
      expect(typeof data.timingsMs?.upstream).toBe("number");

      const nextRef = refFor(data.snapshot, "Save");
      const second = parseToolResult(await client.callTool({
        name: "omni_act",
        arguments: { target: "desktop:app/Notes", kind: "click", ref: nextRef }
      }));
      expect(second.envelope.ok).toBe(true);
    } finally {
      await close();
    }
  });
});
