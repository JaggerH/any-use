import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnyError,
  AnyRouter,
  DEFAULT_FOREGROUND_SESSION_TTL_MS,
  DEFAULT_SESSION_TTL_MS,
  FileLeaseStore,
  MemoryLeaseStore,
  SessionLeaseManager
} from "@any-use/core";

describe("SessionLeaseManager", () => {
  it("acquires, lists, reports status and releases leases", () => {
    const manager = new SessionLeaseManager();
    const lease = manager.acquire("browser:chrome:1", { owner: "agent-a", ttlMs: 10_000 });
    expect(lease.sessionId).toMatch(/^s_[0-9a-f]{8}$/);
    expect(lease.target).toBe("browser:chrome:1");
    expect(lease.owner).toBe("agent-a");
    expect(lease.expiresAt - lease.acquiredAt).toBe(10_000);

    expect(manager.list()).toEqual([lease]);
    expect(manager.status("browser:chrome:1")).toEqual(lease);
    expect(manager.status({ sessionId: lease.sessionId })).toEqual(lease);
    expect(manager.status({ target: "browser:chrome:1", sessionId: "s_other" })).toBeNull();

    const released = manager.release({ sessionId: lease.sessionId });
    expect(released).toEqual(lease);
    expect(manager.list()).toEqual([]);
    expect(manager.status("browser:chrome:1")).toBeNull();
  });

  it("records the foreground policy on leases with background default and 60s default TTL for foreground leases", () => {
    let now = 50_000;
    const manager = new SessionLeaseManager({ now: () => now });
    const background = manager.acquire("browser:chrome:1", { sessionId: "s_bg" });
    expect(background.foreground).toBe(false);
    expect(background.ttlMs).toBe(DEFAULT_SESSION_TTL_MS);
    expect(background.ttlMs).toBe(300_000);
    expect(background.expiresAt - background.acquiredAt).toBe(300_000);

    const foreground = manager.acquire("browser:edge", { sessionId: "s_fg", foreground: true });
    expect(foreground.foreground).toBe(true);
    expect(foreground.ttlMs).toBe(DEFAULT_FOREGROUND_SESSION_TTL_MS);
    expect(foreground.ttlMs).toBe(60_000);
    expect(foreground.expiresAt - foreground.acquiredAt).toBe(60_000);

    // Explicit ttlMs still overrides the default for foreground leases.
    const customFg = manager.acquire("desktop:app/Notes", { sessionId: "s_fg_custom", foreground: true, ttlMs: 15_000 });
    expect(customFg.ttlMs).toBe(15_000);
    expect(customFg.expiresAt - customFg.acquiredAt).toBe(15_000);

    const status = manager.status({ sessionId: "s_fg" });
    expect(status?.foreground).toBe(true);
    expect(manager.list().find((lease) => lease.sessionId === "s_bg")?.foreground).toBe(false);

    const renewed = manager.acquire("browser:edge", { sessionId: "s_fg", foreground: false });
    expect(renewed.foreground).toBe(false);
    expect(renewed.ttlMs).toBe(300_000);
  });

  it("propagates foreground lease policy to router.screenshot unless explicitly overridden", async () => {
    const received: Array<{ foreground?: boolean }> = [];
    const router = new AnyRouter();
    router.registerDriver({
      surface: "browser",
      capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
      targets: () => [{ target: "browser:chrome:1", surface: "browser" }],
      snapshot: async () => ({ text: "", treeDiff: false, refs: {}, nodeCount: 0, truncated: false, state: { version: 1, entries: [] }, hiddenCount: 0 }),
      act: async () => ({ kind: "click", sideEffectDelivered: "yes" }),
      wait: async () => ({ satisfied: true, elapsedMs: 0, conditions: [] }),
      screenshot: async (_target, req = {}) => {
        received.push({ foreground: req.foreground });
        return { data: "", mimeType: "image/png", format: "png", width: 1, height: 1 };
      }
    });

    await router.screenshot("browser:chrome:1");
    expect(received.at(-1)).toEqual({ foreground: undefined });

    await router.session({ op: "acquire", target: "browser:chrome:1", sessionId: "s_shot_fg", foreground: true });
    await router.screenshot("browser:chrome:1", { sessionId: "s_shot_fg" });
    expect(received.at(-1)).toEqual({ foreground: true });

    await router.screenshot("browser:chrome:1", { sessionId: "s_shot_fg", foreground: false });
    expect(received.at(-1)).toEqual({ foreground: false });
  });

  it("supports releasing by target and rejects invalid release requests", () => {
    const manager = new SessionLeaseManager();
    manager.acquire("browser:chrome:1");
    expect(manager.release({ target: "browser:chrome:1" }).target).toBe("browser:chrome:1");

    expect(() => manager.release({})).toThrowError(AnyError);
    try {
      manager.release({});
    } catch (error) {
      expect((error as AnyError).code).toBe("invalid_argument");
    }

    try {
      manager.release({ sessionId: "s_missing" });
      expect.unreachable("expected not_found");
    } catch (error) {
      expect((error as AnyError).code).toBe("not_found");
    }

    try {
      manager.release({ target: "browser:chrome:1" });
      expect.unreachable("expected not_found");
    } catch (error) {
      expect((error as AnyError).code).toBe("not_found");
    }
  });

  it("rejects concurrent leases on the same target and allows renewal by the owner", () => {
    let now = 1_000;
    const manager = new SessionLeaseManager({ now: () => now });
    const first = manager.acquire("browser:chrome:1", { sessionId: "s_owner", owner: "agent-a", ttlMs: 500 });
    expect(first.sessionId).toBe("s_owner");

    try {
      manager.acquire("browser:chrome:1", { sessionId: "s_other", owner: "agent-b" });
      expect.unreachable("expected session_conflict");
    } catch (error) {
      expect(error).toBeInstanceOf(AnyError);
      const omni = error as AnyError;
      expect(omni.code).toBe("session_conflict");
      expect(omni.retryable).toBe(true);
      expect(omni.sideEffectDelivered).toBe("no");
      expect(omni.message).toContain("s_owner");
      expect(omni.message).toContain("agent-a");
      expect(omni.hint).toBeDefined();
    }

    now = 1_200;
    const renewed = manager.acquire("browser:chrome:1", { sessionId: "s_owner", ttlMs: 500 });
    expect(renewed.expiresAt).toBe(1_700);
    expect(manager.list()).toHaveLength(1);

    try {
      manager.acquire("desktop:app/Notes", { sessionId: "s_owner" });
      expect.unreachable("expected session_conflict for second target");
    } catch (error) {
      expect((error as AnyError).code).toBe("session_conflict");
    }
  });

  it("expires leases after their TTL and lets another session take over", () => {
    let now = 10_000;
    const manager = new SessionLeaseManager({ now: () => now });
    manager.acquire("browser:chrome:1", { sessionId: "s_one", ttlMs: 1_000 });

    now = 10_999;
    expect(manager.list()).toHaveLength(1);
    expect(() => manager.acquire("browser:chrome:1", { sessionId: "s_two" })).toThrowError(AnyError);

    now = 11_000;
    expect(manager.list()).toEqual([]);
    expect(manager.status("browser:chrome:1")).toBeNull();
    const next = manager.acquire("browser:chrome:1", { sessionId: "s_two" });
    expect(next.sessionId).toBe("s_two");
  });

  it("enforces checkAccess for leased targets while permitting the lease owner", () => {
    const manager = new SessionLeaseManager();
    expect(manager.checkAccess("browser:chrome:1")).toBeNull();

    const lease = manager.acquire("browser:chrome:1", { sessionId: "s_owner" });
    expect(manager.checkAccess("browser:chrome:1", "s_owner")).toEqual(lease);

    for (const sessionId of [undefined, "s_intruder"]) {
      try {
        manager.checkAccess("browser:chrome:1", sessionId);
        expect.unreachable("expected session_conflict");
      } catch (error) {
        expect((error as AnyError).code).toBe("session_conflict");
        expect((error as AnyError).message).toContain("s_owner");
      }
    }
  });

  it("rejects invalid targets and TTLs", () => {
    const manager = new SessionLeaseManager();
    expect(() => manager.acquire("browser:firefox")).toThrowError(AnyError);
    expect(() => manager.acquire("browser:chrome:1", { ttlMs: 0 })).toThrowError(AnyError);
    expect(() => manager.acquire("browser:chrome:1", { ttlMs: -5 })).toThrowError(AnyError);
    expect(() => manager.status({})).toThrowError(AnyError);
  });

  it("persists leases through FileLeaseStore across manager instances", () => {
    const dir = mkdtempSync(join(tmpdir(), "omni-session-"));
    const file = join(dir, "nested", "sessions.json");
    try {
      const storeA = new FileLeaseStore(file);
      const managerA = new SessionLeaseManager({ store: storeA });
      const lease = managerA.acquire("desktop:app/Notes", { sessionId: "s_file", owner: "cli" });

      const managerB = new SessionLeaseManager({ store: new FileLeaseStore(file) });
      expect(managerB.list()).toEqual([lease]);
      expect(managerB.status("desktop:app/Notes")).toEqual(lease);
      managerB.release({ sessionId: "s_file" });
      expect(managerA.list()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tolerates corrupt lease files", () => {
    const dir = mkdtempSync(join(tmpdir(), "omni-session-corrupt-"));
    const file = join(dir, "sessions.json");
    try {
      const store = new MemoryLeaseStore();
      const lease = new SessionLeaseManager({ store }).acquire("browser:edge");
      store.save([lease]);
      expect(store.load()).toEqual([lease]);
      expect(new FileLeaseStore(file).load()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
