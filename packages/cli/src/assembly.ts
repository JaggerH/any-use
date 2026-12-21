import * as C from "@omni-use/core";
import { OmniError, badArg, compact, errMsg, intErr, isRecord, str } from "@omni-use/core";
import {
  BROWSER_INSTALL_HINT,
  createBrowserDriver,
  type BrowserDriverOptions,
} from "@omni-use/driver-browser";
import { DESKTOP_INSTALL_HINTS, DesktopA11yDriver } from "@omni-use/driver-desktop";
import { MOBILE_MCP_INSTALL_HINT, createAndroidDriver } from "@omni-use/driver-android";
import { MOBILE_MCP_INSTALL_HINT as IOS_HINT, createIosDriver } from "@omni-use/driver-ios";
import {
  RemoteDriverProxy,
  RemoteRelayClient,
  envelopeToOmniError,
  type RunningRelayServer,
} from "@omni-use/relay";

export const OMNI_USE_VERSION = "0.1.0";
export const REQUIRED_NODE_MAJOR = 20;
export const MOBILE_MCP_UPSTREAM = "@mobilenext/mobile-mcp";

export interface CliRuntimeIO {
  env: NodeJS.ProcessEnv;
  onRelayServer?: (running: RunningRelayServer) => void;
}
export type DefaultDrivers = Record<C.Surface, C.OmniDriver>;
export interface RelayEndpointConfig {
  url: string;
  token?: string;
}
export type RelayConfig = Record<string, RelayEndpointConfig>;
export interface AssemblyOptions {
  cdpUrl?: string;
  browserEngine?: string;
  relayFlags?: string[];
  relays?: RelayConfig;
}
export interface ParsedRelayFlag {
  host: string;
  endpoint: RelayEndpointConfig;
}

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const badRelay = (m: string) =>
  badArg(m, "Use --relay <host>=<url>[,token=<token>] or OMNI_USE_RELAYS.");

function normUrl(raw: string) {
  const t = raw.trim();
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    throw badRelay(`Invalid relay URL "${raw}"`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:")
    throw badRelay(`Invalid protocol "${u.protocol}"`);
  return t.replace(/\/+$/, "");
}

export function parseRelayFlag(raw: string): ParsedRelayFlag {
  const t = raw.trim();
  const eq = t.indexOf("=");
  const host = eq > 0 ? t.slice(0, eq).trim() : "";
  if (!HOST_RE.test(host)) throw badRelay(`Invalid --relay value "${raw}"`);
  const [urlPart = "", ...rest] = t.slice(eq + 1).split(",");
  let token: string | undefined;
  for (const seg of rest) {
    const p = seg.trim();
    if (!p) continue;
    const m = /^token=(.*)$/.exec(p);
    if (!m) throw badRelay(`Invalid --relay field "${seg}"`);
    token = m[1]!.trim();
  }
  return { host, endpoint: compact({ url: normUrl(urlPart), token: token || undefined }) };
}

export function parseRelayEnv(raw: string | undefined): RelayConfig {
  const cfg: RelayConfig = {};
  if (!raw?.trim()) return cfg;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (e) {
    throw badRelay(`OMNI_USE_RELAYS invalid JSON: ${errMsg(e)}`);
  }
  if (!isRecord(parsed)) throw badRelay("OMNI_USE_RELAYS must be a JSON object.");
  for (const [host, val] of Object.entries(parsed)) {
    if (!HOST_RE.test(host)) throw badRelay(`Invalid relay host "${host}"`);
    if (typeof val === "string") {
      cfg[host] = { url: normUrl(val) };
      continue;
    }
    const u = isRecord(val) ? (val.url ?? val.baseUrl) : undefined;
    if (typeof u !== "string") throw badRelay(`OMNI_USE_RELAYS["${host}"] needs string url.`);
    if (isRecord(val) && val.token != null && typeof val.token !== "string")
      throw badRelay(`OMNI_USE_RELAYS["${host}"].token must be string.`);
    cfg[host] = compact({
      url: normUrl(u),
      token: (isRecord(val) ? str(val.token) : undefined) || undefined,
    });
  }
  return cfg;
}

export function resolveRelayConfig(env: NodeJS.ProcessEnv, flags: string[] = []): RelayConfig {
  const cfg = parseRelayEnv(env.OMNI_USE_RELAYS);
  for (const flag of flags) {
    const { host, endpoint } = parseRelayFlag(flag);
    cfg[host] = compact({ url: endpoint.url, token: endpoint.token ?? cfg[host]?.token });
  }
  return cfg;
}

export const createRelayClient = (
  io: Pick<CliRuntimeIO, "env">,
  config: RelayConfig,
  fetchImpl?: typeof fetch,
) =>
  new RemoteRelayClient(
    compact({
      hosts: Object.fromEntries(
        Object.entries(config).map(([h, e]) => [h, compact({ baseUrl: e.url, token: e.token })]),
      ),
      env: io.env,
      fetch: fetchImpl,
    }),
  );

export function resolveBrowserDriverOptions(
  io: Pick<CliRuntimeIO, "env">,
  opts: AssemblyOptions = {},
): BrowserDriverOptions {
  const engine = opts.browserEngine?.trim() || io.env.OMNI_USE_BROWSER_ENGINE?.trim();
  if (engine && engine !== "agent-browser" && engine !== "chrome-devtools-mcp")
    throw badArg(`Invalid browser engine "${engine}".`);
  return compact({
    upstream: (engine || undefined) as BrowserDriverOptions["upstream"],
    cdpUrl: opts.cdpUrl?.trim() || io.env.OMNI_USE_CDP_URL?.trim() || undefined,
  });
}

export const createDefaultDrivers = (
  io: Pick<CliRuntimeIO, "env">,
  opts: AssemblyOptions = {},
): DefaultDrivers => ({
  browser: createBrowserDriver(resolveBrowserDriverOptions(io, opts)),
  desktop: new DesktopA11yDriver({ env: io.env }),
  android: createAndroidDriver(),
  ios: createIosDriver(),
});

export class RemoteAwareDriver implements C.OmniDriver {
  readonly name = "remote-aware";
  constructor(
    private local: C.OmniDriver,
    private remote: RemoteDriverProxy,
  ) {}
  get surface() {
    return this.local.surface;
  }
  capabilities = async () => ({
    ...(await this.local.capabilities()),
    snapshot: true,
    act: true,
    wait: true,
    screenshot: true,
    targets: true,
  });
  targets = () => this.local.targets();
  private unwrap<T>(env: C.OmniEnvelope<T>, label: string): T {
    if (!env.ok) throw envelopeToOmniError(env) ?? intErr(env.error.message);
    if (env.data === undefined) throw intErr(`Remote ${label} missing data.`);
    return env.data;
  }
  async snapshot(target: C.ParsedTarget, opts: C.SnapshotRequestOptions = {}) {
    if (!target.remote) return this.local.snapshot(target, opts);
    const { previous: _p, ...rest } = opts;
    const env = await this.remote.snapshot(target, rest);
    if (!env.ok) throw envelopeToOmniError(env) ?? intErr(env.error.message);
    if (!env.snapshot) throw intErr("Remote snapshot missing view.");
    return { ...env.snapshot, state: { version: 1 as const, entries: [] }, hiddenCount: 0 };
  }
  act = async (t: C.ParsedTarget, req: C.ActRequest) =>
    t.remote ? this.unwrap(await this.remote.act(t, req), "act") : this.local.act(t, req);
  wait = async (t: C.ParsedTarget, req: C.WaitRequest) =>
    t.remote ? this.unwrap(await this.remote.wait(t, req), "wait") : this.local.wait(t, req);
  screenshot = async (t: C.ParsedTarget, req: C.ScreenshotRequest = {}) =>
    t.remote
      ? this.unwrap(await this.remote.screenshot(t, req), "screenshot")
      : this.local.screenshot(t, req);
  close = async () => void (await this.local.close?.());
}

export function registerDefaultDrivers(
  router: { registerDriver(driver: C.OmniDriver): unknown },
  io: Pick<CliRuntimeIO, "env">,
  opts: AssemblyOptions = {},
): DefaultDrivers {
  const drivers = createDefaultDrivers(io, opts);
  const proxy = new RemoteDriverProxy(
    createRelayClient(io, opts.relays ?? resolveRelayConfig(io.env, opts.relayFlags ?? [])),
  );
  for (const d of Object.values(drivers)) router.registerDriver(new RemoteAwareDriver(d, proxy));
  return drivers;
}

export interface DoctorSurfaceReport {
  surface: C.Surface;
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
  surfaces?: C.Surface[];
  code?: string;
  error?: string;
}
export interface DoctorNodeInfo {
  version: string;
  required: string;
  ok: boolean;
}
export interface DoctorReportData {
  version: string;
  node: DoctorNodeInfo;
  surfaces: Record<C.Surface, DoctorSurfaceReport>;
  relays: Record<string, DoctorRelayReport>;
  allReady: boolean;
}
export interface DoctorOptions {
  version?: string;
  drivers?: DefaultDrivers;
  assembly?: AssemblyOptions;
  nodeVersion?: string;
  fetch?: typeof fetch;
  installHintOverrides?: Partial<Record<C.Surface, string>>;
}

const DEF_HINTS: Record<C.Surface, string> = {
  browser: BROWSER_INSTALL_HINT,
  desktop: DESKTOP_INSTALL_HINTS.join(" "),
  android: MOBILE_MCP_INSTALL_HINT,
  ios: IOS_HINT,
};

export async function buildDoctorReport(
  io: Pick<CliRuntimeIO, "env">,
  opts: DoctorOptions = {},
): Promise<C.OmniEnvelope<DoctorReportData>> {
  const drivers = opts.drivers ?? createDefaultDrivers(io, opts.assembly ?? {});
  const relayCfg =
    opts.assembly?.relays ?? resolveRelayConfig(io.env, opts.assembly?.relayFlags ?? []);
  const [surfaceEntries, relayEntries] = await Promise.all([
    Promise.all(
      C.SURFACES.map(async (surface): Promise<[C.Surface, DoctorSurfaceReport]> => {
        let r: Record<string, unknown> = {};
        let error: string | undefined;
        try {
          r = (await drivers[surface].capabilities()) as unknown as Record<string, unknown>;
        } catch (e) {
          error = errMsg(e);
        }
        const installed = r.installed === true;
        const isD = surface === "desktop";
        const upstream =
          str(r.upstream) ?? (surface === "browser" ? "agent-browser" : MOBILE_MCP_UPSTREAM);
        const backend = str(r.backend) ?? "none";
        const ready =
          installed &&
          (!isD || backend !== "none") &&
          r.snapshot !== false &&
          r.act !== false &&
          (isD || r.targets !== false);
        const permissions = isRecord(r.permissions)
          ? Object.fromEntries(
              Object.entries(r.permissions).filter(
                (e): e is [string, boolean] => typeof e[1] === "boolean",
              ),
            )
          : undefined;
        return [
          surface,
          compact({
            surface,
            status: (ready ? "Ready" : "Not Installed") as "Ready" | "Not Installed",
            ready,
            installed,
            engine: ready ? (isD ? backend : upstream) : "none",
            ...(isD ? { backend, platform: str(r.platform) } : { upstream }),
            permissions,
            installCommand: ready
              ? undefined
              : (opts.installHintOverrides?.[surface] ?? DEF_HINTS[surface]),
            notes: str(r.notes),
            error,
          }),
        ];
      }),
    ),
    Promise.all(
      Object.entries(relayCfg).map(async ([host, ep]): Promise<[string, DoctorRelayReport]> => {
        try {
          const h = await createRelayClient(io, { [host]: ep }, opts.fetch).health(host);
          return [
            host,
            {
              host,
              url: ep.url,
              ok: true,
              status: "Healthy",
              version: h.version,
              surfaces: h.surfaces,
            },
          ];
        } catch (e) {
          const o = e instanceof OmniError ? e : C.normalizeError(e);
          return [
            host,
            { host, url: ep.url, ok: false, status: "Offline", code: o.code, error: o.message },
          ];
        }
      }),
    ),
  ]);
  const surfaces = Object.fromEntries(surfaceEntries) as Record<C.Surface, DoctorSurfaceReport>;
  const version = opts.nodeVersion ?? process.versions.node;
  const node: DoctorNodeInfo = {
    version,
    required: `>=${REQUIRED_NODE_MAJOR}`,
    ok: parseInt(version, 10) >= REQUIRED_NODE_MAJOR,
  };
  return {
    ok: true,
    data: {
      version: opts.version ?? OMNI_USE_VERSION,
      node,
      surfaces,
      relays: Object.fromEntries(relayEntries),
      allReady: node.ok && Object.values(surfaces).every((s) => s.ready),
    },
  };
}
