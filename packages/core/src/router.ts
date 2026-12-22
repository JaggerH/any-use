import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SnapshotView, OmniEnvelope } from "./envelope.js";
import { toErrorEnvelope } from "./errors.js";
import { OmniError } from "./errors.js";
import type { OmniErrorCode } from "./errors.js";
import { assertActSecurity, type ActSecurityPolicy } from "./security.js";
import { ACT_KINDS } from "./driver.js";
import type {
  ActRequest,
  ActResult,
  DriverCapabilities,
  DriverTargetInfo,
  OmniDriver,
  ScreenshotRequest,
  ScreenshotResult,
  SnapshotRequestOptions,
  WaitRequest,
  WaitResult
} from "./driver.js";
import { SessionLeaseManager, type SessionLease } from "./session.js";
import { SURFACES, formatTarget, parseTarget, type ParsedTarget, type Surface } from "./target.js";
import type { SnapshotState } from "./tree.js";

export interface TargetInfo extends DriverTargetInfo {
  capabilities?: DriverCapabilities;
}

export interface TargetsUnavailableInfo {
  code: OmniErrorCode;
  message: string;
  hint?: string;
}

export interface TargetsData {
  targets: TargetInfo[];
  capabilities?: Partial<Record<Surface, DriverCapabilities>>;
  /** Surfaces that failed during all-surface discovery (partial results remain usable). */
  unavailable?: Partial<Record<Surface, TargetsUnavailableInfo>>;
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
  foreground?: boolean;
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

export class MemorySnapshotCacheStore implements SnapshotCacheStore {
  private entries: Record<string, SnapshotState> = {};

  load(): Record<string, SnapshotState> {
    return structuredClone(this.entries);
  }

  save(entries: Record<string, SnapshotState>): void {
    this.entries = structuredClone(entries);
  }
}

/** JSON file-backed snapshot cache so treeDiff works across CLI invocations. */
export class FileSnapshotCacheStore implements SnapshotCacheStore {
  constructor(readonly filePath: string) {}

  load(): Record<string, SnapshotState> {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch {
      return {};
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
      const entries: Record<string, SnapshotState> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (
          typeof value === "object" && value !== null &&
          typeof (value as SnapshotState).version === "number" &&
          Array.isArray((value as SnapshotState).entries)
        ) {
          entries[key] = value as SnapshotState;
        }
      }
      return entries;
    } catch {
      return {};
    }
  }

  save(entries: Record<string, SnapshotState>): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, `${JSON.stringify(entries)}\n`, "utf8");
  }
}

export interface OmniRouterOptions {
  leaseManager?: SessionLeaseManager;
  now?: () => number;
  snapshotCacheStore?: SnapshotCacheStore;
  /** Optional policy gating high-risk act primitives (`eval`/`upload`). Omit for permissive local use. */
  security?: ActSecurityPolicy;
}

function snapshotCacheKey(canonical: string, opts: SnapshotRequestOptions): string {
  const filters = {
    interactive: opts.interactive === true,
    query: (opts.query ?? "").trim().toLowerCase(),
    maxNodes: opts.maxNodes ?? null,
    maxDepth: opts.maxDepth ?? null,
    rootRef: (opts.rootRef ?? "").trim()
  };
  return `${canonical}|${JSON.stringify(filters)}`;
}

/**
 * Routes the six atomic verbs to registered surface drivers, enforces session
 * leases and normalizes every outcome into an OmniEnvelope.
 */
export class OmniRouter {
  private readonly drivers = new Map<Surface, OmniDriver>();
  private readonly snapshotCacheStore: SnapshotCacheStore;
  private readonly security: ActSecurityPolicy | undefined;
  readonly sessions: SessionLeaseManager;

  constructor(options: OmniRouterOptions = {}) {
    this.sessions = options.leaseManager ?? new SessionLeaseManager({ now: options.now });
    this.snapshotCacheStore = options.snapshotCacheStore ?? new MemorySnapshotCacheStore();
    this.security = options.security;
  }

  registerDriver(driver: OmniDriver): this {
    this.drivers.set(driver.surface, driver);
    return this;
  }

  getDriver(surface: Surface): OmniDriver | undefined {
    return this.drivers.get(surface);
  }

  registeredSurfaces(): Surface[] {
    return SURFACES.filter((surface) => this.drivers.has(surface));
  }

  clearSnapshotCache(target?: string): void {
    if (target === undefined) {
      this.snapshotCacheStore.save({});
      return;
    }
    const entries = this.snapshotCacheStore.load();
    for (const key of Object.keys(entries)) {
      if (key.startsWith(`${target}|`)) delete entries[key];
    }
    this.snapshotCacheStore.save(entries);
  }

  private requireDriver(surface: Surface): OmniDriver {
    const driver = this.drivers.get(surface);
    if (!driver) {
      throw new OmniError(
        "unsupported_capability",
        `No driver is registered for surface "${surface}".`,
        { hint: "Run with --mock for the offline MockDriver, or install a build that ships the platform driver." }
      );
    }
    return driver;
  }

  private async ensureCapability(driver: OmniDriver, capability: keyof DriverCapabilities): Promise<void> {
    const caps = await driver.capabilities();
    if (!caps[capability]) {
      throw new OmniError(
        "unsupported_capability",
        `Driver for surface "${driver.surface}" does not support "${String(capability)}".`,
        { hint: "Check targets --capabilities to see what the active driver supports." }
      );
    }
  }

  async targets(options: TargetsOptions = {}): Promise<OmniEnvelope<TargetsData>> {
    try {
      if (options.surface !== undefined && !SURFACES.includes(options.surface)) {
        throw new OmniError(
          "invalid_argument",
          `Unknown surface "${String(options.surface)}".`,
          { hint: `Use one of: ${SURFACES.join(", ")}` }
        );
      }
      const allSurfaces = options.surface === undefined;
      const wanted: Surface[] =
        options.surface === undefined
          ? SURFACES.filter((surface) => this.drivers.has(surface))
          : [options.surface];
      const targets: TargetInfo[] = [];
      const capabilities: Partial<Record<Surface, DriverCapabilities>> = {};
      const unavailable: Partial<Record<Surface, TargetsUnavailableInfo>> = {};
      for (const surface of wanted) {
        const collect = async (): Promise<void> => {
          const driver = this.drivers.get(surface);
          if (!driver) {
            throw new OmniError(
              "unsupported_capability",
              `No driver is registered for surface "${surface}".`,
              { hint: "Run with --mock for the offline MockDriver, or omit --surface to list available surfaces." }
            );
          }
          await this.ensureCapability(driver, "targets");
          const caps = await driver.capabilities();
          if (options.includeCapabilities) capabilities[surface] = caps;
          const infos = await driver.targets();
          for (const info of infos) {
            const entry: TargetInfo = { ...info, surface: info.surface ?? surface };
            if (options.includeCapabilities) entry.capabilities = caps;
            targets.push(entry);
          }
        };
        if (allSurfaces) {
          try {
            await collect();
          } catch (error) {
            const payload = toErrorEnvelope(error).error;
            unavailable[surface] = {
              code: payload.code,
              message: payload.message,
              ...(payload.hint !== undefined ? { hint: payload.hint } : {})
            };
          }
        } else {
          await collect();
        }
      }
      const data: TargetsData = { targets };
      if (options.includeCapabilities) data.capabilities = capabilities;
      if (Object.keys(unavailable).length > 0) data.unavailable = unavailable;
      return { ok: true, data };
    } catch (error) {
      return toErrorEnvelope(error);
    }
  }

  async snapshot(
    targetRaw: string,
    options: SnapshotRequestOptions & { sessionId?: string } = {}
  ): Promise<OmniEnvelope<SnapshotEnvelopeData>> {
    let parsed: ParsedTarget | undefined;
    try {
      parsed = parseTarget(targetRaw);
      const canonical = formatTarget(parsed);
      this.sessions.checkAccess(canonical, options.sessionId);
      const driver = this.requireDriver(parsed.surface);
      await this.ensureCapability(driver, "snapshot");
      const cacheKey = snapshotCacheKey(canonical, options);
      const cache = this.snapshotCacheStore.load();
      const cached = options.fullTree ? undefined : cache[cacheKey];
      const previous = options.fullTree ? undefined : (options.previous ?? cached);
      const result = await driver.snapshot(parsed, { ...options, previous });
      cache[cacheKey] = result.state;
      this.snapshotCacheStore.save(cache);
      const view: SnapshotView = {
        text: result.text,
        treeDiff: result.treeDiff,
        refs: result.refs,
        nodeCount: result.nodeCount,
        truncated: result.truncated
      };
      return {
        ok: true,
        target: canonical,
        data: { treeDiff: result.treeDiff, nodeCount: result.nodeCount, truncated: result.truncated },
        snapshot: view
      };
    } catch (error) {
      return toErrorEnvelope(error, parsed !== undefined ? formatTarget(parsed) : undefined);
    }
  }

  async act(
    targetRaw: string,
    req: ActRequest & { sessionId?: string }
  ): Promise<OmniEnvelope<ActResult>> {
    let parsed: ParsedTarget | undefined;
    try {
      parsed = parseTarget(targetRaw);
      const canonical = formatTarget(parsed);
      const lease = this.sessions.checkAccess(canonical, req?.sessionId);
      const driver = this.requireDriver(parsed.surface);
      await this.ensureCapability(driver, "act");
      if (!req || typeof req.kind !== "string" || req.kind.trim() === "") {
        throw new OmniError("invalid_argument", 'act requires a non-empty "kind"', {
          hint: `Supported kinds: ${ACT_KINDS.join(", ")}`
        });
      }
      const effectiveReq: ActRequest =
        req.foreground === undefined && lease?.foreground === true
          ? { ...req, foreground: true }
          : req;
      assertActSecurity(this.security, effectiveReq);
      const result = await driver.act(parsed, effectiveReq);
      return { ok: true, target: canonical, data: result };
    } catch (error) {
      return toErrorEnvelope(error, parsed !== undefined ? formatTarget(parsed) : undefined);
    }
  }

  async wait(
    targetRaw: string,
    req: WaitRequest & { sessionId?: string }
  ): Promise<OmniEnvelope<WaitResult>> {
    let parsed: ParsedTarget | undefined;
    try {
      parsed = parseTarget(targetRaw);
      const canonical = formatTarget(parsed);
      this.sessions.checkAccess(canonical, req?.sessionId);
      const driver = this.requireDriver(parsed.surface);
      await this.ensureCapability(driver, "wait");
      if (!req || (req.text === undefined && req.gone === undefined && req.enabled === undefined)) {
        throw new OmniError("invalid_argument", "wait requires at least one of: text, gone, enabled", {
          hint: 'Example: omni-use wait browser:chrome:1 --text "Order placed" --timeout 3000'
        });
      }
      const result = await driver.wait(parsed, req);
      return { ok: true, target: canonical, data: result };
    } catch (error) {
      return toErrorEnvelope(error, parsed !== undefined ? formatTarget(parsed) : undefined);
    }
  }

  async screenshot(
    targetRaw: string,
    req: ScreenshotRequest & { sessionId?: string } = {}
  ): Promise<OmniEnvelope<ScreenshotResult>> {
    let parsed: ParsedTarget | undefined;
    try {
      parsed = parseTarget(targetRaw);
      const canonical = formatTarget(parsed);
      this.sessions.checkAccess(canonical, req?.sessionId);
      const driver = this.requireDriver(parsed.surface);
      await this.ensureCapability(driver, "screenshot");
      const result = await driver.screenshot(parsed, req);
      return { ok: true, target: canonical, data: result };
    } catch (error) {
      return toErrorEnvelope(error, parsed !== undefined ? formatTarget(parsed) : undefined);
    }
  }

  async session(req: SessionRequest): Promise<OmniEnvelope<SessionData>> {
    let targetForError: string | undefined;
    try {
      if (!req || typeof req.op !== "string") {
        throw new OmniError("invalid_argument", 'session requires an "op"', {
          hint: "Use one of: acquire, release, list, status"
        });
      }
      if (req.target !== undefined) {
        targetForError = formatTarget(parseTarget(req.target));
        targetForError = targetForError; // canonical target for error envelopes
      }
      switch (req.op) {
        case "acquire": {
          if (req.target === undefined) {
            throw new OmniError("invalid_argument", 'session acquire requires "target"', {
              hint: "Example: session acquire browser:chrome:1 --owner my-agent"
            });
          }
          const lease = this.sessions.acquire(req.target, {
            sessionId: req.sessionId,
            owner: req.owner,
            ttlMs: req.ttlMs,
            foreground: req.foreground
          });
          return { ok: true, target: lease.target, data: { lease, active: true } };
        }
        case "release": {
          if (req.target === undefined && req.sessionId === undefined) {
            throw new OmniError("invalid_argument", 'session release requires "target" or "sessionId"');
          }
          const lease = this.sessions.release({ target: req.target, sessionId: req.sessionId });
          await this.notifySessionRelease(lease);
          return { ok: true, target: lease.target, data: { lease, active: false } };
        }
        case "list": {
          const leases = this.sessions.list();
          return { ok: true, data: { leases } };
        }
        case "status": {
          if (req.target === undefined && req.sessionId === undefined) {
            throw new OmniError("invalid_argument", 'session status requires "target" or "sessionId"');
          }
          const lease = this.sessions.status({ target: req.target, sessionId: req.sessionId });
          const envelope: OmniEnvelope<SessionData> = {
            ok: true,
            data: { active: lease !== null, lease }
          };
          if (targetForError !== undefined) envelope.target = targetForError;
          return envelope;
        }
        default:
          throw new OmniError("invalid_argument", `Unknown session op "${req.op}"`, {
            hint: "Use one of: acquire, release, list, status"
          });
      }
    } catch (error) {
      return toErrorEnvelope(error, targetForError);
    }
  }

  private async notifySessionRelease(lease: SessionLease): Promise<void> {
    try {
      const parsed = parseTarget(lease.target);
      const driver = this.drivers.get(parsed.surface);
      if (driver?.onSessionRelease !== undefined) await driver.onSessionRelease(parsed, lease);
    } catch {
      // Best-effort cleanup: release must always succeed even if the hook fails.
    }
  }
}
