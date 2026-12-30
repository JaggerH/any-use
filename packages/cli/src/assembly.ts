import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  AnyError,
  readEnvWithFallback,
  resolveCallerIdentity,
  type ActRequest,
  type ActResult,
  type DriverCapabilities,
  type DriverTargetInfo,
  type AnyDriver,
  type AnyEnvelope,
  type ParsedTarget,
  type RemoteTargetsProvider,
  type ScreenshotRequest,
  type ScreenshotResult,
  type SnapshotBuildResult,
  type SnapshotRequestOptions,
  type Surface,
  type WaitRequest,
  type WaitResult
} from "@any-use/core";
import {
  BROWSER_INSTALL_HINT,
  createBrowserDriver,
  type BrowserDriverOptions
} from "@any-use/driver-browser";
import {
  DESKTOP_INSTALL_HINTS,
  DesktopA11yDriver
} from "@any-use/driver-desktop";
import {
  MOBILE_MCP_INSTALL_HINT,
  createAndroidDriver
} from "@any-use/driver-android";
import {
  MOBILE_MCP_INSTALL_HINT as IOS_MOBILE_MCP_INSTALL_HINT,
  createIosDriver
} from "@any-use/driver-ios";
import {
  RemoteDriverProxy,
  RemoteRelayClient,
  envelopeToAnyError,
  type RunningRelayServer
} from "@any-use/relay";
import {
  CHROME_AUTO_ALLOW_REMOTE_DEBUG_ENV,
  LEGACY_CHROME_AUTO_ALLOW_REMOTE_DEBUG_ENV,
  createChromeRemoteDebuggingApprover
} from "./chrome-remote-debug-approval.js";

export const ANY_USE_VERSION = "0.1.0";
/** @deprecated Use `ANY_USE_VERSION`. */
export const OMNI_USE_VERSION = ANY_USE_VERSION;
export const REQUIRED_NODE_MAJOR = 20;
export const MOBILE_MCP_UPSTREAM = "@mobilenext/mobile-mcp";

export interface CliRuntimeIO {
  env: NodeJS.ProcessEnv;
  /** Home directory used to auto-load ~/.config/any-use/relays.json (fallback ~/.config/omni-use/relays.json; kept injectable for tests). */
  homeDir?: string;
  onRelayServer?: (running: RunningRelayServer) => void;
}

export interface DefaultDrivers {
  browser: AnyDriver;
  desktop: AnyDriver;
  android: AnyDriver;
  ios: AnyDriver;
}

export interface AssemblyOptions {
  cdpUrl?: string;
  browserEngine?: string;
  relayFlags?: string[];
  relays?: RelayConfig;
  uploadDirs?: readonly string[];
  /** Optional caller identity forwarded via X-Any-Use-Caller and browser connect audit logs. */
  caller?: string;
  /** Optional JSONL audit log path for browser MCP spawn/exit events (false disables). */
  auditLogPath?: string | false;
  /** Optional stderr sink for concise single-line browser MCP audit logs. */
  auditStderr?: ((line: string) => void) | false;
}

export interface RelayEndpointConfig {
  url: string;
  token?: string;
}

export type RelayConfig = Record<string, RelayEndpointConfig>;

const HOST_TOKEN = new RegExp("^[A-Za-z0-9][A-Za-z0-9._-]*$");

function invalidRelay(message: string, hint?: string): AnyError {
  return new AnyError(
    "invalid_argument",
    message,
    hint !== undefined
      ? { hint }
      : { hint: "Use --relay <host>=<url>[,token=<secret>] or set ANY_USE_RELAYS to a JSON host map." }
  );
}

function normalizeRelayUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") throw invalidRelay("Relay URL must not be empty.");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw invalidRelay(`Invalid relay URL "${raw}"`, "Use an http:// or https:// base URL, e.g. http://cortana:8766");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw invalidRelay(`Invalid relay URL protocol "${parsed.protocol}"`, "Use an http:// or https:// base URL.");
  }
  return trimmed.replace(/\/+$/, "");
}

export function parseRelayFlag(raw: string): { host: string; endpoint: RelayEndpointConfig } {
  const trimmed = raw.trim();
  const eq = trimmed.indexOf("=");
  if (eq <= 0) {
    throw invalidRelay(`Invalid --relay value "${raw}"`, "Use --relay <host>=<url>[,token=<secret>] e.g. --relay cortana=http://cortana:8766,token=...");
  }
  const host = trimmed.slice(0, eq).trim();
  if (!HOST_TOKEN.test(host)) {
    throw invalidRelay(`Invalid relay host "${host}"`, "Relay host must match [A-Za-z0-9][A-Za-z0-9._-]*");
  }
  const segments = trimmed.slice(eq + 1).split(",");
  const url = normalizeRelayUrl(segments.shift() ?? "");
  let token: string | undefined;
  for (const segment of segments) {
    const pair = segment.trim();
    if (pair === "") continue;
    const sep = pair.indexOf("=");
    if (sep <= 0) {
      throw invalidRelay(`Invalid --relay field "${segment}"`, "Only token=<secret> is supported after the URL.");
    }
    const key = pair.slice(0, sep).trim();
    const value = pair.slice(sep + 1).trim();
    if (key !== "token") {
      throw invalidRelay(`Unknown --relay field "${key}"`, "Only token=<secret> is supported after the URL.");
    }
    token = value;
  }
  return {
    host,
    endpoint: { url, ...(token !== undefined && token !== "" ? { token } : {}) }
  };
}

export function parseRelayEnv(raw: string | undefined): RelayConfig {
  const config: RelayConfig = {};
  if (raw === undefined || raw.trim() === "") return config;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw invalidRelay(
      `ANY_USE_RELAYS is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      'Set ANY_USE_RELAYS to a JSON map such as {"cortana":{"url":"http://cortana:8766","token":"..."}}'
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalidRelay(
      "ANY_USE_RELAYS must be a JSON object mapping host names to relay endpoints.",
      'Example: {"cortana":{"url":"http://cortana:8766","token":"..."}}'
    );
  }
  for (const [host, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!HOST_TOKEN.test(host)) {
      throw invalidRelay(`Invalid relay host "${host}" in ANY_USE_RELAYS`);
    }
    if (typeof value === "string") {
      config[host] = { url: normalizeRelayUrl(value) };
      continue;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw invalidRelay(
        `ANY_USE_RELAYS["${host}"] must be a URL string or {"url","token"} object.`
      );
    }
    const record = value as Record<string, unknown>;
    const urlValue = record.url ?? record.baseUrl;
    if (typeof urlValue !== "string") {
      throw invalidRelay(`ANY_USE_RELAYS["${host}"] requires a string "url".`);
    }
    const token = record.token;
    if (token !== undefined && typeof token !== "string") {
      throw invalidRelay(`ANY_USE_RELAYS["${host}"].token must be a string.`);
    }
    config[host] = {
      url: normalizeRelayUrl(urlValue),
      ...(typeof token === "string" && token !== "" ? { token } : {})
    };
  }
  return config;
}

/** Default per-user relay map path (`~/.config/any-use/relays.json`). */
export function relaysConfigFilePath(homeDir: string): string {
  return join(homeDir, ".config", "any-use", "relays.json");
}

/** Transitional legacy per-user relay map path (`~/.config/omni-use/relays.json`). */
export function legacyRelaysConfigFilePath(homeDir: string): string {
  return join(homeDir, ".config", "omni-use", "relays.json");
}

/**
 * Load relays from `~/.config/any-use/relays.json` when present, falling back
 * to `~/.config/omni-use/relays.json` if the `any-use` file does not exist.
 * Missing or malformed files are ignored so a broken config never breaks local commands.
 */
export function loadRelayConfigFile(homeDir?: string): RelayConfig {
  if (homeDir === undefined || homeDir.trim() === "") return {};
  const primaryPath = relaysConfigFilePath(homeDir);
  const filePath = existsSync(primaryPath) ? primaryPath : legacyRelaysConfigFilePath(homeDir);
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return {};
  }
  if (raw.trim() === "") return {};
  try {
    return parseRelayEnv(raw);
  } catch {
    return {};
  }
}

export interface ResolveRelayConfigOptions {
  /** When set, auto-load `~/.config/any-use/relays.json` (fallback `~/.config/omni-use/relays.json`) if ANY_USE_RELAYS / OMNI_USE_RELAYS is unset. */
  homeDir?: string;
}

export function resolveRelayConfig(
  env: NodeJS.ProcessEnv,
  relayFlags: string[] = [],
  options: ResolveRelayConfigOptions = {}
): RelayConfig {
  const envRaw = readEnvWithFallback("ANY_USE_RELAYS", "OMNI_USE_RELAYS", env);
  const config =
    envRaw !== undefined && envRaw.trim() !== ""
      ? parseRelayEnv(envRaw)
      : loadRelayConfigFile(options.homeDir);
  for (const flag of relayFlags) {
    const { host, endpoint } = parseRelayFlag(flag);
    const previous = config[host];
    const token = endpoint.token ?? previous?.token;
    config[host] = {
      url: endpoint.url,
      ...(token !== undefined ? { token } : {})
    };
  }
  return config;
}

export function createRelayClient(
  io: Pick<CliRuntimeIO, "env">,
  config: RelayConfig,
  fetchImpl?: typeof fetch,
  caller?: string,
  uploadDirs?: readonly string[]
): RemoteRelayClient {
  const hosts: Record<string, { baseUrl: string; token?: string }> = {};
  for (const [host, endpoint] of Object.entries(config)) {
    hosts[host] = {
      baseUrl: endpoint.url,
      ...(endpoint.token !== undefined ? { token: endpoint.token } : {})
    };
  }
  return new RemoteRelayClient({
    hosts,
    env: io.env,
    stageLocalUploads: true,
    ...(uploadDirs !== undefined ? { uploadDirs } : {}),
    caller: resolveCallerIdentity({
      ...(caller !== undefined ? { caller } : {}),
      role: "cli",
      env: io.env
    }),
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {})
  });
}

export function resolveBrowserDriverOptions(
  io: Pick<CliRuntimeIO, "env">,
  options: AssemblyOptions = {}
): BrowserDriverOptions {
  const envEngine = readEnvWithFallback("ANY_USE_BROWSER_ENGINE", "OMNI_USE_BROWSER_ENGINE", io.env)?.trim();
  const explicitEngine = options.browserEngine?.trim();
  const engine = explicitEngine !== undefined && explicitEngine !== "" ? explicitEngine : envEngine;
  if (engine === "agent-browser" || engine === "chrome-devtools-mcp") {
    // valid
  } else if (engine !== undefined && engine !== "") {
    throw new AnyError("invalid_argument", `Invalid browser upstream engine "${engine}".`, {
      hint: "Set ANY_USE_BROWSER_ENGINE to agent-browser or chrome-devtools-mcp."
    });
  }
  const cdpUrl =
    options.cdpUrl?.trim() ||
    readEnvWithFallback("ANY_USE_CDP_URL", "OMNI_USE_CDP_URL", io.env)?.trim();
  const envUploadDirsRaw = readEnvWithFallback("ANY_USE_UPLOAD_DIRS", "OMNI_USE_UPLOAD_DIRS", io.env);
  const rawUploadDirs =
    options.uploadDirs !== undefined
      ? options.uploadDirs
      : envUploadDirsRaw !== undefined
        ? envUploadDirsRaw.split(delimiter)
        : [];
  const uploadDirs = rawUploadDirs
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0);
  return {
    ...(engine === "agent-browser" || engine === "chrome-devtools-mcp" ? { upstream: engine } : {}),
    ...(cdpUrl !== undefined && cdpUrl !== "" ? { cdpUrl } : {}),
    ...(options.uploadDirs !== undefined || uploadDirs.length > 0 ? { uploadDirs } : {}),
    ...(options.auditLogPath !== undefined ? { auditLogPath: options.auditLogPath } : {}),
    ...(options.auditStderr !== undefined ? { auditStderr: options.auditStderr } : {}),
    ...(options.caller !== undefined ? { callerIdentity: options.caller } : {})
  };
}

export function createDefaultDrivers(
  io: Pick<CliRuntimeIO, "env">,
  options: AssemblyOptions = {}
): DefaultDrivers {
  const desktop = new DesktopA11yDriver({ env: io.env });
  const autoAllowRemoteDebug = readEnvWithFallback(
    CHROME_AUTO_ALLOW_REMOTE_DEBUG_ENV,
    LEGACY_CHROME_AUTO_ALLOW_REMOTE_DEBUG_ENV,
    io.env
  );
  const chromeApprover =
    autoAllowRemoteDebug !== undefined &&
    /^(?:1|true|on|yes)$/i.test(autoAllowRemoteDebug.trim())
      ? createChromeRemoteDebuggingApprover(desktop)
      : undefined;;
  return {
    browser: createBrowserDriver({
      ...resolveBrowserDriverOptions(io, options),
      env: io.env,
      ...(chromeApprover !== undefined
        ? { onChromeConnectStart: (reason) => chromeApprover.trigger(reason) }
        : {})
    }),
    desktop,
    android: createAndroidDriver({ env: io.env }),
    ios: createIosDriver({ env: io.env })
  };
}

/**
 * Wrap a local driver so `remote:<host>/<innerTarget>` requests are forwarded
 * through the relay client while local targets keep using the thin upstream driver.
 */
export class RemoteAwareDriver implements AnyDriver {
  constructor(
    private readonly local: AnyDriver,
    private readonly remote: RemoteDriverProxy
  ) {}

  get surface(): Surface {
    return this.local.surface;
  }

  get name(): string | undefined {
    return this.local.name;
  }

  async capabilities(): Promise<DriverCapabilities> {
    const caps = await this.local.capabilities();
    return {
      ...caps,
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true
    };
  }

  targets(): DriverTargetInfo[] | Promise<DriverTargetInfo[]> {
    return this.local.targets();
  }

  async snapshot(target: ParsedTarget, opts: SnapshotRequestOptions = {}): Promise<SnapshotBuildResult> {
    if (target.remote === undefined) return this.local.snapshot(target, opts);
    const { previous: _previous, ...forward } = opts;
    const envelope = await this.remote.snapshot(target, forward);
    if (!envelope.ok) throw remoteEnvelopeError(envelope);
    if (envelope.snapshot === undefined) {
      throw new AnyError("internal_error", "Remote relay snapshot response is missing the snapshot view.");
    }
    return {
      ...envelope.snapshot,
      state: { version: 1, entries: [] },
      hiddenCount: 0
    };
  }

  async act(target: ParsedTarget, req: ActRequest): Promise<ActResult> {
    if (target.remote === undefined) return this.local.act(target, req);
    const envelope = await this.remote.act(target, req);
    if (!envelope.ok) throw remoteEnvelopeError(envelope);
    if (envelope.data === undefined) {
      throw new AnyError("internal_error", `Remote relay act "${req.kind}" response has no result data.`);
    }
    return envelope.data;
  }

  async wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult> {
    if (target.remote === undefined) return this.local.wait(target, req);
    const envelope = await this.remote.wait(target, req);
    if (!envelope.ok) throw remoteEnvelopeError(envelope);
    if (envelope.data === undefined) {
      throw new AnyError("internal_error", "Remote relay wait response has no result data.");
    }
    return envelope.data;
  }

  async screenshot(target: ParsedTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    if (target.remote === undefined) return this.local.screenshot(target, req);
    const envelope = await this.remote.screenshot(target, req);
    if (!envelope.ok) throw remoteEnvelopeError(envelope);
    if (envelope.data === undefined) {
      throw new AnyError("internal_error", "Remote relay screenshot response has no result data.");
    }
    return envelope.data;
  }

  async close(): Promise<void> {
    await this.local.close?.();
    this.remote.close?.();
  }
}

function remoteEnvelopeError(envelope: AnyEnvelope<unknown>): AnyError {
  if (!envelope.ok) {
    const error = envelopeToAnyError(envelope);
    if (error !== null) return error;
    return new AnyError("internal_error", envelope.error.message);
  }
  return new AnyError("internal_error", "Unexpected remote relay failure.");
}

export interface DefaultRouterLike {
  registerDriver(driver: AnyDriver): unknown;
  setRemoteTargetsProvider?(provider: RemoteTargetsProvider | undefined): unknown;
}

export function resolveAssemblyRelays(
  io: Pick<CliRuntimeIO, "env" | "homeDir">,
  options: AssemblyOptions = {}
): RelayConfig {
  return (
    options.relays ??
    resolveRelayConfig(io.env, options.relayFlags ?? [], {
      ...(io.homeDir !== undefined ? { homeDir: io.homeDir } : {})
    })
  );
}

export function attachRelayTargetsProvider(
  router: DefaultRouterLike,
  io: Pick<CliRuntimeIO, "env">,
  relays: RelayConfig,
  proxy?: RemoteDriverProxy,
  uploadDirs?: readonly string[]
): void {
  if (typeof router.setRemoteTargetsProvider !== "function") return;
  const driverProxy = proxy ?? new RemoteDriverProxy(createRelayClient(io, relays, undefined, undefined, uploadDirs));
  const hosts = Object.keys(relays);
  router.setRemoteTargetsProvider({
    hosts: () => hosts,
    targets: (host, targetsOptions) => driverProxy.targets({ host, ...targetsOptions }),
    batch: (target, req) => driverProxy.batch(target, req),
    close: () => driverProxy.close?.()
  });
}

export function registerDefaultDrivers(
  router: DefaultRouterLike,
  io: Pick<CliRuntimeIO, "env" | "homeDir">,
  options: AssemblyOptions = {}
): DefaultDrivers {
  const drivers = createDefaultDrivers(io, options);
  const relays = resolveAssemblyRelays(io, options);
  const client = createRelayClient(io, relays, undefined, options.caller, options.uploadDirs);
  const proxy = new RemoteDriverProxy(client);
  attachRelayTargetsProvider(router, io, relays, proxy, options.uploadDirs);
  router.registerDriver(new RemoteAwareDriver(drivers.browser, proxy));
  router.registerDriver(new RemoteAwareDriver(drivers.desktop, proxy));
  router.registerDriver(new RemoteAwareDriver(drivers.android, proxy));
  router.registerDriver(new RemoteAwareDriver(drivers.ios, proxy));
  return drivers;
}

export interface DoctorSurfaceReport {
  surface: Surface;
  status: "Ready" | "Not Installed";
  ready: boolean;
  installed: boolean;
  engine: string;
  upstream?: string;
  backend?: string;
  platform?: string;
  permissions?: Record<string, boolean>;
  installCommand?: string;
  notes?: string;
  error?: string;
}

export interface DoctorRelayReport {
  host: string;
  url: string;
  ok: boolean;
  status: "Healthy" | "Offline";
  version?: string;
  surfaces?: Surface[];
  code?: string;
  error?: string;
}

export interface DoctorReportData {
  version: string;
  node: {
    version: string;
    required: string;
    ok: boolean;
  };
  surfaces: Record<Surface, DoctorSurfaceReport>;
  relays: Record<string, DoctorRelayReport>;
  allReady: boolean;
}

export interface DoctorOptions {
  version?: string;
  drivers?: DefaultDrivers;
  assembly?: AssemblyOptions;
  nodeVersion?: string;
  fetch?: typeof fetch;
  installHintOverrides?: {
    browser?: string;
    desktop?: string;
    android?: string;
    ios?: string;
  };
}

async function safeCapabilities(driver: AnyDriver): Promise<{ caps?: DriverCapabilities; error?: unknown }> {
  try {
    return { caps: await driver.capabilities() };
  } catch (error) {
    return { error };
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function prepareSurfaceReport(
  surface: Surface,
  caps: DriverCapabilities | undefined,
  error: unknown,
  installCommand: string
): DoctorSurfaceReport {
  const record = (caps ?? {}) as DriverCapabilities & Record<string, unknown>;
  const installed = record.installed === true;
  const permissionsRaw = record.permissions;
  const permissions =
    typeof permissionsRaw === "object" && permissionsRaw !== null && !Array.isArray(permissionsRaw)
      ? Object.fromEntries(
          Object.entries(permissionsRaw as Record<string, unknown>).filter(
            (entry): entry is [string, boolean] => typeof entry[1] === "boolean"
          )
        )
      : undefined;

  if (surface === "browser") {
    const upstream = typeof record.upstream === "string" ? record.upstream : "agent-browser";
    const ready = installed && record.snapshot !== false && record.act !== false && record.targets !== false;
    const report: DoctorSurfaceReport = {
      surface,
      status: ready ? "Ready" : "Not Installed",
      ready,
      installed,
      engine: ready ? upstream : "none",
      upstream,
      ...(permissions !== undefined ? { permissions } : {}),
      ...(!ready ? { installCommand } : {}),
      ...(typeof record.notes === "string" ? { notes: record.notes } : {}),
      ...(error !== undefined ? { error: errorMessage(error) } : {})
    };
    return report;
  }
  if (surface === "desktop") {
    const backend = typeof record.backend === "string" ? record.backend : "none";
    const platform = typeof record.platform === "string" ? record.platform : undefined;
    const ready = installed && backend !== "none" && record.snapshot !== false && record.act !== false;
    const report: DoctorSurfaceReport = {
      surface,
      status: ready ? "Ready" : "Not Installed",
      ready,
      installed,
      engine: ready ? backend : "none",
      backend,
      ...(platform !== undefined ? { platform } : {}),
      ...(permissions !== undefined ? { permissions } : {}),
      ...(!ready ? { installCommand } : {}),
      ...(typeof record.notes === "string" ? { notes: record.notes } : {}),
      ...(error !== undefined ? { error: errorMessage(error) } : {})
    };
    return report;
  }
  const upstream = typeof record.upstream === "string" ? record.upstream : MOBILE_MCP_UPSTREAM;
  const ready = installed && record.snapshot !== false && record.act !== false && record.targets !== false;
  return {
    surface,
    status: ready ? "Ready" : "Not Installed",
    ready,
    installed,
    engine: ready ? upstream : "none",
    upstream,
    ...(permissions !== undefined ? { permissions } : {}),
    ...(!ready ? { installCommand } : {}),
    ...(typeof record.notes === "string" ? { notes: record.notes } : {}),
    ...(error !== undefined ? { error: errorMessage(error) } : {})
  };
}

export async function buildDoctorReport(
  io: Pick<CliRuntimeIO, "env" | "homeDir">,
  options: DoctorOptions = {}
): Promise<AnyEnvelope<DoctorReportData>> {
  const drivers = options.drivers ?? createDefaultDrivers(io, options.assembly ?? {});
  const relayConfig = resolveAssemblyRelays(io, options.assembly ?? {});
  const relays: Record<string, DoctorRelayReport> = {};
  const capabilityPromise = Promise.all([
    safeCapabilities(drivers.browser),
    safeCapabilities(drivers.desktop),
    safeCapabilities(drivers.android),
    safeCapabilities(drivers.ios)
  ]);
  const relayPromise = Promise.all(
    Object.entries(relayConfig).map(async ([host, endpoint]) => {
      try {
        const client = createRelayClient(io, { [host]: endpoint }, options.fetch);
        try {
          const health = await client.health(host);
          relays[host] = {
            host,
            url: endpoint.url,
            ok: true,
            status: "Healthy",
            version: health.version,
            surfaces: health.surfaces
          };
        } finally {
          client.close();
        }
      } catch (error) {
        const anyErr = error instanceof AnyError ? error : new AnyError("internal_error", errorMessage(error));
        relays[host] = {
          host,
          url: endpoint.url,
          ok: false,
          status: "Offline",
          code: anyErr.code,
          error: anyErr.message
        };
      }
    })
  );
  const [browserCaps, desktopCaps, androidCaps, iosCaps] = await capabilityPromise;
  const hints = {
    browser: options.installHintOverrides?.browser ?? BROWSER_INSTALL_HINT,
    desktop: options.installHintOverrides?.desktop ?? DESKTOP_INSTALL_HINTS.join(" "),
    android: options.installHintOverrides?.android ?? MOBILE_MCP_INSTALL_HINT,
    ios: options.installHintOverrides?.ios ?? IOS_MOBILE_MCP_INSTALL_HINT
  };
  const surfaces: Record<Surface, DoctorSurfaceReport> = {
    browser: prepareSurfaceReport("browser", browserCaps.caps, browserCaps.error, hints.browser),
    desktop: prepareSurfaceReport("desktop", desktopCaps.caps, desktopCaps.error, hints.desktop),
    android: prepareSurfaceReport("android", androidCaps.caps, androidCaps.error, hints.android),
    ios: prepareSurfaceReport("ios", iosCaps.caps, iosCaps.error, hints.ios)
  };
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split(".")[0] ?? "", 10);
  const node = {
    version: nodeVersion,
    required: `>=${REQUIRED_NODE_MAJOR}`,
    ok: Number.isFinite(nodeMajor) && nodeMajor >= REQUIRED_NODE_MAJOR
  };

  await relayPromise;

  const surfaceList = Object.values(surfaces);
  const allReady = node.ok && surfaceList.every((surface) => surface.ready);
  return {
    ok: true,
    data: {
      version: options.version ?? ANY_USE_VERSION,
      node,
      surfaces,
      relays,
      allReady
    }
  };
}
