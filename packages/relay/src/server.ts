import { createHash, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { hostname as osHostname } from "node:os";
import * as C from "@omni-use/core";
import { OmniError, badArg, compact, isRecord, omniErr, str } from "@omni-use/core";

export const RELAY_KEEP_ALIVE_TIMEOUT_MS = 120_000;
export const RELAY_HEADERS_TIMEOUT_MS = 125_000;
export const RELAY_DEFAULT_HOST = "127.0.0.1";
export const RELAY_DEFAULT_PORT = 8766;
export const RELAY_SERVER_VERSION = "0.1.0";
export const RELAY_MAX_BODY_BYTES = 5 * 1024 * 1024;
export const RELAY_TOKEN_ENV = "OMNI_USE_RELAY_TOKEN";

export interface RelayRouter {
  registeredSurfaces?(): C.Surface[];
  targets(options?: C.TargetsOptions): Promise<C.OmniEnvelope<unknown>>;
  snapshot(
    target: string,
    options?: C.SnapshotRequestOptions & { sessionId?: string },
  ): Promise<C.OmniEnvelope<unknown>>;
  act(target: string, req: C.ActRequest & { sessionId?: string }): Promise<C.OmniEnvelope<unknown>>;
  wait(
    target: string,
    req: C.WaitRequest & { sessionId?: string },
  ): Promise<C.OmniEnvelope<unknown>>;
  screenshot(
    target: string,
    req?: C.ScreenshotRequest & { sessionId?: string },
  ): Promise<C.OmniEnvelope<unknown>>;
  session(req: C.SessionRequest): Promise<C.OmniEnvelope<unknown>>;
}
export interface RelayServerOptions {
  token?: string;
  host?: string;
  port?: number;
  allowInsecureLocalhost?: boolean;
  hostName?: string;
  version?: string;
  maxBodyBytes?: number;
  env?: NodeJS.ProcessEnv;
}
export interface RelayServerInfo {
  host: string;
  port: number;
  authRequired: boolean;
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
  surfaces: C.Surface[];
  version: string;
}
export interface RelayHttpServer extends http.Server {
  readonly relayOptions: RelayServerInfo;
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

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest();

function checkPolicy(token: string | undefined, host: string, allowInsecure: boolean) {
  if (
    token == null &&
    (!allowInsecure ||
      !LOOPBACK.has(
        host
          .trim()
          .toLowerCase()
          .replace(/^\[|\]$/g, ""),
      ))
  )
    throw omniErr(
      "permission_denied",
      "Relay requires bearer token unless allowInsecureLocalhost on loopback.",
      `Set ${RELAY_TOKEN_ENV} or options.token.`,
    );
}

function isAuth(req: IncomingMessage, token: string | undefined) {
  if (token == null) return true;
  const h = req.headers.authorization;
  const a = typeof h === "string" ? /^Bearer[ \t]+(.+)$/i.exec(h.trim())?.[1]?.trim() : undefined;
  return Boolean(a && timingSafeEqual(sha256(token), sha256(a)));
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json;charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonObj(req: IncomingMessage, maxBytes: number) {
  const text = await C.readHttpBody(req, maxBytes);
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw badArg("Body must be valid JSON.");
  }
  if (parsed == null) return {};
  if (!isRecord(parsed)) throw badArg("Body must be a JSON object.");
  return parsed;
}

function listenHost(args: unknown[]) {
  const a0 = args[0];
  if (isRecord(a0)) return typeof a0.host === "string" ? a0.host : "";
  if (typeof a0 === "number" || (typeof a0 === "string" && /^\d+$/.test(a0))) {
    if (typeof args[1] === "string" && !/^\d+$/.test(args[1])) return args[1];
    if (typeof args[1] === "number" && typeof args[2] === "string") return args[2];
  }
  return "";
}

type RouteFn = (
  b: Record<string, unknown>,
  n?: Record<string, unknown>,
) => Promise<C.OmniEnvelope<unknown>>;

export function createRelayServer(
  router: RelayRouter,
  options: RelayServerOptions = {},
): RelayHttpServer {
  const token =
    (options.token ?? options.env?.[RELAY_TOKEN_ENV] ?? process.env[RELAY_TOKEN_ENV]) || undefined;
  const bindHost = options.host ?? RELAY_DEFAULT_HOST;
  const allowInsecureLocalhost = options.allowInsecureLocalhost === true;
  checkPolicy(token, bindHost, allowInsecureLocalhost);

  const info: RelayServerInfo = {
    host: bindHost,
    port: options.port ?? RELAY_DEFAULT_PORT,
    authRequired: token != null,
    allowInsecureLocalhost,
    hostName: options.hostName ?? osHostname(),
    version: options.version ?? RELAY_SERVER_VERSION,
    maxBodyBytes: options.maxBodyBytes ?? RELAY_MAX_BODY_BYTES,
  };

  const routes: Record<string, RouteFn> = {
    "/v1/targets": (b, n) => {
      const s = isRecord(b.options) ? b.options : (n ?? b);
      return router.targets(
        compact({
          surface: str(s.surface) as C.Surface | undefined,
          includeCapabilities:
            typeof s.includeCapabilities === "boolean" ? s.includeCapabilities : undefined,
        }),
      );
    },
    "/v1/session": (b, n) => router.session({ ...b, ...n } as unknown as C.SessionRequest),
  };
  for (const verb of ["snapshot", "act", "wait", "screenshot"] as const) {
    routes[`/v1/${verb}`] = (b, n) => {
      const target = str(b.target) ?? str(n?.target);
      if (target == null) throw badArg('Requires string "target".');
      const opts: Record<string, unknown> = {};
      for (const src of [b, isRecord(b.options) ? b.options : undefined, n]) {
        if (!src) continue;
        for (const [k, v] of Object.entries(src))
          if (v !== undefined && !/^(?:target|request|req|options)$/.test(k)) opts[k] = v;
      }
      return (
        router[verb] as (t: string, r: Record<string, unknown>) => Promise<C.OmniEnvelope<unknown>>
      )(target, opts);
    };
  }

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const fail = (status: number, e: unknown) => sendJson(res, status, C.toErrorEnvelope(e));
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = new URL(req.url ?? "/", "http://relay.invalid").pathname;
    if (method === "GET" && pathname === "/health") {
      let surfaces: C.Surface[] = [];
      try {
        surfaces = router.registeredSurfaces?.() ?? [];
      } catch {}
      return sendJson(res, 200, { ok: true, host: info.hostName, surfaces, version: info.version });
    }
    if (!isAuth(req, token))
      return fail(
        401,
        omniErr(
          "permission_denied",
          "Missing or invalid bearer token.",
          "Send Authorization: Bearer <token>.",
        ),
      );
    const route = routes[pathname];
    if (!route) return fail(404, omniErr("not_found", `Unknown route ${method} ${pathname}.`));
    if (method !== "POST") return fail(405, badArg(`Method ${method} not allowed.`));
    let body: Record<string, unknown>;
    try {
      body = await readJsonObj(req, info.maxBodyBytes);
    } catch (e) {
      return fail(e instanceof OmniError && /exceeds/.test(e.message) ? 413 : 400, e);
    }
    const nested = isRecord(body.request)
      ? body.request
      : isRecord(body.req)
        ? body.req
        : undefined;
    try {
      sendJson(res, 200, await route(body, nested));
    } catch (e) {
      fail(200, e);
    }
  };

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((e: unknown) =>
      res.headersSent ? res.end() : sendJson(res, 500, C.toErrorEnvelope(e)),
    );
  });
  server.keepAliveTimeout = RELAY_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = RELAY_HEADERS_TIMEOUT_MS;

  const origListen = server.listen.bind(server) as (...args: unknown[]) => http.Server;
  server.listen = ((...args: unknown[]) => (
    checkPolicy(token, listenHost(args), allowInsecureLocalhost),
    origListen(...args)
  )) as typeof server.listen;

  const addressInfo = (): RelayAddress | null => {
    const raw = server.address();
    if (!raw || typeof raw === "string") return null;
    const h =
      raw.address.includes(":") && !raw.address.startsWith("[") ? `[${raw.address}]` : raw.address;
    return { host: raw.address, port: raw.port, url: `http://${h}:${raw.port}` };
  };
  const listenAsync = async (port = info.port, host = info.host) => {
    checkPolicy(token, host, allowInsecureLocalhost);
    await C.listenHttp(server, port, host);
    const addr = addressInfo();
    if (!addr) throw new Error("No TCP address.");
    return addr;
  };
  const relayServer = server as RelayHttpServer;
  Object.defineProperty(relayServer, "relayOptions", { value: info, enumerable: true });
  return Object.assign(relayServer, {
    listenAsync,
    closeAsync: () => C.closeHttp(server),
    addressInfo,
  });
}

export async function startRelayServer(
  router: RelayRouter,
  options: RelayServerOptions = {},
): Promise<RunningRelayServer> {
  const server = createRelayServer(router, options);
  const addr = await server.listenAsync(options.port, options.host);
  return { server, ...addr, close: () => server.closeAsync() };
}
