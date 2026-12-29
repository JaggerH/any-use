import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SnapshotView, AnyEnvelope, AnyFailureEnvelope } from "./envelope.js";
import { toErrorEnvelope, AnyError } from "./errors.js";
import type { AnyErrorCode, AnyErrorPayload } from "./errors.js";
import { ChallengeWebhookNotifier, normalizeChallengeWebhookUrl } from "./challenge.js";
import { assertActSecurity, type ActSecurityPolicy } from "./security.js";
import { ACT_KINDS } from "./driver.js";
import type {
  ActRequest,
  ActResult,
  BatchPostSnapshotMode,
  BatchRequest,
  BatchResult,
  BatchStep,
  BatchStepResult,
  DriverCapabilities,
  DriverTargetInfo,
  AnyDriver,
  ScreenshotRequest,
  ScreenshotResult,
  SnapshotRequestOptions,
  WaitRequest,
  WaitResult
} from "./driver.js";
import { SessionLeaseManager, type SessionLease } from "./session.js";
import { SURFACES, formatTarget, isRemoteTarget, parseTarget, type ParsedTarget, type Surface } from "./target.js";
import type { SnapshotBuildResult, SnapshotState } from "./tree.js";
import { SnapshotCache, type SnapshotCacheStats } from "./snapshot-cache.js";

export interface TargetInfo extends DriverTargetInfo {
  capabilities?: DriverCapabilities;
}

export interface TargetsUnavailableInfo {
  code: AnyErrorCode;
  message: string;
  hint?: string;
}

export interface TargetsData {
  targets: TargetInfo[];
  capabilities?: Partial<Record<Surface, DriverCapabilities>>;
  /**
   * Surfaces (local) or relay hosts (`remote:<host>`, and `remote:<host>/<surface>`)
   * that failed during discovery; partial results remain usable.
   */
  unavailable?: Record<string, TargetsUnavailableInfo>;
}

export interface TargetsOptions {
  surface?: Surface;
  includeCapabilities?: boolean;
  /**
   * Configured relay host name to query (e.g. `cortana`), or `all` to aggregate
   * local targets plus every configured relay host. Omit for local-only targets.
   */
  host?: string;
}

/** Injectable bridge to configured remote relays for multi-host target discovery. */
export interface RemoteTargetsProvider {
  /** Configured relay host names. */
  hosts(): string[];
  /** Forward a targets request to one relay host. */
  targets(
    host: string,
    options: { surface?: Surface; includeCapabilities?: boolean }
  ): Promise<AnyEnvelope<TargetsData>>;
  /** Forward a whole deterministic batch to a relay host in one HTTP round-trip. */
  batch?(target: string, req: BatchRequest): Promise<AnyEnvelope<BatchResult>>;
  /** Optional cleanup for pooled connections/clients owned by the provider. */
  close?(): void | Promise<void>;
}

export interface SnapshotEnvelopeData {
  treeDiff: boolean;
  nodeCount: number;
  truncated: boolean;
  /** Cache metadata; present when served from the in-memory snapshot cache. */
  meta?: Record<string, unknown>;
  /** Latency breakdown; cache hits report total: 0 and cacheHit: true. */
  timingsMs?: { total: number; cacheHit?: boolean; };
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

export interface AnyRouterOptions {
  leaseManager?: SessionLeaseManager;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  snapshotCacheStore?: SnapshotCacheStore;
  /** Optional shared bounded in-memory snapshot cache (defaults to a fresh 64-target / 2s cache). */
  snapshotCache?: SnapshotCache;
  /** Short-window TTL for the in-memory snapshot cache in ms (default: 2000). */
  snapshotCacheTtlMs?: number;
  /** Maximum cached targets in the in-memory snapshot cache (default: 64). */
  snapshotCacheMaxTargets?: number;
  /** Maximum filter variants cached per target (default: 32). */
  snapshotCacheMaxEntriesPerTarget?: number;
  /** Optional policy gating high-risk act primitives (`eval`/`upload`). Omit for permissive local use. */
  security?: ActSecurityPolicy;
  /** Optional L0 HTTP(S) webhook URL notified (fire-and-forget, 3s timeout, 30s dedupe) on challenge_detected. */
  challengeWebhookUrl?: string;
  /** Optional host label sent in challenge webhook payloads (defaults to OS hostname or remote host). */
  challengeWebhookHost?: string;
  /** Optional fetch implementation for challenge webhook POSTs (injectable for tests). */
  challengeWebhookFetch?: typeof fetch;
  /** Optional debounce window in ms for challenge webhook notifications (default: 30000). */
  challengeWebhookDedupeMs?: number;
  /** Optional timeout in ms for challenge webhook POSTs (default: 3000). */
  challengeWebhookTimeoutMs?: number;
}

export const MAX_BATCH_STEPS = 20;
export const MAX_WAIT_DELAY_MS = 10_000;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 15_000;
export const MAX_DOWNLOAD_TIMEOUT_MS = 60_000;

const BROWSER_TARGETED_ACT_KINDS: ReadonlySet<string> = new Set([
  "click",
  "dblclick",
  "hover",
  "focus",
  "fill",
  "type",
  "select",
  "check",
  "uncheck",
  "upload"
]);

const VALUE_CARRYING_ACT_KINDS: ReadonlySet<string> = new Set([
  "fill",
  "type",
  "select"
]);

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Return true when `req` supplies at least one semantic/geometry locator (`matchText`, `label`, `placeholder`, `near`, `role`, or `text` on non-value actions). */
export function hasSemanticLocator(req: ActRequest): boolean {
  if (
    hasNonEmptyString(req.matchText) ||
    hasNonEmptyString(req.label) ||
    hasNonEmptyString(req.placeholder) ||
    hasNonEmptyString(req.near) ||
    hasNonEmptyString(req.role)
  ) {
    return true;
  }
  if (!VALUE_CARRYING_ACT_KINDS.has(req.kind) && hasNonEmptyString(req.text)) {
    return true;
  }
  return false;
}

function validateBrowserActTarget(parsed: ParsedTarget, req: ActRequest): void {
  if (parsed.surface !== "browser") return;
  if (req.nth !== undefined) {
    if (typeof req.nth !== "number" || !Number.isFinite(req.nth) || !Number.isInteger(req.nth) || req.nth < 0) {
      throw new AnyError(
        "invalid_argument",
        `act "nth" must be a non-negative integer, got ${String(req.nth)}.`,
        { hint: "Pass a 0-based match index such as --nth 0 or --nth 1." }
      );
    }
  }
  if (req.downloadTimeoutMs !== undefined) {
    if (
      typeof req.downloadTimeoutMs !== "number" ||
      !Number.isFinite(req.downloadTimeoutMs) ||
      !Number.isInteger(req.downloadTimeoutMs) ||
      req.downloadTimeoutMs < 1 ||
      req.downloadTimeoutMs > MAX_DOWNLOAD_TIMEOUT_MS
    ) {
      throw new AnyError(
        "invalid_argument",
        `act "downloadTimeoutMs" must be an integer between 1 and ${MAX_DOWNLOAD_TIMEOUT_MS}, got ${String(req.downloadTimeoutMs)}.`
      );
    }
  }
  if (req.downloadDir !== undefined && (typeof req.downloadDir !== "string" || req.downloadDir.trim() === "" || req.downloadDir.includes("\0"))) {
    throw new AnyError("invalid_argument", 'act "downloadDir" must be a non-empty valid directory path.');
  }
  if (!BROWSER_TARGETED_ACT_KINDS.has(req.kind)) return;
  if (hasNonEmptyString(req.ref) || hasNonEmptyString(req.selector) || hasSemanticLocator(req)) return;
  if ((req.kind === "click" || req.kind === "dblclick") && typeof req.x === "number" && typeof req.y === "number") return;
  throw new AnyError(
    "invalid_argument",
    `act "${req.kind}" requires --ref from the latest snapshot, --selector <css>, or a semantic locator (--label/--placeholder/--near/--role/--text/--match-text).`,
    {
      hint: "Run snapshot first and pass an @eN ref, pass --selector '<css>', or pass --label / --placeholder / --near / --role / --text."
    }
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function snapshotBuildFromView(view: SnapshotView): SnapshotBuildResult {
  return {
    ...view,
    state: { version: 1, entries: [] },
    hiddenCount: 0
  };
}

function stepSnapshot(
  step: BatchStep,
  envelope: AnyEnvelope<unknown>
): SnapshotBuildResult | undefined {
  if (!envelope.ok) return undefined;
  if (step.op === "snapshot") {
    return envelope.snapshot !== undefined ? snapshotBuildFromView(envelope.snapshot) : undefined;
  }
  if (step.op === "act" && isRecord(envelope.data) && isRecord(envelope.data.snapshot)) {
    return envelope.data.snapshot as unknown as SnapshotBuildResult;
  }
  return undefined;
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
 * leases and normalizes every outcome into an AnyEnvelope.
 */
export class AnyRouter {
  private readonly drivers = new Map<Surface, AnyDriver>();
  private readonly snapshotCacheStore: SnapshotCacheStore;
  private readonly snapshotCache: SnapshotCache;
  private driverUnsubscribers = new Map<Surface, () => void>();
  private readonly security: ActSecurityPolicy | undefined;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly challengeNotifier?: ChallengeWebhookNotifier;
  private remoteTargetsProvider?: RemoteTargetsProvider;
  readonly challengeWebhookUrl?: string;
  readonly sessions: SessionLeaseManager;

  constructor(options: AnyRouterOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
    this.sessions = options.leaseManager ?? new SessionLeaseManager({ now: options.now });
    this.snapshotCacheStore = options.snapshotCacheStore ?? new MemorySnapshotCacheStore();
    this.snapshotCache =
      options.snapshotCache ??
      new SnapshotCache({
        ...(options.snapshotCacheTtlMs !== undefined ? { ttlMs: options.snapshotCacheTtlMs } : {}),
        ...(options.snapshotCacheMaxTargets !== undefined ? { maxTargets: options.snapshotCacheMaxTargets } : {}),
        ...(options.snapshotCacheMaxEntriesPerTarget !== undefined
          ? { maxEntriesPerTarget: options.snapshotCacheMaxEntriesPerTarget }
          : {}),
        now: this.now
      });
    this.security = options.security;
    const webhookUrl = normalizeChallengeWebhookUrl(options.challengeWebhookUrl);
    if (webhookUrl !== undefined) {
      this.challengeWebhookUrl = webhookUrl;
      this.challengeNotifier = new ChallengeWebhookNotifier({
        url: webhookUrl,
        now: this.now,
        ...(options.challengeWebhookHost !== undefined ? { host: options.challengeWebhookHost } : {}),
        ...(options.challengeWebhookFetch !== undefined ? { fetch: options.challengeWebhookFetch } : {}),
        ...(options.challengeWebhookDedupeMs !== undefined ? { dedupeMs: options.challengeWebhookDedupeMs } : {}),
        ...(options.challengeWebhookTimeoutMs !== undefined ? { timeoutMs: options.challengeWebhookTimeoutMs } : {})
      });
    }
  }

  private handleError(error: unknown, target?: string): AnyFailureEnvelope {
    const envelope = toErrorEnvelope(error, target);
    if (envelope.error.code === "challenge_detected") {
      if (target !== undefined) {
        const details = isRecord(envelope.error.details) ? { ...envelope.error.details } : undefined;
        if (details !== undefined && (typeof details.target !== "string" || details.target === "")) {
          details.target = target;
          envelope.error = { ...envelope.error, details };
        }
      }
      this.notifyChallenge(envelope.error, target);
    }
    return envelope;
  }

  private notifyChallenge(payload: AnyErrorPayload, target?: string): void {
    this.challengeNotifier?.notify(payload, target);
  }

  registerDriver(driver: AnyDriver): this {
    const previous = this.driverUnsubscribers.get(driver.surface);
    if (previous !== undefined) {
      try { previous(); } catch { /* best-effort */ }
      this.driverUnsubscribers.delete(driver.surface);
    }
    this.drivers.set(driver.surface, driver);
    if (typeof driver.onTargetChange === "function") {
      const off = driver.onTargetChange((target) => {
        if (target === undefined || target === "") this.snapshotCache.invalidateAll();
        else this.snapshotCache.invalidate(target);
      });
      if (typeof off === "function") this.driverUnsubscribers.set(driver.surface, off);
    }
    return this;
  }

  setRemoteTargetsProvider(provider: RemoteTargetsProvider | undefined): this {
    this.remoteTargetsProvider = provider;
    return this;
  }

  /** Close every registered driver and the remote relay provider, ignoring individual cleanup failures. */
  async close(): Promise<void> {
    for (const off of this.driverUnsubscribers.values()) {
      try { off(); } catch { /* best-effort */ }
    }
    this.driverUnsubscribers.clear();
    const drivers = [...this.drivers.values()];
    for (const driver of drivers) {
      try {
        await driver.close?.();
      } catch {
        // Best-effort cleanup: one failing driver must not leak the others.
      }
    }
    if (this.remoteTargetsProvider?.close !== undefined) {
      try {
        await this.remoteTargetsProvider.close();
      } catch {
        // Best-effort cleanup.
      }
    }
    this.snapshotCache.invalidateAll();
  }

  getDriver(surface: Surface): AnyDriver | undefined {
    return this.drivers.get(surface);
  }

  registeredSurfaces(): Surface[] {
    return SURFACES.filter((surface) => this.drivers.has(surface));
  }

  clearSnapshotCache(target?: string): void {
    if (target === undefined) {
      this.snapshotCache.invalidateAll();
      this.snapshotCacheStore.save({});
      return;
    }
    this.snapshotCache.invalidate(target);
    const entries = this.snapshotCacheStore.load();
    let changed = false;
    for (const key of Object.keys(entries)) {
      if (key.startsWith(`${target}|`)) {
        delete entries[key];
        changed = true;
      }
    }
    if (changed) this.snapshotCacheStore.save(entries);
  }

  /** Invalidate any cached snapshot (memory + persisted treeDiff baseline) for a target. */
  invalidateSnapshotCache(target?: string): void {
    this.clearSnapshotCache(target);
  }

  /** Expose in-memory snapshot cache counters for diagnostics/benchmarks. */
  snapshotCacheStats(): SnapshotCacheStats {
    return this.snapshotCache.stats();
  }

  private requireDriver(surface: Surface): AnyDriver {
    const driver = this.drivers.get(surface);
    if (!driver) {
      throw new AnyError(
        "unsupported_capability",
        `No driver is registered for surface "${surface}".`,
        { hint: "Run with --mock for the offline MockDriver, or install a build that ships the platform driver." }
      );
    }
    return driver;
  }

  private async ensureCapability(
    driver: AnyDriver,
    capability: keyof DriverCapabilities,
    target?: ParsedTarget
  ): Promise<void> {
    // Remote targets are executed by the target relay host, which enforces its
    // own driver capabilities; never spawn local detect() probes for remote:*.
    if (target !== undefined && isRemoteTarget(target)) return;
    const caps = await driver.capabilities();
    if (!caps[capability]) {
      throw new AnyError(
        "unsupported_capability",
        `Driver for surface "${driver.surface}" does not support "${String(capability)}".`,
        { hint: "Check targets --capabilities to see what the active driver supports." }
      );
    }
  }

  private async collectLocalTargets(
    options: TargetsOptions,
    tolerateSurfaceFailures: boolean
  ): Promise<{
    targets: TargetInfo[];
    capabilities: Partial<Record<Surface, DriverCapabilities>>;
    unavailable: Record<string, TargetsUnavailableInfo>;
  }> {
    const allSurfaces = options.surface === undefined;
    const wanted: Surface[] =
      options.surface === undefined
        ? SURFACES.filter((surface) => this.drivers.has(surface))
        : [options.surface];
    const targets: TargetInfo[] = [];
    const capabilities: Partial<Record<Surface, DriverCapabilities>> = {};
    const unavailable: Record<string, TargetsUnavailableInfo> = {};
    for (const surface of wanted) {
      const collect = async (): Promise<void> => {
        const driver = this.drivers.get(surface);
        if (!driver) {
          throw new AnyError(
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
      if (tolerateSurfaceFailures || allSurfaces) {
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
    return { targets, capabilities, unavailable };
  }

  private async remoteTargetsForHost(
    host: string,
    options: TargetsOptions
  ): Promise<AnyEnvelope<TargetsData>> {
    const provider = this.remoteTargetsProvider;
    const hosts = provider?.hosts() ?? [];
    if (!provider || !hosts.includes(host)) {
      throw new AnyError("invalid_argument", `Unknown relay host "${host}".`, {
        hint:
          hosts.length > 0
            ? `Configured relay hosts: ${hosts.join(", ")}`
            : "Configure relays with --relay <host>=<url>, ANY_USE_RELAYS, or ~/.config/any-use/relays.json."
      });
    }
    const envelope = await provider.targets(host, {
      ...(options.surface !== undefined ? { surface: options.surface } : {}),
      ...(options.includeCapabilities !== undefined ? { includeCapabilities: options.includeCapabilities } : {})
    });
    if (!envelope.ok) return envelope;
    const data = envelope.data ?? { targets: [] };
    return {
      ok: true,
      data: {
        ...data,
        targets: (data.targets ?? []).map((info) => ({
          ...info,
          target: info.target.startsWith("remote:") ? info.target : `remote:${host}/${info.target}`
        }))
      }
    };
  }

  private async allHostsTargets(options: TargetsOptions): Promise<AnyEnvelope<TargetsData>> {
    const local = await this.collectLocalTargets(options, true);
    const targets: TargetInfo[] = [...local.targets];
    const capabilities: Partial<Record<Surface, DriverCapabilities>> = { ...local.capabilities };
    const unavailable: Record<string, TargetsUnavailableInfo> = { ...local.unavailable };
    const provider = this.remoteTargetsProvider;
    const hosts = provider?.hosts() ?? [];
    if (provider && hosts.length > 0) {
      const results = await Promise.all(
        hosts.map(async (host) => {
          try {
            const envelope = await provider.targets(host, {
              ...(options.surface !== undefined ? { surface: options.surface } : {}),
              ...(options.includeCapabilities !== undefined
                ? { includeCapabilities: options.includeCapabilities }
                : {})
            });
            return { host, envelope };
          } catch (error) {
            return { host, envelope: toErrorEnvelope(error) };
          }
        })
      );
      for (const { host, envelope } of results) {
        if (!envelope.ok) {
          const payload = envelope.error;
          unavailable[`remote:${host}`] = {
            code: payload.code,
            message: payload.message,
            ...(payload.hint !== undefined ? { hint: payload.hint } : {})
          };
          continue;
        }
        const data = envelope.data ?? { targets: [] };
        for (const info of data.targets ?? []) {
          targets.push({
            ...info,
            target: info.target.startsWith("remote:") ? info.target : `remote:${host}/${info.target}`
          });
        }
        if (options.includeCapabilities && data.capabilities) {
          for (const [surface, caps] of Object.entries(data.capabilities)) {
            if (caps && capabilities[surface as Surface] === undefined) {
              capabilities[surface as Surface] = caps;
            }
          }
        }
        if (data.unavailable) {
          for (const [key, info] of Object.entries(data.unavailable)) {
            if (info) unavailable[`remote:${host}/${key}`] = info;
          }
        }
      }
    }
    const data: TargetsData = { targets };
    if (options.includeCapabilities) data.capabilities = capabilities;
    if (Object.keys(unavailable).length > 0) data.unavailable = unavailable;
    return { ok: true, data };
  }

  async targets(options: TargetsOptions = {}): Promise<AnyEnvelope<TargetsData>> {
    try {
      if (options.surface !== undefined && !SURFACES.includes(options.surface)) {
        throw new AnyError(
          "invalid_argument",
          `Unknown surface "${String(options.surface)}".`,
          { hint: `Use one of: ${SURFACES.join(", ")}` }
        );
      }
      const host = options.host?.trim();
      if (host !== undefined && host !== "" && host !== "all") {
        return await this.remoteTargetsForHost(host, options);
      }
      if (host === "all") {
        return await this.allHostsTargets(options);
      }
      const local = await this.collectLocalTargets(options, false);
      const data: TargetsData = { targets: local.targets };
      if (options.includeCapabilities) data.capabilities = local.capabilities;
      if (Object.keys(local.unavailable).length > 0) data.unavailable = local.unavailable;
      return { ok: true, data };
    } catch (error) {
      return this.handleError(error);
    }
  }

  async snapshot(
    targetRaw: string,
    options: SnapshotRequestOptions & { sessionId?: string } = {}
  ): Promise<AnyEnvelope<SnapshotEnvelopeData>> {
    let parsed: ParsedTarget | undefined;
    try {
      parsed = parseTarget(targetRaw);
      const canonical = formatTarget(parsed);
      this.sessions.checkAccess(canonical, options.sessionId);
      const driver = this.requireDriver(parsed.surface);
      await this.ensureCapability(driver, "snapshot", parsed);
      const bypass = options.noCache === true || options.fullTree === true;
      if (bypass) {
        // Explicit full-tree / no-cache forces a fresh scan and invalidates the
        // in-memory cache so subsequent cached reads cannot be stale.
        this.snapshotCache.invalidate(canonical);
      } else {
        const hit = this.snapshotCache.get(canonical, options);
        if (hit !== null) {
          if (typeof driver.restoreSnapshotState === "function") {
            try {
              driver.restoreSnapshotState(parsed, options, hit);
            } catch {
              // A failed ref-table resync must never turn a cache hit into an error.
            }
          }
          const hitView: SnapshotView = {
            text: hit.text,
            treeDiff: hit.treeDiff,
            refs: { ...hit.refs },
            nodeCount: hit.nodeCount,
            truncated: hit.truncated
          };
          return {
            ok: true,
            target: canonical,
            data: {
              treeDiff: hit.treeDiff,
              nodeCount: hit.nodeCount,
              truncated: hit.truncated,
              meta: { cacheHit: true },
              timingsMs: { total: 0, cacheHit: true }
            },
            snapshot: hitView
          };
        }
      }
      const cacheKey = snapshotCacheKey(canonical, options);
      const cache = this.snapshotCacheStore.load();
      const cached = options.fullTree ? undefined : cache[cacheKey];
      const previous = options.fullTree ? undefined : (options.previous ?? cached);
      const result = await driver.snapshot(parsed, { ...options, previous });
      cache[cacheKey] = result.state;
      this.snapshotCacheStore.save(cache);
      if (!bypass) this.snapshotCache.set(canonical, options, result);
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
      return this.handleError(error, parsed !== undefined ? formatTarget(parsed) : undefined);
    }
  }

  async act(
    targetRaw: string,
    req: ActRequest & { sessionId?: string }
  ): Promise<AnyEnvelope<ActResult>> {
    let parsed: ParsedTarget | undefined;
    let dispatched = false;
    try {
      parsed = parseTarget(targetRaw);
      const canonical = formatTarget(parsed);
      const lease = this.sessions.checkAccess(canonical, req?.sessionId);
      const driver = this.requireDriver(parsed.surface);
      await this.ensureCapability(driver, "act", parsed);
      if (!req || typeof req.kind !== "string" || req.kind.trim() === "") {
        throw new AnyError("invalid_argument", 'act requires a non-empty "kind"', {
          hint: `Supported kinds: ${ACT_KINDS.join(", ")}`
        });
      }
      if (req.html !== undefined && typeof req.html !== "string") {
        throw new AnyError("invalid_argument", 'act "html" must be a string.');
      }
      if (req.append !== undefined && typeof req.append !== "boolean") {
        throw new AnyError("invalid_argument", 'act "append" must be a boolean.');
      }
      const effectiveReq: ActRequest =
        req.foreground === undefined && lease?.foreground === true
          ? { ...req, foreground: true }
          : req;
      assertActSecurity(this.security, effectiveReq, { remoteTarget: parsed.remote !== undefined });
      validateBrowserActTarget(parsed, effectiveReq);
      dispatched = true;
      const result = await driver.act(parsed, effectiveReq);
      this.applyActToSnapshotCache(canonical, effectiveReq.kind, result);
      return { ok: true, target: canonical, data: result };
    } catch (error) {
      if (dispatched && parsed !== undefined) {
        // Never leave a potentially stale tree cached after a dispatched write.
        this.snapshotCache.invalidate(formatTarget(parsed));
      }
      return this.handleError(error, parsed !== undefined ? formatTarget(parsed) : undefined);
    }
  }

  private applyActToSnapshotCache(canonical: string, kind: string, result: ActResult): void {
    if (result.snapshot !== undefined && result.snapshot !== null) {
      this.refreshSnapshotCacheFromPostSnapshot(canonical, result.snapshot);
      return;
    }
    const unchanged =
      result.snapshotUnchanged === true ||
      /\bno\s+change\b|\bunchanged\b/i.test(result.message ?? "");
    if (unchanged) return;
    this.snapshotCache.invalidate(canonical);
    void kind;
  }

  private refreshSnapshotCacheFromPostSnapshot(
    canonical: string,
    snapshot: SnapshotBuildResult
  ): void {
    const normalized: SnapshotBuildResult =
      snapshot.state !== undefined &&
      typeof snapshot.state === "object" &&
      snapshot.state !== null &&
      Array.isArray(snapshot.state.entries)
        ? snapshot
        : snapshotBuildFromView({
            text: snapshot.text,
            treeDiff: snapshot.treeDiff,
            refs: snapshot.refs ?? {},
            nodeCount: snapshot.nodeCount,
            truncated: snapshot.truncated
          });
    // Refresh the in-memory default variant; keep the persisted treeDiff
    // baseline from the last explicit snapshot call so a later cold
    // snapshot still reports an incremental delta from what the caller saw.
    this.snapshotCache.setDefault(canonical, normalized);
  }

  async wait(
    targetRaw: string,
    req: WaitRequest & { sessionId?: string }
  ): Promise<AnyEnvelope<WaitResult>> {
    let parsed: ParsedTarget | undefined;
    let dispatched = false;
    try {
      parsed = parseTarget(targetRaw);
      const canonical = formatTarget(parsed);
      this.sessions.checkAccess(canonical, req?.sessionId);
      const driver = this.requireDriver(parsed.surface);
      await this.ensureCapability(driver, "wait", parsed);
      const hasCondition =
        req !== undefined &&
        (req.text !== undefined ||
          req.gone !== undefined ||
          req.enabled !== undefined ||
          req.selector !== undefined ||
          req.delayMs !== undefined);
      if (!hasCondition) {
        throw new AnyError(
          "invalid_argument",
          "wait requires at least one of: text, gone, enabled, selector, delayMs",
          {
            hint: 'Example: any-use wait browser:chrome:1 --text "Order placed" --timeout 3000'
          }
        );
      }
      if (req.selector !== undefined && (typeof req.selector !== "string" || req.selector.trim() === "")) {
        throw new AnyError("invalid_argument", 'wait "selector" must be a non-empty CSS selector string.');
      }
      if (req.delayMs !== undefined) {
        if (
          typeof req.delayMs !== "number" ||
          !Number.isFinite(req.delayMs) ||
          req.delayMs < 0 ||
          req.delayMs > MAX_WAIT_DELAY_MS
        ) {
          throw new AnyError(
            "invalid_argument",
            `wait "delayMs" must be a finite number between 0 and ${MAX_WAIT_DELAY_MS}, got ${String(req.delayMs)}.`
          );
        }
        if (
          req.text === undefined &&
          req.gone === undefined &&
          req.enabled === undefined &&
          req.selector === undefined
        ) {
          const started = this.now();
          if (req.delayMs > 0) await this.sleep(req.delayMs);
          this.snapshotCache.invalidate(canonical);
          return {
            ok: true,
            target: canonical,
            data: {
              satisfied: true,
              elapsedMs: Math.max(0, this.now() - started),
              conditions: [`delayMs=${req.delayMs}`],
              matched: { delayMs: req.delayMs }
            }
          };
        }
      }
      dispatched = true;
      const result = await driver.wait(parsed, req);
      this.snapshotCache.invalidate(canonical);
      return { ok: true, target: canonical, data: result };
    } catch (error) {
      if (dispatched && parsed !== undefined) {
        this.snapshotCache.invalidate(formatTarget(parsed));
      }
      return this.handleError(error, parsed !== undefined ? formatTarget(parsed) : undefined);
    }
  }

  /**
   * Execute a deterministic small batch (max 20 steps) in order. Each step
   * reuses this router's act/wait/snapshot paths so session leases, foreground
   * policy, security gates and capability checks remain identical. Remote
   * targets are forwarded whole to the relay host in one HTTP request.
   */
  async batch(targetRaw: string, req: BatchRequest): Promise<AnyEnvelope<BatchResult>> {
    let parsed: ParsedTarget | undefined;
    try {
      parsed = parseTarget(targetRaw);
      const canonical = formatTarget(parsed);
      this.validateBatchRequest(req);
      this.sessions.checkAccess(canonical, req.sessionId);
      const remoteTarget = parsed.remote !== undefined;
      for (const step of req.steps) {
        if (step.op === "act") {
          assertActSecurity(this.security, step.request as ActRequest, { remoteTarget });
        }
      }
      if (
        parsed.remote !== undefined &&
        this.remoteTargetsProvider?.batch !== undefined
      ) {
        const remoteEnvelope = await this.remoteTargetsProvider.batch(canonical, req);
        if (!remoteEnvelope.ok && remoteEnvelope.error.code === "challenge_detected") {
          this.notifyChallenge(remoteEnvelope.error, canonical);
        }
        return remoteEnvelope;
      }
      const stopOnError = req.stopOnError !== false;
      const postSnapshotMode: BatchPostSnapshotMode = req.postSnapshot ?? "final";
      const lastStepIndex = req.steps.length - 1;
      const results: BatchStepResult[] = [];
      let completed = 0;
      let stoppedEarly = false;
      const totalStarted = this.now();
      for (let index = 0; index < req.steps.length; index += 1) {
        const step = req.steps[index] as BatchStep;
        const started = this.now();
        const requestRecord = (step.request ?? {}) as unknown as Record<string, unknown>;
        const requestSessionId =
          req.sessionId ??
          (typeof requestRecord.sessionId === "string" ? requestRecord.sessionId : undefined);
        let envelope: AnyEnvelope<unknown>;
        if (step.op === "act") {
          const actReq = { ...(step.request as ActRequest) } as ActRequest & { sessionId?: string };
          if (requestSessionId !== undefined) actReq.sessionId = requestSessionId;
          if (actReq.foreground === undefined && req.foreground !== undefined) {
            actReq.foreground = req.foreground;
          }
          const shouldSkipPostSnapshot =
            postSnapshotMode === "none" ||
            (postSnapshotMode === "final" && index < lastStepIndex);
          if (shouldSkipPostSnapshot && actReq.skipPostSnapshot === undefined) {
            actReq.skipPostSnapshot = true;
          }
          envelope = await this.act(targetRaw, actReq);
        } else if (step.op === "wait") {
          const waitReq = {
            ...((step.request ?? {}) as WaitRequest),
            ...(step.delayMs !== undefined && (step.request as WaitRequest | undefined)?.delayMs === undefined
              ? { delayMs: step.delayMs }
              : {})
          } as WaitRequest & { sessionId?: string };
          if (requestSessionId !== undefined) waitReq.sessionId = requestSessionId;
          envelope = await this.wait(targetRaw, waitReq);
        } else {
          const snapshotReq = { ...((step.request ?? {}) as SnapshotRequestOptions) } as SnapshotRequestOptions & {
            sessionId?: string;
          };
          if (requestSessionId !== undefined) snapshotReq.sessionId = requestSessionId;
          envelope = await this.snapshot(targetRaw, snapshotReq);
        }
        const durationMs = Math.max(0, this.now() - started);
        if (envelope.ok) {
          completed += 1;
          const snapshot = stepSnapshot(step, envelope);
          results.push({
            index,
            op: step.op,
            ok: true,
            ...(envelope.data !== undefined ? { data: envelope.data } : {}),
            ...(snapshot !== undefined ? { snapshot } : {}),
            durationMs
          });
        } else {
          if (envelope.error.code === "challenge_detected") {
            // Never continue blind execution or take post-snapshots once a human
            // verification challenge is hit; surface challenge_detected immediately.
            const details = isRecord(envelope.error.details)
              ? {
                  ...envelope.error.details,
                  batchStepIndex: index,
                  batchCompleted: completed,
                  batchTotal: req.steps.length
                }
              : {
                  batchStepIndex: index,
                  batchCompleted: completed,
                  batchTotal: req.steps.length
                };
            return {
              ok: false,
              target: canonical,
              error: {
                ...envelope.error,
                details
              }
            };
          }
          results.push({ index, op: step.op, ok: false, error: envelope.error, durationMs });
          if (stopOnError) {
            stoppedEarly = true;
            break;
          }
        }
      }
      let finalSnapshot: SnapshotView | undefined;
      if (postSnapshotMode === "final" && completed > 0) {
        const lastResult = results[results.length - 1];
        if (lastResult?.ok === true && lastResult.snapshot !== undefined) {
          finalSnapshot = {
            text: lastResult.snapshot.text,
            treeDiff: lastResult.snapshot.treeDiff,
            refs: lastResult.snapshot.refs,
            nodeCount: lastResult.snapshot.nodeCount,
            truncated: lastResult.snapshot.truncated
          };
        } else {
          const snapEnv = await this.snapshot(targetRaw, {
            noCache: true,
            ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {})
          });
          if (!snapEnv.ok && snapEnv.error.code === "challenge_detected") {
            return {
              ok: false,
              target: canonical,
              error: snapEnv.error
            };
          }
          if (snapEnv.ok && snapEnv.snapshot !== undefined) {
            finalSnapshot = snapEnv.snapshot;
          }
        }
      }
      return {
        ok: true,
        target: canonical,
        data: {
          completed,
          total: req.steps.length,
          stoppedEarly,
          results,
          ...(finalSnapshot !== undefined ? { snapshot: finalSnapshot } : {}),
          totalDurationMs: Math.max(0, this.now() - totalStarted)
        },
        ...(finalSnapshot !== undefined ? { snapshot: finalSnapshot } : {})
      };
    } catch (error) {
      return this.handleError(
        error,
        parsed !== undefined ? formatTarget(parsed) : undefined,
      );
    }
  }

  private validateBatchRequest(req: BatchRequest): void {
    if (!isRecord(req)) {
      throw new AnyError("invalid_argument", "batch requires a JSON object request.");
    }
    if (!Array.isArray(req.steps)) {
      throw new AnyError("invalid_argument", 'batch requires a "steps" array.', {
        hint: 'Example: {"steps":[{"op":"act","request":{"kind":"click","ref":"@e1"}}]}'
      });
    }
    if (req.steps.length === 0) {
      throw new AnyError("invalid_argument", "batch requires at least one step.");
    }
    if (req.steps.length > MAX_BATCH_STEPS) {
      throw new AnyError(
        "invalid_argument",
        `batch supports at most ${MAX_BATCH_STEPS} steps, got ${req.steps.length}.`
      );
    }
    if (req.stopOnError !== undefined && typeof req.stopOnError !== "boolean") {
      throw new AnyError("invalid_argument", 'batch "stopOnError" must be a boolean.');
    }
    if (
      req.postSnapshot !== undefined &&
      req.postSnapshot !== "final" &&
      req.postSnapshot !== "none" &&
      req.postSnapshot !== "each"
    ) {
      throw new AnyError(
        "invalid_argument",
        `batch "postSnapshot" must be "final", "none", or "each", got ${JSON.stringify(req.postSnapshot)}.`
      );
    }
    for (let index = 0; index < req.steps.length; index += 1) {
      const step = req.steps[index] as unknown;
      if (!isRecord(step)) {
        throw new AnyError("invalid_argument", `batch step ${index} must be an object.`);
      }
      if (step.op !== "act" && step.op !== "wait" && step.op !== "snapshot") {
        throw new AnyError(
          "invalid_argument",
          `batch step ${index} has invalid op "${String(step.op)}"; use act, wait or snapshot.`
        );
      }
      if (step.op === "wait" && step.request === undefined && typeof step.delayMs === "number") {
        if (!Number.isFinite(step.delayMs) || step.delayMs < 0 || step.delayMs > MAX_WAIT_DELAY_MS) {
          throw new AnyError(
            "invalid_argument",
            `batch step ${index} delayMs must be between 0 and ${MAX_WAIT_DELAY_MS}, got ${String(step.delayMs)}.`
          );
        }
        continue;
      }
      if (!isRecord(step.request)) {
        throw new AnyError("invalid_argument", `batch step ${index} requires a "request" object.`);
      }
    }
  }

  async screenshot(
    targetRaw: string,
    req: ScreenshotRequest & { sessionId?: string } = {}
  ): Promise<AnyEnvelope<ScreenshotResult>> {
    let parsed: ParsedTarget | undefined;
    try {
      parsed = parseTarget(targetRaw);
      const canonical = formatTarget(parsed);
      const lease = this.sessions.checkAccess(canonical, req?.sessionId);
      const driver = this.requireDriver(parsed.surface);
      await this.ensureCapability(driver, "screenshot", parsed);
      const effectiveReq: ScreenshotRequest & { sessionId?: string } =
        req.foreground === undefined && lease?.foreground === true
          ? { ...req, foreground: true }
          : req;
      const result = await driver.screenshot(parsed, effectiveReq);
      return { ok: true, target: canonical, data: result };
    } catch (error) {
      return this.handleError(error, parsed !== undefined ? formatTarget(parsed) : undefined);
    }
  }

  async session(req: SessionRequest): Promise<AnyEnvelope<SessionData>> {
    let targetForError: string | undefined;
    try {
      if (!req || typeof req.op !== "string") {
        throw new AnyError("invalid_argument", 'session requires an "op"', {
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
            throw new AnyError("invalid_argument", 'session acquire requires "target"', {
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
            throw new AnyError("invalid_argument", 'session release requires "target" or "sessionId"');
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
            throw new AnyError("invalid_argument", 'session status requires "target" or "sessionId"');
          }
          const lease = this.sessions.status({ target: req.target, sessionId: req.sessionId });
          const envelope: AnyEnvelope<SessionData> = {
            ok: true,
            data: { active: lease !== null, lease }
          };
          if (targetForError !== undefined) envelope.target = targetForError;
          return envelope;
        }
        default:
          throw new AnyError("invalid_argument", `Unknown session op "${req.op}"`, {
            hint: "Use one of: acquire, release, list, status"
          });
      }
    } catch (error) {
      return this.handleError(error, targetForError);
    }
  }

  private async notifySessionRelease(lease: SessionLease): Promise<void> {
    try {
      const parsed = parseTarget(lease.target);
      const driver = this.drivers.get(parsed.surface);
      if (driver?.onSessionRelease !== undefined) await driver.onSessionRelease(parsed, lease);
      this.snapshotCache.invalidate(lease.target);
    } catch {
      // Best-effort cleanup: release must always succeed even if the hook fails.
    }
  }
}

/** @deprecated Use `AnyRouterOptions`. */
export type OmniRouterOptions = AnyRouterOptions;
/** @deprecated Use `AnyRouter`. */
export const OmniRouter = AnyRouter;
/** @deprecated Use `AnyRouter`. */
export type OmniRouter = AnyRouter;
