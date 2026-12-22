import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  OmniRouter,
  createMockRouter,
  type BatchRequest,
  type BatchResult,
  type OmniEnvelope
} from "../src/index.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe("OmniRouter.batch deterministic local sequences", () => {
  it("executes act/wait/snapshot steps in order and returns per-step data, snapshots and timings", async () => {
    const router = createMockRouter({ asyncDelayMs: 0 });
    try {
      const envelope = await router.batch("desktop:app/Notes", {
        steps: [
          { op: "snapshot", request: { fullTree: true } },
          { op: "act", request: { kind: "click", ref: "@e2" } },
          { op: "wait", request: { text: "Saved", timeoutMs: 100 } },
          { op: "snapshot", request: {} }
        ]
      });
      expect(envelope.ok).toBe(true);
      if (!envelope.ok) return;
      expect(envelope.target).toBe("desktop:app/Notes");
      const result = envelope.data as BatchResult;
      expect(result.total).toBe(4);
      expect(result.completed).toBe(4);
      expect(result.stoppedEarly).toBe(false);
      expect(result.results.map((step) => step.op)).toEqual(["snapshot", "act", "wait", "snapshot"]);
      expect(result.results.map((step) => step.index)).toEqual([0, 1, 2, 3]);
      expect(result.results.every((step) => step.ok)).toBe(true);
      expect(result.results[0]?.snapshot?.text).toContain('button "Save"');
      expect(result.results[1]?.data).toMatchObject({ kind: "click", sideEffectDelivered: "yes" });
      expect(result.results[1]?.snapshot?.text).toContain("Saved");
      expect(result.results[2]?.data).toMatchObject({ satisfied: true, matched: { text: "Saved" } });
      expect(result.results[3]?.snapshot?.text).toContain("Saved");
      expect(typeof result.totalDurationMs).toBe("number");
      for (const step of result.results) expect(typeof step.durationMs).toBe("number");
    } finally {
      await router.close();
    }
  });

  it("stops on the first failing step by default and continues when stopOnError is false", async () => {
    const router = createMockRouter({ asyncDelayMs: 0 });
    try {
      const stopped = await router.batch("desktop:app/Notes", {
        steps: [
          { op: "snapshot", request: {} },
          { op: "act", request: { kind: "teleport" } },
          { op: "snapshot", request: {} }
        ]
      });
      expect(stopped.ok).toBe(true);
      if (!stopped.ok) return;
      const stoppedData = stopped.data as BatchResult;
      expect(stoppedData.total).toBe(3);
      expect(stoppedData.completed).toBe(1);
      expect(stoppedData.stoppedEarly).toBe(true);
      expect(stoppedData.results).toHaveLength(2);
      expect(stoppedData.results[0]?.ok).toBe(true);
      expect(stoppedData.results[1]).toMatchObject({
        index: 1,
        op: "act",
        ok: false,
        error: { code: "invalid_argument" }
      });

      const continued = await router.batch("desktop:app/Notes", {
        stopOnError: false,
        steps: [
          { op: "snapshot", request: {} },
          { op: "act", request: { kind: "teleport" } },
          { op: "snapshot", request: {} }
        ]
      });
      expect(continued.ok).toBe(true);
      if (!continued.ok) return;
      const continuedData = continued.data as BatchResult;
      expect(continuedData.stoppedEarly).toBe(false);
      expect(continuedData.completed).toBe(2);
      expect(continuedData.results).toHaveLength(3);
      expect(continuedData.results[1]?.ok).toBe(false);
      expect(continuedData.results[2]?.ok).toBe(true);
    } finally {
      await router.close();
    }
  });

  it("validates step count (1..20), shape and ops with invalid_argument", async () => {
    const router = createMockRouter({ asyncDelayMs: 0 });
    try {
      const cases: BatchRequest[] = [
        { steps: [] },
        { steps: Array.from({ length: 21 }, () => ({ op: "snapshot" as const, request: {} })) },
        { steps: [{ op: "teleport" as never, request: {} }] },
        { steps: [{ op: "snapshot" as const, request: null as never }] }
      ];
      for (const request of cases) {
        const envelope = await router.batch("desktop:app/Notes", request);
        expect(envelope.ok).toBe(false);
        if (!envelope.ok) expect(envelope.error.code).toBe("invalid_argument");
      }
      const twenty = await router.batch("desktop:app/Notes", {
        steps: Array.from({ length: 20 }, () => ({ op: "wait" as const, request: { text: "Save", timeoutMs: 500 } }))
      });
      expect(twenty.ok).toBe(true);
      if (twenty.ok) expect((twenty.data as BatchResult).completed).toBe(20);
    } finally {
      await router.close();
    }
  });

  it("inherits sessionId/foreground and never bypasses background_unavailable", async () => {
    const router = createMockRouter({ asyncDelayMs: 0 });
    const target = "desktop:app/Notes";
    try {
      const background = await router.batch(target, {
        steps: [{ op: "act", request: { kind: "click", x: 10, y: 10 } }]
      });
      expect(background.ok).toBe(true);
      if (background.ok) {
        const result = background.data as BatchResult;
        expect(result.completed).toBe(0);
        expect(result.stoppedEarly).toBe(true);
        expect(result.results[0]?.error?.code).toBe("background_unavailable");
      }

      const foreground = await router.batch(target, {
        foreground: true,
        steps: [{ op: "act", request: { kind: "click", x: 10, y: 10 } }]
      });
      expect(foreground.ok).toBe(true);
      if (foreground.ok) {
        const result = foreground.data as BatchResult;
        expect(result.completed).toBe(1);
        expect(result.results[0]?.ok).toBe(true);
      }

      router.sessions.acquire(target, { sessionId: "s_owner", foreground: true, ttlMs: 60_000 });
      const wrongSession = await router.batch(target, {
        sessionId: "s_other",
        steps: [{ op: "snapshot", request: {} }]
      });
      expect(wrongSession.ok).toBe(false);
      if (!wrongSession.ok) expect(wrongSession.error.code).toBe("session_conflict");

      const leasedForeground = await router.batch(target, {
        sessionId: "s_owner",
        steps: [{ op: "act", request: { kind: "click", x: 10, y: 10 } }]
      });
      expect(leasedForeground.ok).toBe(true);
      if (leasedForeground.ok) expect((leasedForeground.data as BatchResult).completed).toBe(1);
    } finally {
      await router.close();
    }
  });

  it("enforces eval/upload security gates before executing any step", async () => {
    const root = mkdtempSync(join(os.tmpdir(), "omni-core-batch-security-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    mkdirSync(allowed);
    mkdirSync(outside);
    const okFile = join(allowed, "ok.pdf");
    const badFile = join(outside, "secret.pdf");
    writeFileSync(okFile, "ok");
    writeFileSync(badFile, "secret");

    const denied = createMockRouter({ asyncDelayMs: 0, security: { allowEval: false, uploadDirs: [] } });
    try {
      const evalDenied = await denied.batch("browser:chrome:1", {
        steps: [
          { op: "act", request: { kind: "click", ref: "@e1" } },
          { op: "act", request: { kind: "eval", expression: "document.title" } }
        ]
      });
      expect(evalDenied.ok).toBe(false);
      if (!evalDenied.ok) expect(evalDenied.error.code).toBe("permission_denied");
      const uploadDenied = await denied.batch("browser:chrome:1", {
        steps: [{ op: "act", request: { kind: "upload", selector: "#file", paths: [okFile] } }]
      });
      expect(uploadDenied.ok).toBe(false);
      if (!uploadDenied.ok) expect(uploadDenied.error.code).toBe("permission_denied");
    } finally {
      await denied.close();
    }

    const enabled = createMockRouter({
      asyncDelayMs: 0,
      security: { allowEval: true, uploadDirs: [allowed] }
    });
    try {
      const allowedBatch = await enabled.batch("browser:chrome:1", {
        steps: [
          { op: "act", request: { kind: "eval", expression: "document.title" } },
          { op: "act", request: { kind: "upload", selector: "#file", paths: [okFile] } }
        ]
      });
      expect(allowedBatch.ok).toBe(true);
      if (allowedBatch.ok) expect((allowedBatch.data as BatchResult).completed).toBe(2);

      const escaped = await enabled.batch("browser:chrome:1", {
        steps: [{ op: "act", request: { kind: "upload", selector: "#file", paths: [badFile] } }]
      });
      expect(escaped.ok).toBe(false);
      if (!escaped.ok) expect(escaped.error.code).toBe("permission_denied");
    } finally {
      await enabled.close();
    }
  });

  it("forwards a remote batch whole in one call to the remote provider", async () => {
    const calls: Array<{ target: string; req: BatchRequest }> = [];
    const response: OmniEnvelope<BatchResult> = {
      ok: true,
      target: "remote:box/desktop:app/Notes",
      data: {
        completed: 2,
        total: 2,
        stoppedEarly: false,
        results: [
          { index: 0, op: "snapshot", ok: true, durationMs: 1 },
          { index: 1, op: "act", ok: true, durationMs: 2 }
        ],
        totalDurationMs: 3
      }
    };
    const router = new OmniRouter();
    let localCalled = false;
    router.registerDriver({
      surface: "desktop",
      capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
      targets: () => [],
      snapshot: async () => {
        localCalled = true;
        throw new Error("local driver must not run for remote targets");
      },
      act: async () => {
        localCalled = true;
        throw new Error("local driver must not run for remote targets");
      },
      wait: async () => {
        localCalled = true;
        throw new Error("local driver must not run for remote targets");
      },
      screenshot: async () => {
        localCalled = true;
        throw new Error("local driver must not run for remote targets");
      }
    });
    router.setRemoteTargetsProvider({
      hosts: () => ["box"],
      targets: async () => ({ ok: true, data: { targets: [] } }),
      batch: async (target, req) => {
        calls.push({ target, req });
        return response;
      }
    });
    try {
      const request: BatchRequest = {
        sessionId: "s_remote",
        foreground: true,
        steps: [
          { op: "snapshot", request: { fullTree: true } },
          { op: "act", request: { kind: "click", ref: "@e1" } }
        ]
      };
      const envelope = await router.batch("remote:box/desktop:app/Notes", request);
      expect(envelope).toEqual(response);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.target).toBe("remote:box/desktop:app/Notes");
      expect(calls[0]?.req).toMatchObject({
        sessionId: "s_remote",
        foreground: true,
        steps: request.steps
      });
      expect(localCalled).toBe(false);
    } finally {
      await router.close();
    }
  });
});
