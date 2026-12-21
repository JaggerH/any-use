import { readFileSync } from "node:fs";
import { posix as posixPath, win32 as win32Path } from "node:path";
import { OmniError } from "@omni-use/core";

export type BrowserKind = "chrome" | "edge";

export interface DiscoveryFs {
  readFileSync(path: string, encoding: "utf8"): string;
}

export interface DiscoveryFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type DiscoveryFetch = (url: string) => Promise<DiscoveryFetchResponse>;

export interface ResolveCdpEndpointOptions {
  browser?: BrowserKind;
  /** Explicit ws:// URL or http:// DevTools endpoint (queries /json/version). */
  cdpUrl?: string;
  /** Override the browser user data dir containing DevToolsActivePort. */
  userDataDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fs?: DiscoveryFs;
  fetch?: DiscoveryFetch;
}

export interface CdpEndpoint {
  wsUrl: string;
  browser: BrowserKind;
  source: "cdp-url" | "devtools-active-port";
  port?: number;
  userDataDir?: string;
  browserVersion?: string;
}

export const TARGET_OFFLINE_HINT =
  "Enable native remote debugging in chrome://inspect/#remote-debugging (or edge://inspect/#remote-debugging), or pass --cdp-url.";

function targetOffline(message: string, cause?: unknown): OmniError {
  return new OmniError("target_offline", message, {
    retryable: true,
    sideEffectDelivered: "no",
    hint: TARGET_OFFLINE_HINT,
    ...(cause !== undefined ? { cause } : {})
  });
}

function isWsl(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  return platform === "linux" && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP || env.WSLENV);
}

function wslProfileDirs(browser: BrowserKind, env: NodeJS.ProcessEnv): string[] {
  const subPath = browser === "chrome"
    ? ["AppData", "Local", "Google", "Chrome", "User Data"]
    : ["AppData", "Local", "Microsoft", "Edge", "User Data"];
  const winProfile = env.USERPROFILE;
  if (winProfile !== undefined && winProfile !== "") {
    const match = /^([A-Za-z]):[\\/](.*)$/.exec(winProfile);
    if (match !== null) {
      const drive = (match[1] as string).toLowerCase();
      const rest = (match[2] as string).split(/[\\/]+/).filter((part) => part.length > 0);
      return [posixPath.join(`/mnt/${drive}`, ...rest, ...subPath)];
    }
  }
  const user = env.USERNAME ?? env.USER;
  if (user !== undefined && user !== "") {
    return [posixPath.join("/mnt/c/Users", user, ...subPath)];
  }
  return [];
}

/** Candidate default User Data directories for Chrome or Edge on a platform. */
export function defaultUserDataDirs(
  browser: BrowserKind,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv
): string[] {
  const dirs: string[] = [];
  const push = (dir: string | undefined): void => {
    if (dir !== undefined && dir !== "" && !dirs.includes(dir)) dirs.push(dir);
  };

  const envOverride = browser === "chrome" ? env.CHROME_USER_DATA_DIR : env.EDGE_USER_DATA_DIR;
  push(envOverride);

  if (isWsl(platform, env)) {
    for (const dir of wslProfileDirs(browser, env)) push(dir);
  }

  if (platform === "win32") {
    const profile = env.USERPROFILE ?? "";
    const localAppData = env.LOCALAPPDATA ?? (profile !== "" ? win32Path.join(profile, "AppData", "Local") : "");
    if (localAppData !== "") {
      push(browser === "chrome"
        ? win32Path.join(localAppData, "Google", "Chrome", "User Data")
        : win32Path.join(localAppData, "Microsoft", "Edge", "User Data"));
    }
    return dirs;
  }

  const home = env.HOME ?? "";
  if (platform === "darwin") {
    if (home !== "") {
      push(browser === "chrome"
        ? posixPath.join(home, "Library", "Application Support", "Google", "Chrome")
        : posixPath.join(home, "Library", "Application Support", "Microsoft Edge"));
    }
    return dirs;
  }

  // Linux (including WSL native fallback)
  const configBase = env.XDG_CONFIG_HOME !== undefined && env.XDG_CONFIG_HOME !== ""
    ? env.XDG_CONFIG_HOME
    : home !== ""
      ? posixPath.join(home, ".config")
      : "";
  if (configBase !== "") {
    push(posixPath.join(configBase, browser === "chrome" ? "google-chrome" : "microsoft-edge"));
  }
  return dirs;
}

function activePortPath(dir: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? win32Path.join(dir, "DevToolsActivePort") : posixPath.join(dir, "DevToolsActivePort");
}

function parseDevToolsActivePort(raw: string): { port: number; wsPath: string } | null {
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim());
  const portLine = lines[0];
  const wsPath = lines[1];
  if (portLine === undefined || wsPath === undefined) return null;
  if (!/^[0-9]+$/.test(portLine)) return null;
  const port = Number(portLine);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!wsPath.startsWith("/")) return null;
  return { port, wsPath };
}

function readActivePort(
  dir: string,
  fsImpl: DiscoveryFs,
  platform: NodeJS.Platform
): { port: number; wsPath: string } | null {
  let raw: string;
  try {
    raw = fsImpl.readFileSync(activePortPath(dir, platform), "utf8");
  } catch {
    return null;
  }
  return parseDevToolsActivePort(raw);
}

function versionEndpointUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.pathname.endsWith("/json/version")) return parsed.toString();
    parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/json/version`;
    return parsed.toString();
  } catch {
    return null;
  }
}

async function resolveExplicitCdpUrl(
  raw: string,
  browserOpt: BrowserKind | undefined,
  fetchOpt: DiscoveryFetch | undefined
): Promise<CdpEndpoint> {
  const trimmed = raw.trim();

  if (/^wss?:\/\//i.test(trimmed)) {
    return {
      wsUrl: trimmed,
      browser: browserOpt ?? "chrome",
      source: "cdp-url"
    };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const versionUrl = versionEndpointUrl(trimmed);
    if (versionUrl === null) {
      throw new OmniError("invalid_argument", `Invalid CDP URL "${raw}"`, {
        hint: "Pass a ws:// debugger URL or an http:// DevTools endpoint such as http://127.0.0.1:9222."
      });
    }
    const fetchFn = fetchOpt ?? (globalThis as { fetch?: DiscoveryFetch }).fetch;
    if (fetchFn === undefined) {
      throw targetOffline("No fetch implementation is available to query the DevTools /json/version endpoint.");
    }
    let response: DiscoveryFetchResponse;
    try {
      response = await fetchFn(versionUrl);
    } catch (error) {
      throw targetOffline(`Unable to reach CDP endpoint at ${trimmed}.`, error);
    }
    if (!response.ok) {
      throw targetOffline(`CDP endpoint ${versionUrl} returned HTTP ${response.status}.`);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw targetOffline(`CDP endpoint ${versionUrl} returned invalid JSON.`, error);
    }
    const record = (payload !== null && typeof payload === "object" ? payload : {}) as {
      webSocketDebuggerUrl?: unknown;
      Browser?: unknown;
    };
    if (typeof record.webSocketDebuggerUrl !== "string" || record.webSocketDebuggerUrl.trim() === "") {
      throw targetOffline(`CDP endpoint ${versionUrl} did not expose webSocketDebuggerUrl.`);
    }
    const browserVersion = typeof record.Browser === "string" ? record.Browser : undefined;
    const inferredBrowser: BrowserKind = browserVersion !== undefined && /edg/i.test(browserVersion) ? "edge" : "chrome";
    return {
      wsUrl: record.webSocketDebuggerUrl.trim(),
      browser: browserOpt ?? inferredBrowser,
      source: "cdp-url",
      ...(browserVersion !== undefined ? { browserVersion } : {})
    };
  }

  throw new OmniError("invalid_argument", `Unsupported CDP URL scheme "${raw}"`, {
    hint: "Use ws://... or http://... (e.g. http://127.0.0.1:9222)."
  });
}

/**
 * Resolve the browser CDP WebSocket endpoint.
 * Order: explicit `cdpUrl` -> Chrome 144+/Edge `DevToolsActivePort` in the default
 * (or explicit) user data directory across Linux, macOS, Windows and WSL.
 */
export async function resolveCdpEndpoint(opts: ResolveCdpEndpointOptions = {}): Promise<CdpEndpoint> {
  if (opts.cdpUrl !== undefined && opts.cdpUrl.trim() !== "") {
    return resolveExplicitCdpUrl(opts.cdpUrl, opts.browser, opts.fetch);
  }

  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const fsImpl: DiscoveryFs = opts.fs ?? {
    readFileSync: (path, encoding) => readFileSync(path, encoding)
  };
  const browsers: BrowserKind[] = opts.browser !== undefined ? [opts.browser] : ["chrome", "edge"];

  for (const browser of browsers) {
    const dirs = opts.userDataDir !== undefined && opts.userDataDir.trim() !== ""
      ? [opts.userDataDir.trim()]
      : defaultUserDataDirs(browser, platform, env);
    for (const dir of dirs) {
      const active = readActivePort(dir, fsImpl, platform);
      if (active !== null) {
        return {
          wsUrl: `ws://127.0.0.1:${active.port}${active.wsPath}`,
          browser,
          source: "devtools-active-port",
          port: active.port,
          userDataDir: dir
        };
      }
    }
  }

  const checked = browsers.flatMap((browser) => {
    const dirs = opts.userDataDir !== undefined && opts.userDataDir.trim() !== ""
      ? [opts.userDataDir.trim()]
      : defaultUserDataDirs(browser, platform, env);
    return dirs.map((dir) => activePortPath(dir, platform));
  });
  throw targetOffline(
    `No Chrome/Edge DevToolsActivePort endpoint found on ${platform}${checked.length > 0 ? ` (checked ${checked.length} profile location${checked.length === 1 ? "" : "s"})` : ""}.`
  );
}
