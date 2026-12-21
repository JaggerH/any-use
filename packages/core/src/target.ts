import { OmniError } from "./errors.js";

export type Surface = "browser" | "desktop" | "android" | "ios";

export const SURFACES: readonly Surface[] = ["browser", "desktop", "android", "ios"] as const;

interface TargetBase {
  /** Optional remote host prefix, e.g. `remote:cortana/browser:chrome:123`. */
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

const TARGET_FORMS = [
  "browser:chrome", "browser:chrome:<tabId>", "browser:edge", "browser:edge:<tabId>", "desktop:app/<name>", "desktop:window/<id>", "android:<serial>", "ios:sim/<udid>", "ios:device/<udid>", "remote:<host>/<innerTarget>"
].join(", ");

function invalid(raw: string, reason: string): OmniError {
  return new OmniError("invalid_argument", `Invalid target "${raw}": ${reason}`, {
    hint: `Expected one of: ${TARGET_FORMS}`
  });
}

const SAFE_TOKEN = /^[A-Za-z0-9._-]+$/; const HOST_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/; const SERIAL_TOKEN = /^[A-Za-z0-9._:-]+$/;

function parseInner(raw: string, inner: string, remote?: string): ParsedTarget {
  if (inner.startsWith("browser:")) {
    const parts = inner.slice("browser:".length).split(":");
    if (parts.length > 2) throw invalid(raw, "too many ':' segments in browser target");
    const browser = parts[0]; if (browser !== "chrome" && browser !== "edge") {
      throw invalid(raw, `unsupported browser "${browser ?? ""}" (supported: chrome, edge)`);
    }
    const tabId = parts[1];
    if (parts.length === 2 && (tabId === undefined || !SAFE_TOKEN.test(tabId))) throw invalid(raw, "tabId must match [A-Za-z0-9._-]+");
    return {
      surface: "browser", browser, ...(tabId !== undefined ? { tabId } : {}), ...(remote !== undefined ? { remote } : {})
    };
  }

  if (inner.startsWith("desktop:")) {
    const rest = inner.slice("desktop:".length); if (rest.startsWith("app/")) {
      const id = rest.slice("app/".length);
            if (id.length === 0 || id.trim() !== id || id.includes("/") || id.includes(":")) {
        throw invalid(raw, "desktop app name must be a non-empty name without '/' or ':'");
      }
      return { surface: "desktop", kind: "app", id, ...(remote !== undefined ? { remote } : {}) };
    }
        if (rest.startsWith("window/")) {
      const id = rest.slice("window/".length);
      if (!SAFE_TOKEN.test(id)) throw invalid(raw, "desktop window id must match [A-Za-z0-9._-]+");
      return { surface: "desktop", kind: "window", id, ...(remote !== undefined ? { remote } : {}) };
    }
    throw invalid(raw, "desktop target must be desktop:app/<name> or desktop:window/<id>");
  }

    if (inner.startsWith("android:")) {
    const serial = inner.slice("android:".length);
    if (!SERIAL_TOKEN.test(serial)) throw invalid(raw, "android serial must be non-empty and match [A-Za-z0-9._:-]+");
    return { surface: "android", serial, ...(remote !== undefined ? { remote } : {}) };
  }

  if (inner.startsWith("ios:")) {
    const rest = inner.slice("ios:".length);
    const slash = rest.indexOf("/");
    if (slash < 0) throw invalid(raw, "ios target must be ios:sim/<udid> or ios:device/<udid>");
    const kind = rest.slice(0, slash);
    const udid = rest.slice(slash + 1); if (kind !== "sim" && kind !== "device") {
      throw invalid(raw, `unsupported ios target kind "${kind}" (supported: sim, device)`);
    }
    if (!SAFE_TOKEN.test(udid)) throw invalid(raw, "ios udid must match [A-Za-z0-9._-]+");
    return { surface: "ios", kind, udid, ...(remote !== undefined ? { remote } : {}) };
  }

  throw invalid(raw, "unrecognized target scheme");
}

/**
 * Parse a Target URI into a structured, canonical representation.
 * Throws OmniError('invalid_argument', ...) on malformed input.
 */
export function parseTarget(raw: string): ParsedTarget {
  if (typeof raw !== "string") {
    throw new OmniError("invalid_argument", "Target must be a string", {
      hint: `Expected one of: ${TARGET_FORMS}`
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw invalid(raw, "target is empty");
  if (trimmed !== raw) throw invalid(raw, "target must not have leading or trailing whitespace");

  if (trimmed.startsWith("remote:")) {
    const rest = trimmed.slice("remote:".length);
    const slash = rest.indexOf("/");
    if (slash <= 0) throw invalid(raw, "remote target must be remote:<host>/<innerTarget>");
    const host = rest.slice(0, slash);
    const inner = rest.slice(slash + 1);
    if (!HOST_TOKEN.test(host)) throw invalid(raw, "remote host must match [A-Za-z0-9][A-Za-z0-9._-]*");
    if (inner.length === 0) throw invalid(raw, "remote inner target is empty");
    if (inner.startsWith("remote:")) throw invalid(raw, "nested remote prefixes are not supported"); return parseInner(raw, inner, host);
  }

  return parseInner(raw, trimmed);
}

/** Format a parsed target back into its canonical URI form (validates fields). */
export function formatTarget(target: ParsedTarget): string {
  let inner: string; switch (target.surface) {
    case "browser": {
      if (target.browser !== "chrome" && target.browser !== "edge") {
        throw new OmniError("invalid_argument", `Invalid browser "${String(target.browser)}".`);
      }
      if (target.tabId !== undefined && !SAFE_TOKEN.test(target.tabId)) {
        throw new OmniError("invalid_argument", `Invalid browser tabId "${String(target.tabId)}".`);
      }
      inner = `browser:${target.browser}${target.tabId !== undefined ? `:${target.tabId}` : ""}`;
      break;
    }
    case "desktop": {
      if (target.kind === "app") {
        if (target.id.length === 0 || target.id.trim() !== target.id || target.id.includes("/") || target.id.includes(":")) {
          throw new OmniError("invalid_argument", `Invalid desktop app name "${target.id}".`);
        }
      } else if (target.kind === "window") {
        if (!SAFE_TOKEN.test(target.id)) throw new OmniError("invalid_argument", `Invalid desktop window id "${target.id}".`);
      } else {
        throw new OmniError("invalid_argument", `Invalid desktop target kind "${String((target as { kind?: unknown }).kind)}".`);
      }
      inner = `desktop:${target.kind}/${target.id}`;
      break;
    }
    case "android":
      if (!SERIAL_TOKEN.test(target.serial)) throw new OmniError("invalid_argument", `Invalid android serial "${target.serial}".`);
      inner = `android:${target.serial}`;
      break;
    case "ios":
      if (target.kind !== "sim" && target.kind !== "device") {
        throw new OmniError("invalid_argument", `Invalid ios target kind "${String(target.kind)}".`);
      }
      if (!SAFE_TOKEN.test(target.udid)) throw new OmniError("invalid_argument", `Invalid ios udid "${target.udid}".`);
      inner = `ios:${target.kind}/${target.udid}`;
      break;
    default:
      throw new OmniError("invalid_argument", `Unknown target surface "${String((target as { surface?: unknown }).surface)}".`);
  }
  if (target.remote !== undefined) {
    if (!HOST_TOKEN.test(target.remote)) throw new OmniError("invalid_argument", `Invalid remote host "${target.remote}".`);
    return `remote:${target.remote}/${inner}`;
  }
  return inner;
}

/** Canonicalize a raw target string (throws OmniError on invalid input). */
export function canonicalizeTarget(raw: string): string { return formatTarget(parseTarget(raw)); }
