import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { OmniRouter, type OmniEnvelope } from "@omni-use/core";
import { createOmniMcpServer } from "../src/index.js";

describe("omni_targets host forwarding", () => {
  it("accepts a host argument, forwards it to the relay provider and prefixes remote URIs", async () => {
    const router = new OmniRouter();
    const calls: Array<{ host: string; options: unknown }> = [];
    router.setRemoteTargetsProvider({
      hosts: () => ["cortana"],
      targets: async (host, options) => {
        calls.push({ host, options });
        return {
          ok: true,
          data: { targets: [{ target: "desktop:window/w-263568", surface: "desktop" }] }
        };
      }
    });
    const server = createOmniMcpServer(router);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "omni-use-test-client", version: "0.1.0" });
    await client.connect(clientTransport);
    try {
      const listed = await client.listTools();
      const tool = listed.tools.find((entry) => entry.name === "omni_targets");
      expect(tool?.inputSchema.properties?.host).toBeDefined();

      const result = await client.callTool({
        name: "omni_targets",
        arguments: { host: "cortana", surface: "desktop", includeCapabilities: true }
      });
      const content = (result as { content: Array<{ text?: string }> }).content;
      const envelope = JSON.parse(content[0]?.text ?? "") as OmniEnvelope<{
        targets: Array<{ target: string }>;
      }>;
      expect(envelope.ok).toBe(true);
      if (envelope.ok) {
        expect(envelope.data?.targets[0]?.target).toBe("remote:cortana/desktop:window/w-263568");
      }
      expect(calls).toEqual([
        { host: "cortana", options: { surface: "desktop", includeCapabilities: true } }
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
