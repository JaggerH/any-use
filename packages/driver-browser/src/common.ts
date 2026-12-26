import { execFile } from "node:child_process";
import {
  CHALLENGE_ERROR_RE,
  CHALLENGE_INTERVENTION_HINT,
  CHALLENGE_RE,
  CHALLENGE_STANDALONE_TEXT_RE,
  CHALLENGE_TITLE_EXACT_RE,
  CHALLENGE_TITLE_INTERSTITIAL_RE,
  GRID_CONTAINER_ROLES,
  isInteractiveNode,
  ANY_ERROR_CODES,
  AnyError,
  createChallengeError,
  detectChallengeFromError,
  detectChallengeFromPage,
  detectChallengeFromText,
  detectChallengeFromTitle,
  isChallengeText,
  isLikelyBusinessFormText,
  type A11yNode,
  type AnyErrorCode,
  type AnyErrorOptions,
  type ChallengeErrorContext,
  type ChallengeMatch,
  type PageChallengeInput,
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
export {
  CHALLENGE_ERROR_RE,
  CHALLENGE_INTERVENTION_HINT,
  CHALLENGE_RE,
  CHALLENGE_STANDALONE_TEXT_RE,
  CHALLENGE_TITLE_EXACT_RE,
  CHALLENGE_TITLE_INTERSTITIAL_RE,
  detectChallengeFromError,
  detectChallengeFromPage,
  detectChallengeFromText,
  detectChallengeFromTitle,
  isChallengeText,
  isLikelyBusinessFormText
};
export type { ChallengeErrorContext, ChallengeMatch, PageChallengeInput };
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
export const assertNoPageChallenge = (
  context: ChallengeErrorContext,
  input: PageChallengeInput
): void => {
  const match = detectChallengeFromPage(input);
  if (match !== null) {
    throw challengeError(`Human-verification challenge detected (${match.provider}: ${match.signal}).`, {
      ...context,
      provider: context.provider ?? match.provider,
      signal: context.signal ?? match.signal
    });
  }
};
export const assertNoChallengeWithContext = (
  context: ChallengeErrorContext,
  ...parts: unknown[]
): void => {
  const match = detectChallengeFromTitle(context.title) ?? detectChallengeFromText(...parts);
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
  const challengeMatch = detectChallengeFromError(rawCode, message);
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
const MAX_SNAPSHOT_VALUE_LENGTH = 512;
const MAX_SNAPSHOT_NAME_LENGTH = 4096;

function clipSnapshotAttr(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

export const CDT_TRAILING_SECTION_HEADING_RE =
  /^##\s+(?:Console errors during this call|Console messages|Network requests|Heap Snapshot Data|Extensions|Third-party developer tools|WebMCP tools|Virtual authenticator|Request\s+\S+)\s*$/;

const UID_SNAPSHOT_LINE_RE = /^\s*(?:[-*]\s+)?uid=([^\s]+)(?:\s+([\s\S]*))?$/;

const KNOWN_KV_ATTRS: ReadonlySet<string> = new Set([
  "value",
  "url",
  "level",
  "haspopup",
  "autocomplete",
  "orientation",
  "valuetext",
  "description",
  "roledescription",
  "keyshortcuts",
  "checked",
  "pressed",
  "invalid",
  "live",
  "disabled",
  "focused",
  "focusable",
  "selected",
  "editable",
  "contenteditable",
  "ref"
]);

const KNOWN_BOOL_FLAGS: ReadonlySet<string> = new Set([
  "disableable",
  "disabled",
  "editable",
  "contenteditable",
  "expandable",
  "expanded",
  "focusable",
  "focused",
  "selectable",
  "selected",
  "clickable",
  "checked",
  "pressed",
  "readonly",
  "required",
  "multiline",
  "multiselectable",
  "modal",
  "busy",
  "atomic",
  "live",
  "invalid",
  "interactive"
]);

function isBackslashEscaped(input: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && input[i] === "\\"; i -= 1) {
    slashes += 1;
  }
  return slashes % 2 === 1;
}

function unescapeQuoted(raw: string): string {
  return raw.replace(/\\"/g, '"');
}

function isTrailingFlagsOnly(tail: string): boolean {
  let pos = 0;
  while (pos < tail.length) {
    while (pos < tail.length && /\s/.test(tail[pos] as string)) pos += 1;
    if (pos >= tail.length) return true;
    if (tail[pos] === "[") {
      const close = tail.indexOf("]", pos + 1);
      if (close < 0) return false;
      pos = close + 1;
      continue;
    }
    const wordMatch = /^([A-Za-z][A-Za-z0-9_-]*)(?=$|\s)/.exec(tail.slice(pos));
    if (wordMatch === null) return false;
    if (!KNOWN_BOOL_FLAGS.has((wordMatch[1] as string).toLowerCase())) return false;
    pos += (wordMatch[1] as string).length;
  }
  return true;
}

/**
 * Validate whether `tail` can be parsed completely as a sequence of valid AX
 * attributes (`[tag]`, known boolean flags, or `knownKey="..."`/`knownKey=val`).
 * Used to disambiguate closing quotes from unescaped inner quotes emitted by
 * chrome-devtools-mcp's SnapshotFormatter.
 */
function isValidAttrTail(tail: string, disallowKey?: string, depth = 0): boolean {
  if (depth > 12) return false;
  let pos = 0;
  while (pos < tail.length) {
    while (pos < tail.length && /\s/.test(tail[pos] as string)) pos += 1;
    if (pos >= tail.length) return true;
    if (tail[pos] === "[") {
      const close = tail.indexOf("]", pos + 1);
      if (close < 0) return false;
      pos = close + 1;
      continue;
    }
    const wordMatch = /^([A-Za-z][A-Za-z0-9_-]*)/.exec(tail.slice(pos));
    if (wordMatch === null) return false;
    const word = wordMatch[1] as string;
    const lower = word.toLowerCase();
    const afterWord = pos + word.length;
    if (tail[afterWord] === "=") {
      if (!KNOWN_KV_ATTRS.has(lower) || lower === disallowKey) return false;
      const valStart = afterWord + 1;
      if (tail[valStart] === '"') {
        // Find a closing quote for this trailing key="..." attribute.
        let foundClose = -1;
        for (let q = valStart + 1; q < tail.length; q += 1) {
          if (tail[q] !== '"') continue;
          const nextCh = tail[q + 1];
          if (nextCh !== undefined && !/\s/.test(nextCh)) continue;
          if (isValidAttrTail(tail.slice(q + 1), lower, depth + 1)) {
            foundClose = q;
            break;
          }
        }
        return foundClose >= 0;
      }
      // Bare unquoted value.
      const bareMatch = /^\S+/.exec(tail.slice(valStart));
      if (bareMatch === null) return false;
      pos = valStart + (bareMatch[0] as string).length;
      continue;
    }
    if (afterWord < tail.length && !/\s/.test(tail[afterWord] as string)) return false;
    if (!KNOWN_BOOL_FLAGS.has(lower)) return false;
    pos = afterWord;
  }
  return true;
}

/**
 * Fast O(1)-prefix check before calling full `isValidAttrTail`: confirms the
 * remainder starts with whitespace/EOF followed by a valid attribute token.
 */
function canStartAttrTail(after: string, disallowKey?: string): boolean {
  if (after === "") return true;
  if (!/^\s/.test(after)) return false;
  const trimmed = after.trimStart();
  if (trimmed === "") return true;
  if (trimmed.startsWith("[")) return true;
  const wordMatch = /^([A-Za-z][A-Za-z0-9_-]*)/.exec(trimmed);
  if (wordMatch === null) return false;
  const lower = (wordMatch[1] as string).toLowerCase();
  const nextCh = trimmed[wordMatch[1]!.length];
  if (nextCh === "=") {
    return KNOWN_KV_ATTRS.has(lower) && lower !== disallowKey;
  }
  if (nextCh !== undefined && !/\s/.test(nextCh)) return false;
  return KNOWN_BOOL_FLAGS.has(lower);
}

function extractStaticTextQuotedName(input: string): { name: string; rest: string } | null {
  const leading = input.match(/^\s*"/);
  if (leading === null) return null;
  const start = leading[0].length;
  for (let i = input.length - 1; i >= start; i -= 1) {
    if (input[i] !== '"') continue;
    const after = input.slice(i + 1);
    if (after === "" || (/^\s/.test(after) && isTrailingFlagsOnly(after))) {
      return {
        name: unescapeQuoted(input.slice(start, i)),
        rest: after
      };
    }
  }
  return {
    name: unescapeQuoted(input.slice(start)),
    rest: ""
  };
}

function extractLeadingQuotedName(input: string): { name: string; rest: string } | null {
  const leading = input.match(/^\s*"/);
  if (leading === null) return null;
  const start = leading[0].length;
  let fallbackEnd = -1;
  let unescapedFallback = -1;
  for (let i = start; i < input.length; i += 1) {
    if (input[i] !== '"') continue;
    const escaped = isBackslashEscaped(input, i);
    const after = input.slice(i + 1);
    if (canStartAttrTail(after)) {
      if (isValidAttrTail(after)) {
        return {
          name: unescapeQuoted(input.slice(start, i)),
          rest: after
        };
      }
    }
    fallbackEnd = i;
    if (!escaped) unescapedFallback = i;
  }
  const chosen = unescapedFallback >= start ? unescapedFallback : fallbackEnd;
  if (chosen >= start) {
    return {
      name: unescapeQuoted(input.slice(start, chosen)),
      rest: input.slice(chosen + 1)
    };
  }
  return {
    name: unescapeQuoted(input.slice(start)),
    rest: ""
  };
}

function parseNodeAttributes(rest: string): {
  attrs: Map<string, string>;
  flagsText: string;
  ref?: string;
} {
  const attrs = new Map<string, string>();
  const flagTokens: string[] = [];
  let ref: string | undefined;
  let pos = 0;

  while (pos < rest.length) {
    while (pos < rest.length && /\s/.test(rest[pos] as string)) pos += 1;
    if (pos >= rest.length) break;

    if (rest[pos] === "[") {
      const close = rest.indexOf("]", pos + 1);
      if (close < 0) break;
      const bracket = rest.slice(pos, close + 1);
      flagTokens.push(bracket);
      const refMatch = /^\[ref=(@?[^\]]+)\]$/.exec(bracket);
      if (refMatch !== null) ref = refMatch[1];
      pos = close + 1;
      continue;
    }

    const wordMatch = /^([A-Za-z][A-Za-z0-9_-]*)/.exec(rest.slice(pos));
    if (wordMatch === null) {
      const skipMatch = /^\S+/.exec(rest.slice(pos));
      pos += skipMatch !== null ? (skipMatch[0] as string).length : 1;
      continue;
    }

    const word = wordMatch[1] as string;
    const lower = word.toLowerCase();
    const afterWord = pos + word.length;

    if (rest[afterWord] === "=") {
      const valStart = afterWord + 1;
      if (rest[valStart] === '"') {
        const contentStart = valStart + 1;
        let closeIdx = -1;
        for (let q = contentStart; q < rest.length; q += 1) {
          if (rest[q] !== '"') continue;
          const after = rest.slice(q + 1);
          if (!canStartAttrTail(after, lower)) continue;
          if (isValidAttrTail(after, lower)) {
            closeIdx = q;
            break;
          }
        }
        if (closeIdx >= contentStart) {
          const rawVal = unescapeQuoted(rest.slice(contentStart, closeIdx));
          attrs.set(lower, rawVal);
          if (lower === "ref" && rawVal !== "") ref = rawVal;
          pos = closeIdx + 1;
        } else {
          // Unclosed quoted attribute: consume remainder as value rather than leaking into flags.
          const rawVal = unescapeQuoted(rest.slice(contentStart));
          attrs.set(lower, rawVal);
          pos = rest.length;
        }
      } else {
        const bareMatch = /^\S+/.exec(rest.slice(valStart));
        const bareVal = bareMatch !== null ? (bareMatch[0] as string) : "";
        attrs.set(lower, bareVal);
        flagTokens.push(`${lower}=${bareVal}`);
        if (lower === "ref" && bareVal !== "") ref = bareVal;
        pos = valStart + bareVal.length;
      }
      continue;
    }

    flagTokens.push(word);
    pos = afterWord;
  }

  return {
    attrs,
    flagsText: flagTokens.join(" "),
    ...(ref !== undefined ? { ref } : {})
  };
}

function hasUnclosedQuoteOnUidLine(line: string): boolean {
  const uidMatch = UID_SNAPSHOT_LINE_RE.exec(line);
  if (uidMatch === null) return false;
  const body = (uidMatch[2] ?? "").replace(/\s*\[selected in the DevTools Elements panel\]\s*$/, "").trimStart();
  if (!body.includes('"')) return false;
  if (body.startsWith('"')) {
    for (let i = body.length - 1; i >= 1; i -= 1) {
      if (body[i] !== '"') continue;
      const after = body.slice(i + 1);
      if (after === "" || (/^\s/.test(after) && isTrailingFlagsOnly(after))) {
        return false;
      }
    }
    return true;
  }
  const roleMatch = /^([A-Za-z][A-Za-z0-9_:-]*)([\s\S]*)$/.exec(body);
  if (roleMatch === null) return false;
  let rest = roleMatch[2] ?? "";
  if (/^\s*"/.test(rest)) {
    const start = (rest.match(/^\s*"/) as RegExpMatchArray)[0].length;
    let closedName = false;
    for (let i = start; i < rest.length; i += 1) {
      if (rest[i] !== '"') continue;
      const after = rest.slice(i + 1);
      if (canStartAttrTail(after) && isValidAttrTail(after)) {
        rest = after;
        closedName = true;
        break;
      }
    }
    if (!closedName) return true;
  }
  if (!rest.includes('"')) return false;
  return !isValidAttrTail(rest);
}

function assembleSnapshotRecords(text: string): Array<{ depth: number; line: string }> {
  const rawLines = text.split(/\r?\n/);
  let lastUidLineIndex = -1;
  for (let i = 0; i < rawLines.length; i += 1) {
    if (UID_SNAPSHOT_LINE_RE.test(rawLines[i] as string)) {
      lastUidLineIndex = i;
    }
  }

  if (lastUidLineIndex < 0) {
    // Non-uid snapshot format (e.g. agent-browser YAML-like lines).
    const records: Array<{ depth: number; line: string }> = [];
    for (const rawLine of rawLines) {
      const expanded = rawLine.replace(/\t/g, "  ");
      const trimmed = expanded.trim();
      if (trimmed === "" || trimmed.startsWith("...")) continue;
      const depth = expanded.length - expanded.trimStart().length;
      records.push({ depth, line: trimmed });
    }
    return records;
  }

  // chrome-devtools-mcp uid= snapshot: reassemble multiline quoted names/values
  // without ever dropping or truncating subsequent uid= nodes.
  const records: Array<{ depth: number; line: string }> = [];
  let i = 0;
  while (i < rawLines.length) {
    const rawLine = rawLines[i] as string;
    if (i > lastUidLineIndex && CDT_TRAILING_SECTION_HEADING_RE.test(rawLine.trim())) {
      break;
    }
    if (!UID_SNAPSHOT_LINE_RE.test(rawLine)) {
      i += 1;
      continue;
    }
    const leading = rawLine.match(/^[\t ]*/)?.[0] ?? "";
    const depth = leading.replace(/\t/g, "  ").length;

    let nextUid = i + 1;
    while (nextUid < rawLines.length) {
      const candidate = rawLines[nextUid] as string;
      if (nextUid > lastUidLineIndex && CDT_TRAILING_SECTION_HEADING_RE.test(candidate.trim())) {
        break;
      }
      if (UID_SNAPSHOT_LINE_RE.test(candidate)) {
        break;
      }
      nextUid += 1;
    }

    const extraLines = rawLines.slice(i + 1, nextUid);
    let assembled = rawLine.trimStart();
    if (extraLines.length > 0 && assembled.includes('"')) {
      const unclosedOnFirstLine = hasUnclosedQuoteOnUidLine(rawLine);
      let lastQuoteLine = -1;
      for (let j = extraLines.length - 1; j >= 0; j -= 1) {
        if ((extraLines[j] as string).includes('"')) {
          lastQuoteLine = j;
          break;
        }
      }
      if (unclosedOnFirstLine) {
        assembled = lastQuoteLine >= 0
          ? [assembled, ...extraLines.slice(0, lastQuoteLine + 1)].join("\n")
          : [assembled, ...extraLines].join("\n");
      } else if (
        lastQuoteLine >= 0 &&
        assembled.trimEnd().endsWith('"') &&
        !/^\s*"[^"]*"\s*$/.test(extraLines[0] as string)
      ) {
        assembled = [assembled, ...extraLines.slice(0, lastQuoteLine + 1)].join("\n");
      }
    }

    records.push({ depth, line: assembled });
    i = nextUid;
  }

  return records;
}

export function parseSnapshotText(text: string): A11yNode[] {
  const roots: A11yNode[] = [];
  const stack: Array<{ depth: number; node: A11yNode }> = [];
  const records = assembleSnapshotRecords(text);

  for (const record of records) {
    const depth = record.depth;
    let body = record.line.replace(/^[-*]\s+/, "");
    let key: string | undefined;
    let ref: string | undefined;

    const uid = body.match(/^uid=([^\s]+)(?:\s+([\s\S]*))?$/);
    if (uid !== null) {
      key = uid[1];
      body = (uid[2] ?? "").trimStart();
    }
    const refLead = body.match(/^(?:ref=(\S+)|\[(?:ref=)?(@?[^\]\s]+)\])\s+([\s\S]*)$/);
    if (refLead !== null) {
      ref = refLead[1] ?? refLead[2];
      body = refLead[3] ?? "";
    }
    const indexLead = body.match(/^\[(\d+)\]\s*([\s\S]*)$/);
    if (indexLead !== null) {
      key = key ?? `index:${indexLead[1]}`;
      body = indexLead[2] ?? "";
    }
    body = body.replace(/\s*\[selected in the DevTools Elements panel\]\s*$/, "");

    let role: string;
    let rest: string;
    let name: string | undefined;
    if (body === "" && key !== undefined) {
      role = "generic";
      rest = "";
    } else if (body.startsWith('"')) {
      // chrome-devtools-mcp SnapshotFormatter omits the "StaticText" role token
      // and formats StaticText nodes as `uid=1_42 "paragraph body text..."`.
      role = "StaticText";
      rest = body;
    } else {
      const roleMatch = body.match(/^([A-Za-z][A-Za-z0-9_:-]*)([\s\S]*)$/);
      if (roleMatch === null) continue;
      role = roleMatch[1] as string;
      rest = roleMatch[2] ?? "";
    }

    const quoted = role === "StaticText"
      ? extractStaticTextQuotedName(rest)
      : extractLeadingQuotedName(rest);
    if (quoted !== null) {
      name = quoted.name;
      rest = quoted.rest;
    } else {
      const colon = rest.match(/^:\s*([\s\S]+)$/);
      if (colon !== null) {
        const n = (colon[1] as string).replace(/\s*(\[[^\]]*\]|\bvalue=[\s\S]*|\burl=[\s\S]*)$/u, "").trim();
        if (n !== "") name = n;
        rest = "";
      }
    }

    const parsedAttrs = parseNodeAttributes(rest);
    if (parsedAttrs.ref !== undefined) ref = parsedAttrs.ref;
    if (key === undefined) key = ref;

    const node: A11yNode = { role };
    if (name !== undefined && name !== "") {
      node.name = clipSnapshotAttr(name, MAX_SNAPSHOT_NAME_LENGTH);
    }
    const rawValue = parsedAttrs.attrs.get("value");
    if (rawValue !== undefined) {
      node.value = clipSnapshotAttr(rawValue, MAX_SNAPSHOT_VALUE_LENGTH);
    }

    const flags = parsedAttrs.flagsText;
    if (/\[disabled\]|\bdisabled=true\b|\bdisabled\b/.test(flags) || parsedAttrs.attrs.get("disabled") === "true") {
      node.disabled = true;
    }
    if (/\[focused\]|\bfocused=true\b|\bfocused\b/.test(flags) || parsedAttrs.attrs.get("focused") === "true") {
      node.focused = true;
    }
    if (/\[focusable\]|\bfocusable=true\b|\bfocusable\b/.test(flags) || parsedAttrs.attrs.get("focusable") === "true") {
      node.focusable = true;
    }
    if (/\[selected\]|\bselected=true\b|\bselected\b/.test(flags) || parsedAttrs.attrs.get("selected") === "true") {
      node.selected = true;
    }

    const lowerRole = role.toLowerCase();
    const isTextRole = lowerRole === "statictext" || lowerRole === "text";
    if (/\bselectable\b/.test(flags) && (lowerRole === "row" || lowerRole === "gridcell")) {
      node.focusable = true;
    }
    if (!isTextRole) {
      if (
        /\[(?:editable|contenteditable)\]|\b(?:editable|contenteditable)(?:=true)?\b/i.test(flags) ||
        parsedAttrs.attrs.get("editable") === "true" ||
        parsedAttrs.attrs.get("contenteditable") === "true" ||
        (lowerRole === "generic" && /\bmultiline\b/i.test(flags))
      ) {
        node.editable = true;
        node.interactive = true;
      }
      if (/\[(?:interactive|clickable)\]|\bclickable\b/i.test(flags)) {
        node.interactive = true;
      }
      if (
        lowerRole === "generic" &&
        (/\b(?:expandable|checked|pressed)\b/i.test(flags) || parsedAttrs.attrs.has("haspopup"))
      ) {
        node.interactive = true;
      }
    }
    if (key !== undefined) node.key = key;

    while (stack.length > 0 && (stack[stack.length - 1] as { depth: number }).depth >= depth) {
      stack.pop();
    }
    const parent = stack[stack.length - 1]?.node;
    if (parent !== undefined) (parent.children ??= []).push(node);
    else roots.push(node);
    stack.push({ depth, node });
  }
  return roots;
}
/**
 * Strictly extract page title and URL ONLY from the depth-0 root `RootWebArea`
 * / `WebArea` node on the first non-heading line of an AXTree snapshot.
 * Never scans nested subtrees, `textbox`, `StaticText`, or multiline `value` lines.
 */
export function extractRootWebAreaMeta(text: string): { title?: string; url?: string } | undefined {
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    // Must strictly be at indent depth 0 (never an indented child/iframe node).
    if (/^[ \t]/.test(rawLine)) return undefined;
    if (/^(?:[-*]\s+)?(?:uid=[^\s]+\s+)?(?:RootWebArea|WebArea)(?:\s|$)/.test(rawLine)) {
      const nodes = parseSnapshotText(rawLine);
      const root = nodes[0];
      const title = typeof root?.name === "string" && root.name.trim() !== "" ? root.name.trim() : undefined;
      const urlMatch = /\burl="([^"]+)"/.exec(rawLine) ?? /\burl=(\S+)/.exec(rawLine);
      const url = urlMatch?.[1];
      if (title !== undefined || url !== undefined) {
        return {
          ...(title !== undefined ? { title } : {}),
          ...(url !== undefined ? { url } : {})
        };
      }
      return undefined;
    }
    return undefined;
  }
  return undefined;
}

/** Extract genuine page title strictly from the depth-0 `RootWebArea` root line. */
export function extractPageTitleFromSnapshot(text: string): string | undefined {
  return extractRootWebAreaMeta(text)?.title;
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
