import { execFile } from "node:child_process";
import {
  OMNI_ERROR_CODES, OmniError,
  type A11yNode, type A11yRect, type ActRequest, type ActResult, type DesktopTarget,
  type DriverCapabilities, type DriverTargetInfo, type OmniErrorCode, type OmniErrorOptions,
  type ScreenshotFormat, type ScreenshotRequest, type ScreenshotResult, type SideEffectDelivered,
  type SnapshotRequestOptions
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
  snapshot(target: DesktopTarget, opts?: SnapshotRequestOptions): Promise<A11yNode[]>;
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

function findTreeText(payload: unknown): string | undefined {
  if (!isRec(payload)) return undefined;
  const direct = firstStr(payload.treeText);
  if (direct !== undefined) return direct;
  for (const key of ["snapshot", "result", "data"]) {
    if (payload[key] !== undefined) {
      const nested = findTreeText(payload[key]);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

const INTERACTIVE_TREE_ROLES: ReadonlySet<string> = new Set([
  "button", "menuitem", "menuitemcheckbox", "menuitemradio", "link", "hyperlink",
  "textfield", "textbox", "edit", "entry", "textentry", "searchfield", "searchbox",
  "checkbox", "radiobutton", "radio", "combobox", "tab", "tabitem", "pagetab",
  "listitem", "treeitem", "menu", "menubutton", "togglebutton", "pushbutton",
  "splitbutton", "slider", "switch", "option", "listbox", "input", "textarea",
  "select", "spinbutton", "spinner"
]);
const PURE_CONTAINER_TREE_ROLES: ReadonlySet<string> = new Set([
  "window", "application", "app", "group", "panel", "pane", "frame", "section",
  "filler", "document", "rootwebarea", "webarea", "browser", "view", "container",
  "generic", "region", "toolbar", "statusbar", "tablist", "tabpanel", "tree",
  "table", "grid", "row", "column", "columns", "list", "dialog", "alert", "sheet",
  "popup", "scrollpane", "splitter", "unknown", "element"
]);
const TREE_FLAG_WORDS: ReadonlySet<string> = new Set([
  "disabled", "focused", "hasfocus", "selected", "expanded", "collapsed",
  "settable", "checked", "pressed", "required", "invalid", "readonly", "editable", "active"
]);
const MULTI_WORD_TREE_ROLES: readonly string[] = [
  "check box", "combo box", "radio button", "toggle button", "split button",
  "push button", "text field", "text entry", "static text", "search field",
  "password text", "menu item", "menu bar", "menu button", "page tab", "tab item",
  "list item", "tree item", "data item", "title bar", "tool bar", "progress bar",
  "scroll bar", "header item", "table cell", "tab panel", "tab list", "data grid",
  "image map", "status bar", "group box"
];
const normalizeTreeRole = (role: string): string => role.toLowerCase().replace(/[\s_-]+/g, "");

function stripTreeStatusFlags(text: string): { text: string; disabled: boolean; focused: boolean } {
  let out = "";
  let disabled = false;
  let focused = false;
  let inQuote = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (inQuote && ch === "\\" && i + 1 < text.length) {
      out += ch + text[i + 1];
      i += 2;
      continue;
    }
    if (ch === "\"") {
      inQuote = !inQuote;
      out += ch;
      i += 1;
      continue;
    }
    if (!inQuote && ch === "(") {
      const close = text.indexOf(")", i + 1);
      if (close > i) {
        const inside = text.slice(i + 1, close);
        const tokens = inside.split(/[\s,]+/).filter((token) => token.length > 0);
        if (tokens.length > 0 && tokens.every((token) => TREE_FLAG_WORDS.has(token.toLowerCase()))) {
          for (const token of tokens) {
            const lower = token.toLowerCase();
            if (lower === "disabled") disabled = true;
            if (lower === "focused" || lower === "hasfocus") focused = true;
          }
          i = close + 1;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return { text: out.trim(), disabled, focused };
}

function unescapeTreeQuoted(value: string): string {
  return value.replace(/\\(["\\nrt])/g, (_match, ch: string) =>
    ch === "n" ? "\n" : ch === "r" ? "\r" : ch === "t" ? "\t" : ch
  );
}

function scanOutsideQuotes(text: string, visit: (index: number, ch: string) => boolean | void): void {
  let inQuote = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (inQuote && ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "\"") {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && visit(i, ch) === true) return;
  }
}

function extractTreeValue(text: string): { text: string; value?: string } {
  let found: { start: number; end: number; value: string } | undefined;
  scanOutsideQuotes(text, (index) => {
    const rest = text.slice(index);
    const match = /^value\s*=\s*/i.exec(rest);
    if (match === null) return;
    const start = index + match[0].length;
    if (text[start] === "\"") {
      let cursor = start + 1;
      let raw = "";
      while (cursor < text.length) {
        const ch = text[cursor] as string;
        if (ch === "\\" && cursor + 1 < text.length) {
          raw += ch + text[cursor + 1];
          cursor += 2;
          continue;
        }
        if (ch === "\"") {
          cursor += 1;
          break;
        }
        raw += ch;
        cursor += 1;
      }
      found = { start: index, end: cursor, value: unescapeTreeQuoted(raw) };
    } else {
      let cursor = start;
      while (cursor < text.length && !/\s/.test(text[cursor] as string)) cursor += 1;
      found = { start: index, end: cursor, value: text.slice(start, cursor) };
    }
    return true;
  });
  if (found === undefined) return { text };
  const before = text.slice(0, found.start);
  const after = text.slice(found.end);
  return { text: `${before} ${after}`.trim(), value: found.value };
}

function extractTreeNamedValue(text: string): { text: string; value?: string } {
  let marker: { start: number; valueStart: number } | undefined;
  scanOutsideQuotes(text, (index) => {
    const rest = text.slice(index);
    const match = /^(?:,\s*)?value\s*:\s*/i.exec(rest);
    if (match === null) return;
    if (index > 0 && text[index] !== ",") return;
    marker = { start: index, valueStart: index + match[0].length };
    return true;
  });
  if (marker === undefined) return { text };
  const valueStart = marker.valueStart;
  let valueEnd = text.length;
  scanOutsideQuotes(text.slice(valueStart), (index, ch) => {
    if (ch !== ",") return;
    const rest = text.slice(valueStart + index);
    if (/^,\s*(?:text|secondary actions|primary action)\s*:/i.test(rest)) {
      valueEnd = valueStart + index;
      return true;
    }
  });
  const rawValue = text.slice(valueStart, valueEnd).trim();
  const value = rawValue.startsWith("\"") && rawValue.endsWith("\"") && rawValue.length >= 2
    ? unescapeTreeQuoted(rawValue.slice(1, -1))
    : rawValue;
  return { text: text.slice(0, marker.start).trim(), value: value.length > 0 ? value : undefined };
}

function parseTreeRoleAndRest(body: string): { role: string; rest: string } {
  const lower = body.toLowerCase();
  for (const phrase of MULTI_WORD_TREE_ROLES) {
    if (lower.startsWith(phrase)) {
      const next = body[phrase.length];
      if (next === undefined || /[\s"]/.test(next)) {
        return { role: body.slice(0, phrase.length).trim(), rest: body.slice(phrase.length).trim() };
      }
    }
  }
  const match = /^([^\s"]+)/.exec(body);
  if (match === null) return { role: "element", rest: body };
  const role = match[1] as string;
  return { role, rest: body.slice(role.length).trim() };
}

function parseTreeLine(rawLine: string): { indent: number; index?: number; body: string } | undefined {
  let indent = 0;
  let pos = 0;
  while (pos < rawLine.length) {
    const ch = rawLine[pos];
    if (ch === " ") indent += 1;
    else if (ch === "\t") indent += 4;
    else break;
    pos += 1;
  }
  let text = rawLine.slice(pos).trim();
  if (text === "") return undefined;
  if (/^no change in the accessibility tree\b/i.test(text)) return undefined;
  if (/^changes since the previous snapshot\b/i.test(text)) return undefined;
  if (/^app=.*\(\s*pid\s+\d+\s*\)/i.test(text)) return undefined;
  if (/^window:\s*".*",\s*app:/i.test(text)) return undefined;
  if (/^showing element \d+ and its descendants\.?$/i.test(text)) return undefined;
  if (/^selected text:\s*\[/i.test(text)) return undefined;
  if (/^the focused ui element is\b/i.test(text)) return undefined;
  if (/^\d+ of \d+ elements match\b/i.test(text)) return undefined;
  if (/^showing the first \d+ of \d+ elements\.?$/i.test(text)) return undefined;
  if (/^no elements match\b/i.test(text)) return undefined;
  if (/^focused(?:\s+element)?\s*:/i.test(text)) return undefined;
  if (/inactive browser tabs omitted/i.test(text)) return undefined;
  if (/^\.\.\.\s+/.test(text) && /more not shown/i.test(text)) return undefined;
  text = text.replace(/^[~+]\s*/, "");
  if (/^-\s*\[?\d/.test(text)) return undefined;
  let index: number | undefined;
  let body = text;
  let match = /^\[(\d+)\]\s*(.*)$/.exec(text);
  if (match !== null) {
    index = Number.parseInt(match[1] as string, 10);
    body = match[2] as string;
  } else {
    match = /^(\d+)\s*:\s*(.*)$/.exec(text);
    if (match !== null) {
      index = Number.parseInt(match[1] as string, 10);
      body = match[2] as string;
    } else {
      match = /^(\d+)\s+(.*)$/.exec(text);
      if (match !== null) {
        index = Number.parseInt(match[1] as string, 10);
        body = match[2] as string;
      }
    }
  }
  body = body.trim();
  if (body === "") return undefined;
  return { indent, ...(index !== undefined ? { index } : {}), body };
}

/**
 * Parse `orca computer get-app-state --json` `result.snapshot.treeText` lines into
 * core A11yNode[]. Leading indentation restores the parent/child hierarchy; element
 * indexes become `cli-index-<n>` keys so later `act` calls can target the same index.
 */
export function parseOrcaTreeText(treeText: string, onIndex?: (key: string, index: number) => void): A11yNode[] {
  const roots: A11yNode[] = [];
  const stack: Array<{ indent: number; node: A11yNode }> = [];
  for (const rawLine of treeText.split(/\r?\n/)) {
    const parsed = parseTreeLine(rawLine);
    if (parsed === undefined) continue;
    let body = parsed.body;
    const status = stripTreeStatusFlags(body);
    body = status.text;
    if (body === "") continue;
    let roleInfo = parseTreeRoleAndRest(body);
    let role = roleInfo.role;
    if (role.startsWith("AX") && role.length > 2) role = role.slice(2);
    let rest = roleInfo.rest;
    const namedValue = extractTreeNamedValue(rest);
    rest = namedValue.text;
    const valueInfo = extractTreeValue(rest);
    rest = valueInfo.text;
    let name: string | undefined;
    if (rest.startsWith("\"")) {
      let cursor = 1;
      let raw = "";
      while (cursor < rest.length) {
        const ch = rest[cursor] as string;
        if (ch === "\\" && cursor + 1 < rest.length) {
          raw += ch + rest[cursor + 1];
          cursor += 2;
          continue;
        }
        if (ch === "\"") {
          cursor += 1;
          break;
        }
        raw += ch;
        cursor += 1;
      }
      const decoded = unescapeTreeQuoted(raw);
      if (decoded.trim() !== "") name = decoded;
      rest = rest.slice(cursor).trim();
    } else {
      let cut = rest.length;
      scanOutsideQuotes(rest, (index, ch) => {
        if (ch !== ",") return;
        if (/^,\s*(?:text|secondary actions|primary action)\s*:/i.test(rest.slice(index))) {
          cut = index;
          return true;
        }
      });
      const label = rest.slice(0, cut).trim().replace(/,$/, "").trim();
      if (label !== "") name = label;
      rest = rest.slice(cut).trim();
    }
    const value = valueInfo.value ?? namedValue.value;
    const roleKey = normalizeTreeRole(role);
    const isInteractive = INTERACTIVE_TREE_ROLES.has(roleKey)
      || (parsed.index !== undefined && !PURE_CONTAINER_TREE_ROLES.has(roleKey));
    const node: A11yNode = { role, interactive: isInteractive };
    if (name !== undefined) node.name = name;
    if (value !== undefined) node.value = value;
    if (status.disabled) node.disabled = true;
    if (status.focused) node.focused = true;
    if (parsed.index !== undefined) {
      const key = `cli-index-${parsed.index}`;
      node.key = key;
      onIndex?.(key, parsed.index);
    }
    while (stack.length > 0 && parsed.indent <= (stack[stack.length - 1] as { indent: number }).indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      roots.push(node);
    } else {
      parent.node.children = parent.node.children ?? [];
      parent.node.children.push(node);
    }
    stack.push({ indent: parsed.indent, node });
  }
  return roots;
}

/** Normalize upstream JSON accessibility trees into core A11yNode[]. */
export function normalizeA11yNodes(payload: unknown, onIndex?: (key: string, index: number) => void): A11yNode[] {
  const roots = treeRoots(payload);
  if (roots.length === 0) {
    const treeText = findTreeText(payload);
    if (treeText !== undefined) return parseOrcaTreeText(treeText, onIndex);
    return [];
  }
  return roots.filter(isRec).map((raw) => {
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
  private readonly windowAppMap = new Map<string, string>();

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
        const windowId = firstId(rawWindow.id, rawWindow.windowId, rawWindow.window_id, rawWindow.windowIndex, rawWindow.index);
        const windowTarget = makeTarget("window", windowId);
        if (windowTarget === undefined || windowId === undefined) continue;
        this.windowAppMap.set(windowId, name);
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

  private async resolveTargetArgs(target: DesktopTarget): Promise<string[]> {
    if (this.kind === "orca-computer" && target.kind === "window") {
      let app = this.windowAppMap.get(target.id);
      if (app === undefined) {
        await this.targets();
        app = this.windowAppMap.get(target.id);
      }
      if (app === undefined) {
        throw new OmniError("not_found", `${this.kind} could not resolve the app for desktop:window/${target.id}`, {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Run targets (list-apps / list-windows) to confirm the window still exists."
        });
      }
      return ["--app", app, "--window-id", target.id];
    }
    return targetArgs(target);
  }

  private launchAppArgs(appName: string, restore: string[]): string[] {
    return this.kind === "orca-computer"
      ? ["launch-app", appName]
      : ["launch-app", "--app", appName, ...restore];
  }

  async snapshot(target: DesktopTarget, opts: SnapshotRequestOptions = {}): Promise<A11yNode[]> {
    await this.ensurePermission("accessibility");
    const cli = await this.resolveTargetArgs(target);
    const args = ["get-app-state", ...cli];
    if (this.kind === "orca-computer") {
      if (opts.query !== undefined) args.push("--query", opts.query);
      if (opts.maxNodes !== undefined) args.push("--max-elements", String(opts.maxNodes));
      args.push("--no-screenshot");
    }
    const result = await this.invoke(args);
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
    const kind = req.kind;
    const cli = await this.resolveTargetArgs(target);
    const restore = req.foreground === true ? ["--restore-window"] : [];
    const noScreenshot = this.kind === "orca-computer" ? ["--no-screenshot"] : [];
    const index = this.elementIndexFor(target, context);
    const element = index !== undefined ? ["--element-index", String(index)] : [];
    let args: string[];
    switch (kind) {
      case "click":
        if (index === undefined) throw new OmniError("invalid_argument", '"click" requires "ref" (e.g. @e1 from snapshot)');
        args = ["click", ...cli, ...element, ...noScreenshot, ...restore];
        break;
      case "right-click":
        if (index === undefined) throw new OmniError("invalid_argument", '"right-click" requires "ref" (e.g. @e1 from snapshot)');
        args = this.kind === "orca-computer"
          ? ["click", ...cli, ...element, "--mouse-button", "right", ...noScreenshot, ...restore]
          : ["right-click", ...cli, ...element, ...restore];
        break;
      case "type":
        if (req.text === undefined || req.text.length === 0) throw new OmniError("invalid_argument", '"type" requires non-empty "text" (use "fill" to clear a field)');
        args = ["type-text", ...cli, ...element, "--text", req.text, ...noScreenshot, ...restore];
        break;
      case "fill":
        if (req.text === undefined) throw new OmniError("invalid_argument", '"fill" requires "text"');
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
        const direction = req.direction ?? "down";
        if (!["up", "down", "left", "right"].includes(direction)) throw new OmniError("invalid_argument", `Invalid scroll direction "${String(direction)}"`);
        const amount = req.amount ?? 300;
        if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) throw new OmniError("invalid_argument", `Scroll amount must be a positive number, got ${String(amount)}`);
        args = ["scroll", ...cli, ...element, "--direction", direction, "--pages", String(Math.max(1, Math.ceil(amount / 300))), ...noScreenshot, ...restore];
        break;
      }
      case "focus":
        if (index !== undefined) args = ["click", ...cli, ...element, ...noScreenshot, ...restore];
        else if (target.kind === "app") args = this.launchAppArgs(target.id, restore);
        else if (req.foreground === true) args = ["get-app-state", ...cli, "--restore-window"];
        else throw backgroundUnavailableError();
        break;
      case "open": {
        const appName = firstStr(req.text, target.kind === "app" ? target.id : undefined);
        if (appName === undefined) throw new OmniError("invalid_argument", 'open on desktop requires a desktop:app/<name> target or "text"');
        if (req.url !== undefined && req.url.trim() !== "") throw new OmniError("invalid_argument", 'open on desktop launches an app; "url" is not supported');
        args = this.launchAppArgs(appName, restore);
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
    const cli = await this.resolveTargetArgs(target);
    const args = this.kind === "orca-computer"
      ? ["get-app-state", ...cli, "--screenshot-format", format]
      : ["screenshot", ...cli, "--format", format];
    const result = await this.invoke(args);
    if (result.exitCode !== 0) throw errorFromText(result.stderr || result.stdout, this.platform, `${this.kind} screenshot ${target.id}`);
    return normalizeScreenshotPayload(parseJsonLoose(result.stdout), format, `${this.kind} screenshot ${target.id}`);
  }

  close(): void {
    this.indexByTarget.clear();
    this.windowAppMap.clear();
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
