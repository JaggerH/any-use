import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { OmniError, badArg, omniErr } from "./errors.js";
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
  load(): SessionLease[];
  save(leases: SessionLease[]): void;
  transaction?<T>(fn: () => T): T;
}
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
  sessionId?: string;
  force?: boolean;
}
export interface StatusOptions {
  target?: string;
  sessionId?: string;
}

export class MemoryLeaseStore implements LeaseStore {
  private leases: SessionLease[] = [];
  load = () => this.leases.map((l) => ({ ...l }));
  save = (leases: SessionLease[]) => void (this.leases = leases.map((l) => ({ ...l })));
  transaction = <T>(fn: () => T) => fn();
}

const isLease = (v: unknown): v is SessionLease => {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.sessionId === "string" &&
    typeof r.target === "string" &&
    typeof r.acquiredAt === "number" &&
    typeof r.expiresAt === "number" &&
    typeof r.ttlMs === "number" &&
    (r.owner === undefined || typeof r.owner === "string")
  );
};

const LOCK_MS = 10_000;
const sleepSync = (ms: number) =>
  void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const conflictErr = (target: string, l: SessionLease, hint: string) =>
  new OmniError(
    "session_conflict",
    `Target "${target}" leased by "${l.sessionId}"${l.owner ? ` (owner: ${l.owner})` : ""}.`,
    {
      retryable: true,
      hint,
    },
  );

export class FileLeaseStore implements LeaseStore {
  private cache: [string, SessionLease[]] | null = null;
  constructor(readonly filePath: string) {}
  private stamp() {
    try {
      const s = statSync(this.filePath);
      return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
    } catch {
      return null;
    }
  }

  load(): SessionLease[] {
    const stamp = this.stamp();
    if (!stamp) return [];
    if (this.cache?.[0] === stamp) return this.cache[1];
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (cause) {
      throw new OmniError("internal_error", `Lease file "${this.filePath}" corrupt.`, { cause });
    }
    const list =
      typeof parsed === "object" &&
      parsed !== null &&
      Array.isArray((parsed as { leases?: unknown }).leases)
        ? (parsed as { leases: unknown[] }).leases
        : null;
    if (!list?.every(isLease))
      throw omniErr("internal_error", `Lease file "${this.filePath}" invalid.`);
    const leases = list.map((l) => ({ ...l }));
    return (this.cache = [stamp, leases])[1];
  }

  save(leases: SessionLease[]) {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    const fd = openSync(tmp, "w");
    try {
      writeSync(fd, `${JSON.stringify({ version: 1, leases }, null, 2)}\n`, 0, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.filePath);
    const stamp = this.stamp();
    if (stamp) this.cache = [stamp, leases.map((l) => ({ ...l }))];
  }

  transaction<T>(fn: () => T): T {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const lockDir = `${this.filePath}.lock`;
    const start = Date.now();
    for (;;) {
      try {
        mkdirSync(lockDir);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        try {
          if (Date.now() - statSync(lockDir).mtimeMs > LOCK_MS) {
            try {
              rmdirSync(lockDir);
            } catch {}
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() - start > LOCK_MS)
          throw new OmniError("internal_error", `Timed out on lock "${lockDir}".`, {
            retryable: true,
            sideEffectDelivered: "no",
          });
        sleepSync(5);
      }
    }
    this.cache = null;
    try {
      return fn();
    } finally {
      try {
        rmdirSync(lockDir);
      } catch {}
    }
  }
}

export const DEFAULT_SESSION_TTL_MS = 5 * 60_000;

export class SessionLeaseManager {
  private store: LeaseStore;
  private now: () => number;
  private defaultTtlMs: number;
  private loadedRef: SessionLease[] | null = null;
  private bySession = new Map<string, SessionLease>();
  private byTarget = new Map<string, SessionLease>();
  private canonCache = new Map<string, string>();

  constructor(opts: SessionLeaseManagerOptions = {}) {
    this.store = opts.store ?? new MemoryLeaseStore();
    this.now = opts.now ?? (() => Date.now());
    this.defaultTtlMs = opts.defaultTtlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  private canon(target: string | ParsedTarget) {
    if (typeof target !== "string") return formatTarget(target);
    let c = this.canonCache.get(target);
    if (c === undefined) {
      c = formatTarget(parseTarget(target));
      if (this.canonCache.size > 2048) this.canonCache.clear();
      this.canonCache.set(target, c);
    }
    return c;
  }

  private reload(force: boolean) {
    const all = this.store.load();
    if (!force && all === this.loadedRef) return;
    this.loadedRef = all;
    this.bySession.clear();
    this.byTarget.clear();
    for (const l of all) {
      this.bySession.set(l.sessionId, l);
      this.byTarget.set(l.target, l);
    }
  }

  private drop(l: SessionLease) {
    this.bySession.delete(l.sessionId);
    if (this.byTarget.get(l.target) === l) this.byTarget.delete(l.target);
  }

  private active(map: Map<string, SessionLease>, key: string, now: number) {
    const l = map.get(key);
    return !l ? undefined : l.expiresAt <= now ? (this.drop(l), undefined) : l;
  }

  private withTx<T>(fn: (now: number) => T): T {
    const run = () => {
      this.reload(true);
      const now = this.now();
      for (const l of this.bySession.values()) if (l.expiresAt <= now) this.drop(l);
      return fn(now);
    };
    return this.store.transaction ? this.store.transaction(run) : run();
  }

  private saveIdx() {
    const leases = [...this.bySession.values()].map((l) => ({ ...l }));
    this.store.save(leases);
    this.loadedRef = leases;
  }

  acquire(target: string | ParsedTarget, opts: AcquireOptions = {}): SessionLease {
    const canonical = this.canon(target);
    const ttlMs = opts.ttlMs ?? this.defaultTtlMs;
    if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0)
      throw badArg(`Invalid ttlMs ${String(ttlMs)}`);
    const sessionId = opts.sessionId?.trim() || `s_${randomBytes(4).toString("hex")}`;
    return this.withTx((now) => {
      const exT = this.byTarget.get(canonical);
      if (exT && exT.sessionId !== sessionId)
        throw conflictErr(canonical, exT, "Wait for expiry or release.");
      const exS = this.bySession.get(sessionId);
      if (exS && exS.target !== canonical)
        throw omniErr("session_conflict", `Session "${sessionId}" holds "${exS.target}".`);
      const owner = opts.owner?.trim();
      const lease: SessionLease = {
        sessionId,
        target: canonical,
        acquiredAt: exT?.acquiredAt ?? now,
        expiresAt: now + ttlMs,
        ttlMs,
        ...(owner ? { owner } : {}),
      };
      this.bySession.set(sessionId, lease);
      this.byTarget.set(canonical, lease);
      this.saveIdx();
      return { ...lease };
    });
  }

  release(opts: ReleaseOptions): SessionLease {
    if (opts.target === undefined && opts.sessionId === undefined)
      throw badArg("release requires target or sessionId");
    const target = opts.target !== undefined ? this.canon(opts.target) : undefined;
    return this.withTx(() => {
      let lease: SessionLease | undefined;
      if (opts.sessionId !== undefined) {
        lease = this.bySession.get(opts.sessionId);
        if (!lease) throw omniErr("not_found", `No lease for "${opts.sessionId}".`);
        if (target !== undefined && lease.target !== target)
          throw omniErr("session_conflict", `Session holds "${lease.target}", not "${target}".`);
      } else {
        lease = target !== undefined ? this.byTarget.get(target) : undefined;
        if (!lease) throw omniErr("not_found", `No lease for "${target ?? ""}".`);
        if (opts.force !== true)
          throw new OmniError("session_conflict", "Release requires sessionId or force: true.", {
            retryable: false,
          });
      }
      this.drop(lease);
      this.saveIdx();
      return { ...lease };
    });
  }

  list() {
    this.reload(false);
    const now = this.now();
    return [...this.bySession.values()].filter((l) => l.expiresAt > now).map((l) => ({ ...l }));
  }

  status(query: string | StatusOptions): SessionLease | null {
    const opts: StatusOptions = typeof query === "string" ? { target: query } : query;
    if (opts.target === undefined && opts.sessionId === undefined)
      throw badArg("status requires target or sessionId");
    const target = opts.target !== undefined ? this.canon(opts.target) : undefined;
    this.reload(false);
    const l =
      opts.sessionId !== undefined
        ? this.active(this.bySession, opts.sessionId, this.now())
        : target !== undefined
          ? this.active(this.byTarget, target, this.now())
          : undefined;
    return !l || (opts.sessionId !== undefined && target !== undefined && l.target !== target)
      ? null
      : { ...l };
  }

  checkAccess(rawTarget: string | ParsedTarget, sessionId?: string): SessionLease | null {
    const canonical = this.canon(rawTarget);
    this.reload(false);
    const lease = this.active(this.byTarget, canonical, this.now());
    if (!lease) return null;
    if (sessionId !== undefined && lease.sessionId === sessionId) return { ...lease };
    throw conflictErr(canonical, lease, "Pass owning sessionId or wait for release.");
  }
}
