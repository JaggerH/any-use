import { execFile } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { SnapshotRefInfo } from "./envelope.js";
import { OMNI_ERROR_CODES, OmniError, type OmniErrorCode, type OmniErrorOptions } from "./errors.js";
import type { A11yNode, A11yRect, SnapshotBuildResult } from "./tree.js";
import { INTERACTIVE_ROLES } from "./tree.js";
import type { WaitRequest, WaitResult } from "./driver.js";

export interface ExecCommandResult { stdout: string; stderr: string; exitCode: number; }
export interface ExecCommandOptions { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv; input?: string; }
export type ExecCommandFn = (command: string, args: string[], options?: ExecCommandOptions) => Promise<ExecCommandResult>;

/** Default runner over node:child_process.execFile; non-zero exits resolve with metadata. */
export const defaultExecCommand: ExecCommandFn = (command, args, options = {}) => new Promise((resolve) => {
  const child = execFile(command, args, {
    timeout: options.timeoutMs ?? 30_000, maxBuffer: 32 * 1024 * 1024, encoding: "utf8", ...(options.cwd !== undefined ? { cwd: options.cwd } : {}), env: options.env !== undefined ? { ...process.env, ...options.env } : process.env
  }, (error, stdout, stderr) => {
    const out = typeof stdout === "string" ? stdout : String(stdout ?? "");
    const err = typeof stderr === "string" ? stderr : String(stderr ?? "");
    if (error === null || error === undefined) return resolve({ stdout: out, stderr: err, exitCode: 0 });
    const errno = error as NodeJS.ErrnoException & { signal?: string | null };
    let exitCode = 1;
    if (typeof errno.code === "number") exitCode = errno.code;
    else if (errno.code === "ENOENT") exitCode = 127;
    else if (errno.code === "ETIMEDOUT" || errno.signal === "SIGTERM") exitCode = 124;
    resolve({ stdout: out, stderr: err.length > 0 ? `${err}\n${error.message}` : error.message, exitCode });
  }); if (options.input !== undefined) { try { child.stdin?.end(options.input); } catch { /* stdin closed */ } }
});

export async function safeExec(exec: ExecCommandFn, command: string, args: string[], options?: ExecCommandOptions): Promise<ExecCommandResult> {
  try { return await exec(command, args, options); }
  catch (error) { return { stdout: "", stderr: error instanceof Error ? error.message : String(error), exitCode: 127 }; }
}

export interface McpToolResult {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}
export type McpToolCaller = (name: string, args?: Record<string, unknown>) => Promise<McpToolResult>;
export interface StdioMcpCallerOptions { command: string; args: string[]; env?: NodeJS.ProcessEnv; name?: string; version?: string; }

/** Create a reusable stdio MCP client caller with a close() method. */
export async function createStdioMcpCaller(options: StdioMcpCallerOptions): Promise<McpToolCaller & { close(): Promise<void> }> {
  const transportOptions: { command: string; args: string[]; env?: Record<string, string> } = { command: options.command, args: options.args };
    if (options.env !== undefined) {
    const merged: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...process.env, ...options.env })) if (typeof value === "string") merged[key] = value;
    transportOptions.env = merged;
  }
  const client = new Client({ name: options.name ?? "omni-use-driver", version: options.version ?? "0.1.0" });
  await client.connect(new StdioClientTransport(transportOptions));
  const caller = (async (name: string, args?: Record<string, unknown>): Promise<McpToolResult> =>
    (await client.callTool({ name, arguments: args ?? {} })) as unknown as McpToolResult) as McpToolCaller & { close(): Promise<void> };
  caller.close = async (): Promise<void> => { await client.close(); }; return caller;
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
export const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
export function firstStr(...values: unknown[]): string | undefined {
  for (const value of values) if (typeof value === "string" && value.trim() !== "") return value; return undefined
}
export function firstNum(...values: unknown[]): number | undefined {
    for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  }
  return undefined
}
export function firstId(...values: unknown[]): string | undefined {
    for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined
}
export function findField(obj: unknown, keys: readonly string[]): unknown {
  if (!isRecord(obj)) return undefined
  for (const key of keys) if (obj[key] !== undefined) return obj[key]; for (const nested of ["data", "result"]) {
    if (isRecord(obj[nested])) { const found = findField(obj[nested], keys); if (found !== undefined) return found; }
  }
  return undefined
}
export const mcpText = (r: McpToolResult): string =>
  (r.content ?? []).filter((item) => typeof item.text === "string").map((item) => item.text as string).join("\n");
export function mcpData(r: McpToolResult): unknown {
  if (r.structuredContent !== undefined && r.structuredContent !== null) return r.structuredContent;
  const text = mcpText(r).trim();
  if (text === "") return undefined
  try { return JSON.parse(text) as unknown; } catch { return text; }
}

// ---------------------------------------------------------------------------
// Challenge detection (shared by every driver and the router defense layer)
// ---------------------------------------------------------------------------
export const CHALLENGE_RE =
  /(challenge_detected|turnstile|cf-challenge|cloudflare|just a moment|checking your browser|verify (?:that )?(?:you are )?(?:a )?human|verify human|attention required|captcha|hcaptcha|recaptcha|human verification|are you a robot|i'?m not a robot|not a robot|security check|bot check)/i;
export const challengeError = (
  detail = "Human-verification challenge detected.", hint = "Stop and ask the user to complete the challenge; omni-use never bypasses CAPTCHAs or bot checks."
): OmniError => new OmniError("challenge_detected", detail, { hint, sideEffectDelivered: "no" });
export const isChallengeText = (...parts: unknown[]): boolean =>
  parts.some((part) => typeof part === "string" && CHALLENGE_RE.test(part));

const SKIP_DEEP_KEYS = new Set(["data", "base64", "image", "imageBase64", "pngBase64"]);
function scanDeep(value: unknown, seen: WeakSet<object>, key: string | undefined): string | undefined {
  if (typeof value === "string") {
    if (key !== undefined && SKIP_DEEP_KEYS.has(key) && value.length > 256 && /^[A-Za-z0-9+/=:_-]+$/.test(value)) return undefined
    return CHALLENGE_RE.test(value) ? value : undefined
  }
  if (typeof value !== "object" || value === null || seen.has(value)) return undefined
  seen.add(value); if (Array.isArray(value)) {
    for (const item of value) { const hit = scanDeep(item, seen, key); if (hit !== undefined) return hit; }
    return undefined
  }
    for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
    const hit = scanDeep(child, seen, childKey);
    if (hit !== undefined) return hit;
  }
  return undefined
}
/** Recursively scan any upstream payload for challenge markers. */
export function assertNoChallengeDeep(...values: unknown[]): void {
  const seen = new WeakSet<object>();
    for (const value of values) {
    const hit = scanDeep(value, seen, undefined);
    if (hit !== undefined) throw challengeError(hit.slice(0, 300));
  }
}
export const assertNoChallenge = (...parts: unknown[]): void => { if (isChallengeText(...parts)) throw challengeError(); };

// ---------------------------------------------------------------------------
// Upstream error mapping
// ---------------------------------------------------------------------------
const CODE_ALIASES: Record<string, OmniErrorCode> = {
  stale_element: "stale_ref", stale_ref: "stale_ref", element_not_found: "not_found", no_such_element: "not_found", not_found: "not_found", covered: "covered", obscured: "covered", intercepted: "covered", disabled: "disabled",
  timeout: "wait_timeout", timed_out: "wait_timeout", wait_timeout: "wait_timeout", offline: "target_offline", target_closed: "target_offline", disconnected: "target_offline", target_offline: "target_offline",
  permission_denied: "permission_denied", unauthorized: "permission_denied", challenge_detected: "challenge_detected", captcha: "challenge_detected", needs_login: "needs_login", invalid_argument: "invalid_argument",
  invalid_params: "invalid_argument", bad_request: "invalid_argument", unsupported: "unsupported_capability", unsupported_capability: "unsupported_capability", not_supported: "unsupported_capability",
  verification_failed: "verification_failed", session_conflict: "session_conflict", outside_viewport: "outside_viewport", background_unavailable: "background_unavailable", internal_error: "internal_error"
};
export interface MapErrorOptions { defaultMessage?: string; challengeHint?: string; }
export function mapUpstreamError(input: unknown, options: MapErrorOptions = {}): OmniError {
  if (input instanceof OmniError) return input;
  let message = options.defaultMessage ?? "Upstream driver error";
  let rawCode = "";
  let side: "no" | "maybe" | "yes" | undefined
  if (typeof input === "string") message = input;
  else if (input instanceof Error) {
    message = input.message || input.name; const code = (input as NodeJS.ErrnoException).code; if (typeof code === "string") rawCode = code;
  } else if (isRecord(input)) {
    const err = isRecord(input.error) ? input.error : input; message = str(err.message) ?? str(err.error) ?? JSON.stringify(err);
    rawCode = str(err.code) ?? str(err.type) ?? str(err.name) ?? "";
    const delivered = str(err.sideEffectDelivered);
    if (delivered === "no" || delivered === "maybe" || delivered === "yes") side = delivered;
  }
  if (isChallengeText(rawCode, message)) return challengeError(message, options.challengeHint);
  const lc = rawCode.toLowerCase();
  let code: OmniErrorCode | undefined =
    CODE_ALIASES[lc] ?? ((OMNI_ERROR_CODES as readonly string[]).includes(lc) ? (lc as OmniErrorCode) : undefined);
  if (code === undefined) {
    const t = `${rawCode} ${message}`.toLowerCase();
    code = /timed?\s*out|timeout/.test(t) ? "wait_timeout"
      : /stale|detached|not attached|no app state|unknown element_index|prior element indexes/.test(t) ? "stale_ref"
      : /no such element|not found|does not exist|unknown ref/.test(t) ? "not_found"
      : /intercept|obscur|covered/.test(t) ? "covered"
      : /disabled/.test(t) ? "disabled"
      : /permission|denied|unauthori[sz]ed/.test(t) ? "permission_denied"
      : /unsupported|not supported/.test(t) ? "unsupported_capability"
      : /offline|closed|disconnected|not reachable/.test(t) ? "target_offline"
      : /verification failed|verification mismatch/.test(t) ? "verification_failed"
      : /invalid|missing required|required/.test(t) ? "invalid_argument"
      : "internal_error";
  }
  const errOptions: OmniErrorOptions = {};
  if (side !== undefined) errOptions.sideEffectDelivered = side;
  return new OmniError(code, message, errOptions);
}

// ---------------------------------------------------------------------------
// Snapshot / element parsing
// ---------------------------------------------------------------------------
const shortType = 
  (type: string): string => { const last = type.lastIndexOf("."); const short = last >= 0 ? type.slice(last
    + 1) : type; return short.length > 0 ? short : type; };
function rectFromRaw(raw: unknown): A11yRect | undefined {
  if (isRecord(raw)) {
    const x = num(raw.x ?? raw.left ?? raw.x1), y = num(raw.y ?? raw.top ?? raw.y1);
    const right = num(raw.right ?? raw.x2), bottom = num(raw.bottom ?? raw.y2);
    const w = num(raw.width) ?? (x !== undefined && right !== undefined ? right - x : undefined);
    const h = num(raw.height) ?? (y !== undefined && bottom !== undefined ? bottom - y : undefined);
    if (x !== undefined && y !== undefined && w !== undefined && h !== undefined) return { x, y, width: w, height: h };
  }
  const match = typeof raw === "string" ? /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(raw) : null; if (match === null) return undefined
  const x = Number(match[1]), y = Number(match[2]); return { x, y, width: Number(match[3]) - x, height: Number(match[4]) - y };
}
function nodeFromRaw(raw: unknown): A11yNode | undefined {
  if (!isRecord(raw)) return undefined
  const rawRole = str(raw.role) ?? str(raw.type) ?? str(raw.className) ?? str(raw.class) ?? "node";
  const node: A11yNode = { role: shortType(rawRole) };
    const name = 
    str(raw.name) ?? str(raw.label) ?? str(raw.text) ?? str(raw.contentDescription) ?? str(raw.accessibilityLabel) ?? str(raw.title);
  if (name !== undefined) node.name = name;
  if (typeof raw.value === "string" || typeof raw.value === "number" || typeof raw.value === "boolean") node.value = raw.value;
  if (raw.disabled === true || raw.enabled === false) node.disabled = true;
  if (raw.focused === true) node.focused = true;
  const ref = str(raw.ref) ?? str(raw.uid);
  if (raw.interactive === true || raw.clickable === true || (ref !== undefined && ref.startsWith("@"))) node.interactive = true;
  const box = rectFromRaw(raw.coordinates ?? raw.rect ?? raw.bounds ?? raw.frame);
  if (box !== undefined) node.rect = box;
  const key = ref ?? str(raw.id) ?? str(raw.resourceId) ?? str(raw.identifier);
  if (key !== undefined) node.key = key;
  const kids = raw.children ?? raw.nodes ?? raw.elements;
    if (Array.isArray(kids)) {
    const mapped = kids.map(nodeFromRaw).filter((n): n is A11yNode => n !== undefined);
    if (mapped.length > 0) node.children = mapped;
  }
  return node;
}

function parseMobileElementsText(text: string): A11yNode[] {
  const nodes: A11yNode[] = []; for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || /^One element per line:/i.test(line)) continue;
    if (/^Found these elements on screen:/i.test(line)) {
      const jsonPart = line.slice(line.indexOf(":") + 1).trim(); try {
        const parsed = JSON.parse(jsonPart) as unknown;
        if (Array.isArray(parsed)) nodes.push(...parsed.map(nodeFromRaw).filter((n): n is A11yNode => n !== undefined));
      } catch { /* ignore malformed json line */ }
      continue;
    }
    let ref: string | undefined
    let rest = line;
    const refMatch = /^(@\S+)\s+(.*)$/.exec(line);
    if (refMatch !== null) { ref = refMatch[1]; rest = refMatch[2] as string; }
    const typeMatch = /^([A-Za-z][A-Za-z0-9_.-]*)(?:\s+|$)(.*)$/.exec(rest);
    if (typeMatch === null) continue;
    const role = shortType(typeMatch[1] as string);
    let tail = (typeMatch[2] ?? "").trim();
    if (ref === undefined && !/\bat=-?\d/.test(tail) && !/\bsize=/.test(tail)) continue;
    const attrs: Record<string, string> = {};
    tail = tail.replace(/\b(text|label|name|value|id)=("(?:[^"\\]|\\.)*"|\S+)/g, (_match, key: string, rawValue: string) => {
      if (rawValue.startsWith("\"") && rawValue.endsWith("\"") && rawValue.length >= 2) {
        try { attrs[key] = JSON.parse(rawValue) as string; } catch { attrs[key] = rawValue.slice(1, -1).replace(/\\"/g, "\""); }
      } else attrs[key] = rawValue; return " ";
    }); const at = /\bat=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\b/.exec(tail); const size = /\bsize=(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)\b/.exec(tail); const node: A11yNode = { role, interactive: true }; const name = attrs.label ?? attrs.text ?? attrs.name ?? attrs.value ?? attrs.id;
    if (name !== undefined && name !== "") node.name = name;
    if (attrs.value !== undefined) node.value = attrs.value;
    if (at !== null && size !== null) node.rect = { x: Number(at[1]), y: Number(at[2]), width: Number(size[1]), height: Number(size[2]) };
    if (/\bdisabled\b/.test(tail)) node.disabled = true;
    if (/\bfocused\b/.test(tail)) node.focused = true;
    if (ref !== undefined) node.key = ref;
    else if (attrs.id !== undefined) node.key = attrs.id; nodes.push(node);
  }
  return nodes;
}

const unescapeQuoted = (value: string): string =>
  value.replace(/\\(["\\nrt])/g, (_m, ch: string) => (ch === "n" ? "\n" : ch === "r" ? "\r" : ch === "t" ? "\t" : ch));

/** Parse agent-browser / legacy snapshot text (and mobile element text) into A11yNode[]. */
export function parseSnapshotText(text: string): A11yNode[] {
  const trimmedStart = text.trimStart();
  const looksMobileElements =
    trimmedStart.startsWith("One element per line:") || trimmedStart.startsWith("Found these elements on screen:") ||
    (!trimmedStart.startsWith("- ") && /^\s*(?:@\S+\s+)?[A-Za-z][A-Za-z0-9_.-]*\s+.*\bat=-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?\s+size=\d+(?:\.\d+)?x\d+(?:\.\d+)?/m.test(text));
  if (looksMobileElements) return parseMobileElementsText(text);
  const roots: A11yNode[] = [];
  const stack: Array<{ depth: number; node: A11yNode }> = [];
  for (const line of text.replace(/\t/g, "  ").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("...")) continue;
    const depth = line.length - line.trimStart().length;
    let body = trimmed.replace(/^[-*]\s+/, "");
    let key: string | undefined
    let ref: string | undefined
    const uid = body.match(/^uid=([^\s]+)\s+/); if (uid !== null) { key = uid[1]; body = body.slice(uid[0].length); }
    const idx = /^\[(\d+)\]\s*/.exec(body);
    if (idx !== null) { key = key ?? `index:${idx[1]}`; body = body.slice(idx[0].length); }
    else {
            const refLead = 
        /^(?:ref=(\S+)|\[(?:ref=)?(@?[^\]\s]+)\])\s+/.exec(body); if (refLead !== null) { ref = (refLead[1] ?? refLead[2] ?? "").replace(/^@/, "");
        body = body.slice(refLead[0].length);
        }
    }
    const m = /^([A-Za-z][A-Za-z0-9_:-]*)(.*)$/.exec(body);
    if (m === null) continue;
    const role = m[1] as string;
    let rest = m[2] ?? "";
    let name: string | undefined
    const quoted = /"((?:[^"\\]|\\.)*)"/.exec(rest); if (quoted !== null && quoted.index !== undefined) {
      name = unescapeQuoted(quoted[1] as string); rest = rest.slice(0, quoted.index) + rest.slice(quoted.index + quoted[0].length);
    } else {
            const colon = 
        /^:\s*(.+)$/.exec(rest);
        if (colon !== null) { const label = (colon[1] as string).replace(/\s*(\[[^\]]*\]|\bvalue=.*|\burl=.*)$/u, "").trim();
        if (label !== "") name = label;
        rest = "";
        }
    }
        const refAttr = 
      /\[ref=(@?[^\]]+)\]/.exec(rest); if (refAttr !== null) ref = refAttr[1]?.replace(/^@/, ""); if (key === undefined) key = ref; const node: A11yNode = { role }; if (name !== undefined && name !== "") node.name = name; const vm = /\bvalue=(?:"((?:[^"\\]|\\.)*)"|(\S+))/.exec(rest);
    if (vm !== null) node.value = unescapeQuoted(vm[1] ?? vm[2] ?? "");
    if (/\[disabled\]|\bdisabled=true\b|\benabled=false\b/.test(rest)) node.disabled = true;
    if (/\[focused\]|\bfocused=true\b/.test(rest)) node.focused = true;
    if (/\[(?:interactive|clickable)\]/i.test(rest)) node.interactive = true;
    if (key !== undefined) node.key = key;
    while (stack.length > 0 && (stack[stack.length - 1] as { depth: number }).depth >= depth) stack.pop();
    const parent = stack[stack.length - 1]?.node;
    if (parent !== undefined) (parent.children ??= []).push(node);
    else roots.push(node);
    stack.push({ depth, node });
  }
  return roots;
}

export function nodesFromAny(v: unknown): A11yNode[] {
  if (typeof v === "string") {
    const trimmed = v.trim(); if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try { return nodesFromAny(JSON.parse(trimmed) as unknown); } catch { /* fall through to text parsing */ }
    }
    return parseSnapshotText(v);
  }
  if (Array.isArray(v)) return v.map(nodeFromRaw).filter((n): n is A11yNode => n !== undefined); if (!isRecord(v)) return [];
  for (const k of ["nodes", "elements", "tree", "snapshot"]) {
    if (v[k] !== undefined) { const nodes = nodesFromAny(v[k]); if (nodes.length > 0) return nodes; }
  }
  if (Array.isArray(v.children)) { const nodes = nodesFromAny(v.children); if (nodes.length > 0) return nodes; }
  const one = nodeFromRaw(v); return one !== undefined ? [one] : [];
}

export function indexInteractiveRefs(nodes: A11yNode[]): Map<string, A11yNode> {
  const refs = new Map<string, A11yNode>(); let counter = 0; const stack: A11yNode[] = [...nodes].reverse(); while (stack.length > 0) {
    const node = stack.pop() as A11yNode;
    const interactive = typeof node.interactive === "boolean" ? node.interactive : INTERACTIVE_ROLES.has(node.role.toLowerCase());
    if (interactive) refs.set(`@e${++counter}`, node);
    if (node.children !== undefined) for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i] as A11yNode);
  }
  return refs;
}

// ---------------------------------------------------------------------------
// Wait helpers, screenshot helpers, loose JSON
// ---------------------------------------------------------------------------
export interface WaitClock { now: () => number; sleep: (ms: number) => Promise<void>; }
export const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
export function waitConditions(req: WaitRequest): string[] {
  const conditions: string[] = [];
  if (req.text !== undefined) conditions.push(`text="${req.text}"`);
  if (req.gone !== undefined) conditions.push(`gone="${req.gone}"`);
  if (req.enabled !== undefined) conditions.push(`enabled="${req.enabled}"`);
  return conditions;
}
export async function waitForSnapshot(getSnapshot: () => Promise<SnapshotBuildResult>, req: WaitRequest, clock: WaitClock): Promise<WaitResult> {
  const conditions = waitConditions(req);
  if (conditions.length === 0) throw new OmniError("invalid_argument", "wait requires at least one of: text, gone, enabled");
  const timeoutMs = req.timeoutMs ?? 5000, pollIntervalMs = req.pollIntervalMs ?? 100, start = clock.now(); for (;;) {
    const snapshot = await getSnapshot(), text = snapshot.text.toLowerCase();
    let ok = true;
    const matched: NonNullable<WaitResult["matched"]> = {};
    if (req.text !== undefined) { if (text.includes(req.text.toLowerCase())) matched.text = req.text; else ok = false; }
    if (req.gone !== undefined) { if (!text.includes(req.gone.toLowerCase())) matched.gone = req.gone; else ok = false; }
    if (req.enabled !== undefined) {
      if (req.enabled.startsWith("@")) {
        const entry = snapshot.state.entries.find((item) => item.ref === req.enabled);
        if (entry !== undefined && entry.disabled !== true) matched.enabledRef = req.enabled;
        else ok = false;
      } else { const needle = req.enabled.toLowerCase();
            const entry = 
        snapshot.state.entries.find((item) => item.ref !== undefined && item.disabled !== true && (item.name ?? "").toLowerCase().includes(needle));
      if (entry !== undefined) matched.enabledKey = req.enabled;
      else ok = false;
      }
    }
    if (ok) return { satisfied: true, elapsedMs: clock.now() - start, conditions, ...(Object.keys(matched).length > 0 ? { matched } : {}) };
    const elapsed = clock.now() - start;
    if (elapsed >= timeoutMs) throw new OmniError("wait_timeout", `Wait timed out after ${timeoutMs}ms: ${conditions.join(", ")}`, { hint: "Take a fresh snapshot to inspect the current tree." });
    await clock.sleep(Math.max(1, Math.min(pollIntervalMs, timeoutMs - elapsed)));
  }
}
export const normalizeFormat = (format: unknown): "png" | "jpeg" | "webp" => {
  const s = typeof format === "string" ? format.toLowerCase() : "";
  return s === "jpeg" || s === "jpg" ? "jpeg" : s === "webp" ? "webp" : "png";
};
export const mimeForFormat = (format: "png" | "jpeg" | "webp"): string =>
  format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png";
export const stripDataUrl = 
  (data: string): string => { const comma = data.startsWith("data:") ? data.indexOf(",") : -1; return comma >= 0 ? data.slice(comma
    + 1) : data; };
export function imageDimensions(base64: string): { width: number; height: number } {
  const buf = Buffer.from(base64, "base64");
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    for (let offset = 2; offset + 9 < buf.length; ) {
      if (buf[offset] !== 0xff) { offset += 1; continue; }
      const marker = buf[offset + 1] as number;
      if (marker >= 0xc0 && marker <= 0xc3) return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
      const length = buf.readUInt16BE(offset + 2);
      if (length <= 0) break;
      offset += 2 + length;
    }
  }
  return { width: 0, height: 0 };
}
export function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim(); if (trimmed === "") return undefined
  try { return JSON.parse(trimmed) as unknown; } catch { /* scan for embedded JSON */ }
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = trimmed.lastIndexOf(ch === "{" ? "}" : "]");
    if (end <= i) continue;
    try { return JSON.parse(trimmed.slice(i, end + 1)) as unknown; } catch { /* keep scanning */ }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Orca `computer get-app-state --json` treeText parser
// ---------------------------------------------------------------------------
const TREE_INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  "button", "menuitem", "menuitemcheckbox", "menuitemradio", "link", "hyperlink", "textfield", "textbox", "edit", "entry", "textentry", "searchfield", "searchbox", "checkbox", "radiobutton", "radio", "combobox", "tab",
  "tabitem", "pagetab", "listitem", "treeitem", "menu", "menubutton", "togglebutton", "pushbutton", "splitbutton", "slider", "switch", "option", "listbox", "input", "textarea", "select", "spinbutton", "spinner"
]); const TREE_CONTAINER_ROLES: ReadonlySet<string> = new Set([
  "window", "application", "app", "group", "panel", "pane", "frame", "section", "filler", "document", "rootwebarea", "webarea", "browser", "view", "container", "generic", "region", "toolbar", "statusbar",
  "tablist", "tabpanel", "tree", "table", "grid", "row", "column", "columns", "list", "dialog", "alert", "sheet", "popup", "scrollpane", "splitter", "unknown", "element"
]); const TREE_FLAG_WORDS: ReadonlySet<string> = new Set([
  "disabled", "focused", "hasfocus", "selected", "expanded", "collapsed", "settable", "checked", "pressed", "required", "invalid", "readonly", "editable", "active", "enabled"
]); const MULTI_WORD_ROLES: readonly string[] = [
  "check box", "combo box", "radio button", "toggle button", "split button", "push button", "text field", "text entry", "static text", "search field", "password text", "menu item", "menu bar", "menu button",
  "page tab", "tab item", "list item", "tree item", "data item", "title bar", "tool bar", "progress bar", "scroll bar", "header item", "table cell", "tab panel", "tab list", "data grid", "image map", "status bar", "group box"
];
const MULTI_WORD_RE = 
  new RegExp(`^(?:${MULTI_WORD_ROLES.map((role) => role.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?=[\\s"]|$)`, "i");
const SKIP_TREE_LINE_RE =
  /^(?:no change in the accessibility tree\b|changes since the previous snapshot\b|app=.*\(\s*pid\s+\d+\s*\)|window:\s*".*",\s*app:|showing element \d+ and its descendants\.?$|selected text:\s*\[|the focused ui element is\b|\d+ of \d+ elements match\b|showing the first \d+ of \d+ elements\.?$|no elements match\b|focused(?:\s+element)?\s*:|[^\n]*inactive browser tabs omitted|\.\.\.\s+[\s\S]*more not shown)/i;
const normalizeTreeRole = (role: string): string => role.toLowerCase().replace(/[\s_-]+/g, "");

/** Strip parenthesized status flags outside quotes; returns cleaned text plus flags. */
export function stripTreeStatusFlags(text: string): { text: string; disabled: boolean; focused: boolean; } {
  if (!text.includes("(")) return { text: text.trim(), disabled: false, focused: false };
  let out = "", disabled = false, focused = false, inQuote = false, i = 0; while (i < text.length) {
    const ch = text[i] as string; if (inQuote && ch === "\\" && i + 1 < text.length) { out += ch + text[i + 1]; i += 2; continue; }
    if (ch === "\"") { inQuote = !inQuote; out += ch; i += 1; continue; }
    if (!inQuote && ch === "(") {
      const close = text.indexOf(")", i + 1); if (close > i) {
        const inside = text.slice(i + 1, close); const tokens = inside.split(/[\s,]+/).filter((token) => token.length > 0);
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
    out += ch; i += 1;
  }
  return { text: out.trim(), disabled, focused };
}
function scanOutsideQuotes(text: string, visit: (index: number, ch: string) => boolean | void): void {
  let inQuote = false; for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string; if (inQuote && ch === "\\" && i + 1 < text.length) i += 1;
    else if (ch === "\"") inQuote = !inQuote; if (!inQuote && visit(i, ch) === true) return;
  }
}
function extractTreeValue(text: string): { text: string; value?: string } {
  let found: { start: number; end: number; value: string } | undefined
  scanOutsideQuotes(text, (index) => {
    const match = /^value\s*=\s*/i.exec(text.slice(index));
    if (match === null) return;
    const start = index + match[0].length;
    if (text[start] === "\"") {
      let cursor = start + 1, raw = ""; while (cursor < text.length) {
        const ch = text[cursor] as string;
        if (ch === "\\" && cursor + 1 < text.length) { raw += ch + text[cursor + 1]; cursor += 2; continue; }
        if (ch === "\"") { cursor += 1; break; }
        raw += ch; cursor += 1;
      }
      found = { start: index, end: cursor, value: unescapeQuoted(raw) };
    } else { let cursor = start;
    while (cursor < text.length && !/\s/.test(text[cursor] as string)) cursor += 1;
    found = { start: index, end: cursor, value: text.slice(start, cursor) };
    }
    return true;
  }); if (found === undefined) return { text };
  return { text: `${text.slice(0, found.start)} ${text.slice(found.end)}`.trim(), value: found.value };
}
function extractTreeNamedValue(text: string): { text: string; value?: string } {
  let marker: { start: number; valueStart: number } | undefined
  scanOutsideQuotes(text, (index) => {
    const match = /^(?:,\s*)?value\s*:\s*/i.exec(text.slice(index));
    if (match === null) return;
    if (index > 0 && text[index] !== ",") return;
    marker = { start: index, valueStart: index + match[0].length };
    return true;
  }); if (marker === undefined) return { text }; const valueStart = marker.valueStart; let valueEnd = text.length;
  scanOutsideQuotes(text.slice(valueStart), (index, ch) => {
    if (ch !== ",") return;
        if (/^,\s*(?:text|secondary actions|primary action)\s*:/i.test(text.slice(valueStart + index))) {
      valueEnd = valueStart + index;
      return true;
    }
  }); const rawValue = text.slice(valueStart, valueEnd).trim(); const value = rawValue.startsWith("\"") && rawValue.endsWith("\"") && rawValue.length >= 2 ? unescapeQuoted(rawValue.slice(1, -1)) : rawValue;
  return { text: text.slice(0, marker.start).trim(), value: value.length > 0 ? value : undefined };
}
function parseTreeRoleAndRest(body: string): { role: string; rest: string } {
  const multi = MULTI_WORD_RE.exec(body);
  if (multi !== null) { const len = multi[0].length; return { role: body.slice(0, len).trim(), rest: body.slice(len).trim() }; }
    const match = 
    /^([^\s"]+)/.exec(body); if (match === null) return { role: "element", rest: body }; return { role: match[1] as string, rest: body.slice(match[0].length).trim() };
}
function parseTreeLine(rawLine: string): { indent: number; index?: number; body: string } | undefined {
  let indent = 0, pos = 0;
    while (pos < rawLine.length) {
    const ch = rawLine[pos];
    if (ch === " ") indent += 1;
    else if (ch === "\t") indent += 4;
    else break;
    pos += 1;
  }
  let text = rawLine.slice(pos).trim();
  if (text === "" || SKIP_TREE_LINE_RE.test(text)) return undefined;
  text = text.replace(/^[~+]\s*/, "");
  if (/^-\s*\[?\d/.test(text)) return undefined; let index: number | undefined
  let body = text;
  const bracket = /^\[(\d+)\]\s*(.*)$/.exec(text);
  if (bracket !== null) { index = Number.parseInt(bracket[1] as string, 10); body = bracket[2] as string; }
  else {
    const colon = /^(\d+)\s*:\s*(.*)$/.exec(text);
    if (colon !== null) { index = Number.parseInt(colon[1] as string, 10); body = colon[2] as string; }
    else {
      const spaced = /^(\d+)\s+(.*)$/.exec(text);
      if (spaced !== null) { index = Number.parseInt(spaced[1] as string, 10); body = spaced[2] as string; }
    }
  }
  body = body.trim(); if (body === "") return undefined; return { indent, ...(index !== undefined ? { index } : {}), body };
}
/** Parse `orca computer get-app-state --json` result.snapshot.treeText into A11yNode[]. */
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
    const roleInfo = parseTreeRoleAndRest(body);
    let role = roleInfo.role;
    if (role.startsWith("AX") && role.length > 2) role = role.slice(2);
    let rest = roleInfo.rest;
    const namedValue = extractTreeNamedValue(rest);
    rest = namedValue.text;
    const valueInfo = extractTreeValue(rest);
    rest = valueInfo.text;
    let name: string | undefined
    if (rest.startsWith("\"")) {
      let cursor = 1, raw = ""; while (cursor < rest.length) {
        const ch = rest[cursor] as string;
        if (ch === "\\" && cursor + 1 < rest.length) { raw += ch + rest[cursor + 1]; cursor += 2; continue; }
        if (ch === "\"") { cursor += 1; break; }
        raw += ch; cursor += 1;
      }
      const decoded = unescapeQuoted(raw); if (decoded.trim() !== "") name = decoded; rest = rest.slice(cursor).trim();
    } else {
      let cut = rest.length; scanOutsideQuotes(rest, (index, ch) => {
        if (ch !== ",") return;
        if (/^,\s*(?:text|secondary actions|primary action)\s*:/i.test(rest.slice(index))) { cut = index; return true; }
      }); const label = rest.slice(0, cut).trim().replace(/,$/, "").trim(); if (label !== "") name = label; rest = rest.slice(cut).trim();
    }
    const value = valueInfo.value ?? namedValue.value;
    const roleKey = normalizeTreeRole(role);
    const interactive = TREE_INTERACTIVE_ROLES.has(roleKey) || (parsed.index !== undefined && !TREE_CONTAINER_ROLES.has(roleKey));
    const node: A11yNode = { role, interactive }; if (name !== undefined) node.name = name; if (value !== undefined) node.value = value;
    if (status.disabled) node.disabled = true; if (status.focused) node.focused = true; if (parsed.index !== undefined) {
      const key = `cli-index-${parsed.index}`;
      node.key = key;
      onIndex?.(key, parsed.index);
    }
    while (stack.length > 0 && parsed.indent <= (stack[stack.length - 1] as { indent: number }).indent) stack.pop();
    const parent = stack[stack.length - 1];
    if (parent === undefined) roots.push(node);
    else { parent.node.children = parent.node.children ?? []; parent.node.children.push(node); }
    stack.push({ indent: parsed.indent, node });
  }
  return roots;
}

/** Normalize upstream JSON accessibility trees into core A11yNode[]. */
export function normalizeA11yNodes(payload: unknown, onIndex?: (key: string, index: number) => void): A11yNode[] {
  if (Array.isArray(payload)) return payload.flatMap((item) => normalizeA11yNodes(item, onIndex)); if (!isRecord(payload)) return [];
    for (const key of ["tree", "nodes", "elements", "children", "items"]) {
    if (Array.isArray(payload[key])) return (payload[key] as unknown[]).flatMap((item) => normalizeA11yNodes(item, onIndex));
  }
  for (const wrapper of ["appState", "snapshot", "state", "data", "result"]) {
    if (payload[wrapper] !== undefined) { const roots = normalizeA11yNodes(payload[wrapper], onIndex); if (roots.length > 0) return roots; }
  }
  if (typeof payload.treeText === "string") return parseOrcaTreeText(payload.treeText, onIndex);
  if (typeof payload.role !== "string") return [];
  let role = (firstStr(payload.role, payload.type, payload.controlType, payload.elementRole, payload.axRole) ?? "element").trim();
  if (role.startsWith("AX") && role.length > 2) role = role.slice(2);
  const rawValue = payload.value ?? payload.stringValue ?? payload.axValue;
  const value = typeof rawValue === "string" || typeof rawValue === "number" || typeof rawValue === "boolean" ? rawValue : undefined
  let disabled: boolean | undefined
  if (typeof payload.disabled === "boolean") disabled = payload.disabled;
  else if (typeof payload.enabled === "boolean") disabled = !payload.enabled;
  else if (typeof payload.isEnabled === "boolean") disabled = !payload.isEnabled;
    const interactive = 
    typeof payload.interactive === "boolean" ? payload.interactive : typeof payload.isInteractive === "boolean" ? payload.isInteractive : undefined
  const index = firstNum(payload.index, payload.elementIndex, payload.element_index, payload.idx);
    const key = 
    firstId(payload.key, payload.id, payload.identifier, payload.axIdentifier) ?? (index !== undefined ? `cli-index-${Math.trunc(index)}` : undefined)
  if (key !== undefined && index !== undefined) onIndex?.(key, Math.trunc(index));
  const childSource = [payload.children, payload.nodes, payload.elements, payload.items].find(Array.isArray) as unknown[] | undefined
  const children = childSource !== undefined ? normalizeA11yNodes(childSource, onIndex) : undefined
  const rb = [payload.rect, payload.bounds, payload.frame].find(isRecord) as Record<string, unknown> | undefined
    const x = 
    firstNum(rb?.x, rb?.left), y = firstNum(rb?.y, rb?.top), width = firstNum(rb?.width, rb?.w), height = firstNum(rb?.height, rb?.h);
    const rect: A11yRect | undefined = 
    x !== undefined && y !== undefined && width !== undefined && height !== undefined ? { x, y, width, height } : undefined
  const node: A11yNode = { role };
  const name = firstStr(payload.name, payload.title, payload.label, payload.description, payload.axTitle, payload.ariaLabel);
  if (name !== undefined) node.name = name;
  if (value !== undefined) node.value = value;
  if (disabled !== undefined) node.disabled = disabled;
  if (payload.focused === true || payload.hasFocus === true || payload.isFocused === true) node.focused = true;
  if (interactive !== undefined) node.interactive = interactive;
  if (rect !== undefined) node.rect = rect;
  if (key !== undefined) node.key = key;
  if (children !== undefined && children.length > 0) node.children = children; return [node];
}

const execProbeCache = new WeakMap<ExecCommandFn, Map<string, Promise<boolean>>>();
/** Memoize a probe per injected exec function so repeated driver instances do not re-spawn. */
export function cachedExecProbe(exec: ExecCommandFn, key: string, probe: () => Promise<boolean>): Promise<boolean> {
  let perExec = execProbeCache.get(exec); if (perExec === undefined) { perExec = new Map(); execProbeCache.set(exec, perExec); }
  let promise = perExec.get(key); if (promise === undefined) { promise = probe(); perExec.set(key, promise); }
  return promise;
}
export type { SnapshotRefInfo };
