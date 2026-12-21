/** Standard machine-readable error codes emitted by every omni-use surface. */
export const OMNI_ERROR_CODES = [
  "invalid_argument", "not_found", "stale_ref", "covered", "disabled", "outside_viewport", "background_unavailable", "permission_denied", "needs_login", "challenge_detected", "unsupported_capability", "wait_timeout", "verification_failed", "target_offline", "session_conflict", "internal_error"
] as const;

export type OmniErrorCode = (typeof OMNI_ERROR_CODES)[number];

/** Whether a side effect of a failed call may already have been applied. */
export type SideEffectDelivered = "no" | "maybe" | "yes";

export const SIDE_EFFECT_VALUES: readonly SideEffectDelivered[] = ["no", "maybe", "yes"] as const;

export interface OmniErrorPayload {
  code: OmniErrorCode;
  message: string;
  retryable: boolean;
  sideEffectDelivered: SideEffectDelivered;
  hint?: string;
}

export interface OmniErrorOptions {
  retryable?: boolean;
  sideEffectDelivered?: SideEffectDelivered;
  hint?: string;
  cause?: unknown;
}

interface ErrorDefaults {
  retryable: boolean;
  sideEffectDelivered: SideEffectDelivered;
}

const ERROR_DEFAULTS: Record<OmniErrorCode, ErrorDefaults> = {
  invalid_argument: { retryable: false, sideEffectDelivered: "no" }, not_found: { retryable: false, sideEffectDelivered: "no" }, stale_ref: { retryable: true, sideEffectDelivered: "no" }, covered: { retryable: false, sideEffectDelivered: "no" },
  disabled: { retryable: false, sideEffectDelivered: "no" }, outside_viewport: { retryable: true, sideEffectDelivered: "no" }, background_unavailable: { retryable: true, sideEffectDelivered: "no" }, permission_denied: { retryable: false, sideEffectDelivered: "no" },
  needs_login: { retryable: false, sideEffectDelivered: "no" }, challenge_detected: { retryable: false, sideEffectDelivered: "no" }, unsupported_capability: { retryable: false, sideEffectDelivered: "no" }, wait_timeout: { retryable: true, sideEffectDelivered: "no" },
  verification_failed: { retryable: false, sideEffectDelivered: "maybe" }, target_offline: { retryable: true, sideEffectDelivered: "no" }, session_conflict: { retryable: true, sideEffectDelivered: "no" }, internal_error: { retryable: false, sideEffectDelivered: "maybe" }
};

export function isOmniErrorCode(value: unknown): value is OmniErrorCode { return typeof value === "string" && (OMNI_ERROR_CODES as readonly string[]).includes(value); }

export function isSideEffectDelivered(value: unknown): value is SideEffectDelivered { return value === "no"
  ||value === "maybe"
  ||value === "yes"; }

/** Structured error carrying a stable code, retryability and side-effect delivery. */
export class OmniError extends Error {
  readonly code: OmniErrorCode;
  readonly retryable: boolean;
  readonly sideEffectDelivered: SideEffectDelivered;
  readonly hint?: string;

  constructor(code: OmniErrorCode, message: string, options: OmniErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    const normalizedCode: OmniErrorCode = isOmniErrorCode(code) ? code : "internal_error";
    const defaults = ERROR_DEFAULTS[normalizedCode];
    const side = isSideEffectDelivered(options.sideEffectDelivered)
      ? options.sideEffectDelivered
      : defaults.sideEffectDelivered;
    this.name = "OmniError";
    this.code = normalizedCode;
    this.retryable = typeof options.retryable === "boolean" ? options.retryable : defaults.retryable;
    this.sideEffectDelivered = side;
    if (options.hint !== undefined) this.hint = options.hint;
  }

  toPayload(): OmniErrorPayload {
    const payload: OmniErrorPayload = {
      code: this.code, message: this.message, retryable: this.retryable, sideEffectDelivered: this.sideEffectDelivered
    }; if (this.hint !== undefined) payload.hint = this.hint; return payload;
  }

  static isOmniError(value: unknown): value is OmniError { return value instanceof OmniError; }
}

export function isOmniError(value: unknown): value is OmniError { return value instanceof OmniError; }

/** Normalize any thrown value into an OmniError (unknown failures become internal_error). */
export function normalizeError(error: unknown): OmniError {
  if (error instanceof OmniError) return error;
  if (error instanceof Error) return new OmniError("internal_error", error.message || error.name, { cause: error });
  if (typeof error === "string" && error.length > 0) return new OmniError("internal_error", error);
  return new OmniError("internal_error", "Unknown internal error");
}

export interface ErrorEnvelopeShape {
  ok: false;
  target?: string;
  error: OmniErrorPayload;
}

/** Convert any thrown value into the failure half of an OmniEnvelope. */
export function toErrorEnvelope(error: unknown, target?: string): ErrorEnvelopeShape { const normalized = normalizeError(error); const envelope: ErrorEnvelopeShape = { ok: false, error: normalized.toPayload() }; if (target !== undefined) envelope.target = target; return envelope; }
