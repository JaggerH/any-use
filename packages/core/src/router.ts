import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { OmniEnvelope } from "./envelope.js";
import { badArg, toErrorEnvelope, unsupErr } from "./errors.js";
import { assertNoChallengeDeep, fileStamp, isRecord } from "./upstream.js";
import type * as D from "./driver.js";
import { SessionLeaseManager, type SessionLease } from "./session.js";
import { SURFACES, formatTarget, parseTarget, type ParsedTarget, type Surface } from "./target.js";
import type { SnapshotState } from "./tree.js";

export interface TargetInfo extends D.DriverTargetInfo {
  capabilities?: D.DriverCapabilities;
}
export interface TargetsData {
  targets: TargetInfo[];
  capabilities?: Partial<Record<Surface, D.DriverCapabilities>>;
}
export interface TargetsOptions {
  surface?: Surface;
  includeCapabilities?: boolean;
}
export interface SnapshotEnvelopeData {
  treeDiff: boolean;
  nodeCount: number;
  truncated: boolean;
}
export interface SessionRequest {
  op: string;
  target?: string;
  sessionId?: string;
  owner?: string;
  ttlMs?: number;
  force?: boolean;
}
export interface SessionData {
  lease?: SessionLease | null;
  leases?: SessionLease[];
  active?: boolean;
}
export interface SnapshotCacheStore {
  load(): Record<string, SnapshotState>;
  save(entries: Record<string, SnapshotState>): void;
}
export interface OmniRouterOptions {
  leaseManager?: SessionLeaseManager;
  now?: () => number;
  snapshotCacheStore?: SnapshotCacheStore;
}

export class MemorySnapshotCacheStore implements SnapshotCacheStore {
  private data: Record<string, SnapshotState> = {};
  load = () => structuredClone(this.data);
  save = (e: Record<string, SnapshotState>) => void (this.data = structuredClone(e));
}

export class FileSnapshotCacheStore implements SnapshotCacheStore {
  private cache: [string, Record<string, SnapshotState>] | null = null;
  constructor(readonly filePath: string) {}
  load(): Record<string, SnapshotState> {
    const stamp = fileStamp(this.filePath);
    if (!stamp) return {};
    if (this.cache?.[0] === stamp) return this.cache[1];
    try {
      const p = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (!isRecord(p)) return {};
      const out: Record<string, SnapshotState> = {};
      for (const [k, v] of Object.entries(p))
        if (isRecord(v) && typeof v.version === "number" && Array.isArray(v.entries))
          out[k] = v as unknown as SnapshotState;
      return (this.cache = [stamp, out])[1];
    } catch {
      return {};
    }
  }
  save(entries: Record<string, SnapshotState>) {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(entries)}\n`, "utf8");
    renameSync(tmp, this.filePath);
    const stamp = fileStamp(this.filePath);
    if (stamp) this.cache = [stamp, entries];
  }
}

const cacheKey = (c: string, o: D.SnapshotRequestOptions) =>
  `${c}|${JSON.stringify([o.interactive === true, (o.query ?? "").trim().toLowerCase(), o.maxNodes ?? null, o.maxDepth ?? null])}`;

export class OmniRouter {
  private drivers = new Map<Surface, D.OmniDriver>();
  private cache: SnapshotCacheStore;
  readonly sessions: SessionLeaseManager;

  constructor(opts: OmniRouterOptions = {}) {
    this.sessions = opts.leaseManager ?? new SessionLeaseManager({ now: opts.now });
    this.cache = opts.snapshotCacheStore ?? new MemorySnapshotCacheStore();
  }

  registerDriver(driver: D.OmniDriver) {
    this.drivers.set(driver.surface, driver);
    return this;
  }
  getDriver = (s: Surface) => this.drivers.get(s);
  registeredSurfaces = () => SURFACES.filter((s) => this.drivers.has(s));
  clearSnapshotCache(target?: string) {
    if (target == null) return this.cache.save({});
    const e = this.cache.load();
    for (const k of Object.keys(e)) if (k.startsWith(`${target}|`)) delete e[k];
    this.cache.save(e);
  }

  private async needCap(d: D.OmniDriver, c: keyof D.DriverCapabilities) {
    const caps = await d.capabilities();
    if (!caps[c]) throw unsupErr(`Driver "${d.surface}" lacks "${String(c)}".`);
    return caps;
  }

  private fail(error: unknown, target?: string, ro = false): OmniEnvelope<never> {
    const env = toErrorEnvelope(error, target);
    if (ro && !env.ok) env.error = { ...env.error, sideEffectDelivered: "no" };
    return env;
  }

  private async run<T>(
    raw: string,
    sid: string | undefined,
    cap: keyof D.DriverCapabilities,
    ro: boolean,
    fn: (p: ParsedTarget, c: string, d: D.OmniDriver) => Promise<OmniEnvelope<T>>,
  ): Promise<OmniEnvelope<T>> {
    let c: string | undefined;
    try {
      const p = parseTarget(raw);
      c = formatTarget(p);
      this.sessions.checkAccess(c, sid);
      const d = this.drivers.get(p.surface);
      if (!d) throw unsupErr(`No driver for "${p.surface}".`);
      await this.needCap(d, cap);
      return await fn(p, c, d);
    } catch (e) {
      return this.fail(e, c, ro);
    }
  }

  async targets(opts: TargetsOptions = {}): Promise<OmniEnvelope<TargetsData>> {
    try {
      if (opts.surface != null && !SURFACES.includes(opts.surface))
        throw badArg(`Unknown surface "${String(opts.surface)}".`);
      const targets: TargetInfo[] = [];
      const capabilities: Partial<Record<Surface, D.DriverCapabilities>> = {};
      for (const s of opts.surface ? [opts.surface] : this.registeredSurfaces()) {
        const d = this.drivers.get(s);
        if (!d) throw unsupErr(`No driver for "${s}".`);
        const caps = await this.needCap(d, "targets");
        if (opts.includeCapabilities) capabilities[s] = caps;
        for (const info of await d.targets())
          targets.push({
            ...info,
            surface: info.surface ?? s,
            ...(opts.includeCapabilities ? { capabilities: caps } : {}),
          });
      }
      return { ok: true, data: { targets, ...(opts.includeCapabilities ? { capabilities } : {}) } };
    } catch (e) {
      return this.fail(e, undefined, true);
    }
  }

  snapshot = (raw: string, o: D.SnapshotRequestOptions & { sessionId?: string } = {}) =>
    this.run<SnapshotEnvelopeData>(raw, o.sessionId, "snapshot", true, async (p, c, d) => {
      const k = cacheKey(c, o);
      const store = this.cache.load();
      const r = await d.snapshot(p, {
        ...o,
        previous: o.fullTree ? undefined : (o.previous ?? store[k]),
      });
      store[k] = r.state;
      this.cache.save(store);
      if (d.name !== "mock" && d.name !== "remote-aware") assertNoChallengeDeep(r.text, r.refs);
      const { text, treeDiff, refs, nodeCount, truncated } = r;
      return {
        ok: true,
        target: c,
        data: { treeDiff, nodeCount, truncated },
        snapshot: { text, treeDiff, refs, nodeCount, truncated },
      };
    });

  act = (raw: string, req: D.ActRequest & { sessionId?: string }) =>
    this.run<D.ActResult>(raw, req?.sessionId, "act", false, async (p, c, d) => {
      if (!req?.kind || typeof req.kind !== "string" || !req.kind.trim())
        throw badArg("act requires kind");
      const data = await d.act(p, req);
      if (d.name !== "mock") assertNoChallengeDeep(data.message, data.data);
      return { ok: true, target: c, data };
    });

  wait = (raw: string, req: D.WaitRequest & { sessionId?: string }) =>
    this.run<D.WaitResult>(raw, req?.sessionId, "wait", true, async (p, c, d) => {
      if (!req || (req.text == null && req.gone == null && req.enabled == null))
        throw badArg("wait requires text, gone, or enabled");
      return { ok: true, target: c, data: await d.wait(p, req) };
    });

  screenshot = (raw: string, req: D.ScreenshotRequest & { sessionId?: string } = {}) =>
    this.run<D.ScreenshotResult>(raw, req?.sessionId, "screenshot", true, async (p, c, d) => ({
      ok: true,
      target: c,
      data: await d.screenshot(p, req),
    }));

  async session(req: SessionRequest): Promise<OmniEnvelope<SessionData>> {
    let errTarget: string | undefined;
    try {
      if (!req || typeof req.op !== "string") throw badArg("session requires op");
      if (req.target != null) errTarget = formatTarget(parseTarget(req.target));
      if (req.op === "acquire") {
        if (req.target == null) throw badArg("acquire requires target");
        const lease = this.sessions.acquire(req.target, req);
        return { ok: true, target: lease.target, data: { lease, active: true } };
      }
      if (req.op === "release") {
        const lease = this.sessions.release(req);
        return { ok: true, target: lease.target, data: { lease, active: false } };
      }
      if (req.op === "list") return { ok: true, data: { leases: this.sessions.list() } };
      if (req.op === "status") {
        const lease = this.sessions.status(req);
        return {
          ok: true,
          ...(errTarget ? { target: errTarget } : {}),
          data: { active: lease !== null, lease },
        };
      }
      throw badArg(`Unknown session op "${req.op}"`);
    } catch (e) {
      return toErrorEnvelope(e, errTarget);
    }
  }
}
