import type { SnapshotBuildResult } from "./tree.js";

/** Snapshot request fields that select a cached snapshot variant. */
export interface SnapshotCacheFilters {
  query?: string;
  interactive?: boolean;
  maxNodes?: number;
  maxDepth?: number;
  rootRef?: string;
}

export interface SnapshotCacheOptions {
  /** Maximum number of targets kept in memory (LRU eviction). Default: 64. */
  maxTargets?: number;
  /** Maximum cached variants (filters) per target. Default: 32. */
  maxEntriesPerTarget?: number;
  /** Alias for maxEntriesPerTarget. */
  maxVariantsPerTarget?: number;
  /** Short window TTL in ms; refreshed on get/set. Default: 2000. */
  ttlMs?: number;
  /** Injectable clock (tests). Defaults to Date.now. */
  now?: () => number;
}

export interface SnapshotCacheStats {
  targets: number;
  entries: number;
  hits: number;
  misses: number;
  evictions: number;
  invalidations: number;
  maxTargets: number;
  maxEntriesPerTarget: number;
  ttlMs: number;
}

interface CacheEntry {
  result: SnapshotBuildResult;
  expiresAt: number;
}

export const DEFAULT_SNAPSHOT_CACHE_MAX_TARGETS = 64;
export const DEFAULT_SNAPSHOT_CACHE_ENTRIES_PER_TARGET = 32;
export const DEFAULT_SNAPSHOT_CACHE_TTL_MS = 2_000;

/** Normalize snapshot filter options into a stable variant key. */
export function snapshotFilterKey(opts: SnapshotCacheFilters = {}): string {
  const filters = {
    interactive: opts.interactive === true,
    query: (opts.query ?? "").trim().toLowerCase(),
    maxNodes: opts.maxNodes ?? null,
    maxDepth: opts.maxDepth ?? null,
    rootRef: (opts.rootRef ?? "").trim()
  };
  return JSON.stringify(filters);
}

/** Default variant key (no filters). */
export const DEFAULT_SNAPSHOT_VARIANT_KEY = snapshotFilterKey({});

export function snapshotCacheKey(target: string, opts: SnapshotCacheFilters = {}): string {
  return `${target}|${snapshotFilterKey(opts)}`;
}

/**
 * Lightweight bounded LRU cache of recent snapshot results.
 *
 * It stores the last snapshot build result (text/refs/state) per
 * `(target, filter tuple)` for a short TTL so repeated observations on an
 * unchanged target can be served in 0ms without touching the upstream driver.
 * Writes and explicit invalidation evict entries immediately.
 */
export class SnapshotCache {
  private targets = new Map<string, Map<string, CacheEntry>>();
  private readonly maxTargets: number;
  private readonly maxEntriesPerTarget: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private invalidations = 0;

  constructor(options: SnapshotCacheOptions = {}) {
    this.maxTargets = Math.max(1, Math.trunc(options.maxTargets ?? DEFAULT_SNAPSHOT_CACHE_MAX_TARGETS));
    this.maxEntriesPerTarget = Math.max(
      1,
      Math.trunc(
        options.maxEntriesPerTarget ??
          options.maxVariantsPerTarget ??
          DEFAULT_SNAPSHOT_CACHE_ENTRIES_PER_TARGET
      )
    );
    this.ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_SNAPSHOT_CACHE_TTL_MS);
    this.now = options.now ?? (() => Date.now());
  }

  keyFor(opts: SnapshotCacheFilters = {}): string {
    return snapshotFilterKey(opts);
  }

  defaultKey(): string {
    return DEFAULT_SNAPSHOT_VARIANT_KEY;
  }

  /** Look up a non-expired cached snapshot, touching LRU order. */
  get(target: string, opts: SnapshotCacheFilters = {}): SnapshotBuildResult | null {
    const variants = this.targets.get(target);
    if (variants === undefined) {
      this.misses += 1;
      return null;
    }
    const variantKey = snapshotFilterKey(opts);
    const entry = variants.get(variantKey);
    if (entry === undefined) {
      this.misses += 1;
      return null;
    }
    if (this.ttlMs === 0 || entry.expiresAt <= this.now()) {
      variants.delete(variantKey);
      if (variants.size === 0) this.targets.delete(target);
      this.misses += 1;
      return null;
    }
    // LRU touch: re-insert at the end of both maps.
    variants.delete(variantKey);
    variants.set(variantKey, entry);
    this.targets.delete(target);
    this.targets.set(target, variants);
    this.hits += 1;
    return entry.result;
  }

  /** Store a snapshot result for `(target, filters)` and refresh its TTL. */
  set(target: string, opts: SnapshotCacheFilters, result: SnapshotBuildResult): void {
    if (this.ttlMs === 0) return;
    let variants = this.targets.get(target);
    if (variants === undefined) {
      variants = new Map<string, CacheEntry>();
      this.targets.set(target, variants);
    } else {
      this.targets.delete(target);
      this.targets.set(target, variants);
    }
    const variantKey = snapshotFilterKey(opts);
    variants.delete(variantKey);
    variants.set(variantKey, { result, expiresAt: this.now() + this.ttlMs });
    while (variants.size > this.maxEntriesPerTarget) {
      const oldest = variants.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      variants.delete(oldest);
      this.evictions += 1;
    }
    while (this.targets.size > this.maxTargets) {
      const oldestTarget = this.targets.keys().next().value as string | undefined;
      if (oldestTarget === undefined) break;
      this.targets.delete(oldestTarget);
      this.evictions += 1;
    }
  }

  /**
   * Refresh the default (unfiltered) snapshot variant and drop every other
   * query/filter variant for that target. Used after an act returns a fresh
   * postSnapshot.
   */
  setDefault(target: string, result: SnapshotBuildResult): void {
    if (this.ttlMs === 0) {
      this.invalidate(target);
      return;
    }
    let dropped = 0;
    const existing = this.targets.get(target);
    if (existing !== undefined) dropped = existing.size;
    this.targets.delete(target);
    if (dropped > 0) this.invalidations += dropped;
    this.set(target, {}, result);
  }

  /** Return whether a fresh entry exists for the given filters. */
  has(target: string, opts: SnapshotCacheFilters = {}): boolean {
    const variants = this.targets.get(target);
    if (variants === undefined) return false;
    const entry = variants.get(snapshotFilterKey(opts));
    if (entry === undefined) return false;
    if (this.ttlMs === 0 || entry.expiresAt <= this.now()) {
      variants.delete(snapshotFilterKey(opts));
      if (variants.size === 0) this.targets.delete(target);
      return false;
    }
    return true;
  }

  /** Invalidate every cached variant for one target. */
  invalidate(target: string): void {
    const variants = this.targets.get(target);
    if (variants === undefined) return;
    this.invalidations += variants.size;
    this.targets.delete(target);
  }

  /** Invalidate all variants for a target except the given variant key. */
  invalidateVariants(target: string, keepVariantKey?: string): void {
    const variants = this.targets.get(target);
    if (variants === undefined) return;
    if (keepVariantKey === undefined) {
      this.invalidate(target);
      return;
    }
    for (const key of [...variants.keys()]) {
      if (key !== keepVariantKey) {
        variants.delete(key);
        this.invalidations += 1;
      }
    }
    if (variants.size === 0) this.targets.delete(target);
  }

  invalidateAll(): void {
    let removed = 0;
    for (const variants of this.targets.values()) removed += variants.size;
    this.invalidations += removed;
    this.targets.clear();
  }

  clear(): void {
    this.targets.clear();
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
    this.invalidations = 0;
  }

  /** Remove expired entries eagerly (memory hygiene). */
  prune(): void {
    const now = this.now();
    for (const [target, variants] of this.targets) {
      for (const [key, entry] of variants) {
        if (this.ttlMs === 0 || entry.expiresAt <= now) variants.delete(key);
      }
      if (variants.size === 0) this.targets.delete(target);
    }
  }

  get size(): number {
    let count = 0;
    for (const variants of this.targets.values()) count += variants.size;
    return count;
  }

  get targetCount(): number {
    return this.targets.size;
  }

  stats(): SnapshotCacheStats {
    return {
      targets: this.targets.size,
      entries: this.size,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      invalidations: this.invalidations,
      maxTargets: this.maxTargets,
      maxEntriesPerTarget: this.maxEntriesPerTarget,
      ttlMs: this.ttlMs
    };
  }
}
