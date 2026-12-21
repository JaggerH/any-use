import * as C from "@omni-use/core";
import { OmniError, badArg, compact, errMsg, intErr, isRecord, omniErr, str } from "@omni-use/core";
import { RELAY_DEFAULT_PORT, RELAY_TOKEN_ENV, type RelayHealth } from "./server.js";

export { isOmniErrorCode } from "@omni-use/core";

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
export interface RemoteDriverProxyOptions {
  host?: string;
}
export interface RemoteTargetsOptions extends C.TargetsOptions {
  host?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const isEnv = (v: unknown): v is C.OmniEnvelope<unknown> =>
  isRecord(v) &&
  (v.ok === true || (v.ok === false && isRecord(v.error) && typeof v.error.message === "string"));

const toErr = (r: Record<string, unknown>) =>
  new OmniError(
    C.isOmniErrorCode(r.code) ? r.code : "internal_error",
    str(r.message) ?? "Remote relay error",
    compact({
      retryable: typeof r.retryable === "boolean" ? r.retryable : undefined,
      sideEffectDelivered: C.isSideEffectDelivered(r.sideEffectDelivered)
        ? r.sideEffectDelivered
        : undefined,
      hint: str(r.hint),
    }),
  );

const normEnv = <T>(p: C.OmniEnvelope<T>): C.OmniEnvelope<T> =>
  p.ok
    ? p
    : { ...p, ok: false, error: toErr(p.error as unknown as Record<string, unknown>).toPayload() };

export const envelopeToOmniError = (env: C.OmniEnvelope<unknown>) =>
  env.ok ? null : toErr(env.error as unknown as Record<string, unknown>);

const httpErr = (host: string, status: number, detail: string) => {
  const denied = status === 401 || status === 403;
  return new OmniError(
    denied ? "permission_denied" : "internal_error",
    `Relay "${host}" HTTP ${status} ${detail}`,
    compact({
      retryable: false,
      sideEffectDelivered: "no" as const,
      hint: denied ? "Check bearer token." : undefined,
    }),
  );
};

export class RemoteRelayClient {
  private fetchFn: typeof fetch;
  private defaultToken?: string;
  private timeoutMs: number;

  constructor(private opts: RemoteRelayClientOptions = {}) {
    const src = opts.fetch ?? globalThis.fetch;
    this.fetchFn = (input, init) => src(input, init);
    this.defaultToken =
      (opts.token ?? opts.env?.[RELAY_TOKEN_ENV] ?? process.env[RELAY_TOKEN_ENV]) || undefined;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  private epFor(host: string, call?: RemoteCallOptions): RemoteRelayEndpoint {
    const e = this.opts.hosts?.[host];
    let baseUrl = typeof e === "string" ? e : (e?.baseUrl ?? this.opts.baseUrl);
    const token = call?.token ?? (typeof e === "object" && e.token ? e.token : this.defaultToken);
    if (!baseUrl) {
      const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
      baseUrl = `${this.opts.protocol ?? "http"}://${h}:${this.opts.defaultPort ?? RELAY_DEFAULT_PORT}`;
    }
    return compact({ baseUrl: baseUrl.replace(/\/+$/, ""), token });
  }

  private async reqRaw(
    host: string,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    call?: RemoteCallOptions,
  ): Promise<[number, boolean, unknown]> {
    const ep = this.epFor(host, call);
    const ms = call?.timeoutMs ?? this.timeoutMs;
    const ctrl = new AbortController();
    const timer = ms > 0 ? setTimeout(() => ctrl.abort(), ms) : undefined;
    const onAbort = () => ctrl.abort();
    if (call?.signal)
      call.signal.aborted
        ? ctrl.abort()
        : call.signal.addEventListener("abort", onAbort, { once: true });
    let res: Response;
    let text: string;
    try {
      const headers = compact({
        Accept: "application/json",
        ...this.opts.headers,
        ...(body != null ? { "Content-Type": "application/json" } : {}),
        ...(ep.token ? { Authorization: `Bearer ${ep.token}` } : {}),
      }) as Record<string, string>;
      res = await this.fetchFn(`${ep.baseUrl}${path}`, {
        method,
        headers,
        signal: ctrl.signal,
        ...(body != null ? { body: JSON.stringify(body) } : {}),
      });
      text = await res.text();
    } catch (cause) {
      throw new OmniError(
        "target_offline",
        `Relay "${host}" unreachable at ${ep.baseUrl}: ${errMsg(cause)}`,
        { hint: "Check remote relay.", cause },
      );
    } finally {
      if (timer) clearTimeout(timer);
      call?.signal?.removeEventListener("abort", onAbort);
    }
    if (!text.trim()) return [res.status, res.ok, undefined];
    try {
      return [res.status, res.ok, JSON.parse(text) as unknown];
    } catch {
      if (!res.ok) throw httpErr(host, res.status, "non-JSON body");
      throw intErr(`Relay "${host}" invalid JSON: ${text.slice(0, 200)}`);
    }
  }

  private async post<T>(
    host: string,
    path: string,
    opts: object,
    target?: string,
  ): Promise<C.OmniEnvelope<T>> {
    const { token, timeoutMs, signal, ...body } = opts as Record<string, unknown> &
      RemoteCallOptions;
    const [status, ok, payload] = await this.reqRaw(
      host,
      "POST",
      path,
      target != null ? { ...body, target } : body,
      compact({ token, timeoutMs, signal }),
    );
    if (isEnv(payload)) return normEnv(payload as C.OmniEnvelope<T>);
    if (!ok) throw httpErr(host, status, "no OmniEnvelope");
    throw intErr(`Relay "${host}" non-envelope response.`);
  }

  async health(host = "localhost", call?: RemoteCallOptions): Promise<RelayHealth> {
    const [, ok, p] = await this.reqRaw(host, "GET", "/health", undefined, call);
    if (!ok || !isRecord(p) || p.ok !== true)
      throw omniErr(
        "target_offline",
        `Relay "${host}" failed health check.`,
        "Check relay health.",
      );
    return {
      ok: true,
      host: str(p.host) ?? "",
      surfaces: Array.isArray(p.surfaces) ? (p.surfaces as C.Surface[]) : [],
      version: str(p.version) ?? "",
    };
  }

  targets = (h: string, o: C.TargetsOptions & RemoteCallOptions = {}) =>
    this.post<C.TargetsData>(h, "/v1/targets", o);
  snapshot = (
    h: string,
    t: string,
    o: C.SnapshotRequestOptions & { sessionId?: string } & RemoteCallOptions = {},
  ) => this.post<C.SnapshotEnvelopeData>(h, "/v1/snapshot", o, t);
  act = (h: string, t: string, r: C.ActRequest & { sessionId?: string } & RemoteCallOptions) =>
    this.post<C.ActResult>(h, "/v1/act", r, t);
  wait = (h: string, t: string, r: C.WaitRequest & { sessionId?: string } & RemoteCallOptions) =>
    this.post<C.WaitResult>(h, "/v1/wait", r, t);
  screenshot = (
    h: string,
    t: string,
    r: C.ScreenshotRequest & { sessionId?: string } & RemoteCallOptions = {},
  ) => this.post<C.ScreenshotResult>(h, "/v1/screenshot", r, t);
  session = (h: string, r: C.SessionRequest & RemoteCallOptions) =>
    this.post<C.SessionData>(h, "/v1/session", r);
}

function splitRemote(target: string | C.ParsedTarget): [string, string, string] {
  const parsed = typeof target === "string" ? C.parseTarget(target) : target;
  const full = C.formatTarget(parsed);
  if (!parsed.remote) throw badArg(`Target "${full}" is not remote.`);
  const inner = { ...parsed } as C.ParsedTarget & { remote?: string };
  delete inner.remote;
  return [parsed.remote, C.formatTarget(inner), full];
}

export class RemoteDriverProxy {
  constructor(
    private client: RemoteRelayClient,
    private opts: RemoteDriverProxyOptions = {},
  ) {}

  private async fwd<T>(
    t: string | C.ParsedTarget,
    fn: (h: string, i: string) => Promise<C.OmniEnvelope<T>>,
  ) {
    let errTarget: string | undefined;
    try {
      const [h, inner, full] = splitRemote(t);
      errTarget = full;
      return await fn(h, inner);
    } catch (e) {
      if (!errTarget) {
        try {
          errTarget = typeof t === "string" ? t : C.formatTarget(t);
        } catch {}
      }
      return C.toErrorEnvelope(e, errTarget);
    }
  }

  async targets(opts: RemoteTargetsOptions = {}): Promise<C.OmniEnvelope<C.TargetsData>> {
    const { host = this.opts.host, ...rest } = opts;
    if (!host) return C.toErrorEnvelope(badArg("Remote targets() requires host."));
    try {
      return await this.client.targets(host, rest);
    } catch (e) {
      return C.toErrorEnvelope(e);
    }
  }

  snapshot = (
    t: string | C.ParsedTarget,
    o: C.SnapshotRequestOptions & { sessionId?: string } = {},
  ) => this.fwd(t, (h, i) => this.client.snapshot(h, i, o));
  act = (t: string | C.ParsedTarget, r: C.ActRequest & { sessionId?: string }) =>
    this.fwd(t, (h, i) => this.client.act(h, i, r));
  wait = (t: string | C.ParsedTarget, r: C.WaitRequest & { sessionId?: string }) =>
    this.fwd(t, (h, i) => this.client.wait(h, i, r));
  screenshot = (t: string | C.ParsedTarget, r: C.ScreenshotRequest & { sessionId?: string } = {}) =>
    this.fwd(t, (h, i) => this.client.screenshot(h, i, r));

  async session(req: C.SessionRequest & { host?: string }): Promise<C.OmniEnvelope<C.SessionData>> {
    const { host: explicit, ...rest } = req;
    let host = explicit ?? this.opts.host;
    let errTarget: string | undefined;
    const request = { ...rest } as C.SessionRequest;
    if (request.target != null) {
      try {
        const [h, inner, full] = splitRemote(request.target);
        host = h;
        request.target = inner;
        errTarget = full;
      } catch (e) {
        if (!host) return C.toErrorEnvelope(e, request.target);
        errTarget = request.target;
      }
    }
    if (!host) return C.toErrorEnvelope(badArg("Remote session() requires host."), errTarget);
    try {
      return await this.client.session(host, request);
    } catch (e) {
      return C.toErrorEnvelope(e, errTarget);
    }
  }
}

export const createRemoteDriverProxy = (
  client: RemoteRelayClient,
  opts: RemoteDriverProxyOptions = {},
) => new RemoteDriverProxy(client, opts);
