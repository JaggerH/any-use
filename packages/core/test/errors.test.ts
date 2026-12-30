import { describe, expect, it } from "vitest";
import {
  ANY_ERROR_CODES,
  AnyError,
  errorEnvelope,
  isAnyError,
  normalizeError,
  toErrorEnvelope
} from "@any-use/core";

describe("errors and envelopes", () => {
  it("exposes the 19 standard error codes", () => {
    expect(ANY_ERROR_CODES).toEqual([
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
    ]);
  });

  it("defines background_unavailable and window_not_focused metadata", () => {
    const background = new AnyError("background_unavailable", "needs foreground");
    expect(background.retryable).toBe(true);
    expect(background.sideEffectDelivered).toBe("no");

    const unfocused = new AnyError("window_not_focused", "target window is not focused");
    expect(unfocused.retryable).toBe(false);
    expect(unfocused.sideEffectDelivered).toBe("no");
    expect(unfocused.toPayload()).toEqual({
      code: "window_not_focused",
      message: "target window is not focused",
      retryable: false,
      sideEffectDelivered: "no"
    });
  });

  it("constructs every code with defaults and serializes to a payload", () => {
    for (const code of ANY_ERROR_CODES) {
      const error = new AnyError(code, `boom:${code}`);
      expect(error.name).toBe("AnyError");
      expect(error.code).toBe(code);
      expect(typeof error.retryable).toBe("boolean");
      expect(["no", "maybe", "yes"]).toContain(error.sideEffectDelivered);
      expect(error.toPayload()).toEqual({
        code,
        message: `boom:${code}`,
        retryable: error.retryable,
        sideEffectDelivered: error.sideEffectDelivered
      });
    }
  });

  it("applies sensible defaults per code and honors overrides", () => {
    expect(new AnyError("invalid_argument", "x").retryable).toBe(false);
    expect(new AnyError("wait_timeout", "x").retryable).toBe(true);
    expect(new AnyError("covered", "x").sideEffectDelivered).toBe("no");
    expect(new AnyError("internal_error", "x").sideEffectDelivered).toBe("maybe");

    const custom = new AnyError("covered", "overlay", {
      retryable: true,
      sideEffectDelivered: "yes",
      hint: "dismiss overlay"
    });
    expect(custom.toPayload()).toEqual({
      code: "covered",
      message: "overlay",
      retryable: true,
      sideEffectDelivered: "yes",
      hint: "dismiss overlay"
    });
  });

  it("normalizes unknown errors and builds error envelopes", () => {
    const omni = new AnyError("needs_login", "sign in first");
    expect(isAnyError(omni)).toBe(true);
    expect(isAnyError(new Error("x"))).toBe(false);
    expect(normalizeError(omni)).toBe(omni);

    const fromError = normalizeError(new Error("kaboom"));
    expect(fromError.code).toBe("internal_error");
    expect(fromError.message).toBe("kaboom");

    const fromString = normalizeError("plain failure");
    expect(fromString.code).toBe("internal_error");
    expect(fromString.message).toBe("plain failure");

    const fromUnknown = normalizeError(42);
    expect(fromUnknown.code).toBe("internal_error");

    const envelope = toErrorEnvelope(omni, "browser:chrome:1");
    expect(envelope).toEqual({
      ok: false,
      target: "browser:chrome:1",
      error: { code: "needs_login", message: "sign in first", retryable: false, sideEffectDelivered: "no" }
    });

    expect(errorEnvelope(omni.toPayload())).toEqual({ ok: false, error: omni.toPayload() });
  });
});
