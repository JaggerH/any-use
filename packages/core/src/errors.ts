/** Standard machine-readable error codes emitted by every any-use surface. */
export const ANY_ERROR_CODES = [
  "invalid_argument",
  "not_found",
  "stale_ref",
  "covered",
  "disabled",
  "outside_viewport",
  "background_unavailable",
  "window_not_focused",
  "permission_denied",
  "needs_login",
  "challenge_detected",
  "challenge_resolved",
  "unsupported_capability",
  "wait_timeout",
  "download_not_triggered",
  "verification_failed",
  "target_offline",
  "session_conflict",
  "internal_error"
] as const;

/** @deprecated Use `ANY_ERROR_CODES`. */
export const OMNI_ERROR_CODES = ANY_ERROR_CODES;

export type AnyErrorCode = (typeof ANY_ERROR_CODES)[number];
/** @deprecated Use `AnyErrorCode`. */
export type OmniErrorCode = AnyErrorCode;

/** Whether a side effect of a failed call may already have been applied. */
export type SideEffectDelivered = "no" | "maybe" | "yes";

export interface AnyErrorPayload {
  code: AnyErrorCode;
  message: string;
  retryable: boolean;
  sideEffectDelivered: SideEffectDelivered;
  hint?: string;
  details?: Record<string, unknown>;
}

/** @deprecated Use `AnyErrorPayload`. */
export type OmniErrorPayload = AnyErrorPayload;

export interface AnyErrorOptions {
  retryable?: boolean;
  sideEffectDelivered?: SideEffectDelivered;
  hint?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

/** @deprecated Use `AnyErrorOptions`. */
export type OmniErrorOptions = AnyErrorOptions;

interface ErrorDefaults {
  retryable: boolean;
  sideEffectDelivered: SideEffectDelivered;
}

const ERROR_DEFAULTS: Record<AnyErrorCode, ErrorDefaults> = {
  invalid_argument: { retryable: false, sideEffectDelivered: "no" },
  not_found: { retryable: false, sideEffectDelivered: "no" },
  stale_ref: { retryable: true, sideEffectDelivered: "no" },
  covered: { retryable: false, sideEffectDelivered: "no" },
  disabled: { retryable: false, sideEffectDelivered: "no" },
  outside_viewport: { retryable: true, sideEffectDelivered: "no" },
  background_unavailable: { retryable: true, sideEffectDelivered: "no" },
  window_not_focused: { retryable: false, sideEffectDelivered: "no" },
  permission_denied: { retryable: false, sideEffectDelivered: "no" },
  needs_login: { retryable: false, sideEffectDelivered: "no" },
  challenge_detected: { retryable: false, sideEffectDelivered: "no" },
  challenge_resolved: { retryable: true, sideEffectDelivered: "no" },
  unsupported_capability: { retryable: false, sideEffectDelivered: "no" },
  wait_timeout: { retryable: true, sideEffectDelivered: "no" },
  download_not_triggered: { retryable: true, sideEffectDelivered: "maybe" },
  verification_failed: { retryable: false, sideEffectDelivered: "maybe" },
  target_offline: { retryable: true, sideEffectDelivered: "no" },
  session_conflict: { retryable: true, sideEffectDelivered: "no" },
  internal_error: { retryable: false, sideEffectDelivered: "maybe" }
};

/** Structured error carrying a stable code, retryability and side-effect delivery. */
export class AnyError extends Error {
  readonly code: AnyErrorCode;
  readonly retryable: boolean;
  readonly sideEffectDelivered: SideEffectDelivered;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(code: AnyErrorCode, message: string, options: AnyErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    const defaults = ERROR_DEFAULTS[code] ?? ERROR_DEFAULTS.internal_error;
    this.name = "AnyError";
    this.code = code;
    this.retryable = options.retryable ?? defaults.retryable;
    this.sideEffectDelivered = options.sideEffectDelivered ?? defaults.sideEffectDelivered;
    if (options.hint !== undefined) this.hint = options.hint;
    if (options.details !== undefined) this.details = options.details;
  }

  toPayload(): AnyErrorPayload {
    const payload: AnyErrorPayload = {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      sideEffectDelivered: this.sideEffectDelivered
    };
    if (this.hint !== undefined) payload.hint = this.hint;
    if (this.details !== undefined) payload.details = this.details;
    return payload;
  }

  static isAnyError(value: unknown): value is AnyError {
    return value instanceof AnyError;
  }

  /** @deprecated Use `AnyError.isAnyError`. */
  static isOmniError(value: unknown): value is AnyError {
    return value instanceof AnyError;
  }
}

/** @deprecated Use `AnyError`. */
export const OmniError = AnyError;
/** @deprecated Use `AnyError`. */
export type OmniError = AnyError;

export function isAnyError(value: unknown): value is AnyError {
  return value instanceof AnyError;
}

/** @deprecated Use `isAnyError`. */
export const isOmniError = isAnyError;

/** Normalize any thrown value into an AnyError (unknown failures become internal_error). */
export function normalizeError(error: unknown): AnyError {
  if (error instanceof AnyError) return error;
  if (error instanceof Error) {
    return new AnyError("internal_error", error.message || error.name, { cause: error });
  }
  if (typeof error === "string" && error.length > 0) {
    return new AnyError("internal_error", error);
  }
  return new AnyError("internal_error", "Unknown internal error");
}

export interface ErrorEnvelopeShape {
  ok: false;
  target?: string;
  error: AnyErrorPayload;
}

/** Convert any thrown value into the failure half of an AnyEnvelope. */
export function toErrorEnvelope(error: unknown, target?: string): ErrorEnvelopeShape {
  const normalized = normalizeError(error);
  const envelope: ErrorEnvelopeShape = { ok: false, error: normalized.toPayload() };
  if (target !== undefined) envelope.target = target;
  return envelope;
}
