import { delimiter } from "node:path";
import {
  ANY_ERROR_CODES,
  ANY_USE_CALLER_HEADER,
  AnyError,
  formatTarget,
  parseTarget,
  prepareRemoteUploadActRequest,
  prepareRemoteUploadBatchRequest,
  readEnvWithFallback,
  resolveCallerIdentity,
  toErrorEnvelope,
  type ActRequest,
  type ActResult,
  type BatchRequest,
  type BatchResult,
  type AnyEnvelope,
  type AnyErrorCode,
  type AnyErrorOptions,
  type ParsedTarget,
  type ScreenshotRequest,
  type ScreenshotResult,
  type SessionData,
  type SessionRequest,
  type SnapshotEnvelopeData,
  type SnapshotRequestOptions,
  type Surface,
  type TargetsData,
  type TargetsOptions,
  type WaitRequest,
  type WaitResult
} from "@any-use/core";
import { LEGACY_RELAY_TOKEN_ENV, RELAY_DEFAULT_PORT, RELAY_TOKEN_ENV, type RelayHealth } from "./server.js";
import { HttpKeepAlivePool, RelayRequestTimeoutError, RelayWebSocketChannel } from "./transport.js";

export interface RemoteRelayEndpoint {
  baseUrl: string;
  token?: string;
}

export interface RemoteRelayClientOptions {
  /** Base URL used for every host unless `hosts[host]` overrides it. */
  baseUrl?: string;
  token?: string;
  /** Per-host endpoints, e.g. `{ cortana: "http://cortana.local:8766" }`. */
  hosts?: Record<string, string | RemoteRelayEndpoint>;
  defaultPort?: number;
  protocol?: "http" | "https";
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** Lightweight caller identity forwarded via `X-Any-Use-Caller` (defaults to ANY_USE_CALLER or `client@<host> (pid=<pid>)`). */
  caller?: string;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** Reuse pooled keep-alive TCP sockets via Node http/https Agents (default true). */
  keepAlive?: boolean;
  /** Keep-alive idle socket interval in ms (default 30000). */
  keepAliveMsecs?: number;
  /** Maximum pooled sockets per origin (default 16). */
  maxSockets?: number;
  /** Short-window dedupe TTL for read-only /health and /v1/targets probes in ms (default 0; ETag revalidation stays on). */
  readCacheTtlMs?: number;
  /** Protected request transport: "http" (default keep-alive) or "websocket" (/v1/ws duplex frames). */
  transport?: "http" | "websocket";
  /** Auto-reconnect the persistent WebSocket channel after disconnects (default true). */
  wsReconnect?: boolean;
  /**
   * Client-side allowed directories for staging existing local files on remote
   * `upload` actions. Providing `uploadDirs` enables local-file staging.
   */
  uploadDirs?: readonly string[];
  /**
   * When true, remote `upload` actions (and batch upload steps) check whether
   * each path exists on the client filesystem: existing local files are
   * validated against client `uploadDirs` and sent as `stagedFiles`, while
   * non-existent paths (e.g. remote Windows paths) pass through unchanged.
   */
  stageLocalUploads?: boolean;
  /** Per-file byte limit for client-side remote upload staging (default 25 MiB). */
  maxUploadFileBytes?: number;
  /** Per-request total byte limit for client-side remote upload staging (default 50 MiB). */
  maxUploadTotalBytes?: number;
}

export interface RemoteCallOptions {
  token?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RemoteDriverProxyOptions {
  /** Host used for host-level calls (`targets`, session list/release) when no target is supplied. */
  host?: string;
}

export const RELAY_DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_TIMEOUT_MS = RELAY_DEFAULT_TIMEOUT_MS;
/** Generous HTTP timeout for /v1/screenshot so server-side capture caps (<=18s) return structured wait_timeout before client abort. */
export const RELAY_SCREENSHOT_TIMEOUT_MS = 40_000;
/** Default HTTP timeout for /v1/snapshot so heavy SPA trees over cross-host relays do not abort prematurely. */
export const RELAY_SNAPSHOT_TIMEOUT_MS = 45_000;
/** Default HTTP timeout for /v1/act so remote actions + post-action snapshots complete cleanly over cross-host relays. */
export const RELAY_ACT_TIMEOUT_MS = 45_000;
/** Minimum HTTP timeout for /v1/act upload operations (cross-host file staging + site CDN upload + post-snapshot). */
export const RELAY_UPLOAD_TIMEOUT_MS = 90_000;

/** Resolve HTTP timeout for /v1/snapshot. */
export function snapshotTimeoutMs(clientTimeoutMs?: number, callTimeoutMs?: number): number {
  if (callTimeoutMs !== undefined) return callTimeoutMs;
  return clientTimeoutMs ?? RELAY_SNAPSHOT_TIMEOUT_MS;
}

/** Resolve HTTP timeout for /v1/act scaled by action kind (upload >= 90s), expectDownload budget, and defaults (45s). */
export function actTimeoutMs(
  req: Pick<ActRequest, "kind" | "stagedFiles" | "expectDownload" | "downloadTimeoutMs">,
  clientTimeoutMs?: number,
  callTimeoutMs?: number
): number {
  if (callTimeoutMs !== undefined) return callTimeoutMs;
  const baseTimeoutMs = clientTimeoutMs ?? RELAY_ACT_TIMEOUT_MS;
  const isUpload =
    req.kind === "upload" || (Array.isArray(req.stagedFiles) && req.stagedFiles.length > 0);
  const uploadFloorMs = isUpload ? RELAY_UPLOAD_TIMEOUT_MS : 0;
  const downloadBudgetMs =
    req.expectDownload === true
      ? Math.min(60_000, Math.max(1, req.downloadTimeoutMs ?? 15_000)) + 20_000
      : 0;
  return Math.max(baseTimeoutMs, uploadFloorMs, downloadBudgetMs);
}

/** Dynamic HTTP timeout for /v1/batch scaled with step count: clamp(30s, 120s, steps * 6s). */
export function batchTimeoutMs(stepCount: number): number {
  const count = Number.isFinite(stepCount) && stepCount > 0 ? Math.trunc(stepCount) : 1;
  return Math.min(120_000, Math.max(DEFAULT_TIMEOUT_MS, count * 6_000));
}

function isRequestTimeoutError(error: unknown, timedOut: boolean): boolean {
  if (timedOut) return true;
  if (error instanceof RelayRequestTimeoutError) return true;
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return true;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT" || code === "ABORT_ERR") return true;
    return /\b(?:request timed out|timed?\s*out)\b/i.test(error.message);
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isAnyErrorCode(value: unknown): value is AnyErrorCode {
  return typeof value === "string" && (ANY_ERROR_CODES as readonly string[]).includes(value);
}

/** @deprecated Use `isAnyErrorCode`. */
export const isOmniErrorCode = isAnyErrorCode;

function isEnvelopePayload(value: unknown): value is AnyEnvelope<unknown> {
  if (!isRecord(value)) return false;
  if (value.ok === true) return true;
  return value.ok === false && isRecord(value.error) && typeof value.error.code === "string";
}

function remotePrefixTarget(host: string, target: unknown): string | undefined {
  if (typeof target !== "string" || target === "" || target.startsWith("remote:")) return undefined;
  return `remote:${host}/${target}`;
}

/**
 * Rewrite local Target URIs inside `/v1/act` results (for example the new tab
 * target returned by `tab-open`) to `remote:<host>/<target>`. The relay server
 * keeps returning local URIs so direct HTTP callers stay unchanged.
 */
function prefixActResultTargets(host: string, envelope: AnyEnvelope<ActResult>): AnyEnvelope<ActResult> {
  if (!envelope.ok || !isRecord(envelope.data)) return envelope;
  const result: Record<string, unknown> = { ...envelope.data };
  let changed = false;
  const direct = remotePrefixTarget(host, result.target);
  if (direct !== undefined) {
    result.target = direct;
    changed = true;
  }
  if (isRecord(result.data)) {
    const nested = remotePrefixTarget(host, result.data.target);
    if (nested !== undefined) {
      result.data = { ...result.data, target: nested };
      changed = true;
    }
  }
  if (!changed) return envelope;
  return { ...envelope, data: result as unknown as ActResult };
}

/** Prefix local target strings inside every batch step result with `remote:<host>/`. */
function prefixBatchResultTargets(host: string, envelope: AnyEnvelope<BatchResult>): AnyEnvelope<BatchResult> {
  if (!envelope.ok || !envelope.data) return envelope;
  let changed = false;
  const results = envelope.data.results.map((step) => {
    if (!step.ok || !isRecord(step.data)) return step;
    const data: Record<string, unknown> = { ...step.data };
    let stepChanged = false;
    const direct = remotePrefixTarget(host, data.target);
    if (direct !== undefined) {
      data.target = direct;
      stepChanged = true;
    }
    if (isRecord(data.data)) {
      const nested = remotePrefixTarget(host, data.data.target);
      if (nested !== undefined) {
        data.data = { ...data.data, target: nested };
        stepChanged = true;
      }
    }
    if (!stepChanged) return step;
    changed = true;
    return { ...step, data };
  });
  if (!changed) return envelope;
  return {
    ...envelope, data: { ...envelope.data, results }
  };
}

/** Rebuild a structured AnyError from a failure envelope without losing fields. */
export function envelopeToAnyError(envelope: AnyEnvelope<unknown>): AnyError | null {
  if (envelope.ok) return null;
  const payload = envelope.error;
  const code: AnyErrorCode = isAnyErrorCode(payload.code) ? payload.code : "internal_error";
  const options: AnyErrorOptions = {
    retryable: payload.retryable,
    sideEffectDelivered: payload.sideEffectDelivered
  };
  if (payload.hint !== undefined) options.hint = payload.hint;
  if (payload.details !== undefined) options.details = payload.details;
  return new AnyError(code, payload.message, options);
}

/** @deprecated Use `envelopeToAnyError`. */
export const envelopeToOmniError = envelopeToAnyError;

/**
 * HTTP client for a remote any-use relay. Server AnyEnvelopes (including
 * failure envelopes) pass through unchanged; transport failures raise
 * `AnyError('target_offline', ...)`.
 */
export class RemoteRelayClient {
  private options: RemoteRelayClientOptions;
  private fetchImpl: typeof fetch;
  private defaultToken: string | undefined;
  private timeoutMs: number;
  private screenshotTimeoutMs: number;
  private useCustomFetch: boolean;
  private pool: HttpKeepAlivePool | null;
  private channels = new Map<string, RelayWebSocketChannel>();
  private etagCache = new Map<string, { etag: string; payload: unknown }>();
  private readCache = new Map<string, { expiresAt: number; value: unknown }>();
  private readCacheTtlMs: number;
  private callerHeader: string;
  private stageLocalUploads: boolean;
  private uploadDirs: string[];
  private maxUploadFileBytes: number | undefined;
  private maxUploadTotalBytes: number | undefined;

  constructor(options: RemoteRelayClientOptions = {}) {
    this.options = options;
    this.stageLocalUploads = options.stageLocalUploads === true || options.uploadDirs !== undefined;
    if (options.uploadDirs !== undefined) {
      this.uploadDirs = options.uploadDirs
        .map((dir) => (typeof dir === "string" ? dir.trim() : ""))
        .filter((dir) => dir.length > 0);
    } else if (this.stageLocalUploads) {
      const rawDirs = readEnvWithFallback("ANY_USE_UPLOAD_DIRS", "OMNI_USE_UPLOAD_DIRS", options.env, false);
      this.uploadDirs =
        typeof rawDirs === "string" && rawDirs.trim() !== ""
          ? rawDirs
              .split(delimiter)
              .map((dir) => dir.trim())
              .filter((dir) => dir.length > 0)
          : [];
    } else {
      this.uploadDirs = [];
    }
    this.maxUploadFileBytes = options.maxUploadFileBytes;
    this.maxUploadTotalBytes = options.maxUploadTotalBytes;
    this.callerHeader = resolveCallerIdentity({
      ...(options.caller !== undefined ? { caller: options.caller } : {}),
      role: "client",
      env: options.env
    });
    const fetchSource = options.fetch ?? globalThis.fetch;
    this.useCustomFetch = options.fetch !== undefined;
    this.fetchImpl = (input, init) => fetchSource(input, init);
    this.pool =
      !this.useCustomFetch && options.keepAlive !== false
        ? new HttpKeepAlivePool({
            ...(options.keepAliveMsecs !== undefined ? { keepAliveMsecs: options.keepAliveMsecs } : {}),
            ...(options.maxSockets !== undefined ? { maxSockets: options.maxSockets } : {})
          })
        : null;
    this.readCacheTtlMs = Math.max(0, options.readCacheTtlMs ?? 0);
    const tokenRaw =
      options.token !== undefined
        ? options.token
        : readEnvWithFallback(RELAY_TOKEN_ENV, LEGACY_RELAY_TOKEN_ENV, options.env, true);
    this.defaultToken = tokenRaw !== undefined && tokenRaw !== "" ? tokenRaw : undefined;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.screenshotTimeoutMs = options.timeoutMs ?? RELAY_SCREENSHOT_TIMEOUT_MS;
  }

  private endpointFor(host: string, call?: RemoteCallOptions): RemoteRelayEndpoint {
    const entry = this.options.hosts?.[host];
    let baseUrl = this.options.baseUrl;
    let token = this.defaultToken;
    if (typeof entry === "string") {
      baseUrl = entry;
    } else if (entry !== undefined) {
      baseUrl = entry.baseUrl;
      if (entry.token !== undefined && entry.token !== "") token = entry.token;
    }
    if (baseUrl === undefined) {
      const safeHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
      baseUrl = `${this.options.protocol ?? "http"}://${safeHost}:${this.options.defaultPort ?? RELAY_DEFAULT_PORT}`;
    }
    if (call?.token !== undefined) token = call.token;
    const normalized = baseUrl.replace(/\/+$/, "");
    return { baseUrl: normalized, ...(token !== undefined ? { token } : {}) };
  }

  private async jsonRequest(
    host: string,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    call?: RemoteCallOptions
  ): Promise<{ status: number; ok: boolean; payload: unknown }> {
    const endpoint = this.endpointFor(host, call);
    const url = `${endpoint.baseUrl}${path}`;
    const timeoutMs = call?.timeoutMs ?? this.timeoutMs;
    const bodyText = body !== undefined ? JSON.stringify(body) : undefined;
    const isReadProbe = path === "/health" || path === "/v1/targets";
    const packedKey = isReadProbe
      ? `${endpoint.baseUrl}|${path}|${bodyText ?? ""}|${endpoint.token !== undefined ? "auth" : "anon"}`
      : undefined;
    if (isReadProbe && this.readCacheTtlMs > 0 && packedKey !== undefined) {
      const cached = this.readCache.get(packedKey);
      if (cached !== undefined && cached.expiresAt > Date.now()) {
        return { status: 200, ok: true, payload: structuredClone(cached.value) };
      }
    }

    if (this.options.transport === "websocket") {
      const channel = await this.openWebSocket(host, call);
      const response = await channel.request(path, (body ?? {}) as Record<string, unknown>, {
        ...(timeoutMs > 0 ? { timeoutMs } : {}),
        ...(call?.signal !== undefined ? { signal: call.signal } : {}),
        caller: this.callerHeader
      });
      return { status: response.status, ok: response.ok, payload: response.payload };
    }

    const customHeaders = this.options.headers ?? {};
    const hasCustomCallerHeader = Object.keys(customHeaders).some(
      (key) => key.toLowerCase() === ANY_USE_CALLER_HEADER.toLowerCase()
    );
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(!hasCustomCallerHeader ? { [ANY_USE_CALLER_HEADER]: this.callerHeader } : {}),
      ...customHeaders,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(endpoint.token !== undefined ? { Authorization: `Bearer ${endpoint.token}` } : {})
    };
    const cachedEtag = packedKey !== undefined ? this.etagCache.get(packedKey) : undefined;
    if (cachedEtag !== undefined) headers["If-None-Match"] = cachedEtag.etag;

    let status: number;
    let ok: boolean;
    let text: string;
    let etag: string | undefined;
    if (this.useCustomFetch) {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
      }
      const onExternalAbort = (): void => controller.abort();
      if (call?.signal !== undefined) {
        if (call.signal.aborted) controller.abort();
        else call.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      try {
        const response = await this.fetchImpl(url, {
          method,
          headers,
          ...(bodyText !== undefined ? { body: bodyText } : {}),
          signal: controller.signal
        });
        text = await response.text();
        status = response.status;
        ok = response.ok;
        etag = response.headers.get("etag") ?? undefined;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (path !== "/health" && isRequestTimeoutError(error, timedOut)) {
          throw new AnyError(
            "wait_timeout",
            `Relay request ${path} on host "${host}" timed out after ${timeoutMs}ms: ${message}`,
            {
              retryable: true,
              sideEffectDelivered: path === "/v1/act" || path === "/v1/batch" ? "maybe" : "no",
              hint: "The relay host may still be online while the remote operation stalled; retry or check relay health.",
              cause: error
            }
          );
        }
        throw new AnyError("target_offline", `Relay host "${host}" is unreachable at ${endpoint.baseUrl}: ${message}`, {
          retryable: true,
          sideEffectDelivered: "no",
          hint: "Check that the remote any-use relay is running, the host address is reachable, then retry.",
          cause: error
        });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        call?.signal?.removeEventListener("abort", onExternalAbort);
      }
    } else {
      const pool = this.pool ?? (this.pool = new HttpKeepAlivePool({
        ...(this.options.keepAliveMsecs !== undefined ? { keepAliveMsecs: this.options.keepAliveMsecs } : {}),
        ...(this.options.maxSockets !== undefined ? { maxSockets: this.options.maxSockets } : {})
      }));
      let raw: { status: number; ok: boolean; text: string; etag?: string };
      try {
        raw = await pool.request(url, {
          method,
          headers,
          ...(bodyText !== undefined ? { body: bodyText } : {}),
          ...(timeoutMs > 0 ? { timeoutMs } : {}),
          ...(call?.signal !== undefined ? { signal: call.signal } : {})
        });
      } catch (error) {
        if (error instanceof AnyError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (path !== "/health" && isRequestTimeoutError(error, false)) {
          throw new AnyError(
            "wait_timeout",
            `Relay request ${path} on host "${host}" timed out after ${timeoutMs}ms: ${message}`,
            {
              retryable: true,
              sideEffectDelivered: path === "/v1/act" || path === "/v1/batch" ? "maybe" : "no",
              hint: "The relay host may still be online while the remote operation stalled; retry or check relay health.",
              cause: error
            }
          );
        }
        throw new AnyError("target_offline", `Relay host "${host}" is unreachable at ${endpoint.baseUrl}: ${message}`, {
          retryable: true,
          sideEffectDelivered: "no",
          hint: "Check that the remote any-use relay is running, the host address is reachable, then retry.",
          cause: error
        });
      }
      status = raw.status;
      ok = raw.ok;
      text = raw.text;
      etag = raw.etag;
    }

    if (status === 304 && cachedEtag !== undefined) {
      if (packedKey !== undefined && this.readCacheTtlMs > 0) {
        this.readCache.set(packedKey, {
          expiresAt: Date.now() + this.readCacheTtlMs,
          value: structuredClone(cachedEtag.payload)
        });
      }
      return { status: 200, ok: true, payload: structuredClone(cachedEtag.payload) };
    }

    let payload: unknown;
    if (text.trim() === "") {
      payload = undefined;
    } else {
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        if (!ok) {
          const code: AnyErrorCode =
            status === 401 || status === 403 ? "permission_denied" : "internal_error";
          const options: AnyErrorOptions = {
            retryable: false,
            sideEffectDelivered: "no",
            ...(code === "permission_denied"
              ? { hint: "Configure the correct bearer token for this relay host." }
              : {})
          };
          throw new AnyError(
            code,
            `Relay host "${host}" returned HTTP ${status} with a non-JSON body.`,
            options
          );
        }
        throw new AnyError(
          "internal_error",
          `Relay host "${host}" returned invalid JSON: ${text.slice(0, 200)}`
        );
      }
    }
    if (packedKey !== undefined && ok && typeof etag === "string") {
      while (this.etagCache.size >= 64) {
        const oldest = this.etagCache.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.etagCache.delete(oldest);
      }
      this.etagCache.set(packedKey, { etag, payload });
      if (this.readCacheTtlMs > 0) {
        while (this.readCache.size >= 64) {
          const oldest = this.readCache.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          this.readCache.delete(oldest);
        }
        this.readCache.set(packedKey, {
          expiresAt: Date.now() + this.readCacheTtlMs,
          value: structuredClone(payload)
        });
      }
    }
    return { status, ok, payload };
  }

  private async requestEnvelope<T>(
    host: string,
    path: string,
    body: Record<string, unknown>,
    call?: RemoteCallOptions
  ): Promise<AnyEnvelope<T>> {
    const { status, ok, payload } = await this.jsonRequest(host, "POST", path, body, call);
    if (isEnvelopePayload(payload)) return payload as AnyEnvelope<T>;
    if (!ok) {
      const code: AnyErrorCode =
        status === 401 || status === 403 ? "permission_denied" : "internal_error";
      const options: AnyErrorOptions = {
        retryable: false,
        sideEffectDelivered: "no",
        ...(code === "permission_denied"
          ? { hint: "Configure the correct bearer token for this relay host." }
          : {})
      };
      throw new AnyError(code, `Relay host "${host}" returned HTTP ${status} without an AnyEnvelope.`, options);
    }
    throw new AnyError("internal_error", `Relay host "${host}" returned a non-envelope JSON response.`);
  }

  async health(host = "localhost", call?: RemoteCallOptions): Promise<RelayHealth> {
    const { ok, payload } = await this.jsonRequest(host, "GET", "/health", undefined, call);
    if (!ok || !isRecord(payload) || payload.ok !== true) {
      throw new AnyError("target_offline", `Relay host "${host}" failed its health check.`, {
        retryable: true,
        sideEffectDelivered: "no",
        hint: "Check that the remote any-use relay is running and healthy."
      });
    }
    const surfaces = Array.isArray(payload.surfaces) ? (payload.surfaces as Surface[]) : [];
    return {
      ok: true,
      host: typeof payload.host === "string" ? payload.host : "",
      surfaces,
      version: typeof payload.version === "string" ? payload.version : ""
    };
  }

  async targets(host: string, options: TargetsOptions & RemoteCallOptions = {}): Promise<AnyEnvelope<TargetsData>> {
    const body: Record<string, unknown> = {};
    if (options.surface !== undefined) body.surface = options.surface;
    if (options.includeCapabilities !== undefined) body.includeCapabilities = options.includeCapabilities;
    return this.requestEnvelope<TargetsData>(host, "/v1/targets", body, options);
  }

  async snapshot(
    host: string,
    target: string,
    options: SnapshotRequestOptions & { sessionId?: string } & RemoteCallOptions = {}
  ): Promise<AnyEnvelope<SnapshotEnvelopeData>> {
    const call: RemoteCallOptions = {
      ...options,
      timeoutMs: snapshotTimeoutMs(this.options.timeoutMs, options.timeoutMs)
    };
    return this.requestEnvelope<SnapshotEnvelopeData>(host, "/v1/snapshot", { ...options, target }, call);
  }

  async act(
    host: string,
    target: string,
    req: ActRequest & { sessionId?: string } & RemoteCallOptions
  ): Promise<AnyEnvelope<ActResult>> {
    let effectiveReq = req;
    if (this.stageLocalUploads) {
      try {
        effectiveReq = prepareRemoteUploadActRequest(req, {
          uploadDirs: this.uploadDirs,
          ...(this.maxUploadFileBytes !== undefined ? { maxFileBytes: this.maxUploadFileBytes } : {}),
          ...(this.maxUploadTotalBytes !== undefined ? { maxTotalBytes: this.maxUploadTotalBytes } : {})
        }) as ActRequest & { sessionId?: string } & RemoteCallOptions;
      } catch (error) {
        return toErrorEnvelope(error, target);
      }
    }
    const call: RemoteCallOptions = {
      ...effectiveReq,
      timeoutMs: actTimeoutMs(effectiveReq, this.options.timeoutMs, effectiveReq.timeoutMs)
    };
    const envelope = await this.requestEnvelope<ActResult>(host, "/v1/act", { ...effectiveReq, target }, call);
    return prefixActResultTargets(host, envelope);
  }

  async batch(
    host: string,
    target: string,
    req: BatchRequest & { sessionId?: string } & RemoteCallOptions
  ): Promise<AnyEnvelope<BatchResult>> {
    let effectiveReq = req;
    if (this.stageLocalUploads) {
      try {
        effectiveReq = prepareRemoteUploadBatchRequest(req, {
          uploadDirs: this.uploadDirs,
          ...(this.maxUploadFileBytes !== undefined ? { maxFileBytes: this.maxUploadFileBytes } : {}),
          ...(this.maxUploadTotalBytes !== undefined ? { maxTotalBytes: this.maxUploadTotalBytes } : {})
        }) as BatchRequest & { sessionId?: string } & RemoteCallOptions;
      } catch (error) {
        return toErrorEnvelope(error, target);
      }
    }
    const stepCount = Array.isArray(effectiveReq.steps) ? effectiveReq.steps.length : 1;
    const hasUpload =
      Array.isArray(effectiveReq.steps) &&
      effectiveReq.steps.some((step) => {
        if (step.op !== "act" || step.request === undefined) return false;
        const actReq = step.request as ActRequest;
        return (
          actReq.kind === "upload" ||
          (Array.isArray(actReq.stagedFiles) && actReq.stagedFiles.length > 0)
        );
      });
    const extraDownloadTimeoutMs = Array.isArray(effectiveReq.steps)
      ? effectiveReq.steps.reduce((acc, step) => {
          if (step.op !== "act" || step.request === undefined) return acc;
          const actReq = step.request as ActRequest;
          if (actReq.expectDownload !== true) return acc;
          return acc + Math.min(60_000, Math.max(1, actReq.downloadTimeoutMs ?? 15_000));
        }, 0)
      : 0;
    const defaultBatchTimeout = Math.min(180_000, batchTimeoutMs(stepCount) + extraDownloadTimeoutMs);
    const uploadFloorMs = hasUpload ? RELAY_UPLOAD_TIMEOUT_MS : 0;
    const call: RemoteCallOptions = {
      ...effectiveReq,
      timeoutMs:
        effectiveReq.timeoutMs ??
        (this.options.timeoutMs !== undefined
          ? Math.max(this.options.timeoutMs, extraDownloadTimeoutMs > 0 ? defaultBatchTimeout : 0, uploadFloorMs)
          : Math.max(defaultBatchTimeout, uploadFloorMs))
    };
    const envelope = await this.requestEnvelope<BatchResult>(host, "/v1/batch", { ...effectiveReq, target }, call);
    return prefixBatchResultTargets(host, envelope);
  }

  async wait(
    host: string,
    target: string,
    req: WaitRequest & { sessionId?: string } & RemoteCallOptions
  ): Promise<AnyEnvelope<WaitResult>> {
    return this.requestEnvelope<WaitResult>(host, "/v1/wait", { ...req, target }, req);
  }

  async screenshot(
    host: string,
    target: string,
    req: ScreenshotRequest & { sessionId?: string } & RemoteCallOptions = {}
  ): Promise<AnyEnvelope<ScreenshotResult>> {
    const call: RemoteCallOptions = {
      ...req,
      timeoutMs: req.timeoutMs ?? this.screenshotTimeoutMs
    };
    return this.requestEnvelope<ScreenshotResult>(host, "/v1/screenshot", { ...req, target }, call);
  }

  async session(host: string, req: SessionRequest & RemoteCallOptions): Promise<AnyEnvelope<SessionData>> {
    return this.requestEnvelope<SessionData>(host, "/v1/session", { ...req }, req);
  }

  /** Open (or reuse) a persistent /v1/ws duplex channel for a relay host. */
  async openWebSocket(host: string, call?: RemoteCallOptions): Promise<RelayWebSocketChannel> {
    const endpoint = this.endpointFor(host, call);
    const key = `${endpoint.baseUrl}|${endpoint.token !== undefined ? "auth" : "anon"}`;
    const existing = this.channels.get(key);
    if (existing !== undefined) return existing;
    const base = new URL(endpoint.baseUrl);
    const wsProtocol = base.protocol === "https:" ? "wss:" : "ws:";
    const path = `${base.pathname.replace(/\/+$/, "")}/v1/ws`;
    const query = endpoint.token !== undefined ? `?token=${encodeURIComponent(endpoint.token)}` : "";
    const channel = new RelayWebSocketChannel({
      url: `${wsProtocol}//${base.host}${path}${query}`,
      timeoutMs: this.timeoutMs,
      ...(this.options.wsReconnect !== undefined ? { reconnect: this.options.wsReconnect } : {})
    });
    this.channels.set(key, channel);
    return channel;
  }

  /** Alias for openWebSocket(). */
  connectWebSocket(host: string, call?: RemoteCallOptions): Promise<RelayWebSocketChannel> {
    return this.openWebSocket(host, call);
  }

  /** Destroy pooled keep-alive sockets, close WebSocket channels and clear read caches. */
  close(): void {
    for (const channel of this.channels.values()) {
      try {
        channel.close();
      } catch {
        /* ignore */
      }
    }
    this.channels.clear();
    this.etagCache.clear();
    this.readCache.clear();
    this.pool?.close();
  }

  /** Diagnostics: pooled socket and channel footprint. */
  poolStats(): { freeSockets: number; activeRequests: number; maxSockets: number; channels: number } {
    const stats = this.pool?.stats() ?? { freeSockets: 0, activeRequests: 0, maxSockets: 0 };
    return { ...stats, channels: this.channels.size };
  }
}

interface RemoteTargetParts {
  host: string;
  innerTarget: string;
  remoteTarget: string;
  innerParsed: ParsedTarget;
}

function splitRemoteTarget(target: string | ParsedTarget): RemoteTargetParts {
  const parsed = typeof target === "string" ? parseTarget(target) : target;
  const remoteTarget = formatTarget(parsed);
  if (parsed.remote === undefined) {
    throw new AnyError("invalid_argument", `Target "${remoteTarget}" is not remote; expected remote:<host>/<innerTarget>.`, {
      hint: `Prefix the target with remote:<host>/, e.g. remote:cortana/${remoteTarget}.`
    });
  }
  const host = parsed.remote;
  const innerParsed = { ...parsed } as ParsedTarget & { remote?: string };
  delete innerParsed.remote;
  return { host, innerTarget: formatTarget(innerParsed), remoteTarget, innerParsed };
}

function rawTargetForError(target: string | ParsedTarget): string | undefined {
  if (typeof target === "string") return target;
  try {
    return formatTarget(target);
  } catch {
    return undefined;
  }
}

/**
 * Router-shaped proxy that rewrites `remote:<host>/<innerTarget>` requests to
 * the target host's relay server and preserves returned AnyEnvelopes.
 */
export class RemoteDriverProxy {
  constructor(
    private readonly client: RemoteRelayClient,
    private readonly options: RemoteDriverProxyOptions = {}
  ) {}

  /** Release pooled connections/sockets owned by the underlying relay client. */
  close(): void {
    this.client.close();
  }

  async targets(options: TargetsOptions & { host?: string; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<AnyEnvelope<TargetsData>> {
    const { host: explicitHost, ...rest } = options;
    const host = explicitHost ?? this.options.host;
    if (host === undefined) {
      return toErrorEnvelope(
        new AnyError("invalid_argument", "Remote targets() requires a host.", {
          hint: "Pass { host } or configure RemoteDriverProxy(client, { host })."
        })
      );
    }
    try {
      return await this.client.targets(host, rest);
    } catch (error) {
      return toErrorEnvelope(error);
    }
  }

  async snapshot(
    target: string | ParsedTarget,
    opts: SnapshotRequestOptions & { sessionId?: string } = {}
  ): Promise<AnyEnvelope<SnapshotEnvelopeData>> {
    let parts: RemoteTargetParts;
    try {
      parts = splitRemoteTarget(target);
    } catch (error) {
      return toErrorEnvelope(error, rawTargetForError(target));
    }
    try {
      return await this.client.snapshot(parts.host, parts.innerTarget, opts);
    } catch (error) {
      return toErrorEnvelope(error, parts.remoteTarget);
    }
  }

  async act(
    target: string | ParsedTarget,
    req: ActRequest & { sessionId?: string }
  ): Promise<AnyEnvelope<ActResult>> {
    let parts: RemoteTargetParts;
    try {
      parts = splitRemoteTarget(target);
    } catch (error) {
      return toErrorEnvelope(error, rawTargetForError(target));
    }
    try {
      return await this.client.act(parts.host, parts.innerTarget, req);
    } catch (error) {
      return toErrorEnvelope(error, parts.remoteTarget);
    }
  }

  async batch(
    target: string | ParsedTarget,
    req: BatchRequest & { sessionId?: string }
  ): Promise<AnyEnvelope<BatchResult>> {
    let parts: RemoteTargetParts;
    try {
      parts = splitRemoteTarget(target);
    } catch (error) {
      return toErrorEnvelope(error, rawTargetForError(target));
    }
    try {
      const envelope = await this.client.batch(parts.host, parts.innerTarget, req);
      return !envelope.ok && envelope.target === parts.innerTarget
        ? { ...envelope, target: parts.remoteTarget }
        : envelope;
    } catch (error) {
      return toErrorEnvelope(error, parts.remoteTarget);
    }
  }

  async wait(
    target: string | ParsedTarget,
    req: WaitRequest & { sessionId?: string }
  ): Promise<AnyEnvelope<WaitResult>> {
    let parts: RemoteTargetParts;
    try {
      parts = splitRemoteTarget(target);
    } catch (error) {
      return toErrorEnvelope(error, rawTargetForError(target));
    }
    try {
      return await this.client.wait(parts.host, parts.innerTarget, req);
    } catch (error) {
      return toErrorEnvelope(error, parts.remoteTarget);
    }
  }

  async screenshot(
    target: string | ParsedTarget,
    req: ScreenshotRequest & { sessionId?: string } = {}
  ): Promise<AnyEnvelope<ScreenshotResult>> {
    let parts: RemoteTargetParts;
    try {
      parts = splitRemoteTarget(target);
    } catch (error) {
      return toErrorEnvelope(error, rawTargetForError(target));
    }
    try {
      return await this.client.screenshot(parts.host, parts.innerTarget, req);
    } catch (error) {
      return toErrorEnvelope(error, parts.remoteTarget);
    }
  }

  async session(req: SessionRequest & { host?: string }): Promise<AnyEnvelope<SessionData>> {
    const { host: explicitHost, ...sessionReq } = req;
    let host = explicitHost ?? this.options.host;
    let targetForError: string | undefined;
    const request = { ...sessionReq } as SessionRequest;
    if (request.target !== undefined) {
      try {
        const parts = splitRemoteTarget(request.target);
        host = parts.host;
        request.target = parts.innerTarget;
        targetForError = parts.remoteTarget;
      } catch (error) {
        if (host === undefined) return toErrorEnvelope(error, request.target);
        targetForError = request.target;
      }
    }
    if (host === undefined) {
      return toErrorEnvelope(
        new AnyError("invalid_argument", "Remote session() requires a remote target or host.", {
          hint: "Pass a remote:<host>/<innerTarget> target, { host }, or configure RemoteDriverProxy(client, { host })."
        }),
        targetForError
      );
    }
    try {
      return await this.client.session(host, request);
    } catch (error) {
      return toErrorEnvelope(error, targetForError);
    }
  }
}

export function createRemoteDriverProxy(
  client: RemoteRelayClient,
  options: RemoteDriverProxyOptions = {}
): RemoteDriverProxy {
  return new RemoteDriverProxy(client, options);
}
