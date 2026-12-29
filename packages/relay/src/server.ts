import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hostname as osHostname } from "node:os";
import { attachWebSocketEndpoint, type WebSocketEndpoint } from "./ws-server.js";
import { RelayUploadStager } from "./upload-staging.js";
import {
  AnyError,
  BrowserAuditWriter,
  CHALLENGE_WEBHOOK_ENV,
  ChallengeWebhookNotifier,
  LEGACY_CHALLENGE_WEBHOOK_ENV,
  REMOTE_UPLOAD_DEFAULT_TTL_MS,
  REMOTE_UPLOAD_MAX_FILE_BYTES,
  REMOTE_UPLOAD_MAX_TOTAL_BYTES,
  assertActSecurity,
  normalizeChallengeWebhookUrl,
  readEnvWithFallback,
  resolveAuditLogPath,
  resolveServerActSecurity,
  runWithBrowserAuditContext,
  sanitizeCallerIdentity,
  toErrorEnvelope,
  type ActRequest,
  type ActSecurityPolicy,
  type BatchRequest,
  type AnyEnvelope,
  type RelayBrowserRequestAuditEvent,
  type ScreenshotRequest,
  type SessionRequest,
  type SnapshotRequestOptions,
  type Surface,
  type TargetsOptions,
  type WaitRequest
} from "@any-use/core";

export const RELAY_KEEP_ALIVE_TIMEOUT_MS = 120_000;
export const RELAY_HEADERS_TIMEOUT_MS = 125_000;
export const RELAY_DEFAULT_HOST = "127.0.0.1";
export const RELAY_DEFAULT_PORT = 8766;
export const RELAY_SERVER_VERSION = "0.1.0";
export const RELAY_MAX_BODY_BYTES = 5 * 1024 * 1024;
/** Maximum JSON body size for authenticated /v1/act and /v1/batch requests carrying stagedFiles (50 MiB base64 + overhead). */
export const RELAY_MAX_UPLOAD_BODY_BYTES = 72 * 1024 * 1024;
export const RELAY_TOKEN_ENV = "ANY_USE_RELAY_TOKEN";
export const LEGACY_RELAY_TOKEN_ENV = "OMNI_USE_RELAY_TOKEN";
export const RELAY_EVAL_TOKEN_ENV = "ANY_USE_EVAL_TOKEN";
export const LEGACY_RELAY_EVAL_TOKEN_ENV = "OMNI_USE_EVAL_TOKEN";

/** Minimal router surface required by the relay server (satisfied by AnyRouter). */
export interface RelayRouter {
  readonly challengeWebhookUrl?: string;
  registeredSurfaces?(): Surface[];
  targets(options?: TargetsOptions): Promise<AnyEnvelope<unknown>>;
  snapshot(
    target: string,
    options?: SnapshotRequestOptions & { sessionId?: string }
  ): Promise<AnyEnvelope<unknown>>;
  act(target: string, req: ActRequest & { sessionId?: string }): Promise<AnyEnvelope<unknown>>;
  batch?(target: string, req: BatchRequest & { sessionId?: string }): Promise<AnyEnvelope<unknown>>;
  wait(target: string, req: WaitRequest & { sessionId?: string }): Promise<AnyEnvelope<unknown>>;
  screenshot(
    target: string,
    req?: ScreenshotRequest & { sessionId?: string }
  ): Promise<AnyEnvelope<unknown>>;
  session(req: SessionRequest): Promise<AnyEnvelope<unknown>>;
}

export interface RelayServerOptions {
  /** Bearer token; defaults to options.env/process.env ANY_USE_RELAY_TOKEN (fallback OMNI_USE_RELAY_TOKEN). */
  token?: string;
  /**
   * Optional loopback-only bearer token that authorizes `eval` (/v1/act and /v1/batch)
   * ONLY when the underlying TCP socket remoteAddress is strictly loopback
   * (`127.0.0.1`, `::1`, or `::ffff:127.0.0.1`). Defaults to ANY_USE_EVAL_TOKEN
   * (fallback OMNI_USE_EVAL_TOKEN). Never trusts X-Forwarded-For.
   */
  evalToken?: string;
  /** Bind host; defaults to 127.0.0.1. */
  host?: string;
  /** Bind port; defaults to 8766 (pass 0 for an ephemeral port). */
  port?: number;
  /** Required to run without a token; only valid when bound to 127.0.0.1 or ::1. */
  allowInsecureLocalhost?: boolean;
  /** Host identifier reported by GET /health; defaults to the OS hostname. */
  hostName?: string;
  version?: string;
  maxBodyBytes?: number;
  /** Maximum JSON body size for authenticated /v1/act and /v1/batch requests carrying stagedFiles (default 72 MiB). */
  maxUploadBodyBytes?: number;
  /** Maximum decoded byte size of a single staged upload file (default 25 MiB). */
  maxUploadFileBytes?: number;
  /** Maximum decoded byte size of all staged upload files in one request (default 50 MiB). */
  maxUploadTotalBytes?: number;
  /** Retention TTL in ms for staged cross-host upload files (default 300_000 = 5 minutes). */
  uploadStagingTtlMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Default-safe policy for `eval`/`upload` (denies both unless explicitly enabled). */
  security?: ActSecurityPolicy;
  /** Optional JSONL audit log path for browser requests (defaults to ANY_USE_AUDIT_LOG or <tmpdir>/any-use-browser-connect.jsonl; false disables). */
  auditLogPath?: string | false;
  /** Max audit log file size in bytes before `.1` rotation (default 5 MiB). */
  auditMaxBytes?: number;
  /** Optional stderr writer for concise single-line browser audit logs (defaults to process.stderr.write; false disables). */
  auditStderr?: ((line: string) => void) | false;
  /** Optional observer called with every structured relay_browser_request audit event. */
  onAuditEvent?: (event: RelayBrowserRequestAuditEvent) => void;
  /** Optional L0 HTTP(S) webhook URL notified on challenge_detected when the router does not already own one. */
  challengeWebhookUrl?: string;
  /** Optional fetch implementation for challenge webhook POSTs (injectable for tests). */
  challengeWebhookFetch?: typeof fetch;
  /** Optional dedupe window in ms for challenge webhook notifications (default: 30000). */
  challengeWebhookDedupeMs?: number;
  /** Optional timeout in ms for challenge webhook POSTs (default: 3000). */
  challengeWebhookTimeoutMs?: number;
}

export interface RelayServerInfo {
  host: string;
  port: number;
  authRequired: boolean;
  evalTokenConfigured: boolean;
  allowInsecureLocalhost: boolean;
  hostName: string;
  version: string;
  maxBodyBytes: number;
}

export interface RelayAddress {
  host: string;
  port: number;
  url: string;
}

export interface RelayHealth {
  ok: true;
  host: string;
  surfaces: Surface[];
  version: string;
}

export interface RelayHttpServer extends http.Server {
  readonly relayOptions: RelayServerInfo;
  relayWebSocket?: WebSocketEndpoint;
  listenAsync(port?: number, host?: string): Promise<RelayAddress>;
  closeAsync(): Promise<void>;
  addressInfo(): RelayAddress | null;
}

export interface RunningRelayServer {
  server: RelayHttpServer;
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

const PROTECTED_ROUTES = new Set([
  "/v1/targets",
  "/v1/snapshot",
  "/v1/act",
  "/v1/batch",
  "/v1/wait",
  "/v1/screenshot",
  "/v1/session"
]);

const BROWSER_AUDIT_ROUTES = new Set([
  "/v1/targets",
  "/v1/snapshot",
  "/v1/act",
  "/v1/batch",
  "/v1/wait",
  "/v1/screenshot"
]);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function isLoopbackHost(host: string): boolean {
  let normalized = host.trim().toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) normalized = normalized.slice(1, -1);
  return LOOPBACK_HOSTS.has(normalized);
}

/**
 * Strictly verify that a TCP socket `remoteAddress` is local loopback
 * (`127.0.0.1`, `::1`, or `::ffff:127.0.0.1`). Never consults proxy headers.
 */
export function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  if (typeof remoteAddress !== "string" || remoteAddress.trim() === "") return false;
  return isLoopbackHost(remoteAddress);
}

function resolveToken(options: RelayServerOptions): string | undefined {
  if (options.token !== undefined) {
    return options.token !== "" ? options.token : undefined;
  }
  return readEnvWithFallback(RELAY_TOKEN_ENV, LEGACY_RELAY_TOKEN_ENV, options.env, true);
}

function resolveEvalToken(options: RelayServerOptions): string | undefined {
  if (options.evalToken !== undefined) {
    return options.evalToken.trim() !== "" ? options.evalToken : undefined;
  }
  const raw = readEnvWithFallback(RELAY_EVAL_TOKEN_ENV, LEGACY_RELAY_EVAL_TOKEN_ENV, options.env, true);
  return raw !== undefined && raw.trim() !== "" ? raw : undefined;
}

function validateTokenPolicy(token: string | undefined, host: string, allowInsecureLocalhost: boolean): void {
  if (token !== undefined) return;
  if (allowInsecureLocalhost !== true || !isLoopbackHost(host)) {
    throw new AnyError(
      "permission_denied",
      "Relay server requires a bearer token unless allowInsecureLocalhost is true and it is bound to 127.0.0.1 or ::1.",
      {
        retryable: false,
        sideEffectDelivered: "no",
        hint: `Set ${RELAY_TOKEN_ENV} / options.token, or pass allowInsecureLocalhost: true with host 127.0.0.1 or ::1 for local testing only.`
      }
    );
  }
}

/** Constant-time bearer token comparison over fixed-length SHA-256 digests. */
function tokenEquals(expected: string, provided: string): boolean {
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

function extractBearerToken(header: string | undefined): string | undefined {
  if (typeof header !== "string") return undefined;
  const trimmed = header.trim();
  const match = /^Bearer[ \t]+(.+)$/i.exec(trimmed);
  if (match === null) return undefined;
  const token = (match[1] as string).trim();
  return token === "" ? undefined : token;
}

interface RequestAuthResult {
  authorized: boolean;
  evalAuthorized: boolean;
}

function evaluateAuth(
  provided: string | undefined,
  remoteAddress: string | undefined,
  token: string | undefined,
  evalToken: string | undefined
): RequestAuthResult {
  const loopback = isLoopbackRemoteAddress(remoteAddress);
  const matchesEvalToken =
    evalToken !== undefined && provided !== undefined && tokenEquals(evalToken, provided);
  const evalAuthorized = matchesEvalToken && loopback;
  if (token === undefined) {
    return { authorized: true, evalAuthorized };
  }
  if (provided !== undefined && tokenEquals(token, provided)) {
    return { authorized: true, evalAuthorized };
  }
  if (evalAuthorized) {
    return { authorized: true, evalAuthorized: true };
  }
  return { authorized: false, evalAuthorized: false };
}

function authorizeHttpRequest(
  req: IncomingMessage,
  token: string | undefined,
  evalToken: string | undefined
): RequestAuthResult {
  const provided = extractBearerToken(req.headers.authorization);
  // Strictly use the underlying TCP socket address; NEVER trust X-Forwarded-For.
  return evaluateAuth(provided, req.socket?.remoteAddress, token, evalToken);
}

function firstHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

function isBrowserTargetString(target: string | undefined): boolean {
  if (typeof target !== "string") return false;
  const trimmed = target.trim().toLowerCase();
  return trimmed.startsWith("browser:") || /^remote:[^/]+\/browser:/.test(trimmed);
}

function unauthorizedEnvelope(): AnyEnvelope<never> {
  return toErrorEnvelope(
    new AnyError("permission_denied", "Missing or invalid bearer token.", {
      retryable: false,
      sideEffectDelivered: "no",
      hint: "Send Authorization: Bearer <token> matching the relay server configuration."
    })
  );
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  etagOptions?: Record<string, unknown>,
  req?: IncomingMessage
): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (etagOptions?.etag === true) {
    const etag = `"${createHash("sha1").update(body, "utf8").digest("base64url")}"`;
    res.setHeader("ETag", etag);
    const ifNoneMatch = req?.headers["if-none-match"];
    if (typeof ifNoneMatch === "string" && ifNoneMatch.trim() === etag) {
      res.statusCode = 304;
      res.end();
      return;
    }
  }
  res.statusCode = status;
  res.setHeader("Content-Length", Buffer.byteLength(body));
  res.end(body);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObjectBody(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (!isRecord(value)) {
    throw new AnyError("invalid_argument", "Request body must be a JSON object.", {
      hint: 'Send Content-Type: application/json with an object body such as {"target":"desktop:app/Notes"}.'
    });
  }
  return value;
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number
): Promise<{ parsed: unknown; totalBytes: number }> {
  const declared = req.headers["content-length"];
  if (typeof declared === "string" && Number.isFinite(Number(declared)) && Number(declared) > maxBytes) {
    throw new AnyError("invalid_argument", `Request body exceeds ${maxBytes} bytes.`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buffer.length;
    if (total > maxBytes) {
      tooLarge = true;
      chunks.length = 0;
    } else if (!tooLarge) {
      chunks.push(buffer);
    }
  }
  if (tooLarge) {
    throw new AnyError("invalid_argument", `Request body exceeds ${maxBytes} bytes.`);
  }
  if (total === 0) return { parsed: {}, totalBytes: 0 };
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") return { parsed: {}, totalBytes: total };
  try {
    return { parsed: JSON.parse(text) as unknown, totalBytes: total };
  } catch {
    throw new AnyError("invalid_argument", "Request body must be valid JSON.", {
      hint: "Ensure the request body is a single JSON object."
    });
  }
}

function hasStagedUploadPayload(pathname: string, body: Record<string, unknown>): boolean {
  const nested = nestedRequest(body);
  if (pathname === "/v1/act") {
    const direct = body.stagedFiles;
    if (Array.isArray(direct) && direct.length > 0) return true;
    const nestedFiles = nested?.stagedFiles;
    if (Array.isArray(nestedFiles) && nestedFiles.length > 0) return true;
    return false;
  }
  if (pathname === "/v1/batch") {
    const rawSteps = Array.isArray(body.steps)
      ? body.steps
      : nested !== undefined && Array.isArray(nested.steps)
        ? nested.steps
        : [];
    return rawSteps.some(
      (step) =>
        isRecord(step) &&
        step.op === "act" &&
        isRecord(step.request) &&
        Array.isArray(step.request.stagedFiles) &&
        step.request.stagedFiles.length > 0
    );
  }
  return false;
}

function nestedRequest(body: Record<string, unknown>): Record<string, unknown> | undefined {
  for (const key of ["request", "req"]) {
    const value = body[key];
    if (isRecord(value)) return value;
  }
  return undefined;
}

function targetFromBody(body: Record<string, unknown>, nested: Record<string, unknown> | undefined): string {
  const direct = typeof body.target === "string" ? body.target : undefined;
  const nestedTarget = nested !== undefined && typeof nested.target === "string" ? nested.target : undefined;
  const target = direct ?? nestedTarget;
  if (target === undefined) {
    throw new AnyError("invalid_argument", 'Request body requires a string "target".', {
      hint: 'Example: {"target":"desktop:app/Notes"}'
    });
  }
  return target;
}

function optionsFromBody(
  body: Record<string, unknown>,
  nested: Record<string, unknown> | undefined
): Record<string, unknown> {
  const sources: Record<string, unknown>[] = [body];
  if (isRecord(body.options)) sources.push(body.options);
  if (nested !== undefined) sources.push(nested);
  const options: Record<string, unknown> = {};
  for (const source of sources) {
    for (const [key, value] of Object.entries(source)) {
      if (key === "target" || key === "request" || key === "req" || key === "options") continue;
      if (value !== undefined) options[key] = value;
    }
  }
  return options;
}

function formatUrlHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function envelopeError(error: unknown, target?: string): AnyEnvelope<never> {
  return toErrorEnvelope(error, target);
}

function validateRelayActFields(req: ActRequest): void {
  if (req.html !== undefined && typeof req.html !== "string") {
    throw new AnyError("invalid_argument", 'act "html" must be a string.', {
      retryable: false,
      sideEffectDelivered: "no"
    });
  }
  if (req.append !== undefined && typeof req.append !== "boolean") {
    throw new AnyError("invalid_argument", 'act "append" must be a boolean.', {
      retryable: false,
      sideEffectDelivered: "no"
    });
  }
}

/**
 * Create a thin HTTP relay in front of an AnyRouter. Exposes the six any-use
 * verbs as POST JSON endpoints and returns AnyEnvelope JSON for every call.
 * keepAliveTimeout/headersTimeout are raised to 120s/125s so Go net/http
 * clients (e.g. Orca) do not see 5s idle-connection EOFs.
 */
export function createRelayServer(router: RelayRouter, options: RelayServerOptions = {}): RelayHttpServer {
  const token = resolveToken(options);
  const evalToken = resolveEvalToken(options);
  const bindHost = options.host ?? RELAY_DEFAULT_HOST;
  const allowInsecureLocalhost = options.allowInsecureLocalhost === true;
  validateTokenPolicy(token, bindHost, allowInsecureLocalhost);

  const hostName = options.hostName ?? osHostname();
  const version = options.version ?? RELAY_SERVER_VERSION;
  const maxBodyBytes = options.maxBodyBytes ?? RELAY_MAX_BODY_BYTES;
  const maxUploadBodyBytes = options.maxUploadBodyBytes ?? Math.max(maxBodyBytes, RELAY_MAX_UPLOAD_BODY_BYTES);
  const actSecurity = resolveServerActSecurity(options.security);
  const uploadStager = new RelayUploadStager({
    uploadDirs: actSecurity.uploadDirs,
    ttlMs: options.uploadStagingTtlMs ?? REMOTE_UPLOAD_DEFAULT_TTL_MS,
    maxFileBytes: options.maxUploadFileBytes ?? REMOTE_UPLOAD_MAX_FILE_BYTES,
    maxTotalBytes: options.maxUploadTotalBytes ?? REMOTE_UPLOAD_MAX_TOTAL_BYTES
  });
  const auditFilePath = resolveAuditLogPath({
    ...(options.auditLogPath !== undefined ? { auditLogPath: options.auditLogPath } : {}),
    ...(options.env !== undefined ? { env: options.env } : {})
  });
  const auditStderr =
    options.auditStderr === false
      ? undefined
      : options.auditStderr ?? ((line: string) => { process.stderr.write(line); });
  const auditWriter = new BrowserAuditWriter({
    filePath: auditFilePath,
    ...(options.auditMaxBytes !== undefined ? { maxBytes: options.auditMaxBytes } : {}),
    ...(auditStderr !== undefined ? { stderr: auditStderr } : {}),
    ...(options.onAuditEvent !== undefined
      ? {
          onEvent: (event) => {
            if (event.event === "relay_browser_request") {
              options.onAuditEvent?.(event);
            }
          }
        }
      : {})
  });
  const rawWebhookUrl =
    options.challengeWebhookUrl !== undefined
      ? options.challengeWebhookUrl
      : readEnvWithFallback(CHALLENGE_WEBHOOK_ENV, LEGACY_CHALLENGE_WEBHOOK_ENV, options.env, false);
  const normalizedWebhookUrl = normalizeChallengeWebhookUrl(rawWebhookUrl);
  // Avoid double-notifying when the underlying router already owns a webhook notifier.
  const relayChallengeNotifier =
    normalizedWebhookUrl !== undefined && router.challengeWebhookUrl === undefined
      ? new ChallengeWebhookNotifier({
          url: normalizedWebhookUrl,
          host: hostName,
          ...(options.challengeWebhookFetch !== undefined ? { fetch: options.challengeWebhookFetch } : {}),
          ...(options.challengeWebhookDedupeMs !== undefined ? { dedupeMs: options.challengeWebhookDedupeMs } : {}),
          ...(options.challengeWebhookTimeoutMs !== undefined ? { timeoutMs: options.challengeWebhookTimeoutMs } : {})
        })
      : undefined;

  const notifyIfChallenge = (payload: unknown, target?: string): void => {
    if (relayChallengeNotifier === undefined || !isRecord(payload) || payload.ok !== false) return;
    if (!isRecord(payload.error) || payload.error.code !== "challenge_detected") return;
    const envelope = payload as unknown as AnyEnvelope<unknown>;
    if (!envelope.ok) {
      relayChallengeNotifier.notify(
        envelope.error,
        target ?? (typeof envelope.target === "string" ? envelope.target : undefined),
        hostName
      );
    }
  };
  const info: RelayServerInfo = {
    host: bindHost,
    port: options.port ?? RELAY_DEFAULT_PORT,
    authRequired: token !== undefined,
    evalTokenConfigured: evalToken !== undefined,
    allowInsecureLocalhost,
    hostName,
    version,
    maxBodyBytes
  };

  let boundPort = info.port;

  const surfaces = (): Surface[] => {
    try {
      return typeof router.registeredSurfaces === "function" ? router.registeredSurfaces() : [];
    } catch {
      return [];
    }
  };

  interface DispatchRequestMeta {
    remoteAddr: string;
    caller: string;
    userAgent: string;
    evalAuthorized: boolean;
  }

  const classifyBrowserAudit = (
    pathname: string,
    body: Record<string, unknown>
  ): { isBrowser: boolean; op: string; target: string } => {
    const op = pathname.startsWith("/v1/") ? pathname.slice("/v1/".length) : pathname;
    if (!BROWSER_AUDIT_ROUTES.has(pathname)) {
      return { isBrowser: false, op, target: "" };
    }
    const nested = nestedRequest(body);
    if (pathname === "/v1/targets") {
      const source = isRecord(body.options) ? body.options : (nested ?? body);
      const surface = typeof source.surface === "string" ? source.surface : undefined;
      const registered = surfaces();
      const hitsBrowser =
        surface === "browser" ||
        (surface === undefined && (registered.length === 0 || registered.includes("browser")));
      return { isBrowser: hitsBrowser, op: "targets", target: "browser:*" };
    }
    const direct = typeof body.target === "string" ? body.target : undefined;
    const nestedTarget = nested !== undefined && typeof nested.target === "string" ? nested.target : undefined;
    const target = direct ?? nestedTarget ?? "";
    return { isBrowser: isBrowserTargetString(target), op, target };
  };

  const emitRelayBrowserAudit = (
    meta: DispatchRequestMeta,
    op: string,
    target: string,
    startedAt: number,
    payload: unknown
  ): void => {
    const ok = isRecord(payload) && payload.ok === true;
    const errorCode =
      !ok && isRecord(payload) && isRecord(payload.error) && typeof payload.error.code === "string"
        ? payload.error.code
        : null;
    auditWriter.write({
      ts: new Date().toISOString(),
      event: "relay_browser_request",
      port: boundPort,
      remoteAddr: meta.remoteAddr,
      caller: meta.caller,
      userAgent: meta.userAgent,
      op,
      target,
      durationMs: Math.max(0, Date.now() - startedAt),
      ok,
      errorCode
    });
  };

  const dispatchApi = async (
    method: string,
    pathname: string,
    body: Record<string, unknown>,
    meta: DispatchRequestMeta = {
      remoteAddr: "unknown",
      caller: "unknown",
      userAgent: "",
      evalAuthorized: false
    }
  ): Promise<{ status: number; payload: unknown }> => {
    if (!PROTECTED_ROUTES.has(pathname)) {
      return {
        status: 404,
        payload: toErrorEnvelope(
          new AnyError("not_found", `Unknown relay route ${method} ${pathname}.`, {
            hint: "Use GET /health or POST /v1/{targets,snapshot,act,batch,wait,screenshot,session}."
          })
        )
      };
    }
    if (method !== "POST") {
      return {
        status: 405,
        payload: toErrorEnvelope(
          new AnyError("invalid_argument", `Method ${method} is not allowed for ${pathname}; use POST.`)
        )
      };
    }
    const auditInfo = classifyBrowserAudit(pathname, body);
    const startedAt = Date.now();
    const requestSecurity: ActSecurityPolicy = meta.evalAuthorized
      ? { ...actSecurity, allowEval: true }
      : actSecurity;

    const execute = async (): Promise<{ status: number; payload: unknown }> => {
      const nested = nestedRequest(body);
      let routeTarget: string | undefined;
      try {
        let payload: unknown;
        switch (pathname) {
          case "/v1/targets": {
            const source = isRecord(body.options) ? body.options : (nested ?? body);
            const targetsOptions: TargetsOptions = {};
            if (typeof source.surface === "string") targetsOptions.surface = source.surface as Surface;
            if (typeof source.includeCapabilities === "boolean") {
              targetsOptions.includeCapabilities = source.includeCapabilities;
            }
            payload = await router.targets(targetsOptions);
            break;
          }
          case "/v1/snapshot": {
            const target = targetFromBody(body, nested);
            routeTarget = target;
            const snapshotOptions = optionsFromBody(body, undefined) as SnapshotRequestOptions & {
              sessionId?: string;
            };
            if (nested !== undefined) {
              for (const [key, value] of Object.entries(nested)) {
                if (key === "target" || value === undefined) continue;
                (snapshotOptions as Record<string, unknown>)[key] = value;
              }
            }
            payload = await router.snapshot(target, snapshotOptions);
            break;
          }
          case "/v1/act": {
            const target = targetFromBody(body, nested);
            routeTarget = target;
            const rawActReq = optionsFromBody(body, nested) as unknown as ActRequest & { sessionId?: string };
            let actReq = rawActReq;
            if (rawActReq.stagedFiles !== undefined) {
              if (rawActReq.kind !== "upload") {
                return {
                  status: 200,
                  payload: envelopeError(
                    new AnyError("invalid_argument", 'stagedFiles is only supported for act kind "upload".', {
                      retryable: false,
                      sideEffectDelivered: "no"
                    }),
                    target
                  )
                };
              }
              try {
                const stagedPaths = uploadStager.stageFiles(rawActReq.stagedFiles);
                const { stagedFiles: _discarded, ...rest } = rawActReq;
                const existingPaths = Array.isArray(rawActReq.paths) ? rawActReq.paths : [];
                actReq = { ...rest, paths: [...existingPaths, ...stagedPaths] };
              } catch (error) {
                return { status: 200, payload: envelopeError(error, target) };
              }
            }
            try {
              validateRelayActFields(actReq);
              assertActSecurity(requestSecurity, actReq);
            } catch (error) {
              return { status: 200, payload: envelopeError(error, target) };
            }
            payload = await router.act(target, actReq);
            break;
          }
          case "/v1/batch": {
            const target = targetFromBody(body, nested);
            routeTarget = target;
            const rawBatchReq = optionsFromBody(body, nested) as unknown as BatchRequest & { sessionId?: string };
            let batchReq = rawBatchReq;
            if (Array.isArray(rawBatchReq.steps)) {
              const stagingBudget = { usedBytes: 0 };
              const materializedSteps = [];
              for (const step of rawBatchReq.steps) {
                if (isRecord(step) && step.op === "act" && isRecord(step.request)) {
                  let stepReq = step.request as unknown as ActRequest;
                  if (stepReq.stagedFiles !== undefined) {
                    if (stepReq.kind !== "upload") {
                      return {
                        status: 200,
                        payload: envelopeError(
                          new AnyError("invalid_argument", 'stagedFiles is only supported for act kind "upload".', {
                            retryable: false,
                            sideEffectDelivered: "no"
                          }),
                          target
                        )
                      };
                    }
                    try {
                      const stagedPaths = uploadStager.stageFiles(stepReq.stagedFiles, stagingBudget);
                      const { stagedFiles: _discarded, ...rest } = stepReq;
                      const existingPaths = Array.isArray(stepReq.paths) ? stepReq.paths : [];
                      stepReq = { ...rest, paths: [...existingPaths, ...stagedPaths] };
                    } catch (error) {
                      return { status: 200, payload: envelopeError(error, target) };
                    }
                  }
                  try {
                    validateRelayActFields(stepReq);
                    assertActSecurity(requestSecurity, stepReq);
                  } catch (error) {
                    return { status: 200, payload: envelopeError(error, target) };
                  }
                  materializedSteps.push(stepReq === (step.request as unknown as ActRequest) ? step : { ...step, request: stepReq });
                } else {
                  materializedSteps.push(step);
                }
              }
              batchReq = { ...rawBatchReq, steps: materializedSteps };
            }
            if (typeof router.batch !== "function") {
              return {
                status: 200,
                payload: envelopeError(
                  new AnyError("unsupported_capability", "Relay router does not support POST /v1/batch."),
                  target
                )
              };
            }
            payload = await router.batch(target, batchReq);
            break;
          }
          case "/v1/wait": {
            const target = targetFromBody(body, nested);
            routeTarget = target;
            const waitReq = optionsFromBody(body, nested) as WaitRequest & { sessionId?: string };
            payload = await router.wait(target, waitReq);
            break;
          }
          case "/v1/screenshot": {
            const target = targetFromBody(body, nested);
            routeTarget = target;
            const shotReq = optionsFromBody(body, nested) as ScreenshotRequest & { sessionId?: string };
            payload = await router.screenshot(target, shotReq);
            break;
          }
          case "/v1/session": {
            const sessionReq = { ...body, ...(nested ?? {}) } as unknown as SessionRequest;
            payload = await router.session(sessionReq);
            break;
          }
          default:
            return {
              status: 404,
              payload: toErrorEnvelope(new AnyError("not_found", `Unknown relay route ${method} ${pathname}.`))
            };
        }
        notifyIfChallenge(payload, routeTarget);
        return { status: 200, payload };
      } catch (error) {
        const payload = envelopeError(error, routeTarget);
        notifyIfChallenge(payload, routeTarget);
        return { status: 200, payload };
      }
    };

    const result = await runWithBrowserAuditContext(
      {
        caller: meta.caller,
        triggerOp: auditInfo.op,
        ...(auditInfo.target !== "" ? { triggerTarget: auditInfo.target } : {})
      },
      execute
    );
    if (auditInfo.isBrowser) {
      emitRelayBrowserAudit(meta, auditInfo.op, auditInfo.target, startedAt, result.payload);
    }
    return result;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", "http://relay.invalid");
    const pathname = url.pathname;

    if (method === "GET" && pathname === "/health") {
      const health: RelayHealth = { ok: true, host: hostName, surfaces: surfaces(), version };
      sendJson(res, 200, health, { etag: true }, req);
      return;
    }

    const auth = authorizeHttpRequest(req, token, evalToken);
    if (!auth.authorized) {
      sendJson(res, 401, unauthorizedEnvelope());
      return;
    }

    if (!PROTECTED_ROUTES.has(pathname)) {
      sendJson(
        res,
        404,
        toErrorEnvelope(
          new AnyError("not_found", `Unknown relay route ${method} ${pathname}.`, {
            hint: "Use GET /health or POST /v1/{targets,snapshot,act,batch,wait,screenshot,session}."
          })
        )
      );
      return;
    }

    if (method !== "POST") {
      sendJson(
        res,
        405,
        toErrorEnvelope(
          new AnyError("invalid_argument", `Method ${method} is not allowed for ${pathname}; use POST.`)
        )
      );
      return;
    }

    const readLimit =
      (pathname === "/v1/act" || pathname === "/v1/batch") && actSecurity.uploadDirs.length > 0
        ? Math.max(maxBodyBytes, maxUploadBodyBytes)
        : maxBodyBytes;

    let body: Record<string, unknown>;
    try {
      const { parsed, totalBytes } = await readJsonBody(req, readLimit);
      body = asObjectBody(parsed);
      if (totalBytes > maxBodyBytes && !hasStagedUploadPayload(pathname, body)) {
        throw new AnyError("invalid_argument", `Request body exceeds ${maxBodyBytes} bytes.`);
      }
    } catch (error) {
      const status = error instanceof AnyError && /exceeds/.test(error.message) ? 413 : 400;
      sendJson(res, status, envelopeError(error));
      return;
    }

    const meta: DispatchRequestMeta = {
      remoteAddr: req.socket?.remoteAddress ?? "unknown",
      caller: sanitizeCallerIdentity(firstHeader(req, "x-any-use-caller")) ?? "unknown",
      userAgent: sanitizeCallerIdentity(firstHeader(req, "user-agent")) ?? "",
      evalAuthorized: auth.evalAuthorized
    };
    const result = await dispatchApi("POST", pathname, body, meta);
    sendJson(
      res,
      result.status,
      result.payload,
      pathname === "/v1/targets" && result.status === 200 ? { etag: true } : undefined,
      req
    );
  };

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) sendJson(res, 500, envelopeError(error));
      else res.end();
    });
  });
  server.keepAliveTimeout = RELAY_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = RELAY_HEADERS_TIMEOUT_MS;

  const webSocketEndpoint = attachWebSocketEndpoint(server, {
    authorize: (req: IncomingMessage, url: URL) => {
      const headerToken = extractBearerToken(req.headers.authorization);
      const queryToken = url.searchParams.get("token") ?? undefined;
      const provided = headerToken ?? (queryToken !== undefined && queryToken !== "" ? queryToken : undefined);
      return evaluateAuth(provided, req.socket?.remoteAddress, token, evalToken);
    },
    dispatch: async (path, body, context) => {
      if (path === "/health") {
        const health: RelayHealth = { ok: true, host: hostName, surfaces: surfaces(), version };
        return { status: 200, payload: health };
      }
      return dispatchApi("POST", path, body, {
        remoteAddr: context?.remoteAddr ?? "unknown",
        caller: sanitizeCallerIdentity(context?.caller) ?? "unknown",
        userAgent: sanitizeCallerIdentity(context?.userAgent) ?? "",
        evalAuthorized: context?.evalAuthorized === true
      });
    }
  });

  const addressInfo = (): RelayAddress | null => {
    const raw = server.address();
    if (raw === null || typeof raw === "string") return null;
    const host = raw.address;
    const port = raw.port;
    boundPort = port;
    return { host, port, url: `http://${formatUrlHost(host)}:${port}` };
  };

  const listenAsync = (portOverride?: number, hostOverride?: string): Promise<RelayAddress> => {
    const port = portOverride ?? info.port;
    const host = hostOverride ?? info.host;
    validateTokenPolicy(token, host, allowInsecureLocalhost);
    return new Promise<RelayAddress>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        const address = addressInfo();
        if (address === null) reject(new Error("Relay server did not expose a TCP address."));
        else resolve(address);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
  };

  const closeAsync = (): Promise<void> => {
    uploadStager.close();
    void webSocketEndpoint.close();
    return new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
      server.closeIdleConnections();
    });
  };

  const relayServer = server as RelayHttpServer;
  Object.defineProperty(relayServer, "relayOptions", { value: info, enumerable: true });
  Object.defineProperty(relayServer, "relayWebSocket", { value: webSocketEndpoint, enumerable: true });
  Object.assign(relayServer, { listenAsync, closeAsync, addressInfo });
  return relayServer;
}

/** Create and listen on a relay server, resolving once bound. */
export async function startRelayServer(
  router: RelayRouter,
  options: RelayServerOptions = {}
): Promise<RunningRelayServer> {
  const server = createRelayServer(router, options);
  const address = await server.listenAsync(options.port, options.host);
  return {
    server,
    host: address.host,
    port: address.port,
    url: address.url,
    close: () => server.closeAsync()
  };
}
