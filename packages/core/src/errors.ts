export const OMNI_ERROR_CODES = [
  "invalid_argument",
  "not_found",
  "stale_ref",
  "covered",
  "disabled",
  "outside_viewport",
  "background_unavailable",
  "permission_denied",
  "needs_login",
  "challenge_detected",
  "unsupported_capability",
  "wait_timeout",
  "verification_failed",
  "target_offline",
  "session_conflict",
  "internal_error",
] as const;

export type OmniErrorCode = (typeof OMNI_ERROR_CODES)[number];
export type SideEffectDelivered = "no" | "maybe" | "yes";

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
export interface ErrorEnvelopeShape {
  ok: false;
  target?: string;
  error: OmniErrorPayload;
}

const CODE_SET = new Set<string>(OMNI_ERROR_CODES);
const RETRYABLE = new Set<OmniErrorCode>([
  "stale_ref",
  "outside_viewport",
  "background_unavailable",
  "wait_timeout",
  "target_offline",
  "session_conflict",
]);
const MAYBE_EFFECT = new Set<OmniErrorCode>(["verification_failed", "internal_error"]);

export const isOmniErrorCode = (v: unknown): v is OmniErrorCode =>
  typeof v === "string" && CODE_SET.has(v);
export const isSideEffectDelivered = (v: unknown): v is SideEffectDelivered =>
  v === "no" || v === "maybe" || v === "yes";

export class OmniError extends Error {
  readonly code: OmniErrorCode;
  readonly retryable: boolean;
  readonly sideEffectDelivered: SideEffectDelivered;
  readonly hint?: string;

  constructor(code: OmniErrorCode, message: string, options: OmniErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    const norm: OmniErrorCode = isOmniErrorCode(code) ? code : "internal_error";
    this.name = "OmniError";
    this.code = norm;
    this.retryable =
      typeof options.retryable === "boolean" ? options.retryable : RETRYABLE.has(norm);
    this.sideEffectDelivered = isSideEffectDelivered(options.sideEffectDelivered)
      ? options.sideEffectDelivered
      : MAYBE_EFFECT.has(norm)
        ? "maybe"
        : "no";
    if (options.hint !== undefined) this.hint = options.hint;
  }

  toPayload(): OmniErrorPayload {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      sideEffectDelivered: this.sideEffectDelivered,
      ...(this.hint !== undefined ? { hint: this.hint } : {}),
    };
  }

  static isOmniError = (value: unknown): value is OmniError => value instanceof OmniError;
}

export const isOmniError = (value: unknown): value is OmniError => value instanceof OmniError;
export const omniErr = (code: OmniErrorCode, msg: string, hint?: string): OmniError =>
  new OmniError(code, msg, hint ? { hint } : undefined);
export const badArg = (msg: string, hint?: string): OmniError =>
  omniErr("invalid_argument", msg, hint);
export const unsupErr = (msg: string, hint?: string): OmniError =>
  omniErr("unsupported_capability", msg, hint);
export const intErr = (msg: string, hint?: string): OmniError =>
  omniErr("internal_error", msg, hint);
export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function normalizeError(error: unknown): OmniError {
  if (error instanceof OmniError) return error;
  if (error instanceof Error)
    return new OmniError("internal_error", error.message || error.name, { cause: error });
  return new OmniError(
    "internal_error",
    typeof error === "string" && error ? error : "Unknown internal error",
  );
}

export const toErrorEnvelope = (error: unknown, target?: string): ErrorEnvelopeShape => ({
  ok: false,
  error: normalizeError(error).toPayload(),
  ...(target !== undefined ? { target } : {}),
});
