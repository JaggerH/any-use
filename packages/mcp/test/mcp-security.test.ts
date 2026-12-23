import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  AnyError,
  AnyRouter,
  createMockRouter,
  type ActSecurityPolicy,
  type AnyDriver,
  type DriverCapabilities
} from "@any-use/core";
import { createAnyMcpServer, type AnyMcpToolResult } from "@any-use/mcp";
import { RemoteDriverProxy, RemoteRelayClient, startRelayServer } from "@any-use/relay";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

async function connect(security?: ActSecurityPolicy): Promise<Client> {
  const server = createAnyMcpServer(
    createMockRouter({ asyncDelayMs: 1 }),
    security !== undefined ? { security } : {}
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "any-use-mcp-security-test", version: "0.1.0" });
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
  const typed = result as AnyMcpToolResult;
  return {
    envelope: JSON.parse(typed.content[0]?.text ?? "{}") as ToolEnvelope,
    isError: typed.isError === true
  };
}

describe("MCP default-safe eval/upload security", () => {
  it("denies eval and upload when createAnyMcpServer has no security option", async () => {
    const client = await connect();
    const target = "browser:chrome:1";

    const evalResult = parseResult(
      await client.callTool({
        name: "any_act",
        arguments: { target, kind: "eval", expression: "document.title" }
      })
    );
    expect(evalResult.isError).toBe(true);
    expect(evalResult.envelope.ok).toBe(false);
    expect(evalResult.envelope.error).toMatchObject({
      code: "permission_denied",
      message: "In-page JS evaluation (eval) is disabled by default.",
      sideEffectDelivered: "no",
      hint: "Start relay/mcp with --allow-eval or set ANY_USE_ALLOW_EVAL=1."
    });

    const uploadResult = parseResult(
      await client.callTool({
        name: "any_act",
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
      hint: "Pass --upload-dir <dir> or set ANY_USE_UPLOAD_DIRS."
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
        name: "any_act",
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
        name: "any_act",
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
          name: "any_act",
          arguments: { target, kind: "upload", selector: "#file-input", paths: [badPath] }
        })
      );
      expect(denied.isError).toBe(true);
      expect(denied.envelope.ok).toBe(false);
      expect(denied.envelope.error?.code).toBe("permission_denied");
      expect(denied.envelope.error?.sideEffectDelivered).toBe("no");
    }
  });

  it("delegates remote:* upload to the remote relay while still enforcing local eval and remote relay uploadDirs fail-closed", async () => {
    const root = mkdtempSync(join(os.tmpdir(), "omni-mcp-remote-upload-"));
    closers.push(async () => rmSync(root, { recursive: true, force: true }));
    const remoteAllowed = join(root, "remote-allowed");
    mkdirSync(remoteAllowed);
    const allowedRemoteFile = join(remoteAllowed, "cover.png");
    const outsideRemoteFile = join(root, "secret.png");
    writeFileSync(allowedRemoteFile, "ok");
    writeFileSync(outsideRemoteFile, "secret");

    // Start a real remote relay server that ONLY whitelists remoteAllowed.
    const relay = await startRelayServer(createMockRouter({ asyncDelayMs: 1 }), {
      host: "127.0.0.1",
      port: 0,
      allowInsecureLocalhost: true,
      security: { allowEval: false, uploadDirs: [remoteAllowed] }
    });
    closers.push(() => relay.close());

    const relayClient = new RemoteRelayClient({ hosts: { cortana: { baseUrl: relay.url } } });
    const proxy = new RemoteDriverProxy(relayClient);
    closers.push(async () => proxy.close());

    const caps: DriverCapabilities = {
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true
    };
    const remoteBrowserDriver: AnyDriver = {
      surface: "browser",
      capabilities: () => caps,
      targets: () => [],
      snapshot: async () => {
        throw new AnyError("unsupported_capability", "unused");
      },
      act: async (target, req) => {
        if (target.remote === undefined) return { kind: req.kind, sideEffectDelivered: "yes" };
        const env = await proxy.act(target, req);
        if (!env.ok) {
          throw new AnyError(env.error.code, env.error.message, {
            retryable: env.error.retryable,
            sideEffectDelivered: env.error.sideEffectDelivered,
            ...(env.error.hint !== undefined ? { hint: env.error.hint } : {})
          });
        }
        return env.data!;
      },
      wait: async () => ({ satisfied: true, elapsedMs: 0, conditions: [] }),
      screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 0, height: 0 })
    };

    // Local MCP server + router have default fail-closed security (allowEval: false, uploadDirs: []).
    const localRouter = new AnyRouter({ security: { allowEval: false, uploadDirs: [] } });
    localRouter.registerDriver(remoteBrowserDriver);
    const server = createAnyMcpServer(localRouter);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "any-use-mcp-remote-upload-test", version: "0.1.0" });
    await client.connect(clientTransport);
    closers.push(async () => {
      await client.close();
      await server.close();
    });

    // Local upload is still denied.
    const localDenied = parseResult(
      await client.callTool({
        name: "any_act",
        arguments: {
          target: "browser:chrome:1",
          kind: "upload",
          selector: "#file-input",
          paths: [allowedRemoteFile]
        }
      })
    );
    expect(localDenied.isError).toBe(true);
    expect(localDenied.envelope.error?.code).toBe("permission_denied");

    // Remote eval is still denied locally (never bypasses allowEval: false).
    const remoteEvalDenied = parseResult(
      await client.callTool({
        name: "any_act",
        arguments: {
          target: "remote:cortana/browser:chrome:1",
          kind: "eval",
          expression: "document.title"
        }
      })
    );
    expect(remoteEvalDenied.isError).toBe(true);
    expect(remoteEvalDenied.envelope.error?.code).toBe("permission_denied");

    // Remote upload inside the remote relay's whitelisted dir succeeds even though local uploadDirs is [].
    const remoteAllowedResult = parseResult(
      await client.callTool({
        name: "any_act",
        arguments: {
          target: "remote:cortana/browser:chrome:1",
          kind: "upload",
          selector: "#file-input",
          paths: [allowedRemoteFile]
        }
      })
    );
    expect(remoteAllowedResult.isError).toBe(false);
    expect(remoteAllowedResult.envelope.ok).toBe(true);
    expect(remoteAllowedResult.envelope.data?.data).toMatchObject({ paths: [allowedRemoteFile] });

    // Remote upload outside the remote relay's whitelisted dir is STILL denied by the remote relay.
    const remoteOutsideDenied = parseResult(
      await client.callTool({
        name: "any_act",
        arguments: {
          target: "remote:cortana/browser:chrome:1",
          kind: "upload",
          selector: "#file-input",
          paths: [outsideRemoteFile]
        }
      })
    );
    expect(remoteOutsideDenied.isError).toBe(true);
    expect(remoteOutsideDenied.envelope.ok).toBe(false);
    expect(remoteOutsideDenied.envelope.error?.code).toBe("permission_denied");

    // Unlisted Windows path is also denied by the remote relay (proves relay remains fail-closed).
    const remoteWinDenied = parseResult(
      await client.callTool({
        name: "any_act",
        arguments: {
          target: "remote:cortana/browser:chrome:1",
          kind: "upload",
          selector: "#file-input",
          paths: ["C:\\Users\\Jagger\\unlisted\\cover.png"]
        }
      })
    );
    expect(remoteWinDenied.isError).toBe(true);
    expect(remoteWinDenied.envelope.ok).toBe(false);
    expect(remoteWinDenied.envelope.error?.code).toBe("permission_denied");
  });
});
