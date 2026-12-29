import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnyRouter, type ActRequest, type AnyDriver } from "@any-use/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAnyMcpServer } from "../src/index.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("MCP any_act role, nth, and expectDownload wiring", () => {
  it("forwards role, nth, expectDownload, downloadDir, downloadTimeoutMs and enforces downloadDir security boundary", async () => {
    const allowedDir = makeTmpDir("any-use-mcp-allow-");
    const forbiddenDir = makeTmpDir("any-use-mcp-forbid-");
    const seen: ActRequest[] = [];

    const driver: AnyDriver = {
      surface: "browser",
      name: "fake-browser",
      capabilities: () => ({
        snapshot: true,
        act: true,
        wait: true,
        screenshot: true,
        targets: true
      }),
      targets: () => [{ target: "browser:chrome:1", surface: "browser", title: "Cloud Report", active: true }],
      snapshot: async () => ({
        text: '- clickable "下载日志" [ref=@e1]',
        treeDiff: false,
        refs: { "@e1": { role: "clickable", name: "下载日志" } },
        nodeCount: 1,
        truncated: false,
        state: { version: 1, entries: [] },
        hiddenCount: 0
      }),
      act: async (_target, req) => {
        seen.push(req);
        return {
          kind: req.kind,
          sideEffectDelivered: "yes",
          downloads: [{ filename: "mcp.zip", path: join(allowedDir, "mcp.zip"), sizeBytes: 512, state: "completed" }],
          data: { clickMethod: "cdp_click_at" }
        };
      },
      wait: async () => ({ satisfied: true, elapsedMs: 1, conditions: ["text"] }),
      screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 1, height: 1 })
    };

    const router = new AnyRouter();
    router.registerDriver(driver);

    const server = createAnyMcpServer(router, { security: { uploadDirs: [allowedDir] } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });

    const okRes = await client.callTool({
      name: "any_act",
      arguments: {
        target: "browser:chrome:1",
        kind: "click",
        text: "下载日志",
        role: "clickable",
        nth: 1,
        expectDownload: true,
        downloadDir: allowedDir,
        downloadTimeoutMs: 10000
      }
    });
    const okText = (okRes.content as Array<{ text: string }>)[0]?.text ?? "{}";
    expect(JSON.parse(okText)).toMatchObject({
      ok: true,
      data: { downloads: [{ filename: "mcp.zip", sizeBytes: 512, state: "completed" }] }
    });
    expect(seen[0]).toMatchObject({
      role: "clickable",
      nth: 1,
      expectDownload: true,
      downloadDir: allowedDir,
      downloadTimeoutMs: 10000
    });

    const deniedRes = await client.callTool({
      name: "any_act",
      arguments: {
        target: "browser:chrome:1",
        kind: "click",
        text: "下载日志",
        expectDownload: true,
        downloadDir: forbiddenDir
      }
    });
    expect(deniedRes.isError).toBe(true);
    const deniedText = (deniedRes.content as Array<{ text: string }>)[0]?.text ?? "{}";
    expect(JSON.parse(deniedText)).toMatchObject({
      ok: false,
      error: { code: "permission_denied" }
    });
  });
});
