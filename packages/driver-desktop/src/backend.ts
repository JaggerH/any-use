import { readFileSync } from "node:fs";
import {
  OmniError, assertNoChallengeDeep, cachedExecProbe, challengeError, createStdioMcpCaller, defaultExecCommand, firstId, firstNum, firstStr, imageDimensions,
  isChallengeText, isRecord as isRec, mapUpstreamError, mimeForFormat, normalizeA11yNodes, normalizeFormat, num, parseJsonLoose, parseOrcaTreeText, safeExec,
  stripDataUrl, str, type A11yNode, type A11yRect, type ActRequest, type ActResult, type DesktopTarget, type DriverCapabilities, type DriverTargetInfo,
  type ExecCommandFn, type ExecCommandOptions, type ExecCommandResult, type McpToolCaller, type McpToolResult, type OmniErrorCode, type OmniErrorOptions, type ScreenshotFormat, type ScreenshotRequest, type ScreenshotResult, type SideEffectDelivered, type SnapshotRequestOptions
} from "@omni-use/core";

export type { ExecCommandFn, ExecCommandOptions, ExecCommandResult } from "@omni-use/core";
export { defaultExecCommand, normalizeA11yNodes, parseJsonLoose, parseOrcaTreeText } from "@omni-use/core";

export type DesktopPlatform = "darwin" | "win32" | "linux" | "unsupported";
export type DesktopBackendKind = "agent-desktop" | "orca-computer" | "open-computer-use";
export type ExternalDesktopCliKind = DesktopBackendKind;

export interface DesktopPermissions {
  accessibility: boolean;
  screenRecording: boolean;
}

export interface DesktopActContext {
  ref?: string;
  key?: string;
  node?: A11yNode;
  index?: number;
}

/** Thin adapter over one official upstream desktop automation engine. */
export interface DesktopBackend {
  readonly kind: DesktopBackendKind;
  readonly platform: DesktopPlatform;
  capabilities(): DriverCapabilities | Promise<DriverCapabilities>;
  permissions(): Promise<DesktopPermissions>;
  targets(): Promise<DriverTargetInfo[]>;
  snapshot(target: DesktopTarget, opts?: SnapshotRequestOptions): Promise<A11yNode[]>;
  act(target: DesktopTarget, req: ActRequest, context?: DesktopActContext): Promise<ActResult>;
  screenshot(target: DesktopTarget, req?: ScreenshotRequest): Promise<ScreenshotResult>;
  close?(): Promise<void> | void;
}

export const FOREGROUND_APPROVAL_HINT = "Pass foreground:true only with explicit user approval.";
export const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
export const UNSUPPORTED_ENGINE_HINT =
  "Install an official desktop engine (e.g. agent-desktop, open-computer-use, or orca computer).";
export const DESKTOP_INSTALL_HINTS: readonly string[] = [
  "Vercel agent-desktop: install so `agent-desktop --version` succeeds (e.g. `npm install -g agent-desktop`).",
  "Orca computer-use: install Orca so `orca computer --help` succeeds.",
  "open-computer-use: install with `npm i -g open-computer-use` so `open-computer-use mcp` / `ocu mcp` works."
];
export const EXTERNAL_CLI_ACTIONS = [
  "click", "right-click", "type", "fill", "press", "key", "scroll", "focus", "open"
] as const;
export const NATIVE_PERMISSION_HINTS: Record<DesktopPlatform, string> = {
  darwin:
    "Grant Accessibility (and Screen Recording for screenshots) to your terminal/agent app in System Settings -> Privacy & Security -> Accessibility / Screen Recording, then re-run.",
  win32:
    "Allow the desktop automation app in an interactive desktop session under Windows Settings -> Privacy & security, then re-run.",
  linux: "Enable desktop accessibility and screen capture permissions in your Linux desktop session, then re-run.", unsupported:
    "Install an official desktop engine (agent-desktop, open-computer-use, or orca computer) on a supported platform."
};

export function normalizeDesktopPlatform(platform: NodeJS.Platform | string): DesktopPlatform { return platform === "darwin"
  ||platform === "win32"
  ||platform === "linux" ? platform : "unsupported"; }

export function unsupportedDesktopEngineError(): OmniError {
  return new OmniError("unsupported_capability", "No official desktop engine is installed or available.", {
    retryable: false, sideEffectDelivered: "no", hint: UNSUPPORTED_ENGINE_HINT
  });
}

export function permissionDeniedError(
  platform: DesktopPlatform, missing: Array<"accessibility" | "screenRecording">
): OmniError {
  const what = missing.length > 0 ? missing.join(" and ") : "accessibility";
  return new OmniError("permission_denied", `Desktop ${what} permission is missing or was denied.`, {
    retryable: false, sideEffectDelivered: "no", hint: NATIVE_PERMISSION_HINTS[platform]
  });
}

export function backgroundUnavailableError(): OmniError {
  return new OmniError(
    "background_unavailable", "This desktop action only supports foreground coordinates/input and cannot run in the background.", { retryable: true, sideEffectDelivered: "no", hint: FOREGROUND_APPROVAL_HINT }
  );
}

function makeTarget(kind: "app" | "window", id: string | undefined): string | undefined {
  const clean = id?.trim() ?? ""; if (clean === "") return undefined
  if (kind === "app") return clean.includes("/") || clean.includes(":") ? undefined : `desktop:app/${clean}`;
  return /^[A-Za-z0-9._-]+$/.test(clean) ? `desktop:window/${clean}` : undefined
}

const targetArgs = (target: DesktopTarget): string[] =>
  target.kind === "app" ? ["--app", target.id] : ["--window-id", target.id];

function mapKey(key: string): string {
  const lower = key.toLowerCase();
  if (lower === "enter" || lower === "return") return "Return";
  if (lower === "esc" || lower === "escape") return "Escape";
  if (lower === "space" || key === " ") return "Space";
  return key;
}

function errorFromText(
  text: string, platform: DesktopPlatform, context: string, fallback: OmniErrorCode = "internal_error"
): OmniError {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  if (isChallengeText(trimmed)) return challengeError(trimmed.slice(0, 300));
  const msg = trimmed !== "" ? `${context}: ${trimmed.slice(0, 500)}` : `${context}: command failed`;
    if (/permission denied|not authori[sz]ed|assistive access|accessibility permission|screen recording|operation not permitted|tcc|unauthorized/.test(lower)) {
    return permissionDeniedError(platform, lower.includes("screen") ? ["screenRecording"] : ["accessibility"]);
  }
    if (/background unavailable|requires foreground|needs foreground|foreground required|restore-window required/.test(lower)) {
    return backgroundUnavailableError();
  }
  if (/timed out|timeout|wait_timeout/.test(lower)) {
    return new OmniError("wait_timeout", msg, {
      retryable: true, sideEffectDelivered: "no", hint: "Take a fresh snapshot to inspect the current state, or increase timeoutMs."
    });
  }
  if (/stale[_ ]?ref|element.*no longer|unknown ref/.test(lower)) {
    return new OmniError("stale_ref", msg, {
      retryable: true, sideEffectDelivered: "no", hint: "Take a fresh snapshot and use its current @eN refs."
    });
  }
  if (/not found|no such app|unknown app|window not found|no window|no such element/.test(lower)) {
    return new OmniError("not_found", msg, {
      retryable: false, sideEffectDelivered: "no", hint: "Re-list targets to confirm the app/window is running."
    });
  }
  return new OmniError(fallback, msg, { sideEffectDelivered: fallback === "internal_error" ? "maybe" : "no" });
}

function errorFromPayload(payload: Record<string, unknown>, platform: DesktopPlatform, context: string): OmniError {
  const raw = payload.error; if (!isRec(raw)) return errorFromText(firstStr(raw, payload.message) ?? "", platform, context);
  const message = firstStr(raw.message, raw.detail, payload.message) ?? `${context} failed`;
  if (isChallengeText(message, firstStr(raw.code) ?? "")) return challengeError(message);
  const code = (typeof raw.code === "string" && (Object.keys(ERROR_DEFAULTS_KEYS).includes(raw.code) || isKnownCode(raw.code)))
    ? (raw.code as OmniErrorCode)
    : undefined
  const options: OmniErrorOptions = {};
  if (typeof raw.retryable === "boolean") options.retryable = raw.retryable;
    if (raw.sideEffectDelivered === "no" || raw.sideEffectDelivered === "maybe" || raw.sideEffectDelivered === "yes") {
    options.sideEffectDelivered = raw.sideEffectDelivered;
  }
  const hint = firstStr(raw.hint); if (code === "permission_denied") options.hint = hint ?? NATIVE_PERMISSION_HINTS[platform];
  else if (code === "background_unavailable") options.hint = hint ?? FOREGROUND_APPROVAL_HINT;
  else if (hint !== undefined) options.hint = hint;
  if (code !== undefined) return new OmniError(code, message, options);
  return errorFromText(firstStr(raw.message, raw.detail) ?? "", platform, context);
}

const ERROR_DEFAULTS_KEYS: Record<string, true> = Object.fromEntries(
  ["invalid_argument", "not_found", "stale_ref", "covered", "disabled", "outside_viewport", "background_unavailable",
   "permission_denied", "needs_login", "challenge_detected", "unsupported_capability", "wait_timeout", "verification_failed", "target_offline", "session_conflict", "internal_error"].map((key) => [key, true])
); const isKnownCode = (code: string): boolean => ERROR_DEFAULTS_KEYS[code] === true;

function parseActionResult(
  result: ExecCommandResult, req: ActRequest, platform: DesktopPlatform,
  context: string): ActResult {
  if (result.exitCode !== 0) {
    const combined = [result.stderr, result.stdout].filter((part) => part.trim() !== "").join("\n");
    throw errorFromText(combined, platform, `${context} (exit ${result.exitCode})`, result.exitCode === 127 ? "unsupported_capability" : "internal_error");
  }
  const defaultEffect: SideEffectDelivered = req.kind === "focus" || req.kind === "scroll" ? "no" : "yes";
  const base = { kind: req.kind, ...(req.ref !== undefined ? { ref: req.ref } : {}) };
  const payload = parseJsonLoose(result.stdout);
  if (payload === undefined) {
    assertNoChallengeDeep(result.stdout);
    return { ...base, sideEffectDelivered: defaultEffect, message: firstStr(result.stdout) ?? `${req.kind} completed` };
  }
  if (isRec(payload)) {
    if (payload.ok === false || payload.error !== undefined) throw errorFromPayload(payload, platform, context); const sideEffectDelivered =
      payload.sideEffectDelivered === "no" || payload.sideEffectDelivered === "maybe" || payload.sideEffectDelivered === "yes"
        ? payload.sideEffectDelivered
        : defaultEffect;
    const message = firstStr(payload.message, payload.summary, payload.status) ?? `${req.kind} completed`;
    assertNoChallengeDeep(message, payload.data); return {
      ...base, sideEffectDelivered, message, ...(isRec(payload.data) ? { data: payload.data } : {})
    };
  }
  assertNoChallengeDeep(payload); return {
    ...base, sideEffectDelivered: defaultEffect,
    message: typeof payload === "string" ? payload : `${req.kind} completed`
  };
}

function normalizeScreenshotPayload(
  payload: unknown, requestedFormat: ScreenshotFormat,
  context: string): ScreenshotResult {
  let data: string | undefined
  let meta: Record<string, unknown> | undefined
  const consider = (value: unknown): boolean => {
    if (typeof value === "string" && value.trim() !== "") { data = value.trim(); return true; }
    if (isRec(value)) {
      const candidate = firstStr(value.data, value.base64, value.imageBase64, value.pngBase64, value.image);
      if (candidate !== undefined) { data = candidate; meta = value; return true; }
    }
    return false;
  }; if (!consider(payload) && isRec(payload)) { for (const candidate of [payload.screenshot, payload.image, payload.data, payload.result]) if (consider(candidate)) break;
  if (meta === undefined) meta = payload;
  }
  if (data === undefined) throw new OmniError("internal_error", `${context}: upstream CLI returned no screenshot data`);
  const stripped = stripDataUrl(data);
  assertNoChallengeDeep(meta);
  const mime = firstStr(meta?.mimeType, meta?.mime);
  const declared = meta?.format;
  const format: ScreenshotFormat =
    declared === "png" || declared === "jpeg" || declared === "webp"
      ? declared
      : mime === "image/jpeg" || mime === "image/jpg"
        ? "jpeg"
        : mime === "image/webp" ? "webp" : requestedFormat;
  const dims = imageDimensions(stripped); return {
    data: stripped, mimeType: mime ?? mimeForFormat(format), format, width: Math.max(0, Math.trunc(firstNum(meta?.width, meta?.w) ?? dims.width)), height: Math.max(0, Math.trunc(firstNum(meta?.height, meta?.h) ?? dims.height))
  };
}

function extractPermissions(payload: unknown): Partial<DesktopPermissions> {
  const candidates: Record<string, unknown>[] = []; if (isRec(payload)) {
    for (const c of [
      payload, payload.permissions, payload.capabilities, isRec(payload.capabilities) ? payload.capabilities.permissions : undefined, payload.data, isRec(payload.data) ? payload.data.permissions : undefined
    ]) { if (isRec(c)) candidates.push(c); }
  }
  const pick = (names: string[]): boolean | undefined => {
    for (const candidate of candidates) for (const name of names) if (typeof candidate[name] === "boolean") return candidate[name] as boolean;
    return undefined
  }; const out: Partial<DesktopPermissions> = {}; const accessibility = pick(["accessibility", "accessibilityPermission", "ax", "axPermission", "uia"]); const screenRecording = pick(["screenRecording", "screenRecordingPermission", "screenCapture"]);
  if (accessibility !== undefined) out.accessibility = accessibility;
  if (screenRecording !== undefined) out.screenRecording = screenRecording;
  return out;
}

function extractList(payload: unknown, keys: string[]): unknown[] {
  if (Array.isArray(payload)) return payload; if (!isRec(payload)) return []; for (const key of keys) {
    const value = payload[key];
    if (Array.isArray(value)) return value;
    if (isRec(value)) { const nested = extractList(value, keys); if (nested.length > 0) return nested; }
  }
  for (const wrapper of ["data", "result", "state", "appState"]) {
    if (payload[wrapper] !== undefined) { const nested = extractList(payload[wrapper], keys); if (nested.length > 0) return nested; }
  }
  return [];
}

// ---------------------------------------------------------------------------
// Orca computer CLI backend
// ---------------------------------------------------------------------------

export interface ExternalDesktopCliBackendOptions {
  kind: ExternalDesktopCliKind;
  exec?: ExecCommandFn;
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

const PERMISSIONS_TTL_MS = 30_000;

export class ExternalDesktopCliBackend implements DesktopBackend {
  readonly kind: ExternalDesktopCliKind;
  readonly platform: DesktopPlatform;
  private readonly exec: ExecCommandFn;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly indexByTarget = new Map<string, Map<string, number>>();
  private readonly windowAppMap = new Map<string, string>();
  private permissionsCache?: { value: DesktopPermissions; expiresAt: number };

  constructor(options: ExternalDesktopCliBackendOptions) {
    this.kind = options.kind;
    this.platform = normalizeDesktopPlatform(options.platform ?? process.platform);
    this.exec = options.exec ?? defaultExecCommand;
    this.baseEnv = options.env ?? {};
    this.timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  }

  capabilities(): DriverCapabilities {
    return {
      snapshot: true, act: true, wait: true, screenshot: true, targets: true, actions: [...EXTERNAL_CLI_ACTIONS],
      notes: `Thin wrapper over official upstream CLI (${this.kind}) via --json.`
    };
  }

  private invoke(args: string[], env?: NodeJS.ProcessEnv, timeoutMs?: number): Promise<ExecCommandResult> {
    const options: ExecCommandOptions = {
      timeoutMs: timeoutMs ?? this.timeoutMs, ...(env !== undefined ? { env: { ...this.baseEnv, ...env } } : {})
    }; if (this.kind === "orca-computer") return safeExec(this.exec, "orca", ["computer", ...args, "--json"], options); if (this.kind === "open-computer-use") return safeExec(this.exec, "ocu", [...args, "--json"], options); return safeExec(this.exec, "agent-desktop", [...args, "--json"], options);
  }

  async permissions(): Promise<DesktopPermissions> {
    const now = Date.now();
    if (this.permissionsCache !== undefined && this.permissionsCache.expiresAt > now) return this.permissionsCache.value;
    const result = await this.invoke(["capabilities"]); let value: DesktopPermissions; if (result.exitCode !== 0) {
      const text = `${result.stderr}\n${result.stdout}`.toLowerCase();
      const denied = result.exitCode === 127 || /permission|not authori[sz]ed|denied|assistive/.test(text);
      value = { accessibility: !denied, screenRecording: !denied };
    } else { const payload = parseJsonLoose(result.stdout);
    value = { accessibility: true, screenRecording: true, ...(payload === undefined ? {} : extractPermissions(payload)) };
    }
    this.permissionsCache = { value, expiresAt: now + PERMISSIONS_TTL_MS }; return value;
  }

    private async ensurePermission(required: "accessibility" | "screenRecording"): Promise<void> {
    if (!(await this.permissions())[required]) throw permissionDeniedError(this.platform, [required]);
  }

  async targets(): Promise<DriverTargetInfo[]> {
    await this.ensurePermission("accessibility"); const appsResult = await this.invoke(["list-apps"]); if (appsResult.exitCode !== 0) {
      throw errorFromText(appsResult.stderr || appsResult.stdout, this.platform, `${this.kind} list-apps`);
    }
    const out: DriverTargetInfo[] = []; const seen = new Set<string>(); const push = (info: DriverTargetInfo): void => {
      if (!seen.has(info.target)) { seen.add(info.target); out.push(info); }
    }; for (const rawApp of extractList(parseJsonLoose(appsResult.stdout), ["apps", "targets", "items"])) {
      if (!isRec(rawApp)) continue;
      const name = firstStr(rawApp.name, rawApp.appName, rawApp.title, rawApp.id);
      if (name === undefined) continue;
      const pid = firstNum(rawApp.pid, rawApp.processId, rawApp.unixId);
      const active = rawApp.active === true || rawApp.frontmost === true || rawApp.isActive === true;
      const appTarget = makeTarget("app", name);
      if (appTarget !== undefined) {
        push({
          target: appTarget, surface: "desktop", title: name, ...(pid !== undefined ? { pid: Math.trunc(pid) } : {}), active, meta: { kind: "app", backend: this.kind }
        });
      }
      let windows = [rawApp.windows, rawApp.windowList].find(Array.isArray) as unknown[] | undefined
      if (windows === undefined || windows.length === 0) {
        const winResult = await this.invoke(["list-windows", "--app", name]); if (winResult.exitCode === 0) {
          windows = extractList(parseJsonLoose(winResult.stdout), ["windows", "targets", "items"]);
        } else {
          const error = errorFromText(winResult.stderr || winResult.stdout, this.platform, `${this.kind} list-windows ${name}`);
          if (error.code === "permission_denied") throw error;
        }
      }
      for (const rawWindow of windows ?? []) {
        if (!isRec(rawWindow)) continue;
        const windowId = firstId(rawWindow.id, rawWindow.windowId, rawWindow.window_id, rawWindow.windowIndex, rawWindow.index);
        const windowTarget = makeTarget("window", windowId);
        if (windowTarget === undefined || windowId === undefined) continue;
        this.windowAppMap.set(windowId, name); push({
          target: windowTarget, surface: "desktop", title: firstStr(rawWindow.title, rawWindow.name) ?? name, ...(pid !== undefined ? { pid: Math.trunc(pid) } : {}), active: rawWindow.active === true || rawWindow.frontmost === true, meta: { kind: "window", app: name, backend: this.kind }
        });
      }
    }
    return out;
  }

  private async resolveTargetArgs(target: DesktopTarget): Promise<string[]> {
    if (this.kind === "orca-computer" && target.kind === "window") {
      let app = this.windowAppMap.get(target.id); if (app === undefined) { await this.targets(); app = this.windowAppMap.get(target.id); }
      if (app === undefined) {
        throw new OmniError("not_found", `${this.kind} could not resolve the app for desktop:window/${target.id}`, {
          retryable: false, sideEffectDelivered: "no", hint: "Run targets (list-apps / list-windows) to confirm the window still exists."
        });
      }
      return ["--app", app, "--window-id", target.id];
    }
    return targetArgs(target);
  }

  private launchAppArgs(appName: string, restore: string[]): string[] { return this.kind === "orca-computer" ? ["launch-app", appName, ...restore] : ["launch-app", "--app", appName, ...restore]; }

  async snapshot(target: DesktopTarget, opts: SnapshotRequestOptions = {}): Promise<A11yNode[]> {
    await this.ensurePermission("accessibility"); const cli = await this.resolveTargetArgs(target); const args = ["get-app-state", ...cli];
        if (this.kind === "orca-computer") {
      if (opts.query !== undefined) args.push("--query", opts.query);
      if (opts.maxNodes !== undefined) args.push("--max-elements", String(opts.maxNodes));
      args.push("--no-screenshot");
    }
    const result = await this.invoke(args); if (result.exitCode !== 0) {
      throw errorFromText(result.stderr || result.stdout, this.platform, `${this.kind} get-app-state ${target.id}`);
    }
    const payload = parseJsonLoose(result.stdout); if (payload === undefined) {
      throw new OmniError("internal_error", `${this.kind} get-app-state ${target.id} returned no JSON`);
    }
    assertNoChallengeDeep(payload);
    const indexMap = new Map<string, number>();
    const nodes = normalizeA11yNodes(payload, (key, index) => indexMap.set(key, index));
    assertNoChallengeDeep(nodes);
    this.indexByTarget.set(`${target.kind}/${target.id}`, indexMap);
    return nodes;
  }

  private elementIndexFor(target: DesktopTarget, context?: DesktopActContext): number | undefined {
    if (context?.index !== undefined) return context.index;
    const key = context?.key ?? context?.node?.key;
    if (key === undefined) return undefined
    const mapped = this.indexByTarget.get(`${target.kind}/${target.id}`)?.get(key);
    if (mapped !== undefined) return mapped;
    const match = /^cli-index-(\d+)$/.exec(key);
    return match !== null ? Number(match[1]) : undefined
  }

  async act(target: DesktopTarget, req: ActRequest, context?: DesktopActContext): Promise<ActResult> {
    await this.ensurePermission("accessibility");
    const kind = req.kind;
    const cli = await this.resolveTargetArgs(target);
    const restore = req.foreground === true ? ["--restore-window"] : [];
    const noScreenshot = this.kind === "orca-computer" ? ["--no-screenshot"] : [];
    const index = this.elementIndexFor(target, context);
    const element = index !== undefined ? ["--element-index", String(index)] : [];
    let args: string[];
    switch (kind) {
      case "click": if (index === undefined) throw new OmniError("invalid_argument", '"click" requires "ref" (e.g. @e1 from snapshot)');
        args = ["click", ...cli, ...element, ...noScreenshot, ...restore];
        break;
      case "right-click": if (index === undefined) throw new OmniError("invalid_argument", '"right-click" requires "ref" (e.g. @e1 from snapshot)');
        args = this.kind === "orca-computer"
          ? ["click", ...cli, ...element, "--mouse-button", "right", ...noScreenshot, ...restore]
          : ["right-click", ...cli, ...element, ...restore];
        break;
      case "type":
                if (req.text === undefined || req.text.length === 0) {
          throw new OmniError("invalid_argument", '"type" requires non-empty "text" (use "fill" to clear a field)');
        }
        args = ["type-text", ...cli, ...element, "--text", req.text, ...noScreenshot, ...restore];
        break;
      case "fill": if (req.text === undefined) throw new OmniError("invalid_argument", '"fill" requires "text"');
        if (index === undefined) throw new OmniError("invalid_argument", '"fill" requires "ref" (e.g. @e1 from snapshot)');
        args = ["set-value", ...cli, ...element, "--value", req.text, ...noScreenshot, ...restore];
        break;
      case "press":
      case "key": {
        const keyName = (req.key ?? req.text ?? "").trim();
        if (keyName === "") throw new OmniError("invalid_argument", `${kind} requires "key" (e.g. Enter, Tab, Escape)`);
        args = ["press-key", ...cli, "--key", mapKey(keyName), ...noScreenshot, ...restore];
        break;
      }
      case "scroll": {
        const direction = req.direction ?? "down"; if (!["up", "down", "left", "right"].includes(direction)) {
          throw new OmniError("invalid_argument", `Invalid scroll direction "${String(direction)}"`);
        }
        const amount = req.amount ?? 300; if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
          throw new OmniError("invalid_argument", `Scroll amount must be a positive number, got ${String(amount)}`);
        }
        args = ["scroll", ...cli, ...element, "--direction", direction, "--pages", String(Math.max(1, Math.ceil(amount / 300))), ...noScreenshot, ...restore];
        break;
      }
      case "focus": if (index !== undefined) args = ["click", ...cli, ...element, ...noScreenshot, ...restore];
        else if (target.kind === "app") args = this.launchAppArgs(target.id, restore);
        else if (req.foreground === true) args = ["get-app-state", ...cli, "--restore-window"];
        else throw backgroundUnavailableError();
        break;
      case "open": {
        const appName = firstStr(req.text, target.kind === "app" ? target.id : undefined);
        if (appName === undefined) throw new OmniError("invalid_argument", 'open on desktop requires a desktop:app/<name> target or "text"');
                if (req.url !== undefined && req.url.trim() !== "") {
          throw new OmniError("invalid_argument", 'open on desktop launches an app; "url" is not supported');
        }
        args = this.launchAppArgs(appName, restore);
        break;
      }
      default:
        throw new OmniError("invalid_argument", `Unsupported desktop action kind "${String(kind)}"`, {
          hint: `Supported actions: ${EXTERNAL_CLI_ACTIONS.join(", ")}`
        });
    }
    return parseActionResult(await this.invoke(args), req, this.platform, `${this.kind} ${kind} ${target.id}`);
  }

  async screenshot(target: DesktopTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    await this.ensurePermission("screenRecording");
    const format = req.format ?? "png";
    const cli = await this.resolveTargetArgs(target);
    const args = this.kind === "orca-computer"
      ? ["get-app-state", ...cli, "--screenshot-format", format]
      : ["screenshot", ...cli, "--format", format];
    const result = await this.invoke(args); if (result.exitCode !== 0) {
      throw errorFromText(result.stderr || result.stdout, this.platform, `${this.kind} screenshot ${target.id}`);
    }
    const payload = parseJsonLoose(result.stdout); assertNoChallengeDeep(payload);
    return normalizeScreenshotPayload(payload, format, `${this.kind} screenshot ${target.id}`);
  }

  close(): void {
    this.indexByTarget.clear(); this.windowAppMap.clear(); this.permissionsCache = undefined
  }
}

// ---------------------------------------------------------------------------
// Vercel agent-desktop v1.4.1 JSON-envelope CLI adapter
// ---------------------------------------------------------------------------

export interface AgentDesktopCliBackendOptions {
  exec?: ExecCommandFn;
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  command?: string;
}

function mapAgentDesktopDelivery(value: unknown): SideEffectDelivered | undefined {
  const delivery = typeof value === "string" ? value.toLowerCase() : "";
  if (delivery === "not_delivered" || delivery === "no") return "no";
  if (["delivered_verified", "delivered", "verified", "yes"].includes(delivery)) return "yes";
  if (["delivered_unverified", "delivery_uncertain", "uncertain", "unknown", "maybe"].includes(delivery)) return "maybe"; return undefined
}

const AGENT_DESKTOP_ERROR_TABLE: Record<string, { code: OmniErrorCode; retryable: boolean; hint?: string }> = {
  STALE_REF: { code: "stale_ref", retryable: true, hint: "Take a fresh snapshot and use its qualified refs (e.g. @s8f3k2p9:e8)." }, SNAPSHOT_NOT_FOUND: { code: "stale_ref", retryable: true, hint: "Take a fresh snapshot and use its qualified refs (e.g. @s8f3k2p9:e8)." },
  AMBIGUOUS_TARGET: { code: "invalid_argument", retryable: false, hint: "Multiple targets matched; pass an explicit desktop:window/<id> target or take a fresh snapshot." },
  APP_NOT_FOUND: { code: "not_found", retryable: false, hint: "Re-list targets (list-windows / list-apps) and confirm the target is running." }, WINDOW_NOT_FOUND: { code: "not_found", retryable: false, hint: "Re-list targets (list-windows / list-apps) and confirm the target is running." },
  ELEMENT_NOT_FOUND: { code: "not_found", retryable: false, hint: "Re-list targets (list-windows / list-apps) and confirm the target is running." }, TIMEOUT: { code: "wait_timeout", retryable: true, hint: "Take a fresh snapshot to inspect the current state, or increase the timeout." },
  INVALID_ARGS: { code: "invalid_argument", retryable: false }, ACTION_NOT_SUPPORTED: { code: "unsupported_capability", retryable: false }, PLATFORM_NOT_SUPPORTED: { code: "unsupported_capability", retryable: false },
  APP_UNRESPONSIVE: { code: "target_offline", retryable: true, hint: "Wait for the app to recover or restart it before retrying automation." },
  ACTION_FAILED: { code: "internal_error", retryable: false }, TREE_TOO_LARGE: { code: "internal_error", retryable: false }, INTERNAL: { code: "internal_error", retryable: false }
};

function mapAgentDesktopErrorPayload(
  payload: Record<string, unknown>, platform: DesktopPlatform, context: string
): OmniError {
  const rawCode = (firstStr(payload.code) ?? "").toUpperCase();
  const message = firstStr(payload.message, payload.detail) ?? `${context} failed`;
  if (isChallengeText(message)) return challengeError(message);
  const suggestion = firstStr(payload.suggestion, payload.hint);
  const disposition = isRec(payload.disposition) ? payload.disposition : undefined
  const sideEffect = mapAgentDesktopDelivery(disposition?.delivery ?? payload.delivery);
  const retryRaw = firstStr(disposition?.retry, payload.retry)?.toLowerCase();
  const recovery = isRec(payload.recovery) ? payload.recovery : undefined
  const retryable =
    typeof recovery?.retryable === "boolean"
      ? recovery.retryable
      : retryRaw === "safe" ? true : retryRaw === "unsafe" || retryRaw === "unknown" ? false : undefined
  const options = (defaults: OmniErrorOptions): OmniErrorOptions => ({
    ...defaults, ...(retryable !== undefined ? { retryable } : {}), ...(sideEffect !== undefined ? { sideEffectDelivered: sideEffect } : {})
  }); if (rawCode === "PERM_DENIED") return permissionDeniedError(platform, [/screen/i.test(message) ? "screenRecording" : "accessibility"]);
  if (rawCode === "POLICY_DENIED") {
    const policyText = `${message} ${suggestion ?? ""}`.toLowerCase();
    if (/headed|foreground|physical|focus/.test(policyText)) {
      return new OmniError("background_unavailable", message, options({
        retryable: true, sideEffectDelivered: "no", hint: suggestion ?? FOREGROUND_APPROVAL_HINT
      }));
    }
    return new OmniError("permission_denied", message, options({
      retryable: false, sideEffectDelivered: "no", hint: suggestion ?? NATIVE_PERMISSION_HINTS[platform]
    }));
  }
  if (rawCode === "TEXT_DROPPED") {
    return new OmniError("internal_error", message, {
      retryable: false, sideEffectDelivered: "maybe", hint: suggestion ?? "Some text may have been typed; read the field back before retyping only the missing part."
    });
  }
  const entry = AGENT_DESKTOP_ERROR_TABLE[rawCode]; if (entry !== undefined) {
    const side = entry.code === "internal_error" ? sideEffect ?? "maybe" : "no"; return new OmniError(entry.code, message, options({
      retryable: entry.retryable, sideEffectDelivered: side, ...(suggestion ?? entry.hint) !== undefined ? { hint: suggestion ?? entry.hint } : {}
    }));
  }
  return new OmniError("internal_error", message, options({
    retryable: false, sideEffectDelivered: sideEffect ?? "maybe", ...(suggestion !== undefined ? { hint: suggestion } : {})
  }));
}

function parseAgentDesktopEnvelope(
  result: ExecCommandResult, platform: DesktopPlatform, context: string, fallbackCode: OmniErrorCode = "internal_error"
): { data: unknown; envelope: Record<string, unknown> } {
  const parsedStdout = parseJsonLoose(result.stdout); const parsed = isRec(parsedStdout)
    ? parsedStdout
    : result.stdout.trim() === "" ? parseJsonLoose(result.stderr) : undefined
  const envelope = isRec(parsed) ? parsed : undefined
    if (envelope !== undefined && (envelope.ok === false || envelope.error !== undefined)) {
    if (isRec(envelope.error)) throw mapAgentDesktopErrorPayload(envelope.error, platform, context);
    throw errorFromText(firstStr(envelope.error, envelope.message) ?? "", platform, context);
  }
  if (result.exitCode !== 0) {
    const combined = [result.stderr, result.stdout].filter((part) => part.trim() !== "").join("\n");
    throw errorFromText(combined, platform, `${context} (exit ${result.exitCode})`, result.exitCode === 127 ? "unsupported_capability" : fallbackCode);
  }
  if (envelope === undefined) {
    throw new OmniError("internal_error", `${context}: agent-desktop returned no JSON envelope`, { sideEffectDelivered: "maybe" });
  }
  return { data: envelope.data, envelope };
}

function permissionFlag(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value; if (typeof value === "string") {
    const state = value.trim().toLowerCase();
    if (["granted", "allowed", "authorized", "ok", "true", "not_required", "not-required"].includes(state)) return true;
    if (["denied", "missing", "not_granted", "restricted", "false", "unknown", "pending"].includes(state)) return false;
    return undefined
  }
  if (isRec(value)) { if (typeof value.granted === "boolean") return value.granted; return permissionFlag(value.state ?? value.status); }
  return undefined
}

function parseAgentDesktopPermissions(payload: unknown): Partial<DesktopPermissions> {
  const out: Partial<DesktopPermissions> = {};
  const data = isRec(payload) && isRec(payload.data) ? payload.data : payload;
  if (!isRec(data)) return out;
  const rawPermissions = isRec(data.permissions)
    ? data.permissions
    : isRec(data.permission_report) ? data.permission_report : undefined
  if (rawPermissions === undefined) return out;
  const accessibility = permissionFlag(rawPermissions.accessibility ?? rawPermissions.ax ?? rawPermissions.uia);
  const screenRecording = permissionFlag(
    rawPermissions.screen_recording ?? rawPermissions.screenRecording ?? rawPermissions.screen_capture ?? rawPermissions.screenCapture
  ); if (accessibility !== undefined) out.accessibility = accessibility; if (screenRecording !== undefined) out.screenRecording = screenRecording; return out;
}

function normalizeAgentDesktopCombo(raw: string): string {
  const parts = raw.trim().toLowerCase().split("+").map((part) => part.trim()).filter((part) => part.length > 0);
  return parts.map((part, index) => {
    const isFinal = index === parts.length - 1;
        if (isFinal) {
      if (part === "enter" || part === "return") return "return";
      if (part === "esc" || part === "escape") return "escape";
      if (part === "space" || part === "spacebar") return "space";
      if (part === "control") return "ctrl";
    }
    if (part === "control" || part === "ctl") return "ctrl";
    if (["command", "super", "meta", "win"].includes(part)) return "cmd";
    if (part === "option" || part === "opt") return "alt";
    return part;
  }).join("+");
}

function agentDesktopRefFor(
  req: ActRequest, context: DesktopActContext | undefined, kind: string
): string {
  const key = context?.key ?? context?.node?.key;
  const candidate = key ?? req.ref;
  if (candidate === undefined || candidate.trim() === "") {
    throw new OmniError("invalid_argument", `"${kind}" requires "ref" (e.g. @s8f3k2p9:e8 from snapshot)`);
  }
  const trimmed = candidate.trim(); if (/^@e\d+$/.test(trimmed)) {
    throw new OmniError("invalid_argument", `agent-desktop rejects bare ref "${trimmed}"; it requires a qualified ref from snapshot.`, {
      hint: "Take a fresh snapshot and pass the exact qualified ref_id it returns, e.g. @s8f3k2p9:e8."
    });
  }
  if (!/^@[^:\s]+:e\d+$/i.test(trimmed)) {
    throw new OmniError("invalid_argument", `Invalid agent-desktop ref "${trimmed}".`, {
      hint: "Qualified refs look like @s8f3k2p9:e8 and come from agent-desktop snapshot."
    });
  }
  return trimmed;
}

function agentDesktopNodes(value: unknown): A11yNode[] {
  if (Array.isArray(value)) return value.flatMap((item) => agentDesktopNodes(item));
  if (!isRec(value)) return [];
  let role = firstStr(value.role, value.type, value.controlType, value.axRole) ?? "element";
  if (role.startsWith("AX") && role.length > 2) role = role.slice(2);
  const refId = firstStr(value.ref_id, value.refId, value.ref); const states = Array.isArray(value.states)
    ? value.states.filter((item): item is string => typeof item === "string").map((item) => item.toLowerCase())
    : [];
  const node: A11yNode = { role };
  const name = firstStr(value.name, value.description, value.label, value.title);
  if (name !== undefined) node.name = name;
  const rawValue = value.value;
  if (typeof rawValue === "string" || typeof rawValue === "number" || typeof rawValue === "boolean") node.value = rawValue;
  if (value.disabled === true || value.enabled === false || states.includes("disabled")) node.disabled = true;
  if (value.focused === true || value.hasFocus === true || states.includes("focused")) node.focused = true;
  node.interactive = refId !== undefined
  const bounds = [value.bounds, value.rect, value.frame].find(isRec) as Record<string, unknown> | undefined
  if (bounds !== undefined) {
    const x = firstNum(bounds.x, bounds.left);
    const y = firstNum(bounds.y, bounds.top);
    const width = firstNum(bounds.width, bounds.w);
    const height = firstNum(bounds.height, bounds.h);
    if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) node.rect = { x, y, width, height };
  }
  if (refId !== undefined) node.key = refId;
    if (Array.isArray(value.children)) {
    const children = agentDesktopNodes(value.children);
    if (children.length > 0) node.children = children;
  }
  return [node];
}

/** Thin wrapper over the real Vercel `agent-desktop` CLI JSON envelope protocol. */
export class AgentDesktopCliBackend implements DesktopBackend {
  readonly kind = "agent-desktop" as const;
  readonly platform: DesktopPlatform;
  private readonly exec: ExecCommandFn;
  private readonly command: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly windowAppMap = new Map<string, string>();
  private permissionsCache?: { value: DesktopPermissions; expiresAt: number };

  constructor(options: AgentDesktopCliBackendOptions = {}) {
    this.platform = normalizeDesktopPlatform(options.platform ?? process.platform);
    this.exec = options.exec ?? defaultExecCommand;
    this.command = options.command ?? "agent-desktop";
    this.baseEnv = options.env ?? {};
    this.timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  }

  capabilities(): DriverCapabilities {
    return {
      snapshot: true, act: true, wait: true, screenshot: true, targets: true, actions: [...EXTERNAL_CLI_ACTIONS], notes: "Thin wrapper over official agent-desktop CLI (JSON envelope on stdout)."
    };
  }

  private invoke(args: string[], options: { input?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<ExecCommandResult> {
    const execOptions: ExecCommandOptions = { timeoutMs: options.timeoutMs ?? this.timeoutMs };
    if (options.env !== undefined || Object.keys(this.baseEnv).length > 0) execOptions.env = { ...this.baseEnv, ...(options.env ?? {}) };
    if (options.input !== undefined) execOptions.input = options.input; return safeExec(this.exec, this.command, args, execOptions);
  }

  async permissions(): Promise<DesktopPermissions> {
    const now = Date.now();
    if (this.permissionsCache !== undefined && this.permissionsCache.expiresAt > now) return this.permissionsCache.value;
    const result = await this.invoke(["status"]);
    const payload = parseJsonLoose(result.stdout);
    const parsed = parseAgentDesktopPermissions(payload);
    let value: DesktopPermissions; if (parsed.accessibility !== undefined && parsed.screenRecording !== undefined) {
      value = { accessibility: parsed.accessibility, screenRecording: parsed.screenRecording };
    } else {
      const text = `${result.stderr}\n${result.stdout}`.toLowerCase();
      if (result.exitCode === 127 || /permission|not authori[sz]ed|denied|assistive|tcc/.test(text)) {
        value = { accessibility: false, screenRecording: false };
      } else if (result.exitCode !== 0 && payload === undefined) {
        value = { accessibility: true, screenRecording: true };
      } else value = { accessibility: parsed.accessibility ?? true, screenRecording: parsed.screenRecording ?? true };
    }
    this.permissionsCache = { value, expiresAt: now + PERMISSIONS_TTL_MS }; return value;
  }

  private async ensurePermission(required: "accessibility" | "screenRecording"): Promise<void> { if (!(await this.permissions())[required]) throw permissionDeniedError(this.platform, [required]); }

  private async targetsFromApps(): Promise<DriverTargetInfo[]> {
    const result = await this.invoke(["list-apps"]);
    const { data } = parseAgentDesktopEnvelope(result, this.platform, "agent-desktop list-apps");
    const rawApps = Array.isArray(data) ? data : isRec(data) && Array.isArray(data.apps) ? (data.apps as unknown[]) : [];
    const out: DriverTargetInfo[] = [];
    const seen = new Set<string>(); for (const raw of rawApps) {
      if (!isRec(raw)) continue;
      const name = firstStr(raw.name, raw.app_name, raw.appName, raw.title, raw.bundle_id, raw.id);
      if (name === undefined) continue;
      const target = makeTarget("app", name);
      if (target === undefined || seen.has(target)) continue;
      seen.add(target);
      const pid = firstNum(raw.pid, raw.processId);
      const active = raw.active === true || raw.frontmost === true || raw.is_frontmost === true || raw.is_active === true; out.push({
        target, surface: "desktop", title: name, ...(pid !== undefined ? { pid: Math.trunc(pid) } : {}), active, meta: { kind: "app", backend: this.kind }
      });
    }
    return out;
  }

  async targets(): Promise<DriverTargetInfo[]> {
    await this.ensurePermission("accessibility"); let windows: unknown[] = []; try {
      const result = await this.invoke(["list-windows"]);
      const { data } = parseAgentDesktopEnvelope(result, this.platform, "agent-desktop list-windows");
      windows = Array.isArray(data) ? data : isRec(data) && Array.isArray(data.windows) ? (data.windows as unknown[]) : [];
    } catch (error) { if (error instanceof OmniError && error.code === "permission_denied") throw error; return this.targetsFromApps(); }
    if (windows.length === 0) return this.targetsFromApps();
    const appOrder: string[] = [];
    const apps = new Map<string, { pid?: number; active: boolean; windows: DriverTargetInfo[] }>();
    const orphans: DriverTargetInfo[] = [];
    for (const raw of windows) {
      if (!isRec(raw)) continue;
      const windowId = firstId(raw.id, raw.window_id, raw.windowId, raw.windowIndex);
      if (windowId === undefined) continue;
      const target = makeTarget("window", windowId);
      if (target === undefined) continue;
      const appName = firstStr(raw.app_name, raw.appName, raw.app);
      const title = firstStr(raw.title, raw.name) ?? appName ?? windowId; const pid = firstNum(raw.pid, raw.processId); const active =
        raw.is_focused === true || raw.focused === true || raw.isFocused === true || raw.active === true || raw.frontmost === true;
      const info: DriverTargetInfo = {
        target, surface: "desktop", title, ...(pid !== undefined ? { pid: Math.trunc(pid) } : {}), active, meta: { kind: "window", ...(appName !== undefined ? { app: appName } : {}), backend: this.kind }
      }; if (appName === undefined) {
        orphans.push(info);
        continue;
      }
      this.windowAppMap.set(windowId, appName);
      let app = apps.get(appName);
      if (app === undefined) { app = { active: false, windows: [] }; apps.set(appName, app); appOrder.push(appName); }
      if (pid !== undefined && app.pid === undefined) app.pid = Math.trunc(pid); app.active = app.active || active; app.windows.push(info);
    }
    const out: DriverTargetInfo[] = []; for (const appName of appOrder) {
      const app = apps.get(appName);
      if (app === undefined) continue;
      const appTarget = makeTarget("app", appName);
      if (appTarget !== undefined) {
        out.push({
          target: appTarget, surface: "desktop", title: appName, ...(app.pid !== undefined ? { pid: app.pid } : {}), active: app.active, meta: { kind: "app", backend: this.kind }
        });
      }
      out.push(...app.windows);
    }
    out.push(...orphans); return out;
  }

  private async resolveWindowApp(target: DesktopTarget): Promise<string | undefined> {
    if (target.kind !== "window") return target.id;
    let app = this.windowAppMap.get(target.id);
    if (app === undefined) { await this.targets(); app = this.windowAppMap.get(target.id); }
    if (app === undefined) {
      throw new OmniError("not_found", `${this.kind} could not resolve the app for desktop:window/${target.id}`, {
        retryable: false, sideEffectDelivered: "no", hint: "Run targets (list-windows) to confirm the window still exists."
      });
    }
    return app;
  }

  async snapshot(target: DesktopTarget, opts: SnapshotRequestOptions = {}): Promise<A11yNode[]> {
    await this.ensurePermission("accessibility");
    const args = ["snapshot", ...targetArgs(target)];
    if (opts.interactive === true) args.push("-i");
    if (opts.maxDepth !== undefined) args.push("--max-depth", String(opts.maxDepth));
    args.push("--include-bounds");
    const result = await this.invoke(args);
    const { data } = parseAgentDesktopEnvelope(result, this.platform, `${this.kind} snapshot ${target.id}`);
    assertNoChallengeDeep(data); const tree = isRec(data)
      ? (data.tree ?? data.root ?? data.nodes ?? (typeof data.role === "string" ? data : undefined))
      : Array.isArray(data) ? data : undefined
    return tree === undefined ? [] : agentDesktopNodes(tree);
  }

  async act(target: DesktopTarget, req: ActRequest, context?: DesktopActContext): Promise<ActResult> {
    await this.ensurePermission("accessibility");
    const kind = req.kind;
    const headed = req.foreground === true ? ["--headed"] : [];
    const ref = (label: string): string => agentDesktopRefFor(req, context, label);
    let args: string[];
    let input: string | undefined
    switch (kind) {
      case "click": args = ["click", ref("click")];
        break;
      case "right-click": args = ["right-click", ref("right-click")];
        break;
      case "type": if (req.text === undefined) throw new OmniError("invalid_argument", '"type" requires "text" (use "fill" to clear a field)');
        args = ["type", ref("type"), "--stdin"]; input = req.text;
        break;
      case "fill": if (req.text === undefined) throw new OmniError("invalid_argument", '"fill" requires "text"');
      args = ["set-value", ref("fill"), req.text];
        break;
      case "focus": {
        const key = context?.key ?? context?.node?.key; if (key !== undefined && key.trim() !== "") args = ["focus", ref("focus")];
        else if (target.kind === "window") args = ["focus-window", "--window-id", target.id];
        else args = ["focus-window", "--app", target.id];
        break;
      }
      case "press":
      case "key": {
        const rawKey = (req.key ?? req.text ?? "").trim();
        if (rawKey === "") throw new OmniError("invalid_argument", `${kind} requires "key" (e.g. Enter, Tab, Escape)`);
        const combo = normalizeAgentDesktopCombo(rawKey);
        if (combo === "") throw new OmniError("invalid_argument", `${kind} requires a non-empty key combo`);
        const scope = target.kind === "app" ? ["--app", target.id] : ["--window-id", target.id]; args = ["press", combo, ...scope];
        break;
      }
      case "scroll": {
        const direction = req.direction ?? "down"; if (!["up", "down", "left", "right"].includes(direction)) {
          throw new OmniError("invalid_argument", `Invalid scroll direction "${String(direction)}"`);
        }
        const amount = req.amount ?? 300; if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
          throw new OmniError("invalid_argument", `Scroll amount must be a positive number, got ${String(amount)}`);
        }
        args = ["scroll", ref("scroll"), "--direction", direction, "--amount", String(Math.max(1, Math.trunc(amount)))];
        break;
      }
      case "open": {
        const appName = firstStr(req.text, target.kind === "app" ? target.id : undefined);
        if (appName === undefined) throw new OmniError("invalid_argument", 'open on desktop requires a desktop:app/<name> target or "text"');
                if (req.url !== undefined && req.url.trim() !== "") {
          throw new OmniError("invalid_argument", 'open on desktop launches an app; "url" is not supported');
        }
        args = ["launch", appName];
        break;
      }
      default:
        throw new OmniError("invalid_argument", `Unsupported desktop action kind "${String(kind)}"`, {
          hint: `Supported actions: ${EXTERNAL_CLI_ACTIONS.join(", ")}`
        });
    }
    const result = await this.invoke([...headed, ...args], input !== undefined ? { input } : {});
    const { data } = parseAgentDesktopEnvelope(result, this.platform, `${this.kind} ${kind} ${target.id}`);
    assertNoChallengeDeep(data); const record = isRec(data) ? data : undefined
    const disposition = record !== undefined && isRec(record.disposition) ? record.disposition : undefined
    const delivery = mapAgentDesktopDelivery(disposition?.delivery) ?? mapAgentDesktopDelivery(record?.delivery);
    const defaultEffect: SideEffectDelivered = kind === "focus" || kind === "scroll" ? "no" : "yes"; const out: ActResult = {
      kind, ...(req.ref !== undefined ? { ref: req.ref } : {}), sideEffectDelivered: delivery ?? defaultEffect,
      message: firstStr(record?.message, record?.summary, record?.status) ?? `${this.kind} ${kind} completed`
    }; if (record !== undefined) out.data = record; return out;
  }

  async screenshot(target: DesktopTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    await this.ensurePermission("screenRecording");
    const format = req.format ?? "png";
    const result = await this.invoke(["screenshot", ...targetArgs(target)]);
    const { data } = parseAgentDesktopEnvelope(result, this.platform, `${this.kind} screenshot ${target.id}`);
    assertNoChallengeDeep(isRec(data) ? { ...data, data: undefined } : data); if (isRec(data)) {
      const inline = firstStr(data.data, data.base64, data.imageBase64, data.pngBase64, data.image);
      const filePath = firstStr(data.path, data.file);
      if (inline === undefined && filePath !== undefined) {
        const encoded = readFileSync(filePath).toString("base64");
        return normalizeScreenshotPayload({ ...data, data: encoded }, format, `${this.kind} screenshot ${target.id}`);
      }
    }
    return normalizeScreenshotPayload(data, format, `${this.kind} screenshot ${target.id}`);
  }

  close(): void {
    this.windowAppMap.clear(); this.permissionsCache = undefined
  }
}

// ---------------------------------------------------------------------------
// open-computer-use v1.1.7 native 9-tool stdio MCP adapter
// ---------------------------------------------------------------------------

export type OpenComputerUseMcpToolResult = McpToolResult;
export type OpenComputerUseMcpCaller = McpToolCaller;

export interface OpenComputerUseMcpCallerOptions {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
}

/** Default stdio MCP caller for `open-computer-use mcp` / `ocu mcp`. */
export async function createOpenComputerUseMcpCaller(
  options: OpenComputerUseMcpCallerOptions = {}
): Promise<OpenComputerUseMcpCaller & { close(): Promise<void> }> {
  return createStdioMcpCaller({
    command: options.command ?? "open-computer-use", args: options.args ?? ["mcp"], ...(options.env !== undefined ? { env: options.env } : {}), name: "omni-use-driver-desktop"
  });
}

export interface OpenComputerUseMcpBackendOptions {
  caller?: OpenComputerUseMcpCaller;
  mcpToolCaller?: OpenComputerUseMcpCaller;
  command?: string;
  args?: string[];
  exec?: ExecCommandFn;
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

function ocuResultText(result: McpToolResult): string { return (result.content ?? []).filter((item) => typeof item.text === "string").map((item) => item.text as string).join("\n"); }

function ocuResultImage(result: McpToolResult): { data: string; mimeType?: string } | undefined {
  const image = (result.content ?? []).find(
    (item) => item.type === "image" && typeof item.data === "string" && item.data.length > 0
  ); if (image?.data === undefined) return undefined
  return image.mimeType !== undefined ? { data: image.data, mimeType: image.mimeType } : { data: image.data };
}

function ocuResultJson(result: McpToolResult): unknown {
  if (result.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent;
  const text = ocuResultText(result).trim();
  if (text === "") return undefined
  try {
    return JSON.parse(text) as unknown;
  } catch { return text; }
}

const OCU_INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  "button", "pushbutton", "checkbox", "radiobutton", "textfield", "textarea", "textbox", "entry", "searchfield", "combobox", "popupbutton", "menubutton", "menuitem", "menuitemcheckbox",
  "menuitemradio", "slider", "spinner", "spinbutton", "switch", "togglebutton", "link", "hyperlink", "tab", "tabitem", "cell", "listitem", "treeitem", "option", "menu", "select"
]); const OCU_FLAG_WORDS: ReadonlySet<string> = new Set([
  "disabled", "enabled", "focused", "hasfocus", "checked", "selected", "expanded", "collapsed", "pressed", "offscreen", "editable", "settable", "required", "invalid", "readonly", "active", "visible", "hidden"
]); const OCU_MULTI_WORD_ROLES: readonly string[] = [
  "menu bar item", "pop up button", "popup button", "push button", "radio button", "toggle button", "check box", "text field", "text area", "combo box", "search field", "password text", "menu item",
  "menu button", "tab group", "page tab", "tab item", "list item", "tree item", "table cell", "scroll pane", "scroll bar", "menu bar", "tool bar", "status bar", "title bar", "progress bar",
  "header item", "column header", "row header", "group box", "radio group", "split pane", "popup window", "help tag"
];

interface ParsedOcuSnapshot {
  nodes: A11yNode[];
  actionsByIndex: Map<string, string[]>;
}

function parseOcuSnapshotText(text: string): ParsedOcuSnapshot {
  const roots: A11yNode[] = [];
  const actionsByIndex = new Map<string, string[]>();
  const stack: Array<{ indent: number; node: A11yNode }> = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim(); if (trimmed === "") continue; if (
      /^(?:App=|Window:|Selected text:|The focused UI element is\b|Screenshot (?:omitted|unavailable)|Accessibility omitted|---|Popup window|\[Accessibility tree truncated|\[Focus search incomplete|Help:)/.test(trimmed)
    ) continue; const match = /^(\d+)\s+(.*)$/.exec(trimmed); if (match === null) continue; const key = String(Number.parseInt(match[1] as string, 10));
    let body = (match[2] as string).trim();
    let rawRole = "";
    const bodyLower = body.toLowerCase();
    for (const phrase of OCU_MULTI_WORD_ROLES) {
      if (bodyLower === phrase || bodyLower.startsWith(`${phrase} `)) {
        rawRole = body.slice(0, phrase.length); body = body.slice(phrase.length).trim();
        break;
      }
    }
        if (rawRole === "") {
      const space = body.indexOf(" ");
      rawRole = space >= 0 ? body.slice(0, space) : body;
      body = space >= 0 ? body.slice(space + 1).trim() : "";
    }
    let rest = body; let secondaryActions: string[] = []; const actionsMarker = /(?:^|,\s*|\s+)Secondary Actions:\s*/.exec(rest);
    if (actionsMarker !== null && actionsMarker.index !== undefined) {
      const start = actionsMarker.index;
      const valueStart = start + actionsMarker[0].length;
      const tail = rest.slice(valueStart);
      const frameIdx = tail.search(/\s+,?\s*Frame:/);
      const end = frameIdx >= 0 ? valueStart + frameIdx : rest.length;
      secondaryActions = rest.slice(valueStart, end).split(/,\s*/).map((item) => item.trim()).filter((item) => item.length > 0);
      rest = `${rest.slice(0, start)}${rest.slice(end)}`.trim();
    }
    let rect: A11yRect | undefined
    const braceFrame = /Frame:\s*\{\s*x:\s*(-?[\d.]+),\s*y:\s*(-?[\d.]+),\s*width:\s*(-?[\d.]+),\s*height:\s*(-?[\d.]+)\s*\}/.exec(rest);
    const eqFrame = /Frame:\s*x=(-?[\d.]+),\s*y=(-?[\d.]+),\s*w=(-?[\d.]+),\s*h=(-?[\d.]+)/.exec(rest); if (braceFrame !== null) {
      rect = { x: Number(braceFrame[1]), y: Number(braceFrame[2]), width: Number(braceFrame[3]), height: Number(braceFrame[4]) };
      rest = `${rest.slice(0, braceFrame.index)}${rest.slice(braceFrame.index + braceFrame[0].length)}`.trim();
    } else if (eqFrame !== null) {
      rect = { x: Number(eqFrame[1]), y: Number(eqFrame[2]), width: Number(eqFrame[3]), height: Number(eqFrame[4]) };
      rest = `${rest.slice(0, eqFrame.index)}${rest.slice(eqFrame.index + eqFrame[0].length)}`.trim();
    }
    let value: string | undefined
    const valueMatch = /(?:^|,\s*|\s+)Value:\s*/.exec(rest); if (valueMatch !== null && valueMatch.index !== undefined) {
      const valueStart = valueMatch.index + valueMatch[0].length;
      let valueEnd = rest.length;
            for (const marker of [" Help: ", " URL: ", " ID: ", " Placeholder: ", " Frame: ", " Secondary Actions: "]) {
        const idx = rest.indexOf(marker, valueStart);
        if (idx >= 0 && idx < valueEnd) valueEnd = idx;
      }
      value = rest.slice(valueStart, valueEnd).trim();
      rest = `${rest.slice(0, valueMatch.index)}${rest.slice(valueEnd)}`.trim();
    }
    const flagsMatch = /\(([^()]*)\)/.exec(rest); let disabled = false; let focused = false; if (flagsMatch !== null) {
      const tokens = (flagsMatch[1] ?? "").split(/,\s*/).map((token) => token.trim().toLowerCase()).filter((token) => token.length > 0);
      if (tokens.length > 0 && tokens.every((token) => OCU_FLAG_WORDS.has(token))) {
        disabled = tokens.includes("disabled"); focused = tokens.includes("focused") || tokens.includes("hasfocus");
        rest = `${rest.slice(0, flagsMatch.index)}${rest.slice(flagsMatch.index + flagsMatch[0].length)}`.trim();
      }
    }
    rest = rest.replace(/(?:^|,\s*|\s)ID:\s*\S+/g, "").trim().replace(/^,\s*/, "").replace(/,\s*$/, "").trim();
    let role = rawRole;
    if (role.startsWith("AX") && role.length > 2) role = role.slice(2);
    const node: A11yNode = { role };
    if (rest !== "") node.name = rest;
    if (value !== undefined && value !== "") node.value = value; if (disabled) node.disabled = true; if (focused) node.focused = true;
    if (rect !== undefined) node.rect = rect;
    node.key = key;
    const roleKey = role.toLowerCase().replace(/[\s_-]+/g, "");
    node.interactive = OCU_INTERACTIVE_ROLES.has(roleKey) || secondaryActions.length > 0;
    if (secondaryActions.length > 0) actionsByIndex.set(key, secondaryActions);
    const leading = /^[ \t]*/.exec(rawLine)?.[0] ?? "";
    const indent = leading.replace(/\t/g, "    ").length;
    while (stack.length > 0 && indent <= (stack[stack.length - 1] as { indent: number }).indent) stack.pop();
    const parent = stack[stack.length - 1];
    if (parent === undefined) roots.push(node);
    else { parent.node.children = parent.node.children ?? []; parent.node.children.push(node); }
    stack.push({ indent, node });
  }
  return { nodes: roots, actionsByIndex };
}

function mapOcuAppsResult(result: McpToolResult): DriverTargetInfo[] {
  const out: DriverTargetInfo[] = []; const seen = new Set<string>();
  const add = (name: string, pid: number | undefined, active: boolean, bundle?: string): void => {
    const target = makeTarget("app", name); if (target === undefined || seen.has(target)) return; seen.add(target); out.push({
      target, surface: "desktop", title: name, ...(pid !== undefined ? { pid: Math.trunc(pid) } : {}), active,
      meta: {
        kind: "app", backend: "open-computer-use", ...(bundle !== undefined && bundle !== name ? { bundleId: bundle } : {})
      }
    });
  }; const json = ocuResultJson(result); const appsList = Array.isArray(json) ? json : isRec(json) && Array.isArray(json.apps) ? (json.apps as unknown[]) : undefined
  if (appsList !== undefined) {
    for (const raw of appsList) {
      if (!isRec(raw)) continue;
      const name = firstStr(raw.name, raw.appName, raw.app_name, raw.title, raw.bundleIdentifier, raw.bundle_id, raw.id);
      if (name === undefined) continue;
      const pid = firstNum(raw.pid, raw.processId);
      const active = raw.frontmost === true || raw.isFrontmost === true || raw.active === true || raw.running === true;
      add(name, pid, active, firstStr(raw.bundleIdentifier, raw.bundle_id, raw.bundleId));
    }
    return out;
  }
  for (const rawLine of ocuResultText(result).split(/\r?\n/)) {
        const line = 
      rawLine.trim();
      if (line === "" || /^No running/i.test(line)) continue;
      let head = line;
      let markerText = "";
      const bracket = /\[([^\]]*)\]\s*$/.exec(line); if (bracket !== null) { markerText = bracket[1] ?? "";
      head = line.slice(0, bracket.index).trim();
      }
    let name = head; let bundle: string | undefined
    for (const separator of [" — ", " – ", " -- ", " - "]) {
      const idx = head.indexOf(separator); if (idx > 0) {
        name = head.slice(0, idx).trim(); bundle = head.slice(idx + separator.length).trim();
        break;
      }
    }
    name = name.replace(/\s*\((?:pid\s+\d+)\)\s*$/i, "").trim();
    if (name === "") continue;
    const pidMatch = /\bpid=(\d+)/.exec(markerText) ?? /\bpid=(\d+)/.exec(line);
    const pid = pidMatch !== null ? Number(pidMatch[1]) : undefined
    const markers = markerText.split(",").map((item) => item.trim().toLowerCase());
    add(name, pid, markers.some((item) => item === "frontmost" || item === "focused" || item === "active"), bundle);
  }
  return out;
}

function mapOcuWindowsResult(result: McpToolResult): Array<{ id: string; title?: string; active: boolean }> {
  const out: Array<{ id: string; title?: string; active: boolean }> = []; const json = ocuResultJson(result);
  const list = Array.isArray(json) ? json : isRec(json) && Array.isArray(json.windows) ? (json.windows as unknown[]) : [];
  for (const raw of list) {
    if (!isRec(raw)) continue;
    const id = firstId(raw.window_id, raw.windowId, raw.id);
    if (id === undefined) continue;
    const title = firstStr(raw.title, raw.name);
    const active = raw.focused === true || raw.is_focused === true || raw.active === true || raw.frontmost === true;
    out.push({ id, ...(title !== undefined ? { title } : {}), active });
  }
  return out;
}

const ocuCommandCache = new WeakMap<ExecCommandFn, Map<string, Promise<string | null>>>();

function probeOcuCommand(
  exec: ExecCommandFn, explicitCommand: string | undefined, env: NodeJS.ProcessEnv, timeoutMs: number
): Promise<string | null> {
  let perExec = ocuCommandCache.get(exec); if (perExec === undefined) { perExec = new Map(); ocuCommandCache.set(exec, perExec); }
  const key = `${explicitCommand ?? "*"}:${timeoutMs}:${JSON.stringify(env)}`;
  let promise = perExec.get(key); if (promise === undefined) {
    promise = (async () => {
      const baseOptions: ExecCommandOptions = { timeoutMs: Math.min(timeoutMs, 5_000) };
      if (Object.keys(env).length > 0) baseOptions.env = env;
      const candidates = explicitCommand !== undefined ? [explicitCommand] : ["open-computer-use", "ocu"];
      for (const candidate of candidates) {
        const version = await safeExec(exec, candidate, ["--version"], baseOptions);
        if (version.exitCode === 0) return candidate;
        if (version.exitCode === 127) continue;
        const help = await safeExec(exec, candidate, ["-h"], baseOptions);
        if (help.exitCode === 0) return candidate;
      }
      return null;
    })(); perExec.set(key, promise);
  }
  return promise;
}

/** Thin wrapper over the real `open-computer-use` native 9-tool stdio MCP server. */
export class OpenComputerUseMcpBackend implements DesktopBackend {
  readonly kind = "open-computer-use" as const;
  readonly platform: DesktopPlatform;
  private readonly exec: ExecCommandFn;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly explicitCommand?: string;
  private readonly args: string[];
  private caller?: OpenComputerUseMcpCaller;
  private ownedCaller?: OpenComputerUseMcpCaller & { close(): Promise<void> };
  private command = "open-computer-use";
  private availabilityPromise?: Promise<boolean>;
  private readonly windowAppMap = new Map<string, string>();
  private readonly secondaryActionsByTarget = new Map<string, Map<string, string[]>>();

  constructor(options: OpenComputerUseMcpBackendOptions = {}) {
    this.platform = normalizeDesktopPlatform(options.platform ?? process.platform);
    this.exec = options.exec ?? defaultExecCommand;
    this.baseEnv = options.env ?? {};
    this.timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.explicitCommand = options.command;
    this.command = options.command ?? "open-computer-use";
    this.args = options.args ?? ["mcp"];
    this.caller = options.caller ?? options.mcpToolCaller;
  }

  capabilities(): DriverCapabilities {
    return {
      snapshot: true, act: true, wait: true, screenshot: true, targets: true, actions: ["click", "right-click", "type", "fill", "press", "key", "scroll"],
      notes: "Thin wrapper over official open-computer-use stdio MCP server (`open-computer-use mcp` / `ocu mcp`)."
    };
  }

  async available(): Promise<boolean> {
    if (this.caller !== undefined) return true; if (this.availabilityPromise === undefined) {
      this.availabilityPromise = (async (): Promise<boolean> => {
        const found = await probeOcuCommand(this.exec, this.explicitCommand, this.baseEnv, this.timeoutMs);
        if (found !== null) { this.command = found; return true; }
        return false;
      })();
    }
    return this.availabilityPromise;
  }

  private async ensureAvailable(): Promise<void> {
    if (!(await this.available())) {
      throw new OmniError("unsupported_capability", "Official open-computer-use MCP server is not available.", {
        sideEffectDelivered: "no",
        hint: "Install with `npm i -g open-computer-use` (binary open-computer-use / ocu), then configure `open-computer-use mcp` or `ocu mcp`."
      });
    }
  }

  private async rawTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
    if (this.caller === undefined) {
      await this.ensureAvailable(); if (this.caller === undefined) {
        this.ownedCaller = await createOpenComputerUseMcpCaller({
          command: this.command, args: this.args, ...(Object.keys(this.baseEnv).length > 0 ? { env: this.baseEnv } : {})
        }); this.caller = this.ownedCaller;
      }
    }
    try {
      const result = await this.caller(name, args); if (result.isError === true) {
        throw this.mapError(ocuResultText(result) || `open-computer-use tool ${name} failed`);
      }
      return result;
    } catch (error) { throw this.mapError(error); }
  }

  private mapError(input: unknown): OmniError {
    if (input instanceof OmniError) return input; const mapped = mapUpstreamError(input, {
      defaultMessage: "open-computer-use error", challengeHint: "Stop and ask the user to complete the challenge; omni-use never bypasses CAPTCHAs or bot checks."
    }); if (mapped.code === "challenge_detected" || mapped.code === "permission_denied") {
            if (mapped.code === "permission_denied" && mapped.hint === undefined) {
        return permissionDeniedError(this.platform, [/screen/i.test(mapped.message) ? "screenRecording" : "accessibility"]);
      }
      return mapped;
    }
    if (mapped.code === "stale_ref" && mapped.hint === undefined) {
      return new OmniError("stale_ref", mapped.message, {
        retryable: true, sideEffectDelivered: "no", hint: "Call get_app_state again and use freshly returned element indexes."
      });
    }
    if (mapped.code === "wait_timeout" && mapped.hint === undefined) {
      return new OmniError("wait_timeout", mapped.message, {
        retryable: true, sideEffectDelivered: "no", hint: "Call get_app_state to inspect the current UI state, or retry with a longer timeout."
      });
    }
    return mapped;
  }

  async permissions(): Promise<DesktopPermissions> { const installed = await this.available(); return { accessibility: installed, screenRecording: installed }; }

  async targets(): Promise<DriverTargetInfo[]> {
    const result = await this.rawTool("list_apps", {});
    const out = mapOcuAppsResult(result);
    if (this.platform === "darwin" || this.platform === "win32") {
      const appNames = out.filter((info) => info.meta?.kind === "app").map((info) => info.target.replace(/^desktop:app\//, ""));
      const seenWindows = new Set<string>(); for (const appName of appNames) {
        let windowResult: McpToolResult; try {
          windowResult = await this.rawTool("list_windows", { app: appName });
        } catch { continue; }
        for (const win of mapOcuWindowsResult(windowResult)) {
          const target = makeTarget("window", win.id);
          if (target === undefined || seenWindows.has(target)) continue;
          seenWindows.add(target);
          this.windowAppMap.set(win.id, appName); out.push({
            target, surface: "desktop", title: win.title ?? appName, active: win.active, meta: { kind: "window", app: appName, backend: this.kind }
          });
        }
      }
    }
    return out;
  }

  private async resolveTargetApp(target: DesktopTarget): Promise<string> {
    if (target.kind === "app") return target.id;
    let app = this.windowAppMap.get(target.id);
    if (app === undefined) { await this.targets(); app = this.windowAppMap.get(target.id); }
    if (app === undefined) {
      throw new OmniError("not_found", `open-computer-use could not resolve the app for desktop:window/${target.id}`, {
        retryable: false, sideEffectDelivered: "no", hint: "Run targets (list_apps / list_windows) to confirm the window still exists."
      });
    }
    return app;
  }

  private windowIdArg(target: DesktopTarget): number | string | undefined {
    if (target.kind !== "window") return undefined
    return /^\d+$/.test(target.id) ? Number(target.id) : target.id;
  }

  private stateArgs(app: string, windowId: number | string | undefined, includeAx: boolean, includeScreenshot: boolean): Record<string, unknown> { return { app, ...(windowId !== undefined ? { window_id: windowId } : {}), include_ax: includeAx, include_screenshot: includeScreenshot }; }

  async snapshot(target: DesktopTarget, opts: SnapshotRequestOptions = {}): Promise<A11yNode[]> {
    void opts;
    const app = await this.resolveTargetApp(target);
    const result = await this.rawTool("get_app_state", this.stateArgs(app, this.windowIdArg(target), true, false));
    const text = ocuResultText(result);
    assertNoChallengeDeep(text, result.structuredContent); const parsed = parseOcuSnapshotText(text);
    this.secondaryActionsByTarget.set(`${target.kind}/${target.id}`, parsed.actionsByIndex);
    return parsed.nodes;
  }

  private elementIndexFor(context?: DesktopActContext): string | undefined {
    const key = context?.key ?? context?.node?.key;
    if (key !== undefined && key.trim() !== "") return key.trim();
    if (context?.index !== undefined) return String(context.index);
    return undefined
  }

  private centerOf(node: A11yNode | undefined): { x: number; y: number } | undefined {
    if (node?.rect === undefined) return undefined
    return {
      x: Math.round(node.rect.x + node.rect.width / 2), y: Math.round(node.rect.y + node.rect.height / 2)
    };
  }

  private secondaryActionFor(target: DesktopTarget, index: string, req: ActRequest): string {
    if (req.text !== undefined && req.text.trim() !== "") return req.text.trim();
    const actions = this.secondaryActionsByTarget.get(`${target.kind}/${target.id}`)?.get(index) ?? [];
    const menuAction = actions.find((action) => /show menu|context menu|menu|secondary/i.test(action));
    return menuAction ?? actions[0] ?? "Show Menu";
  }

  async act(target: DesktopTarget, req: ActRequest, context?: DesktopActContext): Promise<ActResult> {
    const app = await this.resolveTargetApp(target); const index = this.elementIndexFor(context); const kind = req.kind; let tool: string;
    let args: Record<string, unknown>; switch (kind) {
      case "click": {
        if (index !== undefined) {
          tool = "click"; args = { app, element_index: index };
        } else {
          const center = this.centerOf(context?.node); if (center === undefined) {
            throw new OmniError("invalid_argument", '"click" requires "ref" (e.g. @e1 from snapshot)', {
              hint: "Run snapshot (get_app_state) first and pass one of its @eN refs."
            });
          }
          tool = "click"; args = { app, ...center };
        }
        break;
      }
      case "right-click": {
        if (index === undefined) {
          throw new OmniError("invalid_argument", '"right-click" requires "ref" (e.g. @e1 from snapshot)', {
            hint: "Run snapshot (get_app_state) first and pass one of its @eN refs."
          });
        }
        tool = "perform_secondary_action"; args = { app, element_index: index, action: this.secondaryActionFor(target, index, req) };
        break;
      }
      case "type": if (req.text === undefined) throw new OmniError("invalid_argument", '"type" requires "text"');
      tool = "type_text";
      args = { app, text: req.text };
        break;
      case "fill":
        if (req.text === undefined) throw new OmniError("invalid_argument", '"fill" requires "text"'); if (index === undefined) {
          throw new OmniError("invalid_argument", '"fill" requires "ref" (e.g. @e1 from snapshot)', {
            hint: "Run snapshot (get_app_state) first and pass one of its @eN refs."
          });
        }
        tool = "set_value"; args = { app, element_index: index, value: req.text };
        break;
      case "press":
      case "key": {
        const key = (req.key ?? req.text ?? "").trim();
        if (key === "") throw new OmniError("invalid_argument", `${kind} requires "key" (e.g. Return, Tab, Escape)`);
        tool = "press_key"; args = { app, key };
        break;
      }
      case "scroll": {
        const direction = req.direction ?? "down"; if (!["up", "down", "left", "right"].includes(direction)) {
          throw new OmniError("invalid_argument", `Invalid scroll direction "${String(direction)}"`);
        }
        const amount = req.amount ?? 300; if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
          throw new OmniError("invalid_argument", `Scroll amount must be a positive number, got ${String(amount)}`);
        }
        tool = "scroll";
        args = { app, ...(index !== undefined ? { element_index: index } : {}), direction, pages: Math.max(1, Math.ceil(amount / 300)) };
        break;
      }
      case "focus":
        throw new OmniError("unsupported_capability", "open-computer-use has no element focus tool.", {
          retryable: false, sideEffectDelivered: "no", hint: "Use click (accessibility action) or set_value instead."
        });
      case "open":
        throw new OmniError("unsupported_capability", "open-computer-use does not expose a launch/open tool over MCP.", {
          retryable: false, sideEffectDelivered: "no", hint: "Launch the app yourself, then use desktop:app/<name>."
        });
      default:
        throw new OmniError("unsupported_capability", `Action kind "${String(kind)}" is not mapped to open-computer-use.`, {
          retryable: false, sideEffectDelivered: "no", hint: "Mapped actions: click, right-click, type, fill, press, key, scroll."
        });
    }
    const result = await this.rawTool(tool, args); assertNoChallengeDeep(ocuResultText(result), result.structuredContent); return {
      kind, ...(req.ref !== undefined ? { ref: req.ref } : {}), sideEffectDelivered: kind === "scroll" ? "no" : "yes",
      message: `open-computer-use ${tool} completed`,
      data: { upstream: "open-computer-use", tool }
    };
  }

  async screenshot(target: DesktopTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    const app = await this.resolveTargetApp(target);
    const result = await this.rawTool("get_app_state", this.stateArgs(app, this.windowIdArg(target), false, true));
    assertNoChallengeDeep(ocuResultText(result));
    const image = ocuResultImage(result);
    if (image === undefined) throw new OmniError("internal_error", "open-computer-use get_app_state returned no screenshot data.");
    const base64 = stripDataUrl(image.data.trim()); const mimeType = image.mimeType; const format: ScreenshotFormat =
      mimeType?.includes("jpeg")
        ||mimeType?.includes("jpg") ? "jpeg" : mimeType?.includes("webp") ? "webp" : req.format === "jpeg"
        ||req.format === "webp" ? req.format : "png";
    const dims = imageDimensions(base64);
    return { data: base64, mimeType: mimeType ?? mimeForFormat(format), format, width: dims.width, height: dims.height };
  }

  async close(): Promise<void> {
    if (this.ownedCaller !== undefined) {
      await this.ownedCaller.close(); this.ownedCaller = undefined
      this.caller = undefined
    }
    this.windowAppMap.clear(); this.secondaryActionsByTarget.clear();
  }
}

// ---------------------------------------------------------------------------
// Upstream auto-detection (priority: agent-desktop -> orca -> open-computer-use)
// ---------------------------------------------------------------------------

export interface DesktopBackendDetectOptions {
  exec?: ExecCommandFn;
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

interface CliProbe {
  kind: DesktopBackendKind;
  command: string;
  args: string[];
}
export const OFFICIAL_DESKTOP_PROBES: readonly CliProbe[] = [
  { kind: "agent-desktop", command: "agent-desktop", args: ["--version"] }, { kind: "orca-computer", command: "orca", args: ["computer", "--help"] }, { kind: "open-computer-use", command: "ocu", args: ["--version"] }, { kind: "open-computer-use", command: "open-computer-use", args: ["--version"] }
];

const detectCache = new WeakMap<ExecCommandFn, Map<string, Promise<DesktopBackend | null>>>();

/** Probe PATH for official upstream engines; returns null when none is installed. */
export async function detectDesktopBackend(options: DesktopBackendDetectOptions = {}): Promise<DesktopBackend | null> {
  const exec = options.exec ?? defaultExecCommand;
  const platform = normalizeDesktopPlatform(options.platform ?? process.platform);
  let perExec = detectCache.get(exec);
  if (perExec === undefined) { perExec = new Map(); detectCache.set(exec, perExec); }
  const key = `${platform}:${options.timeoutMs ?? 5000}:${JSON.stringify(options.env ?? {})}`;
  let promise = perExec.get(key); if (promise === undefined) {
    promise = (async (): Promise<DesktopBackend | null> => {
      const shared = {
        exec, platform, ...(options.env !== undefined ? { env: options.env } : {}), ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
      }; const probeOptions: ExecCommandOptions = {
        ...(options.env !== undefined ? { env: options.env } : {}), timeoutMs: options.timeoutMs ?? 5_000
      }; for (const probe of OFFICIAL_DESKTOP_PROBES) {
        if ((await safeExec(exec, probe.command, probe.args, probeOptions)).exitCode === 0) {
          if (probe.kind === "agent-desktop") return new AgentDesktopCliBackend({ ...shared, command: probe.command });
          if (probe.kind === "open-computer-use") return new OpenComputerUseMcpBackend({ ...shared, command: probe.command });
          return new ExternalDesktopCliBackend({ kind: "orca-computer", ...shared });
        }
      }
      return null;
    })(); perExec.set(key, promise);
  }
  return promise;
}
