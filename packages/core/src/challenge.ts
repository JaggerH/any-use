import { hostname as osHostname } from "node:os";
import { AnyError, type AnyErrorPayload } from "./errors.js";

/** Mandatory escalation directive attached to every `challenge_detected` error. */
export const CHALLENGE_INTERVENTION_HINT =
  "HUMAN INTERVENTION REQUIRED IMMEDIATELY. Do not retry, loop, or bypass. Notify the user right now with the page URL, title, and challenge provider (in Orca bots, immediately mark the task Needs you with the URL and wait for human completion).";

export const CHALLENGE_WEBHOOK_ENV = "ANY_USE_CHALLENGE_WEBHOOK";
export const LEGACY_CHALLENGE_WEBHOOK_ENV = "OMNI_USE_CHALLENGE_WEBHOOK";
export const DEFAULT_CHALLENGE_WEBHOOK_TIMEOUT_MS = 3_000;
export const DEFAULT_CHALLENGE_WEBHOOK_DEDUPE_MS = 30_000;

/**
 * Bilingual (English + Chinese) human-verification / CAPTCHA / WAF challenge
 * directive and full-page interstitial pattern for page body / AXTree text.
 *
 * False-positive red lines:
 * - NEVER matches generic UI/form/2FA phrases: "attention required" (without Cloudflare),
 *   "just a moment", "one moment", "please wait", "please verify", "security check",
 *   "verification required", "请完成验证", "安全验证", "验证身份".
 * - NEVER matches standalone "验证码" (ordinary SMS/graphic login forms).
 * - NEVER matches isolated nouns ("captcha", "recaptcha", "hcaptcha", "turnstile",
 *   "security check", "安全验证") embedded in ordinary prose, documentation, or
 *   bug-bounty policy text (e.g. "Do not report missing CAPTCHA", "reCAPTCHA v3 docs",
 *   "Cloudflare Turnstile setup", "安全验证机制").
 */
export const CHALLENGE_RE =
  /(\bchallenge_detected\b|\battention required!?\s*\|\s*cloudflare\b|\bddos protection by cloudflare\b|\bchecking your browser before accessing\b|\benable javascript and cookies to continue\b|\bverify (?:that )?you(?:'re|’re| are) (?:a )?human\b[^\r\n]{0,120}\bcloudflare\b|\bcloudflare turnstile (?:verification|challenge)\b|\bverify (?:that )?you(?:'re|’re| are) (?:a )?human\b|\bprove (?:that )?you(?:'re|’re| are) (?:a )?human\b|\bconfirm (?:that )?you(?:'re|’re| are) not a (?:bot|robot)\b|\bare you a robot(?:\?|\b)|\b(?:please )?(?:complete|solve|pass|enter|type|finish) (?:the |this |a )?(?:(?:security |human )?(?:re|h)?captcha(?: (?:challenge|verification))?)\b|\bsolve (?:the |this )?puzzle to (?:continue|proceed|verify)\b|\bpress (?:and|&) hold to confirm you(?:'re|’re| are) (?:a )?human\b|\b(?:human|bot) verification required\b|拖动滑块|滑动滑块|向右滑动完成|完成拼图|滑动拼图|行为验证|点击图中|按顺序点击|依次点击|正在验证您的浏览器|请完成人机验证|验证您是真人|请完成安全验证并继续)/i;

/**
 * Standalone short-text / heading challenge labels (must match the entire
 * trimmed text segment or AXTree node label and be unambiguously anti-bot).
 */
export const CHALLENGE_STANDALONE_TEXT_RE =
  /^(?:cloudflare turnstile (?:verification|challenge)|人机验证(?:中)?)[!！.?？。:：…]*$/i;

/**
 * Transient Cloudflare interstitial document title (`Just a moment...`).
 * Only matches genuine `document.title` when the page is NOT a multi-field
 * business form (or when Cloudflare signals are present).
 */
export const CHALLENGE_TITLE_INTERSTITIAL_RE =
  /^just a moment(?:\.{0,3}|…)$/i;

/**
 * Exact/full document-title challenge signature (e.g. `document.title === "CAPTCHA"`,
 * `"Attention Required! | Cloudflare"`, `"Human Verification"`, `"Bot Verification"`).
 */
export const CHALLENGE_TITLE_EXACT_RE =
  /^(?:attention required!?\s*\|\s*cloudflare|(?:re|h)?captcha(?:\s+(?:verification|challenge|check))?|(?:cloudflare\s+)?turnstile(?:\s+(?:verification|challenge))?|(?:human|bot)\s+verification(?:\s+required)?|人机验证(?:中)?|行为验证|请完成人机验证|正在验证您的浏览器)[!！.?？。:：…]*$/i;

/**
 * Delimiter-separated page-title segment signature (e.g. `"Human Verification - Example"`).
 * Deliberately excludes bare nouns like `"CAPTCHA"` or `"Turnstile"` and generic UI
 * titles like `"Attention Required"`, `"Security Check"`, or `"安全验证"`.
 */
const CHALLENGE_TITLE_SEGMENT_RE =
  /^(?:(?:human|bot)\s+verification(?:\s+required)?|(?:re|h)?captcha\s+(?:verification|challenge)|(?:cloudflare\s+)?turnstile\s+(?:verification|challenge)|人机验证(?:中)?|行为验证|请完成人机验证|正在验证您的浏览器)[!！.?？。:：…]*$/i;

const CLOUDFLARE_WORD_RE = /\bcloudflare\b/i;
const CLOUDFLARE_SECURE_CONN_RE = /\bchecking if the site connection is secure\b/i;
const CLOUDFLARE_RAY_ID_DIRECT_RE = /\bcloudflare\s+ray\s+id\b/i;
const CLOUDFLARE_RAY_ID_RE = /\bray\s+id\b/i;
const CLOUDFLARE_BLOCK_CONTEXT_RE =
  /\b(?:attention required|sorry, you have been blocked|unable to access|cf-error|cf-turnstile|challenges\.cloudflare\.com|just a moment|checking your browser|security service|verify (?:that )?you(?:'re|’re| are) (?:a )?human|enable javascript)\b/i;
const CLOUDFLARE_TECH_MARKER_RE = /\b(?:cf-error|cf-turnstile|challenges\.cloudflare\.com)\b/i;
const CLOUDFLARE_CHALLENGE_CONTEXT_RE =
  /\b(?:attention required|just a moment|verify|challenge|blocked|checking)\b/i;

const AX_FORM_FIELD_ROLE_RE =
  /(?:^|\n)\s*(?:[-*]\s+)?(?:uid=[^\s]+\s+)?(?:textbox|searchbox|combobox|listbox|checkbox|radio|spinbutton|slider|switch)\b/gi;

/**
 * Upstream driver error code / error message challenge signature used strictly
 * by driver error mappers (never for page-body / AXTree text scanning).
 */
export const CHALLENGE_ERROR_RE =
  /\b(?:challenge_detected|(?:re|h)?captcha|turnstile)\b/i;

const AXTREE_NODE_QUOTED_LABEL_RE =
  /^\s*(?:(?:[-*]\s+)?uid=[^\s]+\s+(?:[A-Za-z][A-Za-z0-9_:-]*\s+)?|[-*]\s+[A-Za-z][A-Za-z0-9_:-]*\s+)"((?:\\.|[^"\r\n])*)"(?:\s+(?:[A-Za-z][A-Za-z0-9_-]*=|\[|(?:focused|focusable|disabled|disableable|selected|selectable|required|readonly|editable|contenteditable|multiline|expanded|expandable|clickable|checked|pressed|modal|busy|live|invalid|interactive)(?:\s|$))|$)/;

export interface ChallengeMatch {
  provider: string;
  signal: string;
  matchedText?: string;
}

export interface TitleChallengeOptions {
  /** True when the page is known to be a multi-field business form / full app view. */
  isLargeForm?: boolean;
}

export interface PageChallengeInput {
  title?: unknown;
  url?: unknown;
  text?: unknown;
  extraParts?: readonly unknown[];
  /** Optional caller hint when the page is known to contain a multi-field business form. */
  isLargeForm?: boolean;
}

export interface ChallengeDetails extends Record<string, unknown> {
  provider: string;
  signal: string;
  url: string;
  title: string;
  target: string;
  detectedAt: string;
}

export interface ChallengeErrorContext {
  provider?: string;
  signal?: string;
  url?: string;
  title?: string;
  target?: string;
  detectedAt?: string;
}

function inferProviderFromMatchedText(matched: string): string {
  const lower = matched.toLowerCase();
  if (
    lower.includes("cloudflare") ||
    lower.includes("turnstile") ||
    lower.includes("just a moment") ||
    lower.includes("checking your browser") ||
    lower.includes("attention required") ||
    lower.includes("ddos protection") ||
    lower.includes("enable javascript and cookies") ||
    lower.includes("正在验证您的浏览器") ||
    lower.includes("ray id") ||
    lower.includes("cf-error") ||
    lower.includes("cf-turnstile")
  ) {
    return "cloudflare_turnstile";
  }
  if (lower.includes("recaptcha")) return "recaptcha";
  if (lower.includes("hcaptcha")) return "hcaptcha";
  if (
    lower.includes("拖动滑块") ||
    lower.includes("滑动滑块") ||
    lower.includes("向右滑动") ||
    lower.includes("完成拼图") ||
    lower.includes("滑动拼图") ||
    lower.includes("点击图中") ||
    lower.includes("按顺序点击") ||
    lower.includes("依次点击")
  ) {
    return "yidun_or_slider";
  }
  return "text_challenge";
}

function toChallengeMatch(matched: string, signalPrefix: "text" | "title" = "text"): ChallengeMatch {
  return {
    provider: inferProviderFromMatchedText(matched),
    signal: `${signalPrefix}:${matched}`,
    matchedText: matched
  };
}

function detectCloudflareTextCombo(part: string): ChallengeMatch | null {
  if (!CLOUDFLARE_WORD_RE.test(part)) return null;
  if (CLOUDFLARE_SECURE_CONN_RE.test(part)) {
    return {
      provider: "cloudflare_turnstile",
      signal: "text:cloudflare+checking if the site connection is secure",
      matchedText: "Cloudflare checking if the site connection is secure"
    };
  }
  if (
    CLOUDFLARE_RAY_ID_DIRECT_RE.test(part) ||
    (CLOUDFLARE_RAY_ID_RE.test(part) && CLOUDFLARE_BLOCK_CONTEXT_RE.test(part))
  ) {
    return {
      provider: "cloudflare_turnstile",
      signal: "text:cloudflare+ray id",
      matchedText: "Cloudflare Ray ID"
    };
  }
  if (CLOUDFLARE_TECH_MARKER_RE.test(part) && CLOUDFLARE_CHALLENGE_CONTEXT_RE.test(part)) {
    return {
      provider: "cloudflare_turnstile",
      signal: "text:cloudflare+cf-challenge",
      matchedText: "Cloudflare challenge"
    };
  }
  return null;
}

function matchStandaloneChallengeLine(part: string): ChallengeMatch | null {
  for (const rawLine of part.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.length <= 120) {
      const direct = CHALLENGE_STANDALONE_TEXT_RE.exec(trimmed);
      if (direct !== null) return toChallengeMatch(direct[0]);
    }
    const axQuoted = AXTREE_NODE_QUOTED_LABEL_RE.exec(rawLine);
    if (axQuoted !== null && axQuoted[1] !== undefined) {
      const label = axQuoted[1].replace(/\\"/g, '"').trim();
      if (label.length > 0 && label.length <= 120) {
        const labelMatch = CHALLENGE_STANDALONE_TEXT_RE.exec(label);
        if (labelMatch !== null) return toChallengeMatch(labelMatch[0]);
      }
    }
  }
  return null;
}

/**
 * Heuristic indicating that AXTree / snapshot text represents a multi-field
 * business form or full application view rather than a short WAF interstitial.
 */
export function isLikelyBusinessFormText(text: string): boolean {
  if (text.length === 0) return false;
  const fieldMatches = text.match(AX_FORM_FIELD_ROLE_RE);
  if (fieldMatches !== null && fieldMatches.length >= 3) return true;
  let nonEmptyLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length > 0) {
      nonEmptyLines += 1;
      if (nonEmptyLines >= 40) return true;
    }
  }
  return false;
}

/**
 * Inspect page body / AXTree text fragments for unambiguous bilingual
 * human-verification challenge directives and Cloudflare-specific combinations.
 * Never triggers on generic UI/form/2FA labels (`Attention required`,
 * `Just a moment...`, `Please verify`, `Security check`, `请完成验证`, `安全验证`)
 * or isolated nouns in ordinary prose, docs, or policy text.
 */
export function detectChallengeFromText(...parts: unknown[]): ChallengeMatch | null {
  for (const part of parts) {
    if (typeof part !== "string" || part.length === 0) continue;
    const match = CHALLENGE_RE.exec(part);
    if (match !== null) {
      return toChallengeMatch(match[0]);
    }
    const cfCombo = detectCloudflareTextCombo(part);
    if (cfCombo !== null) {
      return cfCombo;
    }
    const standalone = matchStandaloneChallengeLine(part);
    if (standalone !== null) {
      return standalone;
    }
  }
  return null;
}

/**
 * Inspect a genuine page `document.title` (or desktop window title) for strict
 * challenge-page titles such as `Attention Required! | Cloudflare`, `Just a moment...`
 * (suppressed on large multi-field business forms), `CAPTCHA`, `Human Verification`,
 * `Bot Verification`, or `人机验证`.
 */
export function detectChallengeFromTitle(
  title: unknown,
  options?: TitleChallengeOptions
): ChallengeMatch | null {
  if (typeof title !== "string") return null;
  const trimmed = title.trim();
  if (trimmed.length === 0) return null;

  if (CHALLENGE_TITLE_INTERSTITIAL_RE.test(trimmed)) {
    if (options?.isLargeForm === true) return null;
    return toChallengeMatch(trimmed, "title");
  }

  const exact = CHALLENGE_TITLE_EXACT_RE.exec(trimmed);
  if (exact !== null) {
    return toChallengeMatch(exact[0], "title");
  }

  const textMatch = detectChallengeFromText(trimmed);
  if (textMatch !== null) {
    return {
      ...textMatch,
      signal: `title:${textMatch.matchedText ?? trimmed}`
    };
  }

  const segments = trimmed.split(/\s*[|—–·]\s*|\s+-\s+|\s*[:：]\s*/);
  if (segments.length > 1) {
    for (const seg of segments) {
      const s = seg.trim();
      if (s.length === 0) continue;
      const segMatch = CHALLENGE_TITLE_SEGMENT_RE.exec(s);
      if (segMatch !== null) {
        return toChallengeMatch(segMatch[0], "title");
      }
    }
  }
  return null;
}

/**
 * Inspect upstream driver error codes and error messages (e.g. `code: "captcha"`,
 * `code: "challenge_detected"`, or error strings naming CAPTCHA/Turnstile).
 */
export function detectChallengeFromError(...parts: unknown[]): ChallengeMatch | null {
  const strong = detectChallengeFromText(...parts);
  if (strong !== null) return strong;
  for (const part of parts) {
    if (typeof part !== "string" || part.length === 0) continue;
    const match = CHALLENGE_ERROR_RE.exec(part);
    if (match !== null) {
      return toChallengeMatch(match[0]);
    }
  }
  return null;
}

/**
 * Inspect structured page signals with distinct rules for genuine `document.title`
 * vs `url`/body `text`. Suppresses transient `Just a moment...` title hits on
 * multi-field business form pages unless Cloudflare indicators are present.
 */
export function detectChallengeFromPage(input: PageChallengeInput): ChallengeMatch | null {
  const parts: unknown[] = [];
  if (input.url !== undefined) parts.push(input.url);
  if (input.text !== undefined) parts.push(input.text);
  if (input.extraParts !== undefined) parts.push(...input.extraParts);

  const combinedBody = parts
    .filter((p): p is string => typeof p === "string" && p.length > 0)
    .join("\n");
  const hasCloudflareBodySignal =
    /\b(?:cloudflare|cf-turnstile|cf-error|challenges\.cloudflare\.com|checking if the site connection is secure|checking your browser)\b/i.test(
      combinedBody
    );
  const isLargeForm =
    !hasCloudflareBodySignal &&
    (input.isLargeForm === true || isLikelyBusinessFormText(combinedBody));

  const titleMatch = detectChallengeFromTitle(input.title, { isLargeForm });
  if (titleMatch !== null) return titleMatch;
  return detectChallengeFromText(...parts);
}

/** Return true when any provided text fragment matches a bilingual challenge signature. */
export function isChallengeText(...parts: unknown[]): boolean {
  return detectChallengeFromText(...parts) !== null;
}

/** Build a structured `challenge_detected` AnyError with full escalation details and hint. */
export function createChallengeError(
  detail = "Human-verification challenge detected.",
  context: ChallengeErrorContext = {}
): AnyError {
  const provider =
    typeof context.provider === "string" && context.provider.trim() !== ""
      ? context.provider.trim()
      : "unknown";
  const signal =
    typeof context.signal === "string" && context.signal.trim() !== ""
      ? context.signal.trim()
      : "challenge_detected";
  const details: ChallengeDetails = {
    provider,
    signal,
    url: typeof context.url === "string" ? context.url : "",
    title: typeof context.title === "string" ? context.title : "",
    target: typeof context.target === "string" ? context.target : "",
    detectedAt:
      typeof context.detectedAt === "string" && context.detectedAt.trim() !== ""
        ? context.detectedAt
        : new Date().toISOString()
  };
  return new AnyError("challenge_detected", detail, {
    retryable: false,
    sideEffectDelivered: "no",
    hint: CHALLENGE_INTERVENTION_HINT,
    details
  });
}

/** Validate and trim an optional HTTP(S) challenge webhook URL. */
export function normalizeChallengeWebhookUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AnyError(
      "invalid_argument",
      `Invalid challenge webhook URL "${raw}".`,
      { hint: "Pass an http:// or https:// URL for --challenge-webhook / ANY_USE_CHALLENGE_WEBHOOK." }
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AnyError(
      "invalid_argument",
      `Invalid challenge webhook URL protocol "${parsed.protocol}".`,
      { hint: "Use an http:// or https:// URL for --challenge-webhook / ANY_USE_CHALLENGE_WEBHOOK." }
    );
  }
  return trimmed;
}

export interface ChallengeWebhookPayload {
  event: "challenge_detected";
  target: string;
  host: string;
  provider: string;
  signal: string;
  url: string;
  title: string;
  message: string;
  timestamp: string;
}

export interface ChallengeWebhookNotifierOptions {
  url: string;
  host?: string;
  timeoutMs?: number;
  dedupeMs?: number;
  now?: () => number;
  fetch?: typeof fetch;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inferHostFromTarget(target: string, defaultHost: string): string {
  const remoteMatch = /^remote:([^/]+)\//.exec(target);
  return remoteMatch !== null && remoteMatch[1] ? remoteMatch[1] : defaultHost;
}

/**
 * L0 generic fire-and-forget webhook notifier for `challenge_detected` events.
 * Features:
 * - Zero overhead when not instantiated.
 * - Non-blocking async JSON POST with bounded timeout (default 3s).
 * - Silent on network/HTTP errors (never blocks or alters the primary error return).
 * - Per `(target, url)` deduplication window (default 30s) to prevent alert storms.
 */
export class ChallengeWebhookNotifier {
  readonly url: string;
  private readonly defaultHost: string;
  private readonly timeoutMs: number;
  private readonly dedupeMs: number;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly sentAt = new Map<string, number>();

  constructor(options: ChallengeWebhookNotifierOptions) {
    this.url = options.url;
    this.defaultHost = options.host ?? osHostname();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CHALLENGE_WEBHOOK_TIMEOUT_MS;
    this.dedupeMs = options.dedupeMs ?? DEFAULT_CHALLENGE_WEBHOOK_DEDUPE_MS;
    this.now = options.now ?? (() => Date.now());
    this.fetchImpl = options.fetch;
  }

  notify(errorPayload: AnyErrorPayload, target?: string, hostOverride?: string): void {
    if (errorPayload.code !== "challenge_detected") return;
    const details = isPlainRecord(errorPayload.details) ? errorPayload.details : undefined;
    const resolvedTarget =
      (typeof target === "string" && target.length > 0 ? target : undefined) ??
      (typeof details?.target === "string" ? details.target : "");
    const pageUrl = typeof details?.url === "string" ? details.url : "";
    const nowMs = this.now();
    const dedupeKey = `${resolvedTarget}|${pageUrl}`;
    const lastSent = this.sentAt.get(dedupeKey);
    if (lastSent !== undefined && nowMs - lastSent < this.dedupeMs) {
      return;
    }
    if (this.sentAt.size >= 256) {
      for (const [key, ts] of this.sentAt.entries()) {
        if (nowMs - ts >= this.dedupeMs) this.sentAt.delete(key);
      }
      if (this.sentAt.size >= 256) {
        const oldest = this.sentAt.keys().next().value as string | undefined;
        if (oldest !== undefined) this.sentAt.delete(oldest);
      }
    }
    this.sentAt.set(dedupeKey, nowMs);

    const fetchFn = this.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== "function") return;

    const provider =
      typeof details?.provider === "string" && details.provider.length > 0
        ? details.provider
        : "unknown";
    const signal = typeof details?.signal === "string" ? details.signal : "";
    const title = typeof details?.title === "string" ? details.title : "";
    const timestamp =
      typeof details?.detectedAt === "string" && details.detectedAt.length > 0
        ? details.detectedAt
        : new Date(nowMs).toISOString();
    const host = hostOverride ?? inferHostFromTarget(resolvedTarget, this.defaultHost);

    const body: ChallengeWebhookPayload = {
      event: "challenge_detected",
      target: resolvedTarget,
      host,
      provider,
      signal,
      url: pageUrl,
      title,
      message: errorPayload.message,
      timestamp
    };

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (this.timeoutMs > 0) {
      timer = setTimeout(() => {
        controller.abort();
      }, this.timeoutMs);
      timer.unref?.();
    }
    void Promise.resolve()
      .then(() =>
        fetchFn(this.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal
        })
      )
      .catch(() => {
        // Fire-and-forget: webhook failures are intentionally swallowed so main
        // control flow is never delayed or broken.
      })
      .finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
  }
}
