import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMockRouter } from "@any-use/core";
import { RemoteRelayClient, startRelayServer, type RunningRelayServer } from "@any-use/relay";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

async function start(options: Parameters<typeof startRelayServer>[1] = {}): Promise<RemoteRelayClient> {
  const running: RunningRelayServer = await startRelayServer(createMockRouter({ asyncDelayMs: 1 }), {
    host: "127.0.0.1",
    port: 0,
    allowInsecureLocalhost: true,
    ...options
  });
  closers.push(() => running.close());
  return new RemoteRelayClient({ baseUrl: running.url });
}

describe("relay default-safe eval/upload security", () => {
  it("denies eval and upload when no security options are provided", async () => {
    const client = await start();
    const target = "browser:chrome:1";

    const evalResult = await client.act("localhost", target, {
      kind: "eval",
      expression: "document.title"
    });
    expect(evalResult.ok).toBe(false);
    if (!evalResult.ok) {
      expect(evalResult.error).toMatchObject({
        code: "permission_denied",
        message: "In-page JS evaluation (eval) is disabled by default.",
        sideEffectDelivered: "no",
        hint: "Start relay/mcp with --allow-eval or set ANY_USE_ALLOW_EVAL=1."
      });
    }

    const uploadResult = await client.act("localhost", target, {
      kind: "upload",
      selector: "#file-input",
      paths: ["/tmp/a.pdf"]
    });
    expect(uploadResult.ok).toBe(false);
    if (!uploadResult.ok) {
      expect(uploadResult.error).toMatchObject({
        code: "permission_denied",
        message: "File upload requires an explicit allowed directory.",
        sideEffectDelivered: "no",
        hint: "Pass --upload-dir <dir> or set ANY_USE_UPLOAD_DIRS."
      });
    }
  });

  it("allows eval with allowEval:true and enforces uploadDirs including traversal/symlink checks", async () => {
    const root = mkdtempSync(join(os.tmpdir(), "omni-relay-security-"));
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

    const client = await start({ security: { allowEval: true, uploadDirs: [allowed] } });
    const target = "browser:chrome:1";

    const evaluated = await client.act("localhost", target, {
      kind: "eval",
      expression: "document.title"
    });
    expect(evaluated.ok).toBe(true);
    if (evaluated.ok) {
      expect(evaluated.data?.data).toMatchObject({ tool: "eval", value: "Mock Shop — Checkout" });
    }

    const uploaded = await client.act("localhost", target, {
      kind: "upload",
      selector: "#file-input",
      paths: [insideFile]
    });
    expect(uploaded.ok).toBe(true);
    if (uploaded.ok) expect(uploaded.data?.data).toMatchObject({ paths: [insideFile] });

    const badPaths = [
      outsideFile,
      join(allowed, "..", "outside", "secret.pdf"),
      ...(fileLinkCreated ? [linkFile] : []),
      join(linkDir, "secret.pdf")
    ];
    for (const badPath of badPaths) {
      const denied = await client.act("localhost", target, {
        kind: "upload",
        selector: "#file-input",
        paths: [badPath]
      });
      expect(denied.ok).toBe(false);
      if (!denied.ok) {
        expect(denied.error.code).toBe("permission_denied");
        expect(denied.error.sideEffectDelivered).toBe("no");
      }
    }

    const batchDenied = await client.batch("localhost", target, {
      steps: [
        {
          op: "act",
          request: {
            kind: "upload",
            selector: "#file-input",
            paths: [outsideFile]
          }
        }
      ]
    });
    expect(batchDenied.ok).toBe(false);
    if (!batchDenied.ok) {
      expect(batchDenied.error.code).toBe("permission_denied");
      expect(batchDenied.error.sideEffectDelivered).toBe("no");
    }
  });
});
