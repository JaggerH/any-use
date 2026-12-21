import { execFile } from "node:child_process";
import {
  OMNI_ERROR_CODES, OmniError,
  type A11yNode, type A11yRect, type ActRequest, type ActResult, type DesktopTarget,
  type DriverCapabilities, type DriverTargetInfo, type OmniErrorCode, type OmniErrorOptions,
  type ScreenshotFormat, type ScreenshotRequest, type ScreenshotResult, type SideEffectDelivered
} from "@omni-use/core";

/** Result of one upstream CLI command (probes resolve with non-zero exit metadata). */
export interface ExecCommandResult { stdout: string; stderr: string; exitCode: number; }
export interface ExecCommandOptions { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv; input?: string; }
/** Injectable runner so upstream CLI wrappers are fully testable without a desktop. */
export type ExecCommandFn = (command: string, args: string[], options?: ExecCommandOptions) => Promise<ExecCommandResult>;

export type DesktopPlatform = "darwin" | "win32" | "linux" | "unsupported";
export type DesktopBackendKind = "agent-desktop" | "orca-computer" | "open-computer-use";
export type ExternalDesktopCliKind = DesktopBackendKind;

export interface DesktopPermissions { accessibility: boolean; screenRecording: boolean; }
export interface DesktopActContext { ref?: string; key?: string; node?: A11yNode; index?: number; }

/** Thin adapter over one official upstream desktop automation engine. */
export interface DesktopBackend {
  readonly kind: DesktopBackendKind;
  readonly platform: DesktopPlatform;
  capabilities(): DriverCapabilities | Promise<DriverCapabilities>;
  permissions(): Promise<DesktopPermissions>;
  targets(): Promise<DriverTargetInfo[]>;
  snapshot(target: DesktopTarget): Promise<A11yNode[]>;
  act(target: DesktopTarget, req: ActRequest, context?: DesktopActContext): Promise<ActResult>;
  screenshot(target: DesktopTarget, req?: ScreenshotRequest): Promise<ScreenshotResult>;
  close?(): Promise<void> | void;
}

export const FOREGROUND_APPROVAL_HINT = "Pass foreground:true only with explicit user approval.";
export const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
export const UNSUPPORTED_ENGINE_HINT =
  "Install an official desktop engine (e.g. agent-desktop, open-computer-use, or orca computer).";
/** One-click install guidance surfaced by capabilities() when no upstream engine is installed. */
export const DESKTOP_INSTALL_HINTS: readonly string[] = [
  "Vercel agent-desktop: install so `agent-desktop --version` succeeds (e.g. `npm install -g agent-desktop`).",
  "Orca computer-use: install Orca so `orca computer --help` succeeds.",
  "open-computer-use: install open-computer-use so `ocu --version` succeeds (CLI or MCP bridge, e.g. `pip install open-computer-use`)."
];
export const EXTERNAL_CLI_ACTIONS = ["click", "right-click", "type", "fill", "press", "key", "scroll", "focus", "open"] as const;
export const NATIVE_PERMISSION_HINTS: Record<DesktopPlatform, string> = {
  darwin: "Grant Accessibility (and Screen Recording for screenshots) to your terminal/agent app in System Settings -> Privacy & Security -> Accessibility / Screen Recording, then re-run.",
  win32: "Allow the desktop automation app in an interactive desktop session under Windows Settings -> Privacy & security, then re-run.",
  linux: "Enable desktop accessibility and screen capture permissions in your Linux desktop session, then re-run.",
  unsupported: "Install an official desktop engine (agent-desktop, open-computer-use, or orca computer) on a supported platform."
};

export function normalizeDesktopPlatform(platform: NodeJS.Platform | string): DesktopPlatform {
  return platform === "darwin" || platform === "win32" || platform === "linux" ? platform : "unsupported";
}
export function unsupportedDesktopEngineError(): OmniError {
  return new OmniError("unsupported_capability", "No official desktop engine is installed or available.", {
    retryable: false, sideEffectDelivered: "no", hint: UNSUPPORTED_ENGINE_HINT
  });
}
export function permissionDeniedError(platform: DesktopPlatform, missing: Array<"accessibility" | "screenRecording">): OmniError {
  const what = missing.length > 0 ? missing.join(" and ") : "accessibility";
  return new OmniError("permission_denied", `Desktop ${what} permission is missing or was denied.`, {
    retryable: false, sideEffectDelivered: "no", hint: NATIVE_PERMISSION_HINTS[platform]
  });
}
export function backgroundUnavailableError(): OmniError {
  return new OmniError("background_unavailable", "This desktop action only supports foreground coordinates/input and cannot run in the background.", {
    retryable: true, sideEffectDelivered: "no", hint: FOREGROUND_APPROVAL_HINT
  });
}

/** Default runner over node:child_process.execFile; non-zero exits resolve with metadata. */
export const defaultExecCommand: ExecCommandFn = (command, args, options = {}) => new Promise((resolve) => {
  const child = execFile(command, args, {
    timeout: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024, encoding: "utf8",
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    env: options.env !== undefined ? { ...process.env, ...options.env } : process.env
  }, (error, stdout, stderr) => {
    const out = typeof stdout === "string" ? stdout : stdout !== undefined ? String(stdout) : "";
    const err = typeof stderr === "string" ? stderr : stderr !== undefined ? String(stderr) : "";
    if (error === null || error === undefined) return resolve({ stdout: out, stderr: err, exitCode: 0 });
    const errno = error as NodeJS.ErrnoException & { code?: string | number; signal?: string | null };
    let exitCode = 1;
    if (typeof errno.code === "number") exitCode = errno.code;
    else if (errno.code === "ENOENT") exitCode = 127;
    else if (errno.code === "ETIMEDOUT" || errno.signal === "SIGTERM") exitCode = 124;
    resolve({ stdout: out, stderr: err.length > 0 ? `${err}\n${error.message}` : error.message, exitCode });
  });
  if (options.input !== undefined) { try { child.stdin?.end(options.input); } catch { /* stdin closed */ } }
});

// ---------------------------------------------------------------------------
// Thin normalization: upstream CLI JSON -> A11yNode / ActResult / OmniError
// ---------------------------------------------------------------------------

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function firstStr(...values: unknown[]): string | undefined {
  for (const value of values) if (typeof value === "string" && value.trim() !== "") return value;
  return undefined;
}
function firstNum(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  }
  return undefined;
}
function firstId(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}
const isOmniCode = (v: unknown): v is OmniErrorCode =>
  typeof v === "string" && (OMNI_ERROR_CODES as readonly string[]).includes(v);
const sideEffectOf = (v: unknown): SideEffectDelivered | undefined =>
  v === "no" || v === "maybe" || v === "yes" ? v : undefined;

export function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  try { return JSON.parse(trimmed) as unknown; } catch { /* scan for embedded JSON */ }
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = trimmed.lastIndexOf(ch === "{" ? "}" : "]");
    if (end <= i) continue;
    try { return JSON.parse(trimmed.slice(i, end + 1)) as unknown; } catch { /* keep scanning */ }
  }
  return undefined;
}

function errorFromText(text: string, platform: DesktopPlatform, context: string, fallback: OmniErrorCode = "internal_error"): OmniError {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  const msg = trimmed !== "" ? `${context}: ${trimmed.slice(0, 500)}` : `${context}: command failed`;
  if (/permission denied|not authori[sz]ed|assistive access|accessibility permission|screen recording|operation not permitted|tcc|unauthorized/.test(lower)) {
    return permissionDeniedError(platform, lower.includes("screen") ? ["screenRecording"] : ["accessibility"]);
  }
  if (/background unavailable|requires foreground|needs foreground|foreground required|restore-window required/.test(lower)) {
    return backgroundUnavailableError();
  }
  if (/timed out|timeout|wait_timeout/.test(lower)) {
    return new OmniError("wait_timeout", msg, { retryable: true, sideEffectDelivered: "no", hint: "Take a fresh snapshot to inspect the current state, or increase timeoutMs." });
  }
  if (/stale[_ ]?ref|element.*no longer|unknown ref/.test(lower)) {
    return new OmniError("stale_ref", msg, { retryable: true, sideEffectDelivered: "no", hint: "Take a fresh snapshot and use its current @eN refs." });
  }
  if (/not found|no such app|unknown app|window not found|no window|no such element/.test(lower)) {
    return new OmniError("not_found", msg, { retryable: false, sideEffectDelivered: "no", hint: "Re-list targets to confirm the app/window is running." });
  }
  return new OmniError(fallback, msg, { sideEffectDelivered: fallback === "internal_error" ? "maybe" : "no" });
}

function errorFromPayload(payload: Record<string, unknown>, platform: DesktopPlatform, context: string): OmniError {
  const raw = payload.error;
  if (!isRec(raw)) return errorFromText(firstStr(raw, payload.message) ?? "", platform, context);
  const code = isOmniCode(raw.code) ? raw.code : undefined;
  const options: OmniErrorOptions = {};
  if (typeof raw.retryable === "boolean") options.retryable = raw.retryable;
  const sideEffect = sideEffectOf(raw.sideEffectDelivered);
  if (sideEffect !== undefined) options.sideEffectDelivered = sideEffect;
  const hint = firstStr(raw.hint);
  if (code === "permission_denied") options.hint = hint ?? NATIVE_PERMISSION_HINTS[platform];
  else if (code === "background_unavailable") options.hint = hint ?? FOREGROUND_APPROVAL_HINT;
  else if (hint !== undefined) options.hint = hint;
  if (code !== undefined) return new OmniError(code, firstStr(raw.message, raw.detail, payload.message) ?? `${context} failed`, options);
  return errorFromText(firstStr(raw.message, raw.detail) ?? "", platform, context);
}

function parseActionResult(result: ExecCommandResult, req: ActRequest, platform: DesktopPlatform, context: string): ActResult {
  if (result.exitCode !== 0) {
    const combined = [result.stderr, result.stdout].filter((part) => part.trim() !== "").join("\n");
    throw errorFromText(combined, platform, `${context} (exit ${result.exitCode})`, result.exitCode === 127 ? "unsupported_capability" : "internal_error");
  }
  const defaultEffect: SideEffectDelivered = req.kind === "focus" || req.kind === "scroll" ? "no" : "yes";
  const base = { kind: req.kind, ...(req.ref !== undefined ? { ref: req.ref } : {}) };
  const payload = parseJsonLoose(result.stdout);
  if (payload === undefined) return { ...base, sideEffectDelivered: defaultEffect, message: firstStr(result.stdout) ?? `${req.kind} completed` };
  if (isRec(payload)) {
    if (payload.ok === false || payload.error !== undefined) throw errorFromPayload(payload, platform, context);
    return {
      ...base,
      sideEffectDelivered: sideEffectOf(payload.sideEffectDelivered) ?? defaultEffect,
      message: firstStr(payload.message, payload.summary, payload.status) ?? `${req.kind} completed`,
      ...(isRec(payload.data) ? { data: payload.data } : {})
    };
  }
  return { ...base, sideEffectDelivered: defaultEffect, message: typeof payload === "string" ? payload : `${req.kind} completed` };
}

function treeRoots(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!isRec(payload)) return [];
  for (const key of ["tree", "nodes", "elements", "children", "items"]) {
    if (Array.isArray(payload[key])) return payload[key] as unknown[];
  }
  for (const wrapper of ["appState", "snapshot", "state", "data", "result"]) {
    if (payload[wrapper] !== undefined) { const roots = treeRoots(payload[wrapper]); if (roots.length > 0) return roots; }
  }
  return typeof payload.role === "string" ? [payload] : [];
}

/** Normalize upstream JSON accessibility trees into core A11yNode[]. */
export function normalizeA11yNodes(payload: unknown, onIndex?: (key: string, index: number) => void): A11yNode[] {
  return treeRoots(payload).filter(isRec).map((raw) => {
    let role = (firstStr(raw.role, raw.type, raw.controlType, raw.elementRole, raw.axRole) ?? "element").trim();
    if (role.startsWith("AX") && role.length > 2) role = role.slice(2);
    const rawValue = raw.value ?? raw.stringValue ?? raw.axValue;
    const value = typeof rawValue === "string" || typeof rawValue === "number" || typeof rawValue === "boolean" ? rawValue : undefined;
    let disabled: boolean | undefined;
    if (typeof raw.disabled === "boolean") disabled = raw.disabled;
    else if (typeof raw.enabled === "boolean") disabled = !raw.enabled;
    else if (typeof raw.isEnabled === "boolean") disabled = !raw.isEnabled;
    const interactive = typeof raw.interactive === "boolean" ? raw.interactive : typeof raw.isInteractive === "boolean" ? raw.isInteractive : undefined;
    const index = firstNum(raw.index, raw.elementIndex, raw.element_index, raw.idx);
    const key = firstId(raw.key, raw.id, raw.identifier, raw.axIdentifier) ?? (index !== undefined ? `cli-index-${Math.trunc(index)}` : undefined)
    if (key !== undefined && index !== undefined) onIndex?.(key, Math.trunc(index));
    const childSource = [raw.children, raw.nodes, raw.elements, raw.items].find(Array.isArray) as unknown[] | undefined;
    const children = childSource !== undefined ? normalizeA11yNodes(childSource, onIndex) : undefined;
    const rb = [raw.rect, raw.bounds, raw.frame].find(isRec) as Record<string, unknown> | undefined;
    const x = firstNum(rb?.x, rb?.left), y = firstNum(rb?.y, rb?.top);
    const width = firstNum(rb?.width, rb?.w), height = firstNum(rb?.height, rb?.h);
    const rect: A11yRect | undefined = x !== undefined && y !== undefined && width !== undefined && height !== undefined ? { x, y, width, height } : undefined;
    const node: A11yNode = { role };
    const name = firstStr(raw.name, raw.title, raw.label, raw.description, raw.axTitle, raw.ariaLabel);
    if (name !== undefined) node.name = name;
    if (value !== undefined) node.value = value;
    if (disabled !== undefined) node.disabled = disabled;
    if (raw.focused === true || raw.hasFocus === true || raw.isFocused === true) node.focused = true;
    if (interactive !== undefined) node.interactive = interactive;
    if (rect !== undefined) node.rect = rect;
    if (key !== undefined) node.key = key;
    if (children !== undefined && children.length > 0) node.children = children;
    return node;
  });
}

function normalizeScreenshotPayload(payload: unknown, requestedFormat: ScreenshotFormat, context: string): ScreenshotResult {
  let data: string | undefined;
  let meta: Record<string, unknown> | undefined;
  const consider = (value: unknown): boolean => {
    if (typeof value === "string" && value.trim() !== "") { data = value.trim(); return true; }
    if (isRec(value)) {
      const candidate = firstStr(value.data, value.base64, value.imageBase64, value.pngBase64, value.image);
      if (candidate !== undefined) { data = candidate; meta = value; return true; }
    }
    return false;
  };
  if (!consider(payload) && isRec(payload)) {
    for (const candidate of [payload.screenshot, payload.image, payload.data, payload.result]) if (consider(candidate)) break;
    if (meta === undefined) meta = payload;
  }
  if (data === undefined) throw new OmniError("internal_error", `${context}: upstream CLI returned no screenshot data`);
  const stripped = data.replace(/^data:[^;,]+(?:;[^;,]+)*;base64,/i, "");
  const mime = firstStr(meta?.mimeType, meta?.mime);
  const declared = meta?.format;
  const format: ScreenshotFormat = declared === "png" || declared === "jpeg" || declared === "webp"
    ? declared
    : mime === "image/jpeg" || mime === "image/jpg" ? "jpeg" : mime === "image/webp" ? "webp" : requestedFormat;
  return {
    data: stripped,
    mimeType: mime ?? (format === "png" ? "image/png" : format === "jpeg" ? "image/jpeg" : "image/webp"),
    format,
    width: Math.max(0, Math.trunc(firstNum(meta?.width, meta?.w) ?? 0)),
    height: Math.max(0, Math.trunc(firstNum(meta?.height, meta?.h) ?? 0))
  };
}

function makeTarget(kind: "app" | "window", id: string | undefined): string | undefined {
  const clean = id?.trim() ?? "";
  if (clean === "") return undefined;
  if (kind === "app") return clean.includes("/") || clean.includes(":") ? undefined : `desktop:app/${clean}`;
  return /^[A-Za-z0-9._-]+$/.test(clean) ? `desktop:window/${clean}` : undefined;
}
const targetArgs = (target: DesktopTarget): string[] => target.kind === "app" ? ["--app", target.id] : ["--window-id", target.id];
function mapKey(key: string): string {
  const lower = key.toLowerCase();
  if (lower === "enter" || lower === "return") return "Return";
  if (lower === "esc" || lower === "escape") return "Escape";
  if (lower === "space" || key === " ") return "Space";
  return key;
}

function extractPermissions(payload: unknown): Partial<DesktopPermissions> {
  const candidates: Record<string, unknown>[] = [];
  if (isRec(payload)) {
    for (const c of [payload, payload.permissions, payload.capabilities,
      isRec(payload.capabilities) ? payload.capabilities.permissions : undefined,
      payload.data, isRec(payload.data) ? payload.data.permissions : undefined]) {
      if (isRec(c)) candidates.push(c);
    }
  }
  const pick = (names: string[]): boolean | undefined => {
    for (const candidate of candidates) for (const name of names) if (typeof candidate[name] === "boolean") return candidate[name];
    return undefined;
  };
  const out: Partial<DesktopPermissions> = {};
  const accessibility = pick(["accessibility", "accessibilityPermission", "ax", "axPermission", "uia"]);
  const screenRecording = pick(["screenRecording", "screenRecordingPermission", "screenCapture"]);
  if (accessibility !== undefined) out.accessibility = accessibility;
  if (screenRecording !== undefined) out.screenRecording = screenRecording;
  return out;
}

function extractList(payload: unknown, keys: string[]): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!isRec(payload)) return [];
  for (const key of keys) {
    const value = payload[key];
    if (Array.isArray(value)) return value;
    if (isRec(value)) { const nested = extractList(value, keys); if (nested.length > 0) return nested; }
  }
  for (const wrapper of ["data", "result", "state", "appState"]) {
    if (payload[wrapper] !== undefined) { const nested = extractList(payload[wrapper], keys); if (nested.length > 0) return nested; }
  }
  return [];
}

async function safeExec(exec: ExecCommandFn, command: string, args: string[], options?: ExecCommandOptions): Promise<ExecCommandResult> {
  try { return await exec(command, args, options); }
  catch (error) { return { stdout: "", stderr: error instanceof Error ? error.message : String(error), exitCode: 127 }; }
}

// ---------------------------------------------------------------------------
// Upstream CLI wrapper: agent-desktop / orca computer / open-computer-use (ocu)
// ---------------------------------------------------------------------------

export interface ExternalDesktopCliBackendOptions {
  kind: ExternalDesktopCliKind;
  exec?: ExecCommandFn;
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/** Thin wrapper over official upstream desktop CLI `--json` interfaces. */
export class ExternalDesktopCliBackend implements DesktopBackend {
  readonly kind: ExternalDesktopCliKind;
  readonly platform: DesktopPlatform;
  private readonly exec: ExecCommandFn;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly indexByTarget = new Map<string, Map<string, number>>();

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
      timeoutMs: timeoutMs ?? this.timeoutMs,
      ...(env !== undefined ? { env: { ...this.baseEnv, ...env } } : {})
    };
    if (this.kind === "orca-computer") return safeExec(this.exec, "orca", ["computer", ...args, "--json"], options);
    if (this.kind === "open-computer-use") return safeExec(this.exec, "ocu", [...args, "--json"], options);
    return safeExec(this.exec, "agent-desktop", [...args, "--json"], options);
  }

  async permissions(): Promise<DesktopPermissions> {
    const result = await this.invoke(["capabilities"]);
    if (result.exitCode !== 0) {
      const text = `${result.stderr}\n${result.stdout}`.toLowerCase();
      const denied = result.exitCode === 127 || /permission|not authori[sz]ed|denied|assistive/.test(text);
      return { accessibility: !denied, screenRecording: !denied };
    }
    const payload = parseJsonLoose(result.stdout);
    return { accessibility: true, screenRecording: true, ...(payload === undefined ? {} : extractPermissions(payload)) };
  }

  private async ensurePermission(required: "accessibility" | "screenRecording"): Promise<void> {
    if (!(await this.permissions())[required]) throw permissionDeniedError(this.platform, [required]);
  }

  async targets(): Promise<DriverTargetInfo[]> {
    await this.ensurePermission("accessibility");
    const appsResult = await this.invoke(["list-apps"]);
    if (appsResult.exitCode !== 0) throw errorFromText(appsResult.stderr || appsResult.stdout, this.platform, `${this.kind} list-apps`);
    const out: DriverTargetInfo[] = [];
    const seen = new Set<string>();
    const push = (info: DriverTargetInfo): void => { if (!seen.has(info.target)) { seen.add(info.target); out.push(info); } };
    for (const rawApp of extractList(parseJsonLoose(appsResult.stdout), ["apps", "targets", "items"])) {
      if (!isRec(rawApp)) continue;
      const name = firstStr(rawApp.name, rawApp.appName, rawApp.title, rawApp.id);
      if (name === undefined) continue;
      const pid = firstNum(rawApp.pid, rawApp.processId, rawApp.unixId);
      const active = rawApp.active === true || rawApp.frontmost === true || rawApp.isActive === true;
      const appTarget = makeTarget("app", name);
      if (appTarget !== undefined) {
        push({ target: appTarget, surface: "desktop", title: name, ...(pid !== undefined ? { pid: Math.trunc(pid) } : {}), active, meta: { kind: "app", backend: this.kind } });
      }
      let windows = [rawApp.windows, rawApp.windowList].find(Array.isArray) as unknown[] | undefined;
      if (windows === undefined || windows.length === 0) {
        const winResult = await this.invoke(["list-windows", "--app", name]);
        if (winResult.exitCode === 0) {
          windows = extractList(parseJsonLoose(winResult.stdout), ["windows", "targets", "items"]);
        } else {
          const error = errorFromText(winResult.stderr || winResult.stdout, this.platform, `${this.kind} list-windows ${name}`);
          if (error.code === "permission_denied") throw error;
        }
      }
      for (const rawWindow of windows ?? []) {
        if (!isRec(rawWindow)) continue;
        const windowTarget = makeTarget("window", firstId(rawWindow.id, rawWindow.windowId, rawWindow.window_id, rawWindow.windowIndex, rawWindow.index));
        if (windowTarget === undefined) continue;
        push({
          target: windowTarget, surface: "desktop", title: firstStr(rawWindow.title, rawWindow.name) ?? name,
          ...(pid !== undefined ? { pid: Math.trunc(pid) } : {}),
          active: rawWindow.active === true || rawWindow.frontmost === true,
          meta: { kind: "window", app: name, backend: this.kind }
        });
      }
    }
    return out;
  }

  async snapshot(target: DesktopTarget): Promise<A11yNode[]> {
    await this.ensurePermission("accessibility");
    const result = await this.invoke(["get-app-state", ...targetArgs(target)]);
    if (result.exitCode !== 0) throw errorFromText(result.stderr || result.stdout, this.platform, `${this.kind} get-app-state ${target.id}`);
    const payload = parseJsonLoose(result.stdout);
    if (payload === undefined) throw new OmniError("internal_error", `${this.kind} get-app-state ${target.id} returned no JSON`);
    const indexMap = new Map<string, number>();
    const nodes = normalizeA11yNodes(payload, (key, index) => indexMap.set(key, index));
    this.indexByTarget.set(`${target.kind}/${target.id}`, indexMap);
    return nodes;
  }

  private elementIndexFor(target: DesktopTarget, context?: DesktopActContext): number | undefined {
    if (context?.index !== undefined) return context.index;
    const key = context?.key ?? context?.node?.key;
    if (key === undefined) return undefined;
    const mapped = this.indexByTarget.get(`${target.kind}/${target.id}`)?.get(key);
    if (mapped !== undefined) return mapped;
    const match = /^cli-index-(\d+)$/.exec(key);
    return match !== null ? Number(match[1]) : undefined;
  }

  async act(target: DesktopTarget, req: ActRequest, context?: DesktopActContext): Promise<ActResult> {
    await this.ensurePermission("accessibility");
    const kind = req.kind, cli = targetArgs(target), restore = req.foreground === true ? ["--restore-window"] : [];
    const index = this.elementIndexFor(target, context);
    const element = index !== undefined ? ["--element-index", String(index)] : [];
    let args: string[];
    switch (kind) {
      case "click":
        if (index === undefined) throw new OmniError("invalid_argument", '"click" requires "ref" (e.g. @e1 from snapshot)');
        args = ["click", ...cli, ...element, ...restore];
        break;
      case "right-click":
        if (index === undefined) throw new OmniError("invalid_argument", '"right-click" requires "ref" (e.g. @e1 from snapshot)');
        args = this.kind === "orca-computer"
          ? ["click", ...cli, ...element, "--button", "right", ...restore]
          : ["right-click", ...cli, ...element, ...restore];
        break;
      case "type":
        if (req.text === undefined || req.text.length === 0) throw new OmniError("invalid_argument", '"type" requires non-empty "text" (use "fill" to clear a field)');
        args = ["type-text", ...cli, ...element, "--text", req.text, ...restore];
        break;
      case "fill":
        if (req.text === undefined) throw new OmniError("invalid_argument", '"fill" requires "text"');
        if (index === undefined) throw new OmniError("invalid_argument", '"fill" requires "ref" (e.g. @e1 from snapshot)');
        args = ["set-value", ...cli, ...element, "--value", req.text, ...restore];
        break;
      case "press":
      case "key": {
        const keyName = (req.key ?? req.text ?? "").trim();
        if (keyName === "") throw new OmniError("invalid_argument", `${kind} requires "key" (e.g. Enter, Tab, Escape)`);
        args = ["press-key", ...cli, "--key", mapKey(keyName), ...restore];
        break;
      }
      case "scroll": {
        const direction = req.direction ?? "down";
        if (!["up", "down", "left", "right"].includes(direction)) throw new OmniError("invalid_argument", `Invalid scroll direction "${String(direction)}"`);
        const amount = req.amount ?? 300;
        if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) throw new OmniError("invalid_argument", `Scroll amount must be a positive number, got ${String(amount)}`);
        args = ["scroll", ...cli, ...element, "--direction", direction, "--pages", String(Math.max(1, Math.ceil(amount / 300))), ...restore];
        break;
      }
      case "focus":
        if (index !== undefined) args = ["click", ...cli, ...element, ...restore];
        else if (target.kind === "app") args = ["launch-app", "--app", target.id, ...restore];
        else if (req.foreground === true) args = ["get-app-state", ...cli, "--restore-window"];
        else throw backgroundUnavailableError();
        break;
      case "open": {
        const appName = firstStr(req.text, target.kind === "app" ? target.id : undefined);
        if (appName === undefined) throw new OmniError("invalid_argument", 'open on desktop requires a desktop:app/<name> target or "text"');
        if (req.url !== undefined && req.url.trim() !== "") throw new OmniError("invalid_argument", 'open on desktop launches an app; "url" is not supported');
        args = ["launch-app", "--app", appName, ...restore];
        break;
      }
      default:
        throw new OmniError("invalid_argument", `Unsupported desktop action kind "${String(kind)}"`, { hint: `Supported actions: ${EXTERNAL_CLI_ACTIONS.join(", ")}` });
    }
    return parseActionResult(await this.invoke(args), req, this.platform, `${this.kind} ${kind} ${target.id}`);
  }

  async screenshot(target: DesktopTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    await this.ensurePermission("screenRecording");
    const format = req.format ?? "png";
    const args = this.kind === "orca-computer"
      ? ["get-app-state", ...targetArgs(target), "--screenshot-format", format]
      : ["screenshot", ...targetArgs(target), "--format", format];
    const result = await this.invoke(args);
    if (result.exitCode !== 0) throw errorFromText(result.stderr || result.stdout, this.platform, `${this.kind} screenshot ${target.id}`);
    return normalizeScreenshotPayload(parseJsonLoose(result.stdout), format, `${this.kind} screenshot ${target.id}`);
  }

  close(): void { this.indexByTarget.clear(); }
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

interface CliProbe { kind: DesktopBackendKind; command: string; args: string[]; }
export const OFFICIAL_DESKTOP_PROBES: readonly CliProbe[] = [
  { kind: "agent-desktop", command: "agent-desktop", args: ["--version"] },
  { kind: "orca-computer", command: "orca", args: ["computer", "--help"] },
  { kind: "open-computer-use", command: "ocu", args: ["--version"] }
];

/** Probe PATH for official upstream engines; returns null when none is installed. */
export async function detectDesktopBackend(options: DesktopBackendDetectOptions = {}): Promise<DesktopBackend | null> {
  const exec = options.exec ?? defaultExecCommand;
  const platform = normalizeDesktopPlatform(options.platform ?? process.platform);
  const shared = {
    exec, platform,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
  };
  const probeOptions: ExecCommandOptions = {
    ...(options.env !== undefined ? { env: options.env } : {}),
    timeoutMs: options.timeoutMs ?? 5_000
  };
  for (const probe of OFFICIAL_DESKTOP_PROBES) {
    if ((await safeExec(exec, probe.command, probe.args, probeOptions)).exitCode === 0) {
      return new ExternalDesktopCliBackend({ kind: probe.kind, ...shared });
    }
  }
  return null;
}
