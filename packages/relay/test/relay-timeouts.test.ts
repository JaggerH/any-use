import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RELAY_ACT_TIMEOUT_MS,
  RELAY_DEFAULT_TIMEOUT_MS,
  RELAY_SNAPSHOT_TIMEOUT_MS,
  RELAY_UPLOAD_TIMEOUT_MS,
  RemoteRelayClient,
  actTimeoutMs,
  snapshotTimeoutMs
} from "../src/index.js";

afterEach(() => {
  vi.useRealTimers();
});

function createHangingFetch(): typeof fetch {
  return ((_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const err = new Error("This operation was aborted");
        err.name = "AbortError";
        reject(err);
      });
    })) as typeof fetch;
}

describe("relay client operation-scaled timeouts", () => {
  it("computes scaled defaults for act(upload), snapshot, act(other), act(expectDownload), and targets", () => {
    expect(RELAY_DEFAULT_TIMEOUT_MS).toBe(30_000);
    expect(RELAY_SNAPSHOT_TIMEOUT_MS).toBe(45_000);
    expect(RELAY_ACT_TIMEOUT_MS).toBe(45_000);
    expect(RELAY_UPLOAD_TIMEOUT_MS).toBe(90_000);

    // /v1/snapshot defaults to 45s and honors explicit client or per-call overrides.
    expect(snapshotTimeoutMs()).toBeGreaterThanOrEqual(45_000);
    expect(snapshotTimeoutMs()).toBe(45_000);
    expect(snapshotTimeoutMs(60_000)).toBe(60_000);
    expect(snapshotTimeoutMs(60_000, 12_000)).toBe(12_000);

    // /v1/act with kind === "upload" enforces a minimum of 90s (with or without stagedFiles).
    expect(actTimeoutMs({ kind: "upload" })).toBeGreaterThanOrEqual(90_000);
    expect(actTimeoutMs({ kind: "upload" })).toBe(90_000);
    expect(actTimeoutMs({ kind: "upload" }, 30_000)).toBe(90_000);
    expect(actTimeoutMs({ kind: "upload" }, 120_000)).toBe(120_000);
    expect(
      actTimeoutMs({
        kind: "upload",
        stagedFiles: [{ name: "img.png", contentBase64: "AA==", sizeBytes: 1 }]
      })
    ).toBe(90_000);

    // /v1/act other actions default to 45s.
    expect(actTimeoutMs({ kind: "click" })).toBe(45_000);
    expect(actTimeoutMs({ kind: "fill" })).toBe(45_000);

    // /v1/act with expectDownload preserves scaled download timeout budget above 45s.
    expect(actTimeoutMs({ kind: "click", expectDownload: true })).toBe(45_000);
    expect(actTimeoutMs({ kind: "click", expectDownload: true, downloadTimeoutMs: 40_000 })).toBe(60_000);
    expect(actTimeoutMs({ kind: "click", expectDownload: true, downloadTimeoutMs: 60_000 })).toBe(80_000);
    expect(actTimeoutMs({ kind: "click", expectDownload: true, downloadTimeoutMs: 120_000 })).toBe(80_000);

    // Explicit per-call timeout override always wins.
    expect(actTimeoutMs({ kind: "upload" }, undefined, 15_000)).toBe(15_000);
    expect(actTimeoutMs({ kind: "click", expectDownload: true, downloadTimeoutMs: 60_000 }, undefined, 150_000)).toBe(
      150_000
    );
  });

  it("applies scaled timeouts end-to-end across targets, snapshot, act(click), act(upload), act(expectDownload), and batch(upload)", async () => {
    vi.useFakeTimers();
    const client = new RemoteRelayClient({
      baseUrl: "http://relay.invalid",
      token: "test-token",
      fetch: createHangingFetch()
    });

    // 1. /v1/targets stays fast at 30_000ms (unchanged).
    let targetsSettled = false;
    const targetsPromise = client.targets("cortana").catch((err: unknown) => {
      targetsSettled = true;
      return err;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(targetsSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const targetsErr = await targetsPromise;
    expect(targetsErr).toMatchObject({
      code: "wait_timeout",
      message: expect.stringContaining("timed out after 30000ms")
    });

    // 2. /v1/snapshot defaults to 45_000ms.
    let snapshotSettled = false;
    const snapshotPromise = client.snapshot("cortana", "browser:chrome:1").catch((err: unknown) => {
      snapshotSettled = true;
      return err;
    });
    await vi.advanceTimersByTimeAsync(44_999);
    expect(snapshotSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const snapshotErr = await snapshotPromise;
    expect(snapshotErr).toMatchObject({
      code: "wait_timeout",
      message: expect.stringContaining("timed out after 45000ms")
    });

    // 3. /v1/act (non-upload) defaults to 45_000ms.
    let clickSettled = false;
    const clickPromise = client
      .act("cortana", "browser:chrome:1", { kind: "click", ref: "@e1" })
      .catch((err: unknown) => {
        clickSettled = true;
        return err;
      });
    await vi.advanceTimersByTimeAsync(44_999);
    expect(clickSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const clickErr = await clickPromise;
    expect(clickErr).toMatchObject({
      code: "wait_timeout",
      message: expect.stringContaining("timed out after 45000ms")
    });

    // 4. /v1/act with kind === "upload" uses >= 90_000ms even without stagedFiles.
    let uploadSettled = false;
    const uploadPromise = client
      .act("cortana", "browser:chrome:1", {
        kind: "upload",
        selector: "input[type=file]",
        paths: ["/tmp/article-image.png"]
      })
      .catch((err: unknown) => {
        uploadSettled = true;
        return err;
      });
    await vi.advanceTimersByTimeAsync(89_999);
    expect(uploadSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const uploadErr = await uploadPromise;
    expect(uploadErr).toMatchObject({
      code: "wait_timeout",
      message: expect.stringContaining("timed out after 90000ms")
    });

    // 5. /v1/act with expectDownload + downloadTimeoutMs scales properly beyond 45_000ms.
    let downloadSettled = false;
    const downloadPromise = client
      .act("cortana", "browser:chrome:1", {
        kind: "click",
        ref: "@e2",
        expectDownload: true,
        downloadTimeoutMs: 45_000
      })
      .catch((err: unknown) => {
        downloadSettled = true;
        return err;
      });
    await vi.advanceTimersByTimeAsync(64_999);
    expect(downloadSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const downloadErr = await downloadPromise;
    expect(downloadErr).toMatchObject({
      code: "wait_timeout",
      message: expect.stringContaining("timed out after 65000ms")
    });

    // 6. /v1/batch with an upload step also enforces >= 90_000ms.
    let batchUploadSettled = false;
    const batchUploadPromise = client
      .batch("cortana", "browser:chrome:1", {
        steps: [{ op: "act", request: { kind: "upload", selector: "input[type=file]", paths: ["/tmp/a.png"] } }]
      })
      .catch((err: unknown) => {
        batchUploadSettled = true;
        return err;
      });
    await vi.advanceTimersByTimeAsync(89_999);
    expect(batchUploadSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const batchUploadErr = await batchUploadPromise;
    expect(batchUploadErr).toMatchObject({
      code: "wait_timeout",
      message: expect.stringContaining("timed out after 90000ms")
    });
  });
});
