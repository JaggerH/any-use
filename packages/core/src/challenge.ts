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
 * Bilingual (English + Chinese) human-verification / CAPTCHA / WAF challenge text pattern.
 *
 * False-positive red line: NEVER matches standalone "验证码" (so ordinary login forms
 * with "获取短信验证码" / "请输入图形验证码" are never misclassified as challenge walls).
 */
export const CHALLENGE_RE =
  /(challenge_detected|just a moment|checking your browser|verify (?:that )?you are (?:a )?human|prove (?:that )?you are (?:a )?human|attention required|turnstile|hcaptcha|recaptcha|captcha|human verification|bot verification|security check|ddos protection|are you a robot|拖动滑块|滑动滑块|向右滑动|完成拼图|滑动拼图|安全验证|人机验证|行为验证|点击图中|按顺序点击|依次点击|正在验证您的浏览器|请完成验证|验证您是真人)/i;

export interface ChallengeMatch {
  provider: string;
  signal: string;
  matchedText?: string;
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
    lower.includes("turnstile") ||
    lower.includes("just a moment") ||
    lower.includes("checking your browser") ||
    lower.includes("attention required") ||
    lower.includes("ddos protection") ||
    lower.includes("正在验证您的浏览器")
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

/**
 * Inspect text fragments (page title, URL, accessibility snapshot text, error text)
 * for bilingual human-verification challenge signatures. Returns the first match with
 * inferred `provider` and exact `signal`, or `null` when clean.
 */
export function detectChallengeFromText(...parts: unknown[]): ChallengeMatch | null {
  for (const part of parts) {
    if (typeof part !== "string" || part.length === 0) continue;
    const match = CHALLENGE_RE.exec(part);
    if (match !== null) {
      const matched = match[0];
      return {
        provider: inferProviderFromMatchedText(matched),
        signal: `text:${matched}`,
        matchedText: matched
      };
    }
  }
  return null;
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
