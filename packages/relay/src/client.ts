import {
  OMNI_ERROR_CODES, OmniError, formatTarget, isOmniErrorCode, isSideEffectDelivered, parseTarget, toErrorEnvelope, type ActRequest, type ActResult, type OmniEnvelope,
  type OmniErrorCode, type OmniErrorOptions, type ParsedTarget, type ScreenshotRequest, type ScreenshotResult, type SessionData, type SessionRequest, type SnapshotEnvelopeData, type SnapshotRequestOptions, type Surface, type TargetsData, type TargetsOptions, type WaitRequest, type WaitResult
} from "@omni-use/core";
import { RELAY_DEFAULT_PORT, RELAY_TOKEN_ENV, type RelayHealth } from "./server.js";

export interface RemoteRelayEndpoint {
  baseUrl: string;
  token?: string;
}

export interface RemoteRelayClientOptions {
  baseUrl?: string;
  token?: string;
  hosts?: Record<string, string | RemoteRelayEndpoint>;
  defaultPort?: number;
  protocol?: "http" | "https";
  timeoutMs?: number;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export interface RemoteCallOptions {
  token?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RemoteDriverProxyOptions { host?: string; }

const DEFAULT_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object"
  &&value !== null
  &&!Array.isArray(value); }

export { isOmniErrorCode };

function isEnvelopePayload(value: unknown): value is OmniEnvelope<unknown> { if (!isRecord(value)) return false; if (value.ok === true) return true; return value.ok === false
  &&isRecord(value.error)
  &&typeof value.error.message === "string"; }

/** Normalize an untrusted remote failure envelope into the canonical 16-code taxonomy. */
function normalizeEnvelope<T>(payload: OmniEnvelope<T>): OmniEnvelope<T> {
  if (payload.ok) return payload;
  const raw = payload.error as unknown as Record<string, unknown>;
  const code: OmniErrorCode = isOmniErrorCode(raw.code) ? raw.code : "internal_error";
  const options: OmniErrorOptions = {};
  if (typeof raw.retryable === "boolean") options.retryable = raw.retryable;
  if (isSideEffectDelivered(raw.sideEffectDelivered)) options.sideEffectDelivered = raw.sideEffectDelivered;
  if (typeof raw.hint === "string") options.hint = raw.hint;
    const error = 
    new OmniError(code, typeof raw.message === "string" && raw.message !== "" ? raw.message : "Remote relay error", options).toPayload();
  return { ...payload, ok: false, error };
}

/** Rebuild a structured OmniError from a failure envelope without losing fields. */
export function envelopeToOmniError(envelope: OmniEnvelope<unknown>): OmniError | null {
  if (envelope.ok) return null;
  const normalized = normalizeEnvelope(envelope);
  if (normalized.ok) return null;
  const payload = normalized.error;
  const options: OmniErrorOptions = {
    retryable: payload.retryable, sideEffectDelivered: payload.sideEffectDelivered
  }; if (payload.hint !== undefined) options.hint = payload.hint; return new OmniError(payload.code, payload.message, options);
}

/** HTTP client for a remote omni-use relay. Server envelopes pass through (normalized); transport failures raise target_offline. */
export class RemoteRelayClient {
  private readonly options: RemoteRelayClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultToken: string | undefined
  private readonly timeoutMs: number;

  constructor(options: RemoteRelayClientOptions = {}) {
    this.options = options;
    const fetchSource = options.fetch ?? globalThis.fetch;
    this.fetchImpl = (input, init) => fetchSource(input, init);
    const token = options.token ?? options.env?.[RELAY_TOKEN_ENV] ?? process.env[RELAY_TOKEN_ENV];
    this.defaultToken = token !== undefined && token !== "" ? token : undefined
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private endpointFor(host: string, call?: RemoteCallOptions): RemoteRelayEndpoint {
    const entry = this.options.hosts?.[host];
    let baseUrl = this.options.baseUrl;
    let token = this.defaultToken;
    if (typeof entry === "string") baseUrl = entry;
    else if (entry !== undefined) { baseUrl = entry.baseUrl; if (entry.token !== undefined && entry.token !== "") token = entry.token; }
    if (baseUrl === undefined) {
      const safeHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
      baseUrl = `${this.options.protocol ?? "http"}://${safeHost}:${this.options.defaultPort ?? RELAY_DEFAULT_PORT}`;
    }
    if (call?.token !== undefined) token = call.token;
    const normalized = baseUrl.replace(/\/+$/, "");
    return { baseUrl: normalized, ...(token !== undefined ? { token } : {}) };
  }

  private async requestRaw(
    host: string, method: "GET" | "POST", path: string, body?: unknown, call?: RemoteCallOptions
  ): Promise<{ status: number; ok: boolean; payload: unknown }> {
    const endpoint = this.endpointFor(host, call);
    const url = `${endpoint.baseUrl}${path}`;
    const timeoutMs = call?.timeoutMs ?? this.timeoutMs;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs > 0) timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = (): void => controller.abort();
    if (call?.signal !== undefined) {
      if (call.signal.aborted) controller.abort();
      else call.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const headers: Record<string, string> = {
      Accept: "application/json", ...(this.options.headers ?? {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(endpoint.token !== undefined ? { Authorization: `Bearer ${endpoint.token}` } : {})
    }; let response: Response; let text: string; try {
      response = await this.fetchImpl(url, {
        method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: controller.signal
      }); text = await response.text();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new OmniError("target_offline", `Relay host "${host}" is unreachable at ${endpoint.baseUrl}: ${message}`, {
        retryable: true, sideEffectDelivered: "no", hint: "Check that the remote omni-use relay is running, the host address is reachable, then retry.", cause: error
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      call?.signal?.removeEventListener("abort", onExternalAbort);
    }
    let payload: unknown = undefined
    if (text.trim() !== "") {
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        if (!response.ok) {
          const code: OmniErrorCode = response.status === 401 || response.status === 403 ? "permission_denied" : "internal_error";
          const options: OmniErrorOptions = {
            retryable: false, sideEffectDelivered: "no", ...(code === "permission_denied" ? { hint: "Configure the correct bearer token for this relay host." } : {})
          };
          throw new OmniError(code, `Relay host "${host}" returned HTTP ${response.status} with a non-JSON body.`, options);
        }
        throw new OmniError("internal_error", `Relay host "${host}" returned invalid JSON: ${text.slice(0, 200)}`);
      }
    }
    return { status: response.status, ok: response.ok, payload };
  }

  private async requestEnvelope<T>(
    host: string, path: string, body: Record<string, unknown>, call?: RemoteCallOptions
  ): Promise<OmniEnvelope<T>> {
    const { status, ok, payload } = await this.requestRaw(host, "POST", path, body, call);
    if (isEnvelopePayload(payload)) return normalizeEnvelope(payload as OmniEnvelope<T>); if (!ok) {
      const code: OmniErrorCode = status === 401 || status === 403 ? "permission_denied" : "internal_error";
      const options: OmniErrorOptions = {
        retryable: false, sideEffectDelivered: "no", ...(code === "permission_denied" ? { hint: "Configure the correct bearer token for this relay host." } : {})
      };
      throw new OmniError(code, `Relay host "${host}" returned HTTP ${status} without an OmniEnvelope.`, options);
    }
    throw new OmniError("internal_error", `Relay host "${host}" returned a non-envelope JSON response.`);
  }

  private callOptions(options: RemoteCallOptions): RemoteCallOptions {
    return {
      ...(options.token !== undefined ? { token: options.token } : {}), ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}), ...(options.signal !== undefined ? { signal: options.signal } : {})
    };
  }

  async health(host = "localhost", call?: RemoteCallOptions): Promise<RelayHealth> {
    const { ok, payload } = await this.requestRaw(host, "GET", "/health", undefined, call);
    if (!ok || !isRecord(payload) || payload.ok !== true) {
      throw new OmniError("target_offline", `Relay host "${host}" failed its health check.`, {
        retryable: true, sideEffectDelivered: "no", hint: "Check that the remote omni-use relay is running and healthy."
      });
    }
    return {
      ok: true, host: typeof payload.host === "string" ? payload.host : "", surfaces: Array.isArray(payload.surfaces) ? (payload.surfaces as Surface[]) : [], version: typeof payload.version === "string" ? payload.version : ""
    };
  }

  async targets(host: string, options: TargetsOptions & RemoteCallOptions = {}): Promise<OmniEnvelope<TargetsData>> {
    const { token, timeoutMs, signal, ...protocol } = options;
    const body: Record<string, unknown> = {};
    if (protocol.surface !== undefined) body.surface = protocol.surface;
    if (protocol.includeCapabilities !== undefined) body.includeCapabilities = protocol.includeCapabilities;
    return this.requestEnvelope<TargetsData>(host, "/v1/targets", body, this.callOptions({ token, timeoutMs, signal }));
  }

  async snapshot(host: string, target: string, options: SnapshotRequestOptions & { sessionId?: string } & RemoteCallOptions = {}): Promise<OmniEnvelope<SnapshotEnvelopeData>> {
    const { token, timeoutMs, signal, ...protocol } = options;
    return this.requestEnvelope<SnapshotEnvelopeData>(host, "/v1/snapshot", { ...protocol, target }, this.callOptions({ token, timeoutMs, signal }));
  }

  async act(host: string, target: string, req: ActRequest & { sessionId?: string } & RemoteCallOptions): Promise<OmniEnvelope<ActResult>> {
    const { token, timeoutMs, signal, ...protocol } = req;
    return this.requestEnvelope<ActResult>(host, "/v1/act", { ...protocol, target }, this.callOptions({ token, timeoutMs, signal }));
  }

  async wait(host: string, target: string, req: WaitRequest & { sessionId?: string } & RemoteCallOptions): Promise<OmniEnvelope<WaitResult>> {
    const { token, timeoutMs, signal, ...protocol } = req;
    return this.requestEnvelope<WaitResult>(host, "/v1/wait", { ...protocol, target }, this.callOptions({ token, timeoutMs, signal }));
  }

  async screenshot(host: string, target: string, req: ScreenshotRequest & { sessionId?: string } & RemoteCallOptions = {}): Promise<OmniEnvelope<ScreenshotResult>> {
    const { token, timeoutMs, signal, ...protocol } = req;
    return this.requestEnvelope<ScreenshotResult>(host, "/v1/screenshot", { ...protocol, target }, this.callOptions({ token, timeoutMs, signal }));
  }

  async session(host: string, req: SessionRequest & RemoteCallOptions): Promise<OmniEnvelope<SessionData>> { const { token, timeoutMs, signal, ...protocol } = req; return this.requestEnvelope<SessionData>(host, "/v1/session", { ...protocol }, this.callOptions({ token, timeoutMs, signal })); }
}

interface RemoteTargetParts {
  host: string;
  innerTarget: string;
  remoteTarget: string;
}

function splitRemoteTarget(target: string | ParsedTarget): RemoteTargetParts {
  const parsed = typeof target === "string" ? parseTarget(target) : target;
  const remoteTarget = formatTarget(parsed);
  if (parsed.remote === undefined) {
    throw new OmniError("invalid_argument", `Target "${remoteTarget}" is not remote; expected remote:<host>/<innerTarget>.`, {
      hint: `Prefix the target with remote:<host>/, e.g. remote:cortana/${remoteTarget}.`
    });
  }
  const host = parsed.remote; const innerParsed = { ...parsed } as ParsedTarget & { remote?: string };
  delete innerParsed.remote; return { host, innerTarget: formatTarget(innerParsed), remoteTarget };
}

function rawTargetForError(target: string | ParsedTarget): string | undefined {
  if (typeof target === "string") return target; try {
    return formatTarget(target);
  } catch {
    return undefined
  }
}

/** Router-shaped proxy rewriting `remote:<host>/<innerTarget>` requests to the target host relay. */
export class RemoteDriverProxy {
  constructor(
    private readonly client: RemoteRelayClient, private readonly options: RemoteDriverProxyOptions = {}
  ) {}

  private async forward<T>(
    target: string | ParsedTarget, call: (parts: RemoteTargetParts) => Promise<OmniEnvelope<T>>
  ): Promise<OmniEnvelope<T>> {
    let parts: RemoteTargetParts; try {
      parts = splitRemoteTarget(target);
    } catch (error) { return toErrorEnvelope(error, rawTargetForError(target)); }
    try {
      return await call(parts);
    } catch (error) { return toErrorEnvelope(error, parts.remoteTarget); }
  }

  async targets(options: TargetsOptions & { host?: string; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<OmniEnvelope<TargetsData>> {
    const { host: explicitHost, ...rest } = options; const host = explicitHost ?? this.options.host; if (host === undefined) {
      return toErrorEnvelope(
        new OmniError("invalid_argument", "Remote targets() requires a host.", {
          hint: "Pass { host } or configure RemoteDriverProxy(client, { host })."
        })
      );
    }
    try {
      return await this.client.targets(host, rest);
    } catch (error) { return toErrorEnvelope(error); }
  }

  snapshot(target: string | ParsedTarget, opts: SnapshotRequestOptions & { sessionId?: string } = {}): Promise<OmniEnvelope<SnapshotEnvelopeData>> { return this.forward(target, (p) => this.client.snapshot(p.host, p.innerTarget, opts)); }

    act(target: string | ParsedTarget, req: ActRequest & { sessionId?: string }): Promise<OmniEnvelope<ActResult>> {
    return this.forward(target, (p) => this.client.act(p.host, p.innerTarget, req));
  }

    wait(target: string | ParsedTarget, req: WaitRequest & { sessionId?: string }): Promise<OmniEnvelope<WaitResult>> {
    return this.forward(target, (p) => this.client.wait(p.host, p.innerTarget, req));
  }

  screenshot(target: string | ParsedTarget, req: ScreenshotRequest & { sessionId?: string } = {}): Promise<OmniEnvelope<ScreenshotResult>> { return this.forward(target, (p) => this.client.screenshot(p.host, p.innerTarget, req)); }

  async session(req: SessionRequest & { host?: string }): Promise<OmniEnvelope<SessionData>> {
    const { host: explicitHost, ...sessionReq } = req; let host = explicitHost ?? this.options.host; let targetForError: string | undefined
    const request = { ...sessionReq } as SessionRequest; if (request.target !== undefined) {
      try {
        const parts = splitRemoteTarget(request.target);
        host = parts.host;
        request.target = parts.innerTarget;
        targetForError = parts.remoteTarget;
      } catch (error) { if (host === undefined) return toErrorEnvelope(error, request.target); targetForError = request.target; }
    }
    if (host === undefined) {
      return toErrorEnvelope(
        new OmniError("invalid_argument", "Remote session() requires a remote target or host.", {
          hint: "Pass a remote:<host>/<innerTarget> target, { host }, or configure RemoteDriverProxy(client, { host })."
        }), targetForError
      );
    }
    try {
      return await this.client.session(host, request);
    } catch (error) { return toErrorEnvelope(error, targetForError); }
  }
}

export function createRemoteDriverProxy(client: RemoteRelayClient, options: RemoteDriverProxyOptions = {}): RemoteDriverProxy { return new RemoteDriverProxy(client, options); }
