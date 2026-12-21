import { badArg } from "./errors.js";

export type Surface = "browser" | "desktop" | "android" | "ios";
export const SURFACES: readonly Surface[] = ["browser", "desktop", "android", "ios"] as const;

interface TargetBase {
  remote?: string;
}
export interface BrowserTarget extends TargetBase {
  surface: "browser";
  browser: "chrome" | "edge";
  tabId?: string;
}
export interface DesktopTarget extends TargetBase {
  surface: "desktop";
  kind: "app" | "window";
  id: string;
}
export interface AndroidTarget extends TargetBase {
  surface: "android";
  serial: string;
}
export interface IosTarget extends TargetBase {
  surface: "ios";
  kind: "sim" | "device";
  udid: string;
}
export type ParsedTarget = BrowserTarget | DesktopTarget | AndroidTarget | IosTarget;

const HINT =
  "Expected browser:chrome[:<tabId>], browser:edge[:<tabId>], desktop:app/<name>, desktop:window/<id>, android:<serial>, ios:sim/<udid>, ios:device/<udid>, or remote:<host>/<target>";
const SAFE = /^[A-Za-z0-9._-]+$/;
const HOST = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SERIAL = /^[A-Za-z0-9._:-]+$/;
const bad = (raw: string, reason: string) => badArg(`Invalid target "${raw}": ${reason}`, HINT);

function parseInner(raw: string, inner: string, remote?: string): ParsedTarget {
  const r = remote ? { remote } : {};
  const col = inner.indexOf(":");
  const scheme = col > 0 ? inner.slice(0, col) : "";
  const rest = col > 0 ? inner.slice(col + 1) : "";
  if (scheme === "browser") {
    const [browser, tabId, ...extra] = rest.split(":");
    if (extra.length || (browser !== "chrome" && browser !== "edge"))
      throw bad(raw, "invalid browser target");
    if (tabId !== undefined && !SAFE.test(tabId)) throw bad(raw, "invalid tabId");
    return { surface: "browser", browser, ...(tabId !== undefined ? { tabId } : {}), ...r };
  }
  if (scheme === "desktop") {
    const m = /^(app|window)\/(.+)$/.exec(rest);
    if (!m) throw bad(raw, "expected desktop:app/<name> or desktop:window/<id>");
    const [kind, id] = [m[1] as "app" | "window", m[2]!];
    if (kind === "app" ? id.trim() !== id || /[/:]/.test(id) : !SAFE.test(id))
      throw bad(raw, `invalid desktop ${kind}`);
    return { surface: "desktop", kind, id, ...r };
  }
  if (scheme === "android") {
    if (!SERIAL.test(rest)) throw bad(raw, "invalid android serial");
    return { surface: "android", serial: rest, ...r };
  }
  if (scheme === "ios") {
    const m = /^(sim|device)\/([A-Za-z0-9._-]+)$/.exec(rest);
    if (!m) throw bad(raw, "expected ios:sim/<udid> or ios:device/<udid>");
    return { surface: "ios", kind: m[1] as "sim" | "device", udid: m[2]!, ...r };
  }
  throw bad(raw, "unrecognized target scheme");
}

export function parseTarget(raw: string): ParsedTarget {
  if (typeof raw !== "string") throw badArg("Target must be a string", HINT);
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) throw bad(raw, trimmed ? "whitespace" : "empty");
  if (!trimmed.startsWith("remote:")) return parseInner(raw, trimmed);
  const m = /^remote:([^/]+)\/(.+)$/.exec(trimmed);
  if (!m || !HOST.test(m[1]!) || m[2]!.startsWith("remote:"))
    throw bad(raw, "invalid remote prefix");
  return parseInner(raw, m[2]!, m[1]);
}

export function formatTarget(t: ParsedTarget): string {
  const inner =
    t.surface === "browser"
      ? `browser:${t.browser}${t.tabId !== undefined ? `:${t.tabId}` : ""}`
      : t.surface === "desktop"
        ? `desktop:${t.kind}/${t.id}`
        : t.surface === "android"
          ? `android:${t.serial}`
          : t.surface === "ios"
            ? `ios:${t.kind}/${t.udid}`
            : "";
  const full = t.remote !== undefined ? `remote:${t.remote}/${inner}` : inner;
  parseTarget(full);
  return full;
}

export const canonicalizeTarget = (raw: string) => formatTarget(parseTarget(raw));
