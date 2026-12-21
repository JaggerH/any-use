import { describe, expect, it } from "vitest";
import { CdpClient } from "../src/cdp-client.js";
import { FakeCdpServer } from "./fake-cdp-server.js";

describe("CdpClient", () => {
  it("connects, sends CDP requests and resolves responses", async () => {
    const server = new FakeCdpServer();
    await server.start();
    const client = new CdpClient({ wsUrl: server.wsUrl, requestTimeoutMs: 1000 });
    try {
      await client.connect();
      expect(client.isConnected()).toBe(true);
      const targets = await client.send<{ targetInfos: unknown[] }>("Target.getTargets", {});
      expect(targets.targetInfos).toEqual([]);
      expect(server.callsOf("Target.getTargets")).toHaveLength(1);
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it("subscribes to CDP events and unsubscribes", async () => {
    const server = new FakeCdpServer();
    await server.start();
    const client = new CdpClient({ wsUrl: server.wsUrl, requestTimeoutMs: 1000 });
    try {
      await client.connect();
      const received: Array<{ params: Record<string, unknown>; sessionId?: string }> = [];
      const off = client.on("Runtime.consoleAPICalled", (params, sessionId) => {
        received.push({ params, ...(sessionId !== undefined ? { sessionId } : {}) });
      });
      server.emitEvent("Runtime.consoleAPICalled", { type: "log" }, "session-1");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(received).toEqual([
        { params: { type: "log" }, sessionId: "session-1" }
      ]);
      off();
      server.emitEvent("Runtime.consoleAPICalled", { type: "warning" }, "session-1");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(received).toHaveLength(1);
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it("attaches with flatten: true and reuses sessions per target", async () => {
    const server = new FakeCdpServer();
    server.addTarget({ targetId: "tab-1", url: "https://example.com/1" });
    server.addTarget({ targetId: "tab-2", url: "https://example.com/2" });
    await server.start();
    const client = new CdpClient({ wsUrl: server.wsUrl, requestTimeoutMs: 1000 });
    try {
      await client.connect();
      const session1 = await client.attachToTarget("tab-1");
      const session1Again = await client.attachToTarget("tab-1");
      const session2 = await client.attachToTarget("tab-2");
      expect(session1Again).toBe(session1);
      expect(session2).not.toBe(session1);
      expect(server.attachCalls).toBe(2);
      const attachCalls = server.callsOf("Target.attachToTarget");
      expect(attachCalls).toHaveLength(2);
      for (const call of attachCalls) {
        expect(call.params).toMatchObject({ flatten: true });
      }
      const tree = await client.send<{ nodes: unknown[] }>("Accessibility.getFullAXTree", {}, session1);
      expect(Array.isArray(tree.nodes)).toBe(true);
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it("rejects timed-out requests with OmniError and clears pending state", async () => {
    const server = new FakeCdpServer({ hangMethods: ["Test.hang"] });
    await server.start();
    const client = new CdpClient({ wsUrl: server.wsUrl, requestTimeoutMs: 40 });
    try {
      await client.connect();
      await expect(client.send("Test.hang")).rejects.toMatchObject({
        name: "OmniError",
        code: "internal_error",
        message: expect.stringContaining("timed out")
      });
      // Subsequent requests still work after a timeout.
      const targets = await client.send<{ targetInfos: unknown[] }>("Target.getTargets", {});
      expect(targets.targetInfos).toEqual([]);
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it("fails sends after close and surfaces CDP protocol errors", async () => {
    const server = new FakeCdpServer();
    await server.start();
    const client = new CdpClient({ wsUrl: server.wsUrl, requestTimeoutMs: 1000 });
    try {
      await client.connect();
      await expect(client.send("No.suchMethod")).rejects.toMatchObject({
        name: "OmniError",
        code: "internal_error"
      });
      await client.close();
      expect(client.isConnected()).toBe(false);
      await expect(client.send("Target.getTargets")).rejects.toMatchObject({
        code: "target_offline"
      });
    } finally {
      await server.stop();
    }
  });
});
