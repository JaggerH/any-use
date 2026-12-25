import { execFile } from "node:child_process";
import {
  CHALLENGE_INTERVENTION_HINT,
  CHALLENGE_RE,
  GRID_CONTAINER_ROLES,
  isInteractiveNode,
  ANY_ERROR_CODES,
  AnyError,
  createChallengeError,
  detectChallengeFromText,
  isChallengeText,
  type A11yNode,
  type AnyErrorCode,
  type AnyErrorOptions,
  type ChallengeErrorContext,
  type ChallengeMatch,
  type ScreenshotFormat,
  type SnapshotBuildResult,
  type WaitRequest,
  type WaitResult
} from "@any-use/core";
export interface ExecCommandResult { stdout: string; stderr: string; exitCode: number }
export interface ExecCommandOptions { timeoutMs?: number; env?: NodeJS.ProcessEnv }
export type ExecCommandFn = (command: string, args: string[], options?: ExecCommandOptions) => Promise<ExecCommandResult>; export const defaultExecCommand: ExecCommandFn = (command, args, options = {}) => new Promise((resolve) => {
  execFile(command, args, { timeout: options.timeoutMs ?? 30_000, maxBuffer: 32 * 1024 * 1024, env: options.env ? { ...process.env, ...options.env } : process.env }, (error, stdout, stderr) => {
    if (error === null) return resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 }); const code = (error as NodeJS.ErrnoException).code;
    resolve({ stdout: String(stdout ?? ""), stderr: String(stderr || error.message), exitCode: typeof code === "number" ? code : 127 });
  });
}); export interface McpToolResult { content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; structuredContent?: unknown; isError?: boolean; [key: string]: unknown }
export type McpToolCaller = (
  name: string,
  args?: Record<string, unknown>,
  options?: { timeoutMs?: number }
) => Promise<McpToolResult>; export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined); export const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
export function findField(obj: unknown, keys: string[]): unknown {
  if (!isRecord(obj)) return undefined; for (const key of keys) if (obj[key] !== undefined) return obj[key];
  for (const nested of ["data", "result"]) if (isRecord(obj[nested])) { const found = findField(obj[nested], keys); if (found !== undefined) return found; }
  return undefined
}
export { CHALLENGE_INTERVENTION_HINT, CHALLENGE_RE, detectChallengeFromText, isChallengeText };
export type { ChallengeErrorContext, ChallengeMatch };
export const challengeError = (
  detail = "Human-verification challenge detected.",
  context: ChallengeErrorContext = {}
): AnyError => createChallengeError(detail, context);
export const assertNoChallenge = (...parts: unknown[]): void => {
  const match = detectChallengeFromText(...parts);
  if (match !== null) {
    throw challengeError(`Human-verification challenge detected (${match.provider}: ${match.signal}).`, {
      provider: match.provider,
      signal: match.signal
    });
  }
};
export const assertNoChallengeWithContext = (
  context: ChallengeErrorContext,
  ...parts: unknown[]
): void => {
  const match = detectChallengeFromText(...parts);
  if (match !== null) {
    throw challengeError(`Human-verification challenge detected (${match.provider}: ${match.signal}).`, {
      ...context,
      provider: context.provider ?? match.provider,
      signal: context.signal ?? match.signal
    });
  }
};
const CODE_ALIASES: Record<string, AnyErrorCode> = {
  stale_element: "stale_ref", stale_ref: "stale_ref", element_not_found: "not_found", no_such_element: "not_found", not_found: "not_found",
  covered: "covered", obscured: "covered", intercepted: "covered", disabled: "disabled", timeout: "wait_timeout", timed_out: "wait_timeout",
  wait_timeout: "wait_timeout", offline: "target_offline", target_closed: "target_offline", disconnected: "target_offline", target_offline: "target_offline",
  permission_denied: "permission_denied", unauthorized: "permission_denied", challenge_detected: "challenge_detected", captcha: "challenge_detected",
  needs_login: "needs_login", invalid_argument: "invalid_argument", invalid_params: "invalid_argument", bad_request: "invalid_argument",
  unsupported: "unsupported_capability", unsupported_capability: "unsupported_capability", not_supported: "unsupported_capability",
  verification_failed: "verification_failed", session_conflict: "session_conflict", outside_viewport: "outside_viewport",
  background_unavailable: "background_unavailable", internal_error: "internal_error",
  not_editable: "invalid_argument", read_only: "disabled", file_not_found: "not_found",
  not_file_input: "invalid_argument", tab_gone: "target_offline", no_such_tab: "not_found",
  invalid_value: "invalid_argument"
};
export function mapUpstreamError(input: unknown): AnyError {
  if (input instanceof AnyError) return input; let message = "Upstream driver error", rawCode = "", side: "no" | "maybe" | "yes" | undefined; if (typeof input === "string") message = input;
  else if (input instanceof Error) { message = input.message || input.name; const code = (input as NodeJS.ErrnoException).code; if (typeof code === "string") rawCode = code; }
  else if (isRecord(input)) {
    const err = isRecord(input.error) ? input.error : input; message = str(err.message) ?? str(err.error) ?? JSON.stringify(err); rawCode = str(err.code) ?? str(err.type) ?? str(err.name) ?? "";
    const delivered = str(err.sideEffectDelivered); if (delivered === "no" || delivered === "maybe" || delivered === "yes") side = delivered;
  }
  const challengeMatch = detectChallengeFromText(rawCode, message);
  if (challengeMatch !== null) {
    return challengeError(message, { provider: challengeMatch.provider, signal: challengeMatch.signal });
  }
  const lc = rawCode.toLowerCase();
  let code: AnyErrorCode | undefined = CODE_ALIASES[lc] ?? ((ANY_ERROR_CODES as readonly string[]).includes(lc) ? (lc as AnyErrorCode) : undefined); if (code === undefined) {
    const t = `${rawCode} ${message}`.toLowerCase();
    code = /timed?\s*out|timeout/.test(t) ? "wait_timeout" : /stale|detached|not attached/.test(t) ? "stale_ref" : /no such element|not found|does not exist|unknown ref/.test(t) ? "not_found" : /intercept|obscur|covered/.test(t) ? "covered" : /disabled/.test(t) ? "disabled" : /permission|denied|unauthori[sz]ed/.test(t) ? "permission_denied" : /unsupported|not supported/.test(t) ? "unsupported_capability" : /offline|closed|disconnected|not reachable/.test(t) ? "target_offline" : /verification failed|verification mismatch/.test(t) ? "verification_failed" : /invalid|missing required|required/.test(t) ? "invalid_argument" : "internal_error";
  }
  const options: AnyErrorOptions = {}; if (side !== undefined) options.sideEffectDelivered = side; return new AnyError(code, message, options);
}
export const mcpText = (r: McpToolResult): string => (r.content ?? []).filter((item) => typeof item.text === "string").map((item) => item.text as string).join("\n"); export function mcpData(r: McpToolResult): unknown {
  if (r.structuredContent !== undefined && r.structuredContent !== null) return r.structuredContent; const text = mcpText(r).trim(); if (text === "") return undefined; try { return JSON.parse(text) as unknown; } catch { return text; }
}
function nodeFromRaw(raw: unknown): A11yNode | undefined {
  if (!isRecord(raw)) return undefined; const node: A11yNode = { role: str(raw.role) ?? str(raw.type) ?? str(raw.className) ?? str(raw.class) ?? "node" };
  const name = str(raw.name) ?? str(raw.label) ?? str(raw.text) ?? str(raw.contentDescription) ?? str(raw.accessibilityLabel) ?? str(raw.title); if (name !== undefined) node.name = name;
  if (typeof raw.value === "string" || typeof raw.value === "number" || typeof raw.value === "boolean") node.value = raw.value; if (raw.disabled === true || raw.enabled === false) node.disabled = true;
  if (raw.focused === true) node.focused = true; if (raw.focusable === true) node.focusable = true; if (raw.selected === true) node.selected = true;
  const lowerRole = node.role.toLowerCase();
  const isTextRole = lowerRole === "statictext" || lowerRole === "text";
  if (!isTextRole) {
    if (raw.editable === true || raw.contenteditable === true || (lowerRole === "generic" && raw.multiline === true)) {
      node.editable = true;
      node.interactive = true;
    }
    if (raw.interactive === true || raw.clickable === true) node.interactive = true;
    if (lowerRole === "generic" && (raw.expandable === true || raw.checked === true || raw.pressed === true || typeof raw.haspopup === "string")) {
      node.interactive = true;
    }
  }
  if (raw.selectable === true && (lowerRole === "row" || lowerRole === "gridcell")) node.focusable = true;
  const key = str(raw.uid) ?? str(raw.ref) ?? str(raw.id); if (key !== undefined) node.key = key;
  const kids = raw.children ?? raw.nodes ?? raw.elements; if (Array.isArray(kids)) { const mapped = kids.map(nodeFromRaw).filter((n): n is A11yNode => n !== undefined); if (mapped.length > 0) node.children = mapped; }
  return node;
}
const TRAILING_ATTR_BOUNDARY_RE =
  /^\s*(?:$|\[|(?:value|url|level|haspopup|autocomplete|orientation|valuetext|description|roledescription|keyshortcuts)=|(?:disableable|disabled|editable|contenteditable|expandable|expanded|focusable|focused|selectable|selected|clickable|checked|pressed|readonly|required|multiline|multiselectable|modal|busy|atomic|live|invalid)\b)/;
function extractLeadingQuotedName(input: string): { name: string; rest: string } | null {
  const leading = input.match(/^\s*"/);
  if (leading === null) return null;
  const start = leading[0].length;
  let candidateEnd = -1;
  for (let i = start; i < input.length; i += 1) {
    if (input[i] === "\\" && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (input[i] === '"') {
      const after = input.slice(i + 1);
      if (TRAILING_ATTR_BOUNDARY_RE.test(after)) {
        return {
          name: input.slice(start, i).replace(/\\"/g, '"'),
          rest: after
        };
      }
      candidateEnd = i;
    }
  }
  if (candidateEnd >= start) {
    return {
      name: input.slice(start, candidateEnd).replace(/\\"/g, '"'),
      rest: input.slice(candidateEnd + 1)
    };
  }
  return null;
}
export function parseSnapshotText(text: string): A11yNode[] {
  const roots: A11yNode[] = [], stack: Array<{ depth: number; node: A11yNode }> = []; for (const line of text.replace(/\t/g, "  ").split(/\r?\n/)) {
    const trimmed = line.trim(); if (trimmed === "" || trimmed.startsWith("...")) continue; const depth = line.length - line.trimStart().length; let body = trimmed.replace(/^[-*]\s+/, ""), key: string | undefined, ref: string | undefined;
    const uid = body.match(/^uid=([^\s]+)\s+/); if (uid !== null) { key = uid[1]; body = body.slice(uid[0].length); }
    const refLead = body.match(/^(?:ref=(\S+)|\[(?:ref=)?(@?[^\]\s]+)\])\s+/); if (refLead !== null) { ref = refLead[1] ?? refLead[2]; body = body.slice(refLead[0].length); }
    const indexLead = body.match(/^\[(\d+)\]\s*/); if (indexLead !== null) { key = key ?? `index:${indexLead[1]}`; body = body.slice(indexLead[0].length); }
    body = body.replace(/\s*\[selected in the DevTools Elements panel\]\s*$/, "");
    let role: string;
    let rest: string;
    let name: string | undefined;
    if (body.startsWith('"')) {
      // chrome-devtools-mcp SnapshotFormatter omits the "StaticText" role token
      // and formats StaticText nodes as `uid=1_42 "paragraph body text..."`.
      role = "StaticText";
      rest = body;
    } else {
      const roleMatch = body.match(/^([A-Za-z][A-Za-z0-9_:-]*)(.*)$/);
      if (roleMatch === null) continue;
      role = roleMatch[1] as string;
      rest = roleMatch[2] ?? "";
    }
    const quoted = extractLeadingQuotedName(rest);
    if (quoted !== null) { name = quoted.name; rest = quoted.rest; }
    else { const colon = rest.match(/^:\s*(.+)$/); if (colon !== null) { const n = (colon[1] as string).replace(/\s*(\[[^\]]*\]|\bvalue=.*|\burl=.*)$/u, "").trim(); if (n !== "") name = n; rest = ""; } }
    const refAttr = rest.match(/\[ref=(@?[^\]]+)\]/); if (refAttr !== null) ref = refAttr[1]; if (key === undefined) key = ref; const node: A11yNode = { role }; if (name !== undefined && name !== "") node.name = name;
    const vm = rest.match(/\bvalue=(?:"((?:[^"\\]|\\.)*)"|(\S+))/); if (vm !== null) node.value = (vm[1] ?? vm[2] ?? "").replace(/\\"/g, '"');
    if (/\[disabled\]|\bdisabled=true\b|\bdisabled\b/.test(rest)) node.disabled = true;
    if (/\[focused\]|\bfocused=true\b|\bfocused\b/.test(rest)) node.focused = true;
    if (/\[focusable\]|\bfocusable=true\b|\bfocusable\b/.test(rest)) node.focusable = true;
    if (/\[selected\]|\bselected=true\b|\bselected\b/.test(rest)) node.selected = true;
    const lowerRole = role.toLowerCase();
    const isTextRole = lowerRole === "statictext" || lowerRole === "text";
    if (/\bselectable\b/.test(rest) && (lowerRole === "row" || lowerRole === "gridcell")) node.focusable = true;
    if (!isTextRole) {
      if (/\[(?:editable|contenteditable)\]|\b(?:editable|contenteditable)(?:=true|="true")?\b/i.test(rest) || (lowerRole === "generic" && /\bmultiline\b/i.test(rest))) {
        node.editable = true;
        node.interactive = true;
      }
      if (/\[(?:interactive|clickable)\]|\bclickable\b/i.test(rest)) node.interactive = true;
      if (lowerRole === "generic" && (/\b(?:expandable|checked|pressed)\b/i.test(rest) || /\bhaspopup=/i.test(rest))) {
        node.interactive = true;
      }
    }
    if (key !== undefined) node.key = key;
    while (stack.length > 0 && (stack[stack.length - 1] as { depth: number }).depth >= depth) stack.pop(); const parent = stack[stack.length - 1]?.node; if (parent !== undefined) (parent.children ??= []).push(node); else roots.push(node);
    stack.push({ depth, node });
  }
  return roots;
}
export function nodesFromAny(v: unknown): A11yNode[] {
  if (typeof v === "string") return parseSnapshotText(v); if (Array.isArray(v)) return v.map(nodeFromRaw).filter((n): n is A11yNode => n !== undefined); if (!isRecord(v)) return [];
  for (const k of ["nodes", "elements", "tree", "snapshot"]) if (v[k] !== undefined) { const nodes = nodesFromAny(v[k]); if (nodes.length > 0) return nodes; }
  if (Array.isArray(v.children)) { const nodes = nodesFromAny(v.children); if (nodes.length > 0) return nodes; }
  const one = nodeFromRaw(v); return one !== undefined ? [one] : [];
}
export function indexInteractiveRefs(nodes: A11yNode[]): Map<string, A11yNode> {
  const refs = new Map<string, A11yNode>(); let counter = 0;
  const walk = (list: A11yNode[], inGridContext: boolean): void => {
    for (const node of list) {
      if (isInteractiveNode(node, inGridContext)) refs.set(`@e${++counter}`, node);
      if (node.children !== undefined) {
        walk(node.children, inGridContext || GRID_CONTAINER_ROLES.has(node.role.toLowerCase()));
      }
    }
  };
  walk(nodes, false); return refs;
}
export interface WaitClock { now: () => number; sleep: (ms: number) => Promise<void> }
export const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); }); export function waitConditions(req: WaitRequest): string[] {
  const conditions: string[] = []; if (req.text !== undefined) conditions.push(`text="${req.text}"`); if (req.gone !== undefined) conditions.push(`gone="${req.gone}"`);
  if (req.enabled !== undefined) conditions.push(`enabled="${req.enabled}"`); if (req.selector !== undefined) conditions.push(`selector="${req.selector}"`);
  if (req.delayMs !== undefined) conditions.push(`delayMs=${req.delayMs}`); return conditions;
}
export async function waitForSnapshot(getSnapshot: () => Promise<SnapshotBuildResult>, req: WaitRequest, clock: WaitClock): Promise<WaitResult> {
  const conditions = waitConditions(req); if (conditions.length === 0) throw new AnyError("invalid_argument", "wait requires at least one of: text, gone, enabled");
  const timeoutMs = req.timeoutMs ?? 5000, pollIntervalMs = req.pollIntervalMs ?? 100, start = clock.now(); for (;;) {
    const snapshot = await getSnapshot(), text = snapshot.text.toLowerCase(); let ok = true; const matched: NonNullable<WaitResult["matched"]> = {};
    if (req.text !== undefined) { if (text.includes(req.text.toLowerCase())) matched.text = req.text; else ok = false; }
    if (req.gone !== undefined) { if (!text.includes(req.gone.toLowerCase())) matched.gone = req.gone; else ok = false; }
    if (req.enabled !== undefined) {
      if (req.enabled.startsWith("@")) { const entry = snapshot.state.entries.find((item) => item.ref === req.enabled); if (entry !== undefined && entry.disabled !== true) matched.enabledRef = req.enabled; else ok = false; }
      else { const needle = req.enabled.toLowerCase(); const entry = snapshot.state.entries.find((item) => item.ref !== undefined && item.disabled !== true && (item.name ?? "").toLowerCase().includes(needle)); if (entry !== undefined) matched.enabledKey = req.enabled; else ok = false; }
    }
    if (ok) return { satisfied: true, elapsedMs: clock.now() - start, conditions, ...(Object.keys(matched).length > 0 ? { matched } : {}) }; const elapsed = clock.now() - start;
    if (elapsed >= timeoutMs) throw new AnyError("wait_timeout", `Wait timed out after ${timeoutMs}ms: ${conditions.join(", ")}`, { hint: "Take a fresh snapshot to inspect the current tree." });
    await clock.sleep(Math.max(1, Math.min(pollIntervalMs, timeoutMs - elapsed)));
  }
}
export const normalizeFormat = (format: unknown): ScreenshotFormat => { const s = typeof format === "string" ? format.toLowerCase() : ""; return s === "jpeg" || s === "jpg" ? "jpeg" : s === "webp" ? "webp" : "png"; };
export const mimeForFormat = (format: ScreenshotFormat): string => (format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png");
export const stripDataUrl = (data: string): string => { const comma = data.startsWith("data:") ? data.indexOf(",") : -1; return comma >= 0 ? data.slice(comma + 1) : data; };
export function imageDimensions(base64: string): { width: number; height: number } {
  const buf = Buffer.from(base64, "base64"); if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }; if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    for (let o = 2; o + 9 < buf.length;) {
      if (buf[o] !== 0xff) { o += 1; continue; }
      const m = buf[o + 1] as number; if (m >= 0xc0 && m <= 0xc3) return { height: buf.readUInt16BE(o + 5), width: buf.readUInt16BE(o + 7) }; const len = buf.readUInt16BE(o + 2); if (len <= 0) break; o += 2 + len;
    }
  }
  return { width: 0, height: 0 };
}
