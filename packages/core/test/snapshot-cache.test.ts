import { describe, expect, it } from "vitest";
import {
  OmniError,
  OmniRouter,
  SnapshotCache,
  buildSnapshot,
  createMockRouter,
  type ActRequest,
  type ActResult,
  type DriverCapabilities,
  type OmniDriver,
  type SnapshotBuildResult,
  type SnapshotRequestOptions
} from "../src/index.js";

function tree(name: string): SnapshotBuildResult {
  return buildSnapshot([
    {
      role: "window",
      name: "Notes",
      children: [{ role: "button", name, key: "save" }]
    }
  ]);
}

interface CountingDriver extends OmniDriver {
  snapshotCalls: number;
  actCalls: number;
  waitCalls: number;
  emitChange(target?: string): void;
  setActHandler(handler: (req: ActRequest) => ActResult): void;
}

function countingDriver(surface: "browser" | "desktop" = "desktop"): CountingDriver {
  const caps: DriverCapabilities = {
    snapshot: true,
    act: true,
    wait: true,
    screenshot: true,
    targets: true
  };
  let actHandler: ((req: ActRequest) => ActResult) | null = null;
  const listeners = new Set<(target?: string) => void>();
  const driver: CountingDriver = {
    surface,
    snapshotCalls: 0,
    actCalls: 0,
    waitCalls: 0,
    capabilities: () => caps,
    targets: () => [],
    snapshot: async (_target, opts: SnapshotRequestOptions = {}) => {
      driver.snapshotCalls += 1;
      void opts;
      return tree(`Save-${driver.snapshotCalls}`);
    },
    act: async (_target, req) => {
      driver.actCalls += 1;
      if (actHandler !== null) return actHandler(req);
      return {
        kind: req.kind,
        sideEffectDelivered: "yes",
        snapshot: tree(`Updated-${driver.actCalls}`)
      };
    },
    wait: async () => {
      driver.waitCalls += 1;
      return { satisfied: true, elapsedMs: 0, conditions: ['text="x"'] };
    },
    screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 1, height: 1 }),
    onTargetChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emitChange: (target?: string) => {
      for (const listener of listeners) listener(target);
    },
    setActHandler: (handler) => {
      actHandler = handler;
    }
  };
  return driver;
}

function unwrapOk<T>(result: { ok: boolean; data?: T; error?: unknown }): T {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.error)}`);
  return result.data as T;
}

describe("SnapshotCache (bounded LRU)", () => {
  it("serves unexpired entries and expires them after the TTL", () => {
    let now = 1_000;
    const cache = new SnapshotCache({ ttlMs: 500, now: () => now });
    const first = tree("A");
    cache.set("desktop:app/Notes", {}, first);
    expect(cache.get("desktop:app/Notes", {})).toBe(first);
    expect(cache.stats().hits).toBe(1);
    now += 499;
    expect(cache.get("desktop:app/Notes", {})).toBe(first);
    now += 2;
    expect(cache.get("desktop:app/Notes", {})).toBeNull();
    expect(cache.size).toBe(0);
  });

  it("keeps filter variants separate and bounds entries per target", () => {
    const cache = new SnapshotCache({ maxEntriesPerTarget: 2, ttlMs: 10_000 });
    const target = "desktop:app/Notes";
    cache.set(target, { query: "a" }, tree("A"));
    cache.set(target, { query: "b" }, tree("B"));
    expect(cache.get(target, { query: "a" })).not.toBeNull();
    // Touch "a" so "b" becomes the oldest variant.
    cache.set(target, { query: "c" }, tree("C"));
    expect(cache.get(target, { query: "a" })).not.toBeNull();
    expect(cache.get(target, { query: "c" })).not.toBeNull();
    expect(cache.get(target, { query: "b" })).toBeNull();
    expect(cache.size).toBe(2);
    expect(cache.stats().evictions).toBeGreaterThanOrEqual(1);
  });

  it("evicts least-recently-used targets past maxTargets and invalidates by target", () => {
    const cache = new SnapshotCache({ maxTargets: 2, ttlMs: 10_000 });
    cache.set("desktop:app/A", {}, tree("A"));
    cache.set("desktop:app/B", {}, tree("B"));
    expect(cache.get("desktop:app/A", {})).not.toBeNull();
    cache.set("desktop:app/C", {}, tree("C"));
    expect(cache.get("desktop:app/B", {})).toBeNull();
    expect(cache.get("desktop:app/A", {})).not.toBeNull();
    expect(cache.get("desktop:app/C", {})).not.toBeNull();
    expect(cache.targetCount).toBe(2);

    cache.invalidate("desktop:app/A");
    expect(cache.get("desktop:app/A", {})).toBeNull();
    expect(cache.get("desktop:app/C", {})).not.toBeNull();
    cache.invalidateAll();
    expect(cache.size).toBe(0);
  });

  it("setDefault refreshes the default variant and drops other query variants", () => {
    const cache = new SnapshotCache({ ttlMs: 10_000 });
    const target = "desktop:app/Notes";
    cache.set(target, {}, tree("Old"));
    cache.set(target, { query: "save" }, tree("Query"));
    const fresh = tree("Fresh");
    cache.setDefault(target, fresh);
    expect(cache.get(target, {})).toBe(fresh);
    expect(cache.get(target, { query: "save" })).toBeNull();
    expect(cache.size).toBe(1);
  });
});

describe("OmniRouter snapshot cache integration", () => {
  it("hits memory in 0ms for identical snapshots and reports cache metadata", async () => {
    const driver = countingDriver();
    const router = new OmniRouter();
    router.registerDriver(driver);
    try {
      const first = await router.snapshot("desktop:app/Notes");
      expect(first.ok).toBe(true);
      expect(driver.snapshotCalls).toBe(1);
      if (!first.ok) return;
      const second = await router.snapshot("desktop:app/Notes");
      expect(second.ok).toBe(true);
      expect(driver.snapshotCalls).toBe(1);
      if (!second.ok) return;
      expect(second.snapshot?.text).toBe(first.snapshot?.text);
      expect(second.data).toMatchObject({
        meta: { cacheHit: true },
        timingsMs: { total: 0, cacheHit: true }
      });
      expect(router.snapshotCacheStats().hits).toBe(1);
    } finally {
      await router.close();
    }
  });

  it("keeps filter variants separate, and noCache/fullTree force fresh scans and invalidate", async () => {
    const driver = countingDriver();
    const router = new OmniRouter();
    router.registerDriver(driver);
    try {
      await router.snapshot("desktop:app/Notes");
      await router.snapshot("desktop:app/Notes", { query: "save" });
      expect(driver.snapshotCalls).toBe(2);
      await router.snapshot("desktop:app/Notes");
      await router.snapshot("desktop:app/Notes", { query: "save" });
      expect(driver.snapshotCalls).toBe(2);

      const noCache = await router.snapshot("desktop:app/Notes", { noCache: true });
      expect(noCache.ok).toBe(true);
      expect(driver.snapshotCalls).toBe(3);
      if (noCache.ok) expect(noCache.data?.meta).toBeUndefined();

      // noCache invalidated the target cache, so a normal snapshot rescans.
      const afterNoCache = await router.snapshot("desktop:app/Notes");
      expect(afterNoCache.ok).toBe(true);
      expect(driver.snapshotCalls).toBe(4);

      const fullTree = await router.snapshot("desktop:app/Notes", { fullTree: true });
      expect(fullTree.ok).toBe(true);
      expect(driver.snapshotCalls).toBe(5);
      if (fullTree.ok) expect(fullTree.snapshot?.treeDiff).toBe(false);
      const afterFull = await router.snapshot("desktop:app/Notes");
      expect(afterFull.ok).toBe(true);
      expect(driver.snapshotCalls).toBe(6);
    } finally {
      await router.close();
    }
  });

  it("honors the short TTL window via the injected clock", async () => {
    let now = 10_000;
    const driver = countingDriver();
    const router = new OmniRouter({
      now: () => now,
      snapshotCacheTtlMs: 100,
      snapshotCacheStore: { load: () => ({}), save: () => {} }
    });
    router.registerDriver(driver);
    try {
      await router.snapshot("desktop:app/Notes");
      now += 50;
      const hit = await router.snapshot("desktop:app/Notes");
      expect(hit.ok).toBe(true);
      if (hit.ok) expect(hit.data?.meta).toEqual({ cacheHit: true });
      expect(driver.snapshotCalls).toBe(1);
      now += 51;
      const expired = await router.snapshot("desktop:app/Notes");
      expect(expired.ok).toBe(true);
      expect(driver.snapshotCalls).toBe(2);
    } finally {
      await router.close();
    }
  });

  it("refreshes default cache from act postSnapshot and invalidates query variants", async () => {
    const driver = countingDriver();
    const router = new OmniRouter();
    router.registerDriver(driver);
    try {
      await router.snapshot("desktop:app/Notes");
      await router.snapshot("desktop:app/Notes", { query: "save" });
      expect(driver.snapshotCalls).toBe(2);

      const acted = await router.act("desktop:app/Notes", { kind: "click", ref: "@e1" });
      expect(acted.ok).toBe(true);
      expect(driver.actCalls).toBe(1);

      const cached = await router.snapshot("desktop:app/Notes");
      expect(cached.ok).toBe(true);
      if (!cached.ok) return;
      expect(cached.snapshot?.text).toContain("Updated-1");
      expect(cached.data?.meta).toEqual({ cacheHit: true });
      expect(cached.data?.timingsMs).toEqual({ total: 0, cacheHit: true });
      expect(driver.snapshotCalls).toBe(2);

      // Query variant was invalidated by the postSnapshot refresh.
      const query = await router.snapshot("desktop:app/Notes", { query: "save" });
      expect(query.ok).toBe(true);
      expect(driver.snapshotCalls).toBe(3);
    } finally {
      await router.close();
    }
  });

  it("invalidates on writes without postSnapshot, on wait, and on errors, but keeps cache on No change", async () => {
    const driver = countingDriver();
    const router = new OmniRouter();
    router.registerDriver(driver);
    try {
      await router.snapshot("desktop:app/Notes");
      expect(driver.snapshotCalls).toBe(1);

      driver.setActHandler((req) => ({
        kind: req.kind,
        sideEffectDelivered: "yes",
        message: "clicked without snapshot"
      }));
      const acted = await router.act("desktop:app/Notes", { kind: "click", ref: "@e1" });
      expect(acted.ok).toBe(true);
      const afterAct = await router.snapshot("desktop:app/Notes");
      expect(afterAct.ok).toBe(true);
      if (afterAct.ok) expect(afterAct.data?.meta).toBeUndefined();
      expect(driver.snapshotCalls).toBe(2);

      driver.setActHandler((req) => ({
        kind: req.kind,
        sideEffectDelivered: "no",
        message: "No change in accessibility tree"
      }));
      const unchanged = await router.act("desktop:app/Notes", { kind: "click", ref: "@e1" });
      expect(unchanged.ok).toBe(true);
      const afterUnchanged = await router.snapshot("desktop:app/Notes");
      expect(afterUnchanged.ok).toBe(true);
      if (afterUnchanged.ok) expect(afterUnchanged.data?.meta).toEqual({ cacheHit: true });
      expect(driver.snapshotCalls).toBe(2);

      const waited = await router.wait("desktop:app/Notes", { text: "x", timeoutMs: 10 });
      expect(waited.ok).toBe(true);
      await router.snapshot("desktop:app/Notes");
      expect(driver.snapshotCalls).toBe(3);

      driver.setActHandler((req) => {
        throw new OmniError("internal_error", `boom ${req.kind}`, { sideEffectDelivered: "maybe" });
      });
      const failed = await router.act("desktop:app/Notes", { kind: "click", ref: "@e1" });
      expect(failed.ok).toBe(false);
      await router.snapshot("desktop:app/Notes");
      expect(driver.snapshotCalls).toBe(4);
    } finally {
      await router.close();
    }
  });

  it("invalidates cached target immediately on upstream change events (target-scoped)", async () => {
    const driver = countingDriver("browser");
    const router = new OmniRouter();
    router.registerDriver(driver);
    try {
      await router.snapshot("browser:chrome:1");
      await router.snapshot("browser:chrome:2");
      expect(driver.snapshotCalls).toBe(2);
      await router.snapshot("browser:chrome:1");
      expect(driver.snapshotCalls).toBe(2);

      driver.emitChange("browser:chrome:1");
      const afterEvent = await router.snapshot("browser:chrome:1");
      expect(afterEvent.ok).toBe(true);
      if (afterEvent.ok) expect(afterEvent.data?.meta).toBeUndefined();
      expect(driver.snapshotCalls).toBe(3);

      // Unrelated target stays cached.
      const other = await router.snapshot("browser:chrome:2");
      expect(other.ok).toBe(true);
      if (other.ok) expect(other.data?.meta).toEqual({ cacheHit: true });
      expect(driver.snapshotCalls).toBe(3);

      driver.emitChange();
      const allInvalidated = await router.snapshot("browser:chrome:2");
      expect(allInvalidated.ok).toBe(true);
      expect(driver.snapshotCalls).toBe(4);
    } finally {
      await router.close();
    }
  });

  it("stays bounded with maxTargets and works through createMockRouter", async () => {
    const driver = countingDriver("browser");
    const router = new OmniRouter({ snapshotCacheMaxTargets: 2 });
    router.registerDriver(driver);
    try {
      await router.snapshot("browser:chrome:1");
      await router.snapshot("browser:chrome:2");
      await router.snapshot("browser:chrome:3");
      expect(router.snapshotCacheStats().targets).toBeLessThanOrEqual(2);
      const evicted = await router.snapshot("browser:chrome:1");
      expect(evicted.ok).toBe(true);
      expect(driver.snapshotCalls).toBe(4);
    } finally {
      await router.close();
    }

    const mockRouter = createMockRouter({ asyncDelayMs: 5 });
    try {
      const first = await mockRouter.snapshot("desktop:app/Notes");
      expect(first.ok).toBe(true);
      const second = await mockRouter.snapshot("desktop:app/Notes");
      expect(second.ok).toBe(true);
      if (second.ok) {
        expect(second.data?.meta).toEqual({ cacheHit: true });
        expect(second.data?.timingsMs).toEqual({ total: 0, cacheHit: true });
      }
    } finally {
      await mockRouter.close();
    }
  });
});
