import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnyError,
  AnyRouter,
  createMockRouter,
  type DriverCapabilities,
  type AnyDriver,
  type AnyEnvelope,
  type AnySuccessEnvelope
} from "../src/index.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function unwrap<T>(envelope: AnyEnvelope<T>): AnySuccessEnvelope<T> {
  if (!envelope.ok) throw new Error(`expected ok envelope, got ${envelope.error.code}: ${envelope.error.message}`);
  return envelope;
}

const CAPS: DriverCapabilities = {
  snapshot: true,
  act: true,
  wait: true,
  screenshot: true,
  targets: true
};

function fakeDriver(surface: "browser" | "ios", impl: Partial<AnyDriver> = {}): AnyDriver {
  return {
    surface,
    capabilities: () => CAPS,
    targets: () => [{ target: surface === "browser" ? "browser:chrome" : "ios:sim/udid", surface }],
    snapshot: async () => {
      throw new AnyError("unsupported_capability", "unused");
    },
    act: async () => ({ kind: "click", sideEffectDelivered: "no" }),
    wait: async () => ({ satisfied: true, elapsedMs: 0, conditions: [] }),
    screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 0, height: 0 }),
    ...impl
  };
}

describe("router.targets partial-surface tolerance", () => {
  it("returns ready surfaces plus data.unavailable when another surface fails", async () => {
    const router = new AnyRouter();
    router.registerDriver(fakeDriver("browser"));
    router.registerDriver(
      fakeDriver("ios", {
        capabilities: () => {
          throw new AnyError("unsupported_capability", "iOS device bridge unavailable", {
            hint: "Connect a booted simulator or paired device."
          });
        }
      })
    );

    const envelope = unwrap(await router.targets({ includeCapabilities: true }));
    expect(envelope.data?.targets.map((item) => item.target)).toEqual(["browser:chrome"]);
    expect(envelope.data?.capabilities?.browser).toMatchObject({ act: true });
    expect(envelope.data?.capabilities?.ios).toBeUndefined();
    expect(envelope.data?.unavailable).toEqual({
      ios: {
        code: "unsupported_capability",
        message: "iOS device bridge unavailable",
        hint: "Connect a booted simulator or paired device."
      }
    });

    const explicit = await router.targets({ surface: "ios" });
    expect(explicit.ok).toBe(false);
    if (!explicit.ok) {
      expect(explicit.error.code).toBe("unsupported_capability");
      expect(explicit.error.message).toContain("iOS device bridge unavailable");
    }
  });

  it("omits unavailable when all registered surfaces are healthy", async () => {
    const router = new AnyRouter();
    router.registerDriver(fakeDriver("browser"));
    const envelope = unwrap(await router.targets({}));
    expect(envelope.data?.unavailable).toBeUndefined();
    expect(envelope.data?.targets).toHaveLength(1);
  });
});

describe("router act security policy", () => {
  it("allows eval/upload when no security policy is provided", async () => {
    const router = createMockRouter();
    const evaluated = unwrap(
      await router.act("browser:chrome:1", { kind: "eval", expression: "document.title" })
    );
    expect(evaluated.data?.data).toMatchObject({ tool: "eval", value: "Mock Shop — Checkout" });
  });

  it("denies eval when allowEval is false", async () => {
    const router = createMockRouter({ security: { allowEval: false } });
    const result = await router.act("browser:chrome:1", { kind: "eval", expression: "document.title" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({
        code: "permission_denied",
        message: "In-page JS evaluation (eval) is disabled by default.",
        sideEffectDelivered: "no",
        hint: "Start relay/mcp with --allow-eval or set ANY_USE_ALLOW_EVAL=1."
      });
    }
    const upload = await router.act("browser:chrome:1", {
      kind: "upload",
      selector: "#file",
      paths: ["/tmp/a.pdf"]
    });
    expect(upload.ok).toBe(true);
  });

  it("enforces uploadDirs with traversal and symlink protection", async () => {
    const root = mkdtempSync(join(os.tmpdir(), "omni-security-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    mkdirSync(allowed);
    mkdirSync(outside);
    const insideFile = join(allowed, "ok.txt");
    const outsideFile = join(outside, "secret.txt");
    writeFileSync(insideFile, "ok");
    writeFileSync(outsideFile, "secret");
    const linkFile = join(allowed, "escape.txt");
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

    const router = createMockRouter({ security: { allowEval: true, uploadDirs: [allowed] } });
    const ok = await router.act("browser:chrome:1", {
      kind: "upload",
      selector: "#file",
      paths: [insideFile]
    });
    expect(ok.ok).toBe(true);

    const badPaths = [
      outsideFile,
      join(allowed, "..", "outside", "secret.txt"),
      ...(fileLinkCreated ? [linkFile] : []),
      join(linkDir, "secret.txt"),
      allowed
    ];
    for (const badPath of badPaths) {
      const denied = await router.act("browser:chrome:1", {
        kind: "upload",
        selector: "#file",
        paths: [badPath]
      });
      expect(denied.ok).toBe(false);
      if (!denied.ok) {
        expect(denied.error.code).toBe("permission_denied");
        expect(denied.error.sideEffectDelivered).toBe("no");
      }
    }
  });

  it("denies every upload when uploadDirs is empty", async () => {
    const router = createMockRouter({ security: { allowEval: true, uploadDirs: [] } });
    const denied = await router.act("browser:chrome:1", {
      kind: "upload",
      selector: "#file",
      paths: ["/tmp/a.pdf"]
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error).toMatchObject({
        code: "permission_denied",
        message: "File upload requires an explicit allowed directory.",
        sideEffectDelivered: "no",
        hint: "Pass --upload-dir <dir> or set ANY_USE_UPLOAD_DIRS."
      });
    }
  });

  it("still validates per-path errors when uploadDirs is allowed", async () => {
    const router = new AnyRouter({ security: { allowEval: false, uploadDirs: [] } });
    router.registerDriver(fakeDriver("browser"));
    const denied = await router.act("browser:chrome", { kind: "eval", expression: "1+1" });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe("permission_denied");
  });

  it("delegates remote:* upload whitelist enforcement to the remote relay while still denying local upload and remote eval", async () => {
    const remoteWindowsPath = "C:\\Users\\Jagger\\lili-itchio-upload\\itchio-cover-630x500.png";
    const forwardedActs: Array<{ target: string; req: unknown }> = [];
    const forwardedBatches: Array<{ target: string; req: unknown }> = [];

    const router = new AnyRouter({ security: { allowEval: false, uploadDirs: [] } });
    router.registerDriver(
      fakeDriver("browser", {
        act: async (target, req) => {
          forwardedActs.push({ target: `${target.remote ?? "local"}:${target.surface}`, req });
          return {
            kind: req.kind,
            sideEffectDelivered: "yes",
            data: { paths: req.paths }
          };
        }
      })
    );
    router.setRemoteTargetsProvider({
      hosts: () => ["cortana"],
      targets: async () => ({ ok: true, data: { targets: [] } }),
      batch: async (target, req) => {
        forwardedBatches.push({ target, req });
        return {
          ok: true,
          target,
          data: {
            completed: req.steps.length,
            total: req.steps.length,
            stoppedEarly: false,
            results: req.steps.map((step, index) => ({
              index,
              op: step.op,
              ok: true,
              durationMs: 0
            })),
            totalDurationMs: 0
          }
        };
      }
    });

    // Local upload is STILL denied when local uploadDirs is [].
    const localUpload = await router.act("browser:chrome:15", {
      kind: "upload",
      ref: "@e5",
      paths: [remoteWindowsPath]
    });
    expect(localUpload.ok).toBe(false);
    if (!localUpload.ok) expect(localUpload.error.code).toBe("permission_denied");

    const localBatchUpload = await router.batch("browser:chrome:15", {
      steps: [{ op: "act", request: { kind: "upload", ref: "@e5", paths: [remoteWindowsPath] } }]
    });
    expect(localBatchUpload.ok).toBe(false);
    if (!localBatchUpload.ok) expect(localBatchUpload.error.code).toBe("permission_denied");

    // Remote eval is STILL denied fail-closed when local allowEval is false.
    const remoteEval = await router.act("remote:cortana/browser:chrome:15", {
      kind: "eval",
      expression: "document.title"
    });
    expect(remoteEval.ok).toBe(false);
    if (!remoteEval.ok) expect(remoteEval.error.code).toBe("permission_denied");

    const remoteBatchEval = await router.batch("remote:cortana/browser:chrome:15", {
      steps: [
        { op: "act", request: { kind: "upload", ref: "@e5", paths: [remoteWindowsPath] } },
        { op: "act", request: { kind: "eval", expression: "document.title" } }
      ]
    });
    expect(remoteBatchEval.ok).toBe(false);
    if (!remoteBatchEval.ok) expect(remoteBatchEval.error.code).toBe("permission_denied");
    expect(forwardedActs).toHaveLength(0);
    expect(forwardedBatches).toHaveLength(0);

    // Remote upload via router.act() forwards to the remote driver even with local uploadDirs: [].
    const remoteUpload = unwrap(
      await router.act("remote:cortana/browser:chrome:15", {
        kind: "upload",
        ref: "@e5",
        paths: [remoteWindowsPath]
      })
    );
    expect(remoteUpload.data?.data).toEqual({ paths: [remoteWindowsPath] });
    expect(forwardedActs).toHaveLength(1);

    // Remote upload via router.batch() forwards to the remote relay batch endpoint even with local uploadDirs: [].
    const remoteBatchUpload = unwrap(
      await router.batch("remote:cortana/browser:chrome:15", {
        steps: [{ op: "act", request: { kind: "upload", ref: "@e5", paths: [remoteWindowsPath] } }]
      })
    );
    expect(remoteBatchUpload.data?.completed).toBe(1);
    expect(forwardedBatches).toHaveLength(1);
    expect(forwardedBatches[0]?.target).toBe("remote:cortana/browser:chrome:15");
  });
});
