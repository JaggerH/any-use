import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createMobileMcpCaller } from "@omni-use/driver-android";
import { createChromeDevtoolsMcpCaller } from "@omni-use/driver-browser";
import { createOpenComputerUseMcpCaller } from "@omni-use/driver-desktop";

const FAKE_MCP_SCRIPT = `process.stderr.write("fake-upstream-noise mobile-mcp 1.0.23 server running on stdio...\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === "initialize") {
      const version = msg.params && msg.params.protocolVersion ? msg.params.protocolVersion : "2024-11-05";
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo: { name: "fake-upstream", version: "0.0.0" }
        }
      }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [{ name: "probe_tool", description: "probe", inputSchema: { type: "object", properties: {} } }]
        }
      }) + "\\n");
    } else if (msg.method === "tools/call") {
      process.stderr.write("fake-upstream-noise tool call\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "{\\"ok\\":true}" }] }
      }) + "\\n");
    } else if (msg.id !== undefined && msg.id !== null) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "not found" }
      }) + "\\n");
    }
  }
});
`;

interface ProbeCaller {
  (name: string, args?: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

async function runProbe(create: (scriptPath: string) => Promise<ProbeCaller>): Promise<void> {
  const dir = mkdtempSync(join(os.tmpdir(), "omni-mcp-stderr-"));
  const script = join(dir, "fake-mcp.mjs");
  writeFileSync(script, FAKE_MCP_SCRIPT, "utf8");
  const writes: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  try {
    const caller = await create(script);
    const result = await caller("probe_tool", {});
    expect(result).toBeTruthy();
    await caller.close();
  } finally {
    spy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
  expect(writes.join("")).not.toContain("fake-upstream-noise");
}

describe("MCP stdio callers silence child stderr", () => {
  it("pipes mobile-mcp stderr instead of inheriting it", async () => {
    await runProbe((script) =>
      createMobileMcpCaller({ command: process.execPath, args: [], prefixArgs: [script] })
    );
  });

  it("pipes chrome-devtools-mcp stderr instead of inheriting it", async () => {
    await runProbe((script) =>
      createChromeDevtoolsMcpCaller({ command: process.execPath, args: [], prefixArgs: [script] })
    );
  });

  it("pipes open-computer-use stderr instead of inheriting it", async () => {
    await runProbe((script) =>
      createOpenComputerUseMcpCaller({ command: process.execPath, args: [script] })
    );
  });
});
