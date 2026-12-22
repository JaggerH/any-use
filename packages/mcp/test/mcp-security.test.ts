import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMockRouter, type ActSecurityPolicy } from "@omni-use/core";
import { createOmniMcpServer, type OmniMcpToolResult } from "@omni-use/mcp";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

async function connect(security?: ActSecurityPolicy): Promise<Client> {
  const server = createOmniMcpServer(
    createMockRouter({ asyncDelayMs: 1 }),
    security !== undefined ? { security } : {}
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "omni-use-mcp-security-test", version: "0.1.0" });
  await client.connect(clientTransport);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

interface ToolEnvelope {
  ok: boolean;
  data?: { ref?: string; data?: Record<string, unknown> };
  error?: { code: string; message: string; sideEffectDelivered?: string; hint?: string };
}

function parseResult(result: unknown): { envelope: ToolEnvelope; isError: boolean } {
  const typed = result as OmniMcpToolResult;
  return {
    envelope: JSON.parse(typed.content[0]?.text ?? "{}") as ToolEnvelope,
    isError: typed.isError === true
  };
}

describe("MCP default-safe eval/upload security", () => {
  it("denies eval and upload when createOmniMcpServer has no security option", async () => {
    const client = await connect();
    const target = "browser:chrome:1";

    const evalResult = parseResult(
      await client.callTool({
        name: "omni_act",
        arguments: { target, kind: "eval", expression: "document.title" }
      })
    );
    expect(evalResult.isError).toBe(true);
    expect(evalResult.envelope.ok).toBe(false);
    expect(evalResult.envelope.error).toMatchObject({
      code: "permission_denied",
      message: "In-page JS evaluation (eval) is disabled by default.",
      sideEffectDelivered: "no",
      hint: "Start relay/mcp with --allow-eval or set OMNI_USE_ALLOW_EVAL=1."
    });

    const uploadResult = parseResult(
      await client.callTool({
        name: "omni_act",
        arguments: {
          target,
          kind: "upload",
          selector: "#file-input",
          paths: ["/tmp/a.pdf"]
        }
      })
    );
    expect(uploadResult.isError).toBe(true);
    expect(uploadResult.envelope.ok).toBe(false);
    expect(uploadResult.envelope.error).toMatchObject({
      code: "permission_denied",
      message: "File upload requires an explicit allowed directory.",
      sideEffectDelivered: "no",
      hint: "Pass --upload-dir <dir> or set OMNI_USE_UPLOAD_DIRS."
    });
  });

  it("allows eval and upload inside uploadDirs and rejects traversal/symlink escapes", async () => {
    const root = mkdtempSync(join(os.tmpdir(), "omni-mcp-security-"));
    closers.push(async () => rmSync(root, { recursive: true, force: true }));
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    mkdirSync(allowed);
    mkdirSync(outside);
    const insideFile = join(allowed, "ok.pdf");
    const outsideFile = join(outside, "secret.pdf");
    writeFileSync(insideFile, "ok");
    writeFileSync(outsideFile, "secret");
    const linkFile = join(allowed, "escape.pdf");
    let fileLinkCreated = true;
    try {
      symlinkSync(outsideFile, linkFile);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "ENOSYS")) {
        fileLinkCreated = false;
      } else {
        throw error;
      }
    }
    const linkDir = join(allowed, "escape-dir");
    symlinkSync(outside, linkDir, process.platform === "win32" ? "junction" : "dir");

    const client = await connect({ allowEval: true, uploadDirs: [allowed] });
    const target = "browser:chrome:1";

    const evalResult = parseResult(
      await client.callTool({
        name: "omni_act",
        arguments: { target, kind: "eval", expression: "document.title" }
      })
    );
    expect(evalResult.isError).toBe(false);
    expect(evalResult.envelope.ok).toBe(true);
    expect(evalResult.envelope.data?.data).toMatchObject({
      tool: "eval",
      value: "Mock Shop — Checkout"
    });

    const uploadResult = parseResult(
      await client.callTool({
        name: "omni_act",
        arguments: { target, kind: "upload", selector: "#file-input", paths: [insideFile] }
      })
    );
    expect(uploadResult.isError).toBe(false);
    expect(uploadResult.envelope.ok).toBe(true);
    expect(uploadResult.envelope.data?.data).toMatchObject({ paths: [insideFile] });

    const badPaths = [
      outsideFile,
      join(allowed, "..", "outside", "secret.pdf"),
      ...(fileLinkCreated ? [linkFile] : []),
      join(linkDir, "secret.pdf")
    ];
    for (const badPath of badPaths) {
      const denied = parseResult(
        await client.callTool({
          name: "omni_act",
          arguments: { target, kind: "upload", selector: "#file-input", paths: [badPath] }
        })
      );
      expect(denied.isError).toBe(true);
      expect(denied.envelope.ok).toBe(false);
      expect(denied.envelope.error?.code).toBe("permission_denied");
      expect(denied.envelope.error?.sideEffectDelivered).toBe("no");
    }
  });
});
