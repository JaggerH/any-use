import { randomBytes } from "node:crypto";
import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, statSync, writeSync
} from "node:fs";
import { dirname } from "node:path";
import { OmniError } from "./errors.js";
import { formatTarget, parseTarget, type ParsedTarget } from "./target.js";

export interface SessionLease {
  sessionId: string;
  target: string;
  owner?: string;
  acquiredAt: number;
  expiresAt: number;
  ttlMs: number;
}

export interface LeaseStore {
  load(): SessionLease[]; save(leases: SessionLease[]): void;
  /** Optional cross-process critical section spanning load -> mutate -> save. */
  transaction?<T>(fn: () => T): T;
}

export class MemoryLeaseStore implements LeaseStore {
  private leases: SessionLease[] = [];

  load(): SessionLease[] { return this.leases.map((lease) => ({ ...lease })); }

  save(leases: SessionLease[]): void { this.leases = leases.map((lease) => ({ ...lease })); }

  transaction<T>(fn: () => T): T { return fn(); }
}

function isLease(value: unknown): value is SessionLease {
  if (typeof value !== "object" || value === null) return false; const v = value as Record<string, unknown>; return (
    typeof v.sessionId === "string" &&
    typeof v.target === "string" &&
    typeof v.acquiredAt === "number" &&
    typeof v.expiresAt === "number" &&
    typeof v.ttlMs === "number" &&
    (v.owner === undefined || typeof v.owner === "string")
  );
}

const LOCK_STALE_MS = 10_000; const LOCK_TIMEOUT_MS = 10_000;

function sleepSync(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/** JSON file-backed lease store with cross-process locking, atomic writes and mtime cache. */
export class FileLeaseStore implements LeaseStore {
  private cache: { stamp: string; leases: SessionLease[] } | null = null;

  constructor(readonly filePath: string) {}

  private stamp(): string | null {
    try {
      const stat = statSync(this.filePath);
      return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    } catch { return null; }
  }

  load(): SessionLease[] {
    const stamp = this.stamp();
    if (stamp === null) return [];
    if (this.cache !== null && this.cache.stamp === stamp) return this.cache.leases;
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch { return []; }
    let parsed: unknown; try {
      parsed = JSON.parse(raw) as unknown;
    } catch (error) {
      throw new OmniError("internal_error", `Lease state file "${this.filePath}" is corrupt or truncated.`, {
        hint: "Restore the file from backup or remove it to reset leases explicitly.", cause: error
      });
    }
    const leasesRaw =
      typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { leases?: unknown }).leases)
        ? ((parsed as { leases: unknown[] }).leases)
        : null;
    if (leasesRaw === null || !leasesRaw.every(isLease)) {
      throw new OmniError("internal_error", `Lease state file "${this.filePath}" has an invalid schema.`, {
        hint: "Restore the file from backup or remove it to reset leases explicitly."
      });
    }
    const leases = leasesRaw.map((lease) => ({ ...lease })); this.cache = { stamp, leases }; return leases;
  }

  save(leases: SessionLease[]): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const body = `${JSON.stringify({ version: 1, leases }, null, 2)}\n`;
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    const fd = openSync(tmp, "w"); try {
      writeSync(fd, body, 0, "utf8"); fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, this.filePath);
    const stamp = this.stamp();
    if (stamp !== null) this.cache = { stamp, leases: leases.map((lease) => ({ ...lease })) };
  }

  transaction<T>(fn: () => T): T {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const lockDir = `${this.filePath}.lock`;
    const start = Date.now(); for (;;) {
      try {
        mkdirSync(lockDir);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code; if (code !== "EEXIST") throw error; try {
          const stat = statSync(lockDir); if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
            try {
              rmdirSync(lockDir);
            } catch {
              /* raced with another reclaimer */
            }
            continue;
          }
        } catch {
          /* lock disappeared between EEXIST and stat */
          continue;
        }
        if (Date.now() - start > LOCK_TIMEOUT_MS) {
          throw new OmniError("internal_error", `Timed out waiting for lease lock "${lockDir}".`, {
            retryable: true, sideEffectDelivered: "no"
          });
        }
        sleepSync(5);
      }
    }
    this.cache = null; try {
      return fn();
    } finally {
      try {
        rmdirSync(lockDir);
      } catch {
        /* already released */
      }
    }
  }
}

export const DEFAULT_SESSION_TTL_MS = 5 * 60_000;

export interface SessionLeaseManagerOptions {
  store?: LeaseStore;
  now?: () => number;
  defaultTtlMs?: number;
}

export interface AcquireOptions {
  sessionId?: string;
  owner?: string;
  ttlMs?: number;
}

export interface ReleaseOptions {
  target?: string;
  sessionId?: string; force?: boolean;
}

export interface StatusOptions {
  target?: string;
  sessionId?: string;
}

function canonicalTarget(target: string | ParsedTarget): string {
  return typeof target === "string" ? formatTarget(parseTarget(target)) : formatTarget(target);
}

/**
 * Prevents multiple agents from trampling the same target at once.
 * Leases are keyed by target and identified by sessionId with a TTL.
 * Uses an indexed in-memory view over the store and cross-process locking
 * for mutations when the store supports it.
 */
export class SessionLeaseManager {
  private readonly store: LeaseStore;
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private loadedRef: SessionLease[] | null = null;
  private readonly bySession = new Map<string, SessionLease>();
  private readonly byTarget = new Map<string, SessionLease>();
  private readonly canonicalCache = new Map<string, string>();

    constructor(options: SessionLeaseManagerOptions = {}) {
    this.store = options.store ?? new MemoryLeaseStore();
    this.now = options.now ?? (() => Date.now());
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  private canonical(target: string | ParsedTarget): string {
    if (typeof target !== "string") return formatTarget(target);
    let cached = this.canonicalCache.get(target);
        if (cached === undefined) {
      cached = formatTarget(parseTarget(target));
      if (this.canonicalCache.size > 2048) this.canonicalCache.clear();
      this.canonicalCache.set(target, cached);
    }
    return cached;
  }

  private reload(force: boolean): void {
    const all = this.store.load();
    if (!force && all === this.loadedRef) return;
    this.loadedRef = all;
    this.bySession.clear();
    this.byTarget.clear();
    for (const lease of all) { this.bySession.set(lease.sessionId, lease); this.byTarget.set(lease.target, lease); }
  }

  private pruneExpired(now: number): boolean {
    let removed = false; for (const [sessionId, lease] of this.bySession) {
            if (lease.expiresAt <= now) {
        this.bySession.delete(sessionId);
        const current = this.byTarget.get(lease.target);
        if (current !== undefined && current.sessionId === sessionId) this.byTarget.delete(lease.target);
        removed = true;
      }
    }
    return removed;
  }

  private activeByTarget(target: string, now: number): SessionLease | undefined {
    const lease = this.byTarget.get(target);
    if (lease === undefined) return undefined;
        if (lease.expiresAt <= now) {
      this.byTarget.delete(target);
      if (this.bySession.get(lease.sessionId) === lease) this.bySession.delete(lease.sessionId);
      return undefined;
    }
    return lease;
  }

  private activeBySession(sessionId: string, now: number): SessionLease | undefined {
    const lease = this.bySession.get(sessionId);
    if (lease === undefined) return undefined;
        if (lease.expiresAt <= now) {
      this.bySession.delete(sessionId);
      if (this.byTarget.get(lease.target) === lease) this.byTarget.delete(lease.target);
      return undefined;
    }
    return lease;
  }

    private saveIndex(): void {
    const leases = [...this.bySession.values()].map((lease) => ({ ...lease }));
    this.store.save(leases);
    this.loadedRef = leases;
  }

  private withLock<T>(fn: () => T): T { return this.store.transaction !== undefined ? this.store.transaction(fn) : fn(); }

  acquire(target: string | ParsedTarget, opts: AcquireOptions = {}): SessionLease {
    const canonical = this.canonical(target); const ttlMs = opts.ttlMs ?? this.defaultTtlMs;
    if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new OmniError("invalid_argument", `ttlMs must be a positive number, got ${String(ttlMs)}`);
    }
    const sessionId =
      opts.sessionId !== undefined && opts.sessionId.trim() !== ""
        ? opts.sessionId.trim()
        : `s_${randomBytes(4).toString("hex")}`;
    return this.withLock(() => {
      this.reload(true); const now = this.now(); this.pruneExpired(now); const existingTarget = this.byTarget.get(canonical);
      if (existingTarget !== undefined && existingTarget.sessionId !== sessionId) {
        const owner = existingTarget.owner !== undefined ? ` (owner: ${existingTarget.owner})` : "";
        throw new OmniError(
          "session_conflict",
          `Target "${canonical}" is already leased by session "${existingTarget.sessionId}"${owner}.`,
          {
            retryable: true, hint: "Wait for the lease to expire, release it via session release, or coordinate with the owner session."
          }
        );
      }
      const existingSession = this.bySession.get(sessionId); if (existingSession !== undefined && existingSession.target !== canonical) {
        throw new OmniError(
          "session_conflict",
          `Session "${sessionId}" already holds a lease on "${existingSession.target}".`,
          { hint: "Release the existing lease before acquiring another target." }
        );
      }
      const lease: SessionLease = {
        sessionId, target: canonical, acquiredAt: existingTarget?.acquiredAt ?? now, expiresAt: now + ttlMs, ttlMs
      }; if (opts.owner !== undefined && opts.owner.trim() !== "") lease.owner = opts.owner.trim(); this.bySession.set(sessionId, lease); this.byTarget.set(canonical, lease); this.saveIndex(); return { ...lease };
    });
  }

  release(opts: ReleaseOptions): SessionLease {
    if (opts.target === undefined && opts.sessionId === undefined) {
      throw new OmniError("invalid_argument", "session release requires a target or a sessionId", {
        hint: "Pass target (e.g. browser:chrome:1) or sessionId (e.g. s_ab12cd34)."
      });
    }
    const target = opts.target !== undefined ? this.canonical(opts.target) : undefined; return this.withLock(() => {
      this.reload(true);
      const now = this.now();
      this.pruneExpired(now);
      let lease: SessionLease | undefined;
      if (opts.sessionId !== undefined) {
        lease = this.bySession.get(opts.sessionId); if (lease === undefined) {
          throw new OmniError("not_found", `No active lease found for session "${opts.sessionId}".`);
        }
        if (target !== undefined && lease.target !== target) {
          throw new OmniError(
            "session_conflict",
            `Session "${opts.sessionId}" holds a lease on "${lease.target}", not "${target}".`
          );
        }
      } else {
        lease = target !== undefined ? this.byTarget.get(target) : undefined
        if (lease === undefined) {
          throw new OmniError("not_found", `No active lease found for target "${target ?? ""}".`);
        }
        if (opts.force !== true) {
          throw new OmniError(
            "session_conflict",
            `Releasing target "${target ?? ""}" requires the owning sessionId or force: true.`,
            {
              retryable: false,
              hint: `Pass the owning sessionId ("${lease.sessionId}") or force: true.`
            }
          );
        }
      }
      const removed = lease as SessionLease;
      this.bySession.delete(removed.sessionId);
      if (this.byTarget.get(removed.target) === removed) this.byTarget.delete(removed.target);
      this.saveIndex();
      return { ...removed };
    });
  }

    list(): SessionLease[] {
    this.reload(false);
    const now = this.now();
    const out: SessionLease[] = [];
    for (const lease of this.bySession.values()) if (lease.expiresAt > now) out.push({ ...lease });
    return out;
  }

  status(query: string | StatusOptions): SessionLease | null {
    const opts: StatusOptions = typeof query === "string" ? { target: query } : query;
        if (opts.target === undefined && opts.sessionId === undefined) {
      throw new OmniError("invalid_argument", "session status requires a target or a sessionId");
    }
    const target = opts.target !== undefined ? this.canonical(opts.target) : undefined; this.reload(false); const now = this.now();
        if (opts.sessionId !== undefined) {
      const lease = this.activeBySession(opts.sessionId, now);
      if (lease === undefined) return null;
      if (target !== undefined && lease.target !== target) return null;
      return { ...lease };
    }
    const lease = target !== undefined ? this.activeByTarget(target, now) : undefined
    return lease !== undefined ? { ...lease } : null;
  }

  /**
   * Throws session_conflict when `rawTarget` is leased by a different session.
   * Returns the matching lease (or null when the target is unleased).
   */
  checkAccess(rawTarget: string | ParsedTarget, sessionId?: string): SessionLease | null {
    const canonical = this.canonical(rawTarget);
    this.reload(false);
    const lease = this.activeByTarget(canonical, this.now());
    if (lease === undefined) return null;
    if (sessionId !== undefined && lease.sessionId === sessionId) return { ...lease };
    const owner = lease.owner !== undefined ? ` (owner: ${lease.owner})` : "";
    throw new OmniError(
      "session_conflict",
      `Target "${canonical}" is leased by session "${lease.sessionId}"${owner}.`,
      {
        retryable: true, hint: "Pass that sessionId (acquire a lease via session) after the current owner releases it, or target another surface."
      }
    );
  }
}
