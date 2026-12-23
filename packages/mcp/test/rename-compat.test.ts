import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMockRouter } from "@any-use/core";
import {
  ANY_MCP_TOOL_NAMES,
  MCP_SERVER_NAME,
  createAnyMcpServer
} from "../src/index.js";

describe("any-use MCP rename contract", () => {
  it("exposes exact 6 any_* tools under server name any-use", async () => {
    const router = createMockRouter({ asyncDelayMs: 0 });
    const server = createAnyMcpServer(router);
    const client = new Client({ name: "rename-contract-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      expect(MCP_SERVER_NAME).toBe("any-use");
      expect(client.getServerVersion()?.name).toBe("any-use");
      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);
      expect(names).toEqual([
        "any_targets",
        "any_snapshot",
        "any_act",
        "any_wait",
        "any_screenshot",
        "any_session"
      ]);
      expect(ANY_MCP_TOOL_NAMES).toEqual(names);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
