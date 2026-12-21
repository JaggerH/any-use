import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hostname as osHostname } from "node:os";
import {
  OmniError, toErrorEnvelope, type ActRequest, type OmniEnvelope, type ScreenshotRequest, type SessionRequest, type SnapshotRequestOptions, type Surface, type TargetsOptions, type WaitRequest
} from "@omni-use/core";

export const RELAY_KEEP_ALIVE_TIMEOUT_MS = 120_000;
export const RELAY_HEADERS_TIMEOUT_MS = 125_000;
export const RELAY_DEFAULT_HOST = "127.0.0.1";
export const RELAY_DEFAULT_PORT = 8766;
export const RELAY_SERVER_VERSION = "0.1.0";
export const RELAY_MAX_BODY_BYTES = 5 * 1024 * 1024;
export const RELAY_TOKEN_ENV = "OMNI_USE_RELAY_TOKEN";

export interface RelayRouter {
  registeredSurfaces?(): Surface[];
  targets(options?: TargetsOptions): Promise<OmniEnvelope<unknown>>;
  snapshot(target: string, options?: SnapshotRequestOptions & { sessionId?: string }): Promise<OmniEnvelope<unknown>>;
  act(target: string, req: ActRequest & { sessionId?: string }): Promise<OmniEnvelope<unknown>>;
  wait(target: string, req: WaitRequest & { sessionId?: string }): Promise<OmniEnvelope<unknown>>;
  screenshot(target: string, req?: ScreenshotRequest & { sessionId?: string }): Promise<OmniEnvelope<unknown>>;
  session(req: SessionRequest): Promise<OmniEnvelope<unknown>>;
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
  surfaces: Surface[];
  version: string;
}

export interface RelayHttpServer extends http.Server { readonly relayOptions: RelayServerInfo; listenAsync(port?: number, host?: string): Promise<RelayAddress>; closeAsync(): Promise<void>; addressInfo(): RelayAddress | null; }

export interface RunningRelayServer {
  server: RelayHttpServer;
  host: string;
  port: number;
  url: string; close(): Promise<void>;
}

const PROTECTED_ROUTES = new Set(["/v1/targets", "/v1/snapshot", "/v1/act", "/v1/wait", "/v1/screenshot", "/v1/session"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function isLoopbackHost(host: string): boolean { let normalized = host.trim().toLowerCase(); if (normalized.startsWith("[") && normalized.endsWith("]")) normalized = normalized.slice(1, -1); return LOOPBACK_HOSTS.has(normalized); }

function resolveToken(options: RelayServerOptions): string | undefined {
  const raw = options.token ?? options.env?.[RELAY_TOKEN_ENV] ?? process.env[RELAY_TOKEN_ENV];
  return raw !== undefined && raw !== "" ? raw : undefined
}

function validateTokenPolicy(token: string | undefined, host: string, allowInsecureLocalhost: boolean): void {
  if (token !== undefined) return; if (allowInsecureLocalhost !== true || !isLoopbackHost(host)) {
    throw new OmniError(
      "permission_denied", "Relay server requires a bearer token unless allowInsecureLocalhost is true and it is bound to 127.0.0.1 or ::1.",
      {
        retryable: false, sideEffectDelivered: "no",
        hint: `Set ${RELAY_TOKEN_ENV} / options.token, or pass allowInsecureLocalhost: true with host 127.0.0.1 or ::1 for local testing only.`
      }
    );
  }
}

function tokenEquals(expected: string, provided: string): boolean { const a = createHash("sha256").update(expected, "utf8").digest(); const b = createHash("sha256").update(provided, "utf8").digest(); return timingSafeEqual(a, b); }

function extractBearerToken(header: string | undefined): string | undefined {
  if (typeof header !== "string") return undefined
  const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim()); if (match === null) return undefined
  const token = (match[1] as string).trim(); return token === "" ? undefined : token;
}

function isAuthorized(req: IncomingMessage, token: string | undefined): boolean { if (token === undefined) return true; const provided = extractBearerToken(req.headers.authorization); return provided !== undefined && tokenEquals(token, provided); }

function unauthorizedEnvelope(): OmniEnvelope<never> {
  return toErrorEnvelope(
    new OmniError("permission_denied", "Missing or invalid bearer token.", {
      retryable: false, sideEffectDelivered: "no", hint: "Send Authorization: Bearer <token> matching the relay server configuration."
    })
  );
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(body));
  res.setHeader("Cache-Control", "no-store");
  res.end(body);
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object"
  &&value !== null
  &&!Array.isArray(value); }

function asObjectBody(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return {}; if (!isRecord(value)) {
    throw new OmniError("invalid_argument", "Request body must be a JSON object.", {
      hint: 'Send Content-Type: application/json with an object body such as {"target":"desktop:app/Notes"}.'
    });
  }
  return value;
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declared = req.headers["content-length"];
  if (typeof declared === "string" && Number.isFinite(Number(declared)) && Number(declared) > maxBytes) {
    throw new OmniError("invalid_argument", `Request body exceeds ${maxBytes} bytes.`);
  }
  const chunks: Buffer[] = []; let total = 0; let tooLarge = false; for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buffer.length;
    if (total > maxBytes) {
      tooLarge = true; chunks.length = 0;
    } else if (!tooLarge) chunks.push(buffer);
  }
  if (tooLarge) throw new OmniError("invalid_argument", `Request body exceeds ${maxBytes} bytes.`);
  if (total === 0) return {}; const text = Buffer.concat(chunks).toString("utf8").trim(); if (text === "") return {}; try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new OmniError("invalid_argument", "Request body must be valid JSON.", {
      hint: "Ensure the request body is a single JSON object."
    });
  }
}

function nestedRequest(body: Record<string, unknown>): Record<string, unknown> | undefined {
  for (const key of ["request", "req"]) { const value = body[key]; if (isRecord(value)) return value; }
  return undefined
}

function targetFromBody(body: Record<string, unknown>, nested: Record<string, unknown> | undefined): string {
  const target =
    (typeof body.target === "string" ? body.target : undefined) ??
    (nested !== undefined && typeof nested.target === "string" ? nested.target : undefined);
  if (target === undefined) {
    throw new OmniError("invalid_argument", 'Request body requires a string "target".', {
      hint: 'Example: {"target":"desktop:app/Notes"}'
    });
  }
  return target;
}

function optionsFromBody(body: Record<string, unknown>, nested: Record<string, unknown> | undefined): Record<string, unknown> {
  const sources: Record<string, unknown>[] = [body];
  if (isRecord(body.options)) sources.push(body.options);
  if (nested !== undefined) sources.push(nested);
  const options: Record<string, unknown> = {}; for (const source of sources) {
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

/** Extract the host argument from common http.Server.listen overloads. */
function listenHostFromArgs(args: unknown[]): string | undefined {
  const first = args[0]; if (isRecord(first)) return typeof first.host === "string" ? first.host : undefined
    if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    if (typeof args[1] === "string" && !/^\d+$/.test(args[1])) return args[1];
    if (typeof args[1] === "number" && typeof args[2] === "string") return args[2];
  }
  return undefined
}

/**
 * Create a thin HTTP relay in front of an OmniRouter. Exposes the six omni-use
 * verbs as POST JSON endpoints and returns OmniEnvelope JSON for every call.
 */
export function createRelayServer(router: RelayRouter, options: RelayServerOptions = {}): RelayHttpServer {
  const token = resolveToken(options);
  const bindHost = options.host ?? RELAY_DEFAULT_HOST;
  const allowInsecureLocalhost = options.allowInsecureLocalhost === true;
  validateTokenPolicy(token, bindHost, allowInsecureLocalhost);
  const info: RelayServerInfo = {
    host: bindHost, port: options.port ?? RELAY_DEFAULT_PORT, authRequired: token !== undefined, allowInsecureLocalhost, hostName: options.hostName ?? osHostname(), version: options.version ?? RELAY_SERVER_VERSION, maxBodyBytes: options.maxBodyBytes ?? RELAY_MAX_BODY_BYTES
  }; const surfaces = (): Surface[] => {
    try {
      return typeof router.registeredSurfaces === "function" ? router.registeredSurfaces() : [];
    } catch { return []; }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = new URL(req.url ?? "/", "http://relay.invalid").pathname;
        if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, { ok: true, host: info.hostName, surfaces: surfaces(), version: info.version } satisfies RelayHealth);
      return;
    }
    if (!isAuthorized(req, token)) { sendJson(res, 401, unauthorizedEnvelope()); return; }
    if (!PROTECTED_ROUTES.has(pathname)) {
      sendJson(
        res, 404, toErrorEnvelope(
          new OmniError("not_found", `Unknown relay route ${method} ${pathname}.`, {
            hint: "Use GET /health or POST /v1/{targets,snapshot,act,wait,screenshot,session}."
          })
        )
      ); return;
    }
    if (method !== "POST") {
      sendJson(
        res, 405,
        toErrorEnvelope(new OmniError("invalid_argument", `Method ${method} is not allowed for ${pathname}; use POST.`))
      ); return;
    }
    let body: Record<string, unknown>; try {
      body = asObjectBody(await readJsonBody(req, info.maxBodyBytes));
    } catch (error) { const status = error instanceof OmniError && /exceeds/.test(error.message) ? 413 : 400;
    sendJson(res, status, toErrorEnvelope(error));
    return;
    }
    const nested = nestedRequest(body); try {
      switch (pathname) {
        case "/v1/targets": {
          const source = isRecord(body.options) ? body.options : (nested ?? body);
          const targetsOptions: TargetsOptions = {};
          if (typeof source.surface === "string") targetsOptions.surface = source.surface as Surface;
          if (typeof source.includeCapabilities === "boolean") targetsOptions.includeCapabilities = source.includeCapabilities;
          sendJson(res, 200, await router.targets(targetsOptions));
          return;
        }
        case "/v1/snapshot": {
          const target = targetFromBody(body, nested);
          const snapshotOptions = optionsFromBody(body, undefined) as SnapshotRequestOptions & { sessionId?: string };
          if (nested !== undefined) {
            for (const [key, value] of Object.entries(nested)) {
              if (key === "target" || value === undefined) continue;
              (snapshotOptions as Record<string, unknown>)[key] = value;
            }
          }
          sendJson(res, 200, await router.snapshot(target, snapshotOptions)); return;
        }
        case "/v1/act": sendJson(res, 200, await router.act(targetFromBody(body, nested), optionsFromBody(body, nested) as unknown as ActRequest & { sessionId?: string }));
        return;
        case "/v1/wait": sendJson(res, 200, await router.wait(targetFromBody(body, nested), optionsFromBody(body, nested) as unknown as WaitRequest & { sessionId?: string }));
        return;
        case "/v1/screenshot": sendJson(res, 200, await router.screenshot(targetFromBody(body, nested), optionsFromBody(body, nested) as unknown as ScreenshotRequest & { sessionId?: string }));
          return;
        case "/v1/session": sendJson(res, 200, await router.session({ ...body, ...(nested ?? {}) } as unknown as SessionRequest)); return;
        default:
          sendJson(res, 404, toErrorEnvelope(new OmniError("not_found", `Unknown relay route ${method} ${pathname}.`)));
      }
    } catch (error) { sendJson(res, 200, toErrorEnvelope(error)); }
  };

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) sendJson(res, 500, toErrorEnvelope(error));
      else res.end();
    });
  }); server.keepAliveTimeout = RELAY_KEEP_ALIVE_TIMEOUT_MS; server.headersTimeout = RELAY_HEADERS_TIMEOUT_MS;

  // Guard the raw http.Server.listen() method too: any bind host must satisfy token policy.
  const originalListen = server.listen.bind(server) as (...args: unknown[]) => http.Server;
  const guardedListen = (...args: unknown[]): http.Server => {
    const host = listenHostFromArgs(args); validateTokenPolicy(token, host ?? "", allowInsecureLocalhost); return originalListen(...args);
  }; server.listen = guardedListen as typeof server.listen;

  const addressInfo = (): RelayAddress | null => {
    const raw = server.address(); if (raw === null || typeof raw === "string") return null;
    return { host: raw.address, port: raw.port, url: `http://${formatUrlHost(raw.address)}:${raw.port}` };
  }; const listenAsync = (portOverride?: number, hostOverride?: string): Promise<RelayAddress> => {
    const port = portOverride ?? info.port;
    const host = hostOverride ?? info.host;
    validateTokenPolicy(token, host, allowInsecureLocalhost);
    return new Promise<RelayAddress>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening); reject(error);
      }; const onListening = (): void => {
        server.off("error", onError);
        const address = addressInfo();
        if (address === null) reject(new Error("Relay server did not expose a TCP address."));
        else resolve(address);
      }; server.once("error", onError); server.once("listening", onListening); server.listen(port, host);
    });
  }; const closeAsync = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (!server.listening) { resolve(); return; }
      server.close((error) => (error ? reject(error) : resolve())); server.closeIdleConnections();
    });

  const relayServer = server as RelayHttpServer;
  Object.defineProperty(relayServer, "relayOptions", { value: info, enumerable: true });
  Object.assign(relayServer, { listenAsync, closeAsync, addressInfo });
  return relayServer;
}

/** Create and listen on a relay server, resolving once bound. */
export async function startRelayServer(router: RelayRouter, options: RelayServerOptions = {}): Promise<RunningRelayServer> {
  const server = createRelayServer(router, options);
  const address = await server.listenAsync(options.port, options.host);
  return { server, host: address.host, port: address.port, url: address.url, close: () => server.closeAsync() };
}
