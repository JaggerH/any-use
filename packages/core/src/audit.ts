import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { readEnvWithFallback } from "./env.js";

export const ANY_USE_CALLER_HEADER = "X-Any-Use-Caller";
export const ANY_USE_CALLER_ENV = "ANY_USE_CALLER";
export const LEGACY_ANY_USE_CALLER_ENV = "OMNI_USE_CALLER";
export const ANY_USE_AUDIT_LOG_ENV = "ANY_USE_AUDIT_LOG";
export const LEGACY_ANY_USE_AUDIT_LOG_ENV = "OMNI_USE_AUDIT_LOG";
export const DEFAULT_AUDIT_LOG_FILENAME = "any-use-browser-connect.jsonl";
export const DEFAULT_AUDIT_LOG_MAX_BYTES = 5 * 1024 * 1024;

export interface BrowserAuditContext {
  caller?: string;
  triggerOp?: string;
  triggerTarget?: string;
}

export interface RelayBrowserRequestAuditEvent {
  ts: string;
  event: "relay_browser_request";
  port: number;
  remoteAddr: string;
  caller: string;
  userAgent: string;
  op: string;
  target: string;
  durationMs: number;
  ok: boolean;
  errorCode: string | null;
}

export interface BrowserMcpProcessAuditEvent {
  ts: string;
  event: "browser_mcp_spawn" | "browser_mcp_exit";
  pid: number | null;
  spawnCount: number;
  reason: string;
  args: string[];
  triggerOp: string | null;
  triggerTarget: string | null;
  caller: string | null;
}

export type BrowserAuditEvent = RelayBrowserRequestAuditEvent | BrowserMcpProcessAuditEvent;

const auditContextStorage = new AsyncLocalStorage<BrowserAuditContext>();

/**
 * Run `fn` with merged browser audit context (caller, triggerOp, triggerTarget)
 * propagated automatically across async boundaries (e.g. Relay -> Router -> BrowserDriver).
 */
export function runWithBrowserAuditContext<T>(ctx: BrowserAuditContext, fn: () => T): T {
  const outer = auditContextStorage.getStore();
  const merged: BrowserAuditContext = {
    ...(outer ?? {}),
    ...(ctx.caller !== undefined && ctx.caller !== "" ? { caller: ctx.caller } : {}),
    ...(ctx.triggerOp !== undefined && ctx.triggerOp !== "" ? { triggerOp: ctx.triggerOp } : {}),
    ...(ctx.triggerTarget !== undefined && ctx.triggerTarget !== "" ? { triggerTarget: ctx.triggerTarget } : {})
  };
  return auditContextStorage.run(merged, fn);
}

/** Return the active browser audit context, if any. */
export function getBrowserAuditContext(): BrowserAuditContext | undefined {
  return auditContextStorage.getStore();
}

const MAX_CALLER_LENGTH = 200;

/**
 * Sanitize a lightweight caller/user-agent label so it is safe in HTTP headers
 * and single-line audit logs, stripping control characters and redacting any
 * accidental bearer/token patterns.
 */
export function sanitizeCallerIdentity(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  let cleaned = raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned === "") return undefined;
  cleaned = cleaned
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b((?:eval[_-]?|auth[_-]?|access[_-]?|api[_-]?)?token|secret|password|apikey)\s*[:=]\s*\S+/gi, "$1=[REDACTED]");
  if (cleaned.length > MAX_CALLER_LENGTH) {
    cleaned = cleaned.slice(0, MAX_CALLER_LENGTH);
  }
  return cleaned;
}

export interface ResolveCallerIdentityOptions {
  caller?: string;
  role?: string;
  env?: NodeJS.ProcessEnv;
  hostname?: string;
  pid?: number;
}

/**
 * Resolve a lightweight, non-sensitive caller identifier for `X-Any-Use-Caller`
 * and browser connect audit logs.
 */
export function resolveCallerIdentity(options: ResolveCallerIdentityOptions = {}): string {
  const explicit = sanitizeCallerIdentity(options.caller);
  if (explicit !== undefined) return explicit;
  const fromEnv = sanitizeCallerIdentity(
    readEnvWithFallback(ANY_USE_CALLER_ENV, LEGACY_ANY_USE_CALLER_ENV, options.env, true)
  );
  if (fromEnv !== undefined) return fromEnv;
  const role = sanitizeCallerIdentity(options.role) ?? "cli";
  const host = sanitizeCallerIdentity(options.hostname ?? os.hostname()) ?? "localhost";
  const pid = typeof options.pid === "number" && Number.isFinite(options.pid) ? Math.trunc(options.pid) : process.pid;
  return `${role}@${host} (pid=${pid})`;
}

const SENSITIVE_VALUE_FLAGS = new Set([
  "--token",
  "--auth-token",
  "--authtoken",
  "--eval-token",
  "--evaltoken",
  "--api-key",
  "--apikey",
  "--secret",
  "--password",
  "--passwd",
  "--authorization",
  "--ws-headers",
  "--wsheaders",
  "--header",
  "--headers",
  "--cookie",
  "-h"
]);

const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "auth",
  "authtoken",
  "auth_token",
  "access_token",
  "api_key",
  "apikey",
  "key",
  "secret",
  "password",
  "passwd",
  "sig",
  "signature"
]);

function redactSingleTokenString(value: string): string {
  let out = value;
  // Redact Bearer tokens anywhere in an argument value.
  out = out.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]");
  // Redact URL credentials and sensitive query parameters.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(out)) {
    try {
      const parsed = new URL(out);
      let mutated = false;
      if (parsed.username !== "" || parsed.password !== "") {
        parsed.username = "";
        parsed.password = "";
        mutated = true;
      }
      for (const key of [...parsed.searchParams.keys()]) {
        if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
          parsed.searchParams.set(key, "REDACTED");
          mutated = true;
        }
      }
      if (mutated) {
        out = parsed.toString();
        if (value.includes("@") && !out.includes("@")) {
          out = out.replace(/^([a-z][a-z0-9+.-]*:\/\/)/i, "$1[REDACTED]@");
        }
      }
    } catch {
      out = out.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, "$1[REDACTED]@");
      out = out.replace(
        /([?&](?:token|auth|auth_token|access_token|api_key|apikey|key|secret|password|sig|signature)=)[^&#\s]*/gi,
        "$1[REDACTED]"
      );
    }
  } else {
    out = out.replace(
      /\b((?:eval[_-]?|auth[_-]?|access[_-]?|api[_-]?)?token|secret|password|apikey)\s*=\s*\S+/gi,
      "$1=[REDACTED]"
    );
  }
  return out;
}

/**
 * Redact tokens, passwords, auth headers, and URL credentials from spawned CLI
 * arguments before writing them to audit logs.
 */
export function redactAuditArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] ?? "");
    const lower = arg.toLowerCase();
    // `-H` is case-sensitive (header flag), `--*` flags are matched case-insensitively.
    const isSensitiveFlag =
      arg === "-H" || (arg.startsWith("--") && SENSITIVE_VALUE_FLAGS.has(lower));
    if (isSensitiveFlag) {
      out.push(arg);
      if (i + 1 < args.length) {
        out.push("[REDACTED]");
        i += 1;
      }
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0 && arg.startsWith("--")) {
      const flagName = arg.slice(0, eq);
      if (SENSITIVE_VALUE_FLAGS.has(flagName.toLowerCase())) {
        out.push(`${flagName}=[REDACTED]`);
        continue;
      }
      const value = arg.slice(eq + 1);
      out.push(`${flagName}=${redactSingleTokenString(value)}`);
      continue;
    }
    out.push(redactSingleTokenString(arg));
  }
  return out;
}

export function defaultAuditLogPath(): string {
  return join(os.tmpdir(), DEFAULT_AUDIT_LOG_FILENAME);
}

const DISABLED_AUDIT_LOG_VALUES = new Set(["off", "none", "false", "0", "disabled"]);

export interface ResolveAuditLogPathOptions {
  auditLogPath?: string | false;
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolve the JSONL audit log file path.
 * - `auditLogPath: false` or `ANY_USE_AUDIT_LOG=off|none|false|0` disables file output.
 * - Otherwise uses explicit `auditLogPath`, `ANY_USE_AUDIT_LOG` (fallback `OMNI_USE_AUDIT_LOG`),
 *   or defaults to `<os.tmpdir()>/any-use-browser-connect.jsonl`.
 */
export function resolveAuditLogPath(options: ResolveAuditLogPathOptions = {}): string | undefined {
  if (options.auditLogPath === false) return undefined;
  if (typeof options.auditLogPath === "string") {
    const trimmed = options.auditLogPath.trim();
    if (trimmed === "" || DISABLED_AUDIT_LOG_VALUES.has(trimmed.toLowerCase())) return undefined;
    return resolve(trimmed);
  }
  const fromEnv = readEnvWithFallback(ANY_USE_AUDIT_LOG_ENV, LEGACY_ANY_USE_AUDIT_LOG_ENV, options.env, true);
  if (fromEnv !== undefined) {
    const trimmed = fromEnv.trim();
    if (trimmed === "" || DISABLED_AUDIT_LOG_VALUES.has(trimmed.toLowerCase())) return undefined;
    return resolve(trimmed);
  }
  return defaultAuditLogPath();
}

function formatAuditValue(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "-";
  const text = String(value);
  if (text === "") return "-";
  return /\s/.test(text) ? JSON.stringify(text) : text;
}

/** Format a concise, secret-free single-line summary for Relay stderr. */
export function formatAuditStderrLine(event: BrowserAuditEvent): string {
  if (event.event === "relay_browser_request") {
    const parts = [
      "[any-use-audit]",
      event.event,
      `op=${formatAuditValue(event.op)}`,
      `target=${formatAuditValue(event.target)}`,
      `caller=${formatAuditValue(event.caller)}`,
      `remote=${formatAuditValue(event.remoteAddr)}`,
      `port=${event.port}`,
      `durationMs=${event.durationMs}`,
      `ok=${String(event.ok)}`
    ];
    if (event.errorCode !== null) parts.push(`errorCode=${formatAuditValue(event.errorCode)}`);
    return `${parts.join(" ")}\n`;
  }
  const parts = [
    "[any-use-audit]",
    event.event,
    `pid=${event.pid === null ? "-" : String(event.pid)}`,
    `spawnCount=${event.spawnCount}`,
    `reason=${formatAuditValue(event.reason)}`,
    `op=${formatAuditValue(event.triggerOp)}`,
    `target=${formatAuditValue(event.triggerTarget)}`,
    `caller=${formatAuditValue(event.caller)}`
  ];
  return `${parts.join(" ")}\n`;
}

export interface BrowserAuditWriterOptions {
  filePath?: string | undefined;
  maxBytes?: number;
  stderr?: ((line: string) => void) | undefined;
  onEvent?: ((event: BrowserAuditEvent) => void) | undefined;
}

/**
 * Best-effort JSONL audit writer with simple size-based rotation (`.1` backup)
 * and optional concise single-line stderr mirror. Never throws into caller code.
 */
export class BrowserAuditWriter {
  readonly filePath: string | undefined;
  private readonly maxBytes: number;
  private readonly stderr: ((line: string) => void) | undefined;
  private readonly onEvent: ((event: BrowserAuditEvent) => void) | undefined;

  constructor(options: BrowserAuditWriterOptions = {}) {
    this.filePath = options.filePath;
    this.maxBytes =
      typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.trunc(options.maxBytes)
        : DEFAULT_AUDIT_LOG_MAX_BYTES;
    this.stderr = options.stderr;
    this.onEvent = options.onEvent;
  }

  write(event: BrowserAuditEvent): void {
    if (this.onEvent !== undefined) {
      try {
        this.onEvent(event);
      } catch {
        /* observer errors must not break execution */
      }
    }
    if (this.stderr !== undefined) {
      try {
        this.stderr(formatAuditStderrLine(event));
      } catch {
        /* stderr errors must not break execution */
      }
    }
    if (this.filePath === undefined) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const line = `${JSON.stringify(event)}\n`;
      const lineBytes = Buffer.byteLength(line, "utf8");
      try {
        const st = statSync(this.filePath);
        if (st.size + lineBytes > this.maxBytes) {
          const rotated = `${this.filePath}.1`;
          try {
            renameSync(this.filePath, rotated);
          } catch {
            writeFileSync(this.filePath, "", { encoding: "utf8", mode: 0o600 });
          }
        }
      } catch {
        // File does not exist yet.
      }
      appendFileSync(this.filePath, line, { encoding: "utf8", mode: 0o600 });
    } catch {
      /* audit log I/O must never break automation */
    }
  }
}
