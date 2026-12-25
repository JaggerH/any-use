import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AnyError } from "./errors.js";
import { formatTarget, parseTarget, type ParsedTarget } from "./target.js";

export interface SessionLease {
  sessionId: string;
  target: string;
  owner?: string;
  foreground?: boolean;
  acquiredAt: number;
  expiresAt: number;
  ttlMs: number;
}

export interface LeaseStore {
  load(): SessionLease[];
  save(leases: SessionLease[]): void;
}

export class MemoryLeaseStore implements LeaseStore {
  private leases: SessionLease[] = [];

  load(): SessionLease[] {
    return this.leases.map((lease) => ({ ...lease }));
  }

  save(leases: SessionLease[]): void {
    this.leases = leases.map((lease) => ({ ...lease }));
  }
}

function isLease(value: unknown): value is SessionLease {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.sessionId === "string"
    && typeof v.target === "string"
    && typeof v.acquiredAt === "number"
    && typeof v.expiresAt === "number"
    && typeof v.ttlMs === "number";
}

/** Simple JSON file-backed lease store so CLI invocations share session leases. */
export class FileLeaseStore implements LeaseStore {
  constructor(readonly filePath: string) {}

  load(): SessionLease[] {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch {
      return [];
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      const leases = typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { leases?: unknown }).leases)
        ? (parsed as { leases: unknown[] }).leases
        : [];
      return leases.filter(isLease).map((lease) => ({ ...lease }));
    } catch {
      return [];
    }
  }

  save(leases: SessionLease[]): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, `${JSON.stringify({ version: 1, leases }, null, 2)}\n`, "utf8");
  }
}

export const DEFAULT_SESSION_TTL_MS = 5 * 60_000;
export const DEFAULT_FOREGROUND_SESSION_TTL_MS = 60_000;

export interface SessionLeaseManagerOptions {
  store?: LeaseStore;
  now?: () => number;
  defaultTtlMs?: number;
}

export interface AcquireOptions {
  sessionId?: string;
  owner?: string;
  ttlMs?: number;
  foreground?: boolean;
}

export interface ReleaseOptions {
  target?: string;
  sessionId?: string;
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
 */
export class SessionLeaseManager {
  private readonly store: LeaseStore;
  private readonly now: () => number;
  private readonly defaultTtlMs: number;

  constructor(options: SessionLeaseManagerOptions = {}) {
    this.store = options.store ?? new MemoryLeaseStore();
    this.now = options.now ?? (() => Date.now());
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  private loadActive(): SessionLease[] {
    const now = this.now();
    const all = this.store.load();
    const active = all.filter((lease) => lease.expiresAt > now);
    if (active.length !== all.length) this.store.save(active);
    return active;
  }

  acquire(target: string | ParsedTarget, opts: AcquireOptions = {}): SessionLease {
    const canonical = canonicalTarget(target);
    const defaultTtl = opts.foreground === true ? DEFAULT_FOREGROUND_SESSION_TTL_MS : this.defaultTtlMs;
    const ttlMs = opts.ttlMs ?? defaultTtl;
    if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new AnyError("invalid_argument", `ttlMs must be a positive number, got ${String(ttlMs)}`);
    }
    const sessionId = opts.sessionId !== undefined && opts.sessionId.trim() !== ""
      ? opts.sessionId.trim()
      : `s_${randomBytes(4).toString("hex")}`;
    const leases = this.loadActive();

    const existingTarget = leases.find((lease) => lease.target === canonical);
    if (existingTarget && existingTarget.sessionId !== sessionId) {
      const owner = existingTarget.owner !== undefined ? ` (owner: ${existingTarget.owner})` : "";
      throw new AnyError(
        "session_conflict",
        `Target "${canonical}" is already leased by session "${existingTarget.sessionId}"${owner}.`,
        {
          retryable: true,
          hint: "Wait for the lease to expire, release it via session release, or coordinate with the owner session."
        }
      );
    }
    const existingSession = leases.find((lease) => lease.sessionId === sessionId);
    if (existingSession && existingSession.target !== canonical) {
      throw new AnyError(
        "session_conflict",
        `Session "${sessionId}" already holds a lease on "${existingSession.target}".`,
        { hint: "Release the existing lease before acquiring another target." }
      );
    }

    const now = this.now();
    const lease: SessionLease = {
      sessionId,
      target: canonical,
      acquiredAt: existingTarget?.acquiredAt ?? now,
      expiresAt: now + ttlMs,
      ttlMs,
      foreground: Boolean(opts.foreground)
    };
    if (opts.owner !== undefined && opts.owner.trim() !== "") lease.owner = opts.owner.trim();
    const next = leases.filter((item) => item.sessionId !== sessionId);
    next.push(lease);
    this.store.save(next);
    return { ...lease };
  }

  release(opts: ReleaseOptions): SessionLease {
    if (opts.target === undefined && opts.sessionId === undefined) {
      throw new AnyError("invalid_argument", "session release requires a target or a sessionId", {
        hint: "Pass target (e.g. browser:chrome:1) or sessionId (e.g. s_ab12cd34)."
      });
    }
    const target = opts.target !== undefined ? canonicalTarget(opts.target) : undefined;
    const leases = this.loadActive();
    let index = -1;
    if (opts.sessionId !== undefined) {
      index = leases.findIndex((lease) => lease.sessionId === opts.sessionId);
      if (index < 0) {
        throw new AnyError("not_found", `No active lease found for session "${opts.sessionId}".`);
      }
      const lease = leases[index] as SessionLease;
      if (target !== undefined && lease.target !== target) {
        throw new AnyError(
          "session_conflict",
          `Session "${opts.sessionId}" holds a lease on "${lease.target}", not "${target}".`
        );
      }
    } else if (target !== undefined) {
      index = leases.findIndex((lease) => lease.target === target);
      if (index < 0) {
        throw new AnyError("not_found", `No active lease found for target "${target}".`);
      }
    }
    const removed = leases.splice(index, 1)[0] as SessionLease;
    this.store.save(leases);
    return { ...removed };
  }

  list(): SessionLease[] {
    return this.loadActive().map((lease) => ({ ...lease }));
  }

  status(query: string | StatusOptions): SessionLease | null {
    const opts: StatusOptions = typeof query === "string" ? { target: query } : query;
    if (opts.target === undefined && opts.sessionId === undefined) {
      throw new AnyError("invalid_argument", "session status requires a target or a sessionId");
    }
    const target = opts.target !== undefined ? canonicalTarget(opts.target) : undefined;
    const leases = this.loadActive();
    const lease = leases.find((item) => {
      if (target !== undefined && item.target !== target) return false;
      if (opts.sessionId !== undefined && item.sessionId !== opts.sessionId) return false;
      return true;
    });
    return lease ? { ...lease } : null;
  }

  /**
   * Throws session_conflict when `rawTarget` is leased by a different session.
   * Returns the matching lease (or null when the target is unleased).
   */
  checkAccess(rawTarget: string | ParsedTarget, sessionId?: string): SessionLease | null {
    const canonical = canonicalTarget(rawTarget);
    const lease = this.loadActive().find((item) => item.target === canonical);
    if (!lease) return null;
    if (sessionId !== undefined && lease.sessionId === sessionId) return { ...lease };
    const owner = lease.owner !== undefined ? ` (owner: ${lease.owner})` : "";
    throw new AnyError(
      "session_conflict",
      `Target "${canonical}" is leased by session "${lease.sessionId}"${owner}.`,
      {
        retryable: true,
        hint: "Pass that sessionId (acquire a lease via session) after the current owner releases it, or target another surface."
      }
    );
  }
}
