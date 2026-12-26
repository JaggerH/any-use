import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnyRouter,
  REMOTE_UPLOAD_STAGING_DIR_NAME,
  canonicalPath,
  isContainedPath,
  sanitizeStagedFilename,
  type ActRequest,
  type AnyDriver
} from "@any-use/core";
import {
  RelayUploadStager,
  RemoteDriverProxy,
  RemoteRelayClient,
  startRelayServer,
  type RunningRelayServer
} from "@any-use/relay";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createRecordingRouter(captured: ActRequest[]): AnyRouter {
  const router = new AnyRouter();
  const driver: AnyDriver = {
    surface: "browser",
    capabilities: () => ({
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true
    }),
    targets: () => [{ target: "browser:chrome:25", surface: "browser", title: "Vulbox" }],
    snapshot: async () => ({
      text: '- RootWebArea "Vulbox"\n  - file-input "上传图片" [ref=@e122]',
      treeDiff: false,
      refs: { "@e122": { role: "file-input", name: "上传图片", key: "dom:dom-1" } },
      nodeCount: 2,
      truncated: false,
      hiddenCount: 0,
      state: { version: 1, entries: [] }
    }),
    act: async (_target, req) => {
      captured.push(req);
      return {
        kind: req.kind,
        ...(req.ref !== undefined ? { ref: req.ref } : {}),
        sideEffectDelivered: "yes",
        data: { paths: req.paths ?? [] }
      };
    },
    wait: async () => ({ satisfied: true, elapsedMs: 0, conditions: [] }),
    screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 1, height: 1 })
  };
  router.registerDriver(driver);
  return router;
}

describe("Cross-host remote upload staging (/v1/act and /v1/batch) & security boundaries", () => {
  it("stages local client files over /v1/act and /v1/batch into <relayUploadDir>/.any-use-staging/<uuid>/ with exact bytes", async () => {
    const root = makeTempDir("any-use-remote-stage-");
    const clientDir = join(root, "client-pack");
    const relayDir = join(root, "relay-uploads");
    const auditLogPath = join(root, "audit.jsonl");
    mkdirSync(clientDir);
    mkdirSync(relayDir);

    // Binary JPEG-like payload + PNG-like payload to verify exact byte fidelity.
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xde, 0xad, 0xbe, 0xef]);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);
    const jpegPath = join(clientDir, "01-honor-ezviz-webview-capture-ok.jpg");
    const pngPath = join(clientDir, "02-second.png");
    writeFileSync(jpegPath, jpegBytes);
    writeFileSync(pngPath, pngBytes);

    const captured: ActRequest[] = [];
    const stderrLines: string[] = [];
    const running: RunningRelayServer = await startRelayServer(createRecordingRouter(captured), {
      host: "127.0.0.1",
      port: 0,
      allowInsecureLocalhost: true,
      security: { allowEval: false, uploadDirs: [relayDir] },
      auditLogPath,
      auditStderr: (line) => stderrLines.push(line)
    });
    cleanups.push(() => running.close());

    const client = new RemoteRelayClient({
      hosts: { cortana: running.url },
      uploadDirs: [clientDir]
    });
    cleanups.push(() => client.close());
    const proxy = new RemoteDriverProxy(client);

    // 1. Single /v1/act upload
    const actRes = await proxy.act("remote:cortana/browser:chrome:25", {
      kind: "upload",
      ref: "@e122",
      paths: [jpegPath]
    });
    expect(actRes.ok).toBe(true);
    expect(captured).toHaveLength(1);
    const driverActReq = captured[0]!;
    // stagedFiles must NEVER be forwarded to the driver
    expect(driverActReq.stagedFiles).toBeUndefined();
    expect(driverActReq.paths).toHaveLength(1);
    const stagedJpegPath = driverActReq.paths![0]!;
    expect(stagedJpegPath).not.toBe(jpegPath);
    expect(isContainedPath(canonicalPath(join(relayDir, REMOTE_UPLOAD_STAGING_DIR_NAME)), canonicalPath(stagedJpegPath))).toBe(true);
    expect(basename(stagedJpegPath)).toBe("01-honor-ezviz-webview-capture-ok.jpg");
    // File MUST still exist on disk immediately after act returns (for async browser FileReader/XHR)
    expect(existsSync(stagedJpegPath)).toBe(true);
    expect(Buffer.compare(readFileSync(stagedJpegPath), jpegBytes)).toBe(0);

    // 2. /v1/batch upload with multiple files
    const batchRes = await proxy.batch("remote:cortana/browser:chrome:25", {
      postSnapshot: "none",
      steps: [
        {
          op: "act",
          request: {
            kind: "upload",
            ref: "@e122",
            paths: [jpegPath, pngPath]
          }
        }
      ]
    });
    expect(batchRes.ok).toBe(true);
    expect(captured).toHaveLength(2);
    const batchActReq = captured[1]!;
    expect(batchActReq.stagedFiles).toBeUndefined();
    expect(batchActReq.paths).toHaveLength(2);
    expect(Buffer.compare(readFileSync(batchActReq.paths![0]!), jpegBytes)).toBe(0);
    expect(Buffer.compare(readFileSync(batchActReq.paths![1]!), pngBytes)).toBe(0);

    // 3. Audit log & stderr MUST NEVER leak contentBase64
    const jpegBase64 = jpegBytes.toString("base64");
    const pngBase64 = pngBytes.toString("base64");
    const auditText = existsSync(auditLogPath) ? readFileSync(auditLogPath, "utf8") : "";
    const stderrText = stderrLines.join("");
    expect(auditText).toContain("relay_browser_request");
    expect(auditText).not.toContain(jpegBase64);
    expect(auditText).not.toContain(pngBase64);
    expect(stderrText).not.toContain(jpegBase64);
    expect(stderrText).not.toContain(pngBase64);
  });

  it("enforces client whitelist strictly (rejects outside dir, empty whitelist, symlink escape, and directories locally without contacting relay)", async () => {
    const root = makeTempDir("any-use-client-whitelist-");
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    const subdir = join(allowed, "nested-dir");
    mkdirSync(allowed);
    mkdirSync(outside);
    mkdirSync(subdir);
    const insideFile = join(allowed, "ok.jpg");
    const outsideFile = join(outside, "secret.key");
    writeFileSync(insideFile, "ok");
    writeFileSync(outsideFile, "TOP-SECRET-KEY");
    const symlinkEscape = join(allowed, "escape.jpg");
    symlinkSync(outsideFile, symlinkEscape);

    let fetchCalls = 0;
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("relay should never have been contacted for unauthorized local files");
    };

    // Empty client uploadDirs -> permission_denied locally
    const noDirClient = new RemoteRelayClient({
      hosts: { cortana: "http://127.0.0.1:9" },
      stageLocalUploads: true,
      uploadDirs: [],
      fetch: spyFetch
    });
    const deniedEmpty = await noDirClient.act("cortana", "browser:chrome:1", {
      kind: "upload",
      ref: "@e1",
      paths: [insideFile]
    });
    expect(deniedEmpty.ok).toBe(false);
    if (!deniedEmpty.ok) expect(deniedEmpty.error.code).toBe("permission_denied");

    // Client with allowed dir -> rejects outsideFile, traversal, symlinkEscape, and directory
    const scopedClient = new RemoteRelayClient({
      hosts: { cortana: "http://127.0.0.1:9" },
      uploadDirs: [allowed],
      fetch: spyFetch
    });
    for (const bad of [outsideFile, join(allowed, "..", "outside", "secret.key"), symlinkEscape]) {
      const res = await scopedClient.act("cortana", "browser:chrome:1", {
        kind: "upload",
        ref: "@e1",
        paths: [bad]
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("permission_denied");
        expect(res.error.sideEffectDelivered).toBe("no");
      }
    }

    // Batch with unauthorized file also fails locally without network call
    const batchDenied = await scopedClient.batch("cortana", "browser:chrome:1", {
      steps: [{ op: "act", request: { kind: "upload", ref: "@e1", paths: [outsideFile] } }]
    });
    expect(batchDenied.ok).toBe(false);
    if (!batchDenied.ok) expect(batchDenied.error.code).toBe("permission_denied");

    // Directory instead of regular file -> invalid_argument locally
    const dirRes = await scopedClient.act("cortana", "browser:chrome:1", {
      kind: "upload",
      ref: "@e1",
      paths: [subdir]
    });
    expect(dirRes.ok).toBe(false);
    if (!dirRes.ok) expect(dirRes.error.code).toBe("invalid_argument");

    expect(fetchCalls).toBe(0);
  });

  it("denies stagedFiles on relay server when server has no --upload-dir configured (fail-closed)", async () => {
    const root = makeTempDir("any-use-relay-deny-");
    const clientDir = join(root, "client");
    mkdirSync(clientDir);
    const localFile = join(clientDir, "pic.jpg");
    writeFileSync(localFile, "jpg-bytes");

    const captured: ActRequest[] = [];
    const running = await startRelayServer(createRecordingRouter(captured), {
      host: "127.0.0.1",
      port: 0,
      allowInsecureLocalhost: true,
      auditLogPath: false,
      auditStderr: false
      // security.uploadDirs intentionally omitted -> default-deny []
    });
    cleanups.push(() => running.close());

    const client = new RemoteRelayClient({
      hosts: { cortana: running.url },
      uploadDirs: [clientDir]
    });
    cleanups.push(() => client.close());

    const actRes = await client.act("cortana", "browser:chrome:25", {
      kind: "upload",
      ref: "@e122",
      paths: [localFile]
    });
    expect(actRes.ok).toBe(false);
    if (!actRes.ok) {
      expect(actRes.error.code).toBe("permission_denied");
      expect(actRes.error.sideEffectDelivered).toBe("no");
    }

    const batchRes = await client.batch("cortana", "browser:chrome:25", {
      steps: [{ op: "act", request: { kind: "upload", ref: "@e122", paths: [localFile] } }]
    });
    expect(batchRes.ok).toBe(false);
    if (!batchRes.ok) expect(batchRes.error.code).toBe("permission_denied");
    expect(captured).toHaveLength(0);
  });

  it("strictly sanitizes malicious filenames (traversal, backslashes, Windows reserved devices, NUL, oversized) and never escapes .any-use-staging", async () => {
    expect(sanitizeStagedFilename("../../evil.jpg")).toBe("evil.jpg");
    expect(sanitizeStagedFilename("..\\..\\evil.jpg")).toBe("evil.jpg");
    expect(sanitizeStagedFilename("CON.jpg")).toBe("_CON.jpg");
    expect(sanitizeStagedFilename("nul")).toBe("_nul");
    expect(sanitizeStagedFilename("COM1.tar.gz")).toBe("_COM1.tar.gz");
    expect(sanitizeStagedFilename("LPT9.zip")).toBe("_LPT9.zip");
    expect(sanitizeStagedFilename("bad\x00name\n.png")).toBe("bad_name_.png");
    const veryLong = `${"a".repeat(300)}.jpg`;
    const sanitizedLong = sanitizeStagedFilename(veryLong);
    expect(sanitizedLong.length).toBeLessThanOrEqual(128);
    expect(sanitizedLong.endsWith(".jpg")).toBe(true);

    // End-to-end relay staging with hostile names sent over HTTP
    const root = makeTempDir("any-use-hostile-names-");
    const relayDir = join(root, "relay-allowed");
    mkdirSync(relayDir);
    const captured: ActRequest[] = [];
    const running = await startRelayServer(createRecordingRouter(captured), {
      host: "127.0.0.1",
      port: 0,
      allowInsecureLocalhost: true,
      security: { allowEval: false, uploadDirs: [relayDir] },
      auditLogPath: false,
      auditStderr: false
    });
    cleanups.push(() => running.close());

    const rawClient = new RemoteRelayClient({ baseUrl: running.url });
    cleanups.push(() => rawClient.close());
    const content = Buffer.from("safe-bytes");
    const res = await rawClient.act("localhost", "browser:chrome:25", {
      kind: "upload",
      ref: "@e122",
      stagedFiles: [
        { name: "../../evil.jpg", contentBase64: content.toString("base64"), sizeBytes: content.length },
        { name: "..\\..\\evil.jpg", contentBase64: content.toString("base64"), sizeBytes: content.length },
        { name: "CON.jpg", contentBase64: content.toString("base64"), sizeBytes: content.length },
        { name: veryLong, contentBase64: content.toString("base64"), sizeBytes: content.length }
      ]
    });
    expect(res.ok).toBe(true);
    expect(captured).toHaveLength(1);
    const paths = captured[0]!.paths!;
    expect(paths).toHaveLength(4);
    const stagingRoot = canonicalPath(join(relayDir, REMOTE_UPLOAD_STAGING_DIR_NAME));
    for (const staged of paths) {
      expect(isContainedPath(stagingRoot, canonicalPath(staged))).toBe(true);
      expect(Buffer.compare(readFileSync(staged), content)).toBe(0);
    }
    expect(paths.map((p) => basename(p))).toEqual([
      "evil.jpg",
      "evil-2.jpg",
      "_CON.jpg",
      sanitizedLong
    ]);
  });

  it("enforces file size, total size, and HTTP 413 body limits cleanly while allowing staged uploads larger than default maxBodyBytes", async () => {
    const root = makeTempDir("any-use-size-limits-");
    const clientDir = join(root, "client");
    const relayDir = join(root, "relay");
    mkdirSync(clientDir);
    mkdirSync(relayDir);
    const fileA = join(clientDir, "a.bin");
    const fileB = join(clientDir, "b.bin");
    const fileTooBig = join(clientDir, "huge.bin");
    writeFileSync(fileA, Buffer.alloc(600, 0x41));
    writeFileSync(fileB, Buffer.alloc(600, 0x42));
    writeFileSync(fileTooBig, Buffer.alloc(1_500, 0x43));

    const captured: ActRequest[] = [];
    const running = await startRelayServer(createRecordingRouter(captured), {
      host: "127.0.0.1",
      port: 0,
      allowInsecureLocalhost: true,
      security: { allowEval: false, uploadDirs: [relayDir] },
      maxBodyBytes: 512,
      maxUploadBodyBytes: 8_192,
      maxUploadFileBytes: 1_000,
      maxUploadTotalBytes: 1_100,
      auditLogPath: false,
      auditStderr: false
    });
    cleanups.push(() => running.close());

    // Client-side per-file limit
    const limitedClient = new RemoteRelayClient({
      hosts: { cortana: running.url },
      uploadDirs: [clientDir],
      maxUploadFileBytes: 1_000,
      maxUploadTotalBytes: 1_100
    });
    cleanups.push(() => limitedClient.close());

    const overFile = await limitedClient.act("cortana", "browser:chrome:25", {
      kind: "upload",
      ref: "@e1",
      paths: [fileTooBig]
    });
    expect(overFile.ok).toBe(false);
    if (!overFile.ok) expect(overFile.error.code).toBe("invalid_argument");

    // Client-side cumulative total limit across 2 files (600 + 600 > 1100)
    const overTotal = await limitedClient.act("cortana", "browser:chrome:25", {
      kind: "upload",
      ref: "@e1",
      paths: [fileA, fileB]
    });
    expect(overTotal.ok).toBe(false);
    if (!overTotal.ok) expect(overTotal.error.code).toBe("invalid_argument");

    // Single 600-byte file produces >512-byte JSON body (exceeds normal maxBodyBytes=512, under maxUploadBodyBytes=8192) -> SUCCEEDS!
    const validUpload = await limitedClient.act("cortana", "browser:chrome:25", {
      kind: "upload",
      ref: "@e1",
      paths: [fileA]
    });
    expect(validUpload.ok).toBe(true);

    // Non-upload /v1/act exceeding normal maxBodyBytes=512 -> HTTP 413
    const hugeNonUpload = await fetch(`${running.url}/v1/act`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "browser:chrome:25", kind: "type", ref: "@e1", text: "x".repeat(700) })
    });
    expect(hugeNonUpload.status).toBe(413);

    // Server-side per-file limit (bypassing client limit via raw fetch) -> invalid_argument
    const hugeRawPayload = Buffer.alloc(1_200, 0x44);
    const serverOverFile = await fetch(`${running.url}/v1/act`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        target: "browser:chrome:25",
        kind: "upload",
        ref: "@e1",
        stagedFiles: [{ name: "big.bin", contentBase64: hugeRawPayload.toString("base64"), sizeBytes: hugeRawPayload.length }]
      })
    });
    const serverOverJson = (await serverOverFile.json()) as { ok: boolean; error?: { code: string } };
    expect(serverOverJson.ok).toBe(false);
    expect(serverOverJson.error?.code).toBe("invalid_argument");

    // Server-side HTTP 413 when staged upload exceeds maxUploadBodyBytes (8192)
    const overBodyResp = await fetch(`${running.url}/v1/act`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        target: "browser:chrome:25",
        kind: "upload",
        ref: "@e1",
        stagedFiles: [{ name: "huge.bin", contentBase64: "A".repeat(10_000), sizeBytes: 7_500 }]
      })
    });
    expect(overBodyResp.status).toBe(413);
  });

  it("preserves backward-compatible passthrough for remote host paths that do not exist locally", async () => {
    const root = makeTempDir("any-use-remote-passthrough-");
    const relayDir = join(root, "relay-allowed");
    mkdirSync(relayDir);
    // Remote path inside relayDir that does NOT exist on disk (simulates a remote Windows path not on Linux client)
    const remotePath = join(relayDir, "remote-only-artifact.zip");

    const captured: ActRequest[] = [];
    const running = await startRelayServer(createRecordingRouter(captured), {
      host: "127.0.0.1",
      port: 0,
      allowInsecureLocalhost: true,
      security: { allowEval: false, uploadDirs: [relayDir] },
      auditLogPath: false,
      auditStderr: false
    });
    cleanups.push(() => running.close());

    // Client has empty uploadDirs: remote-only path still passes through untouched!
    const client = new RemoteRelayClient({
      hosts: { cortana: running.url },
      stageLocalUploads: true,
      uploadDirs: []
    });
    cleanups.push(() => client.close());

    const res = await client.act("cortana", "browser:chrome:25", {
      kind: "upload",
      ref: "@e122",
      paths: [remotePath]
    });
    expect(res.ok).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.paths).toEqual([remotePath]);
    expect(captured[0]!.stagedFiles).toBeUndefined();
  });

  it("retains staged files during TTL for browser async reads, auto-cleans after TTL expires, and sweeps stale dirs on startup", async () => {
    const root = makeTempDir("any-use-staging-ttl-");
    const relayDir = join(root, "relay-allowed");
    const stagingRoot = join(relayDir, REMOTE_UPLOAD_STAGING_DIR_NAME);
    const staleDir = join(stagingRoot, "stale-leftover-uuid");
    const freshDir = join(stagingRoot, "fresh-leftover-uuid");
    mkdirSync(staleDir, { recursive: true });
    mkdirSync(freshDir, { recursive: true });
    writeFileSync(join(staleDir, "old.jpg"), "old");
    writeFileSync(join(freshDir, "new.jpg"), "new");
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(staleDir, oldTime, oldTime);

    const stager = new RelayUploadStager({
      uploadDirs: [relayDir],
      ttlMs: 120
    });
    cleanups.push(() => stager.close());

    // Startup sweep removed stale dir but preserved fresh dir
    expect(existsSync(staleDir)).toBe(false);
    expect(existsSync(freshDir)).toBe(true);

    const payload = Buffer.from("async-browser-upload-data");
    const [stagedPath] = stager.stageFiles([
      { name: "evidence.png", contentBase64: payload.toString("base64"), sizeBytes: payload.length }
    ]);
    expect(stagedPath).toBeDefined();
    // Immediately after staging (and after a short delay < TTL), file MUST still exist on disk
    expect(existsSync(stagedPath!)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(existsSync(stagedPath!)).toBe(true);
    expect(Buffer.compare(readFileSync(stagedPath!), payload)).toBe(0);

    // After TTL expires, timer automatically deletes staged file and its UUID directory
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(existsSync(stagedPath!)).toBe(false);
    expect(existsSync(dirname(stagedPath!))).toBe(false);
  });
});
