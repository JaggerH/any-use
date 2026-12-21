import { randomUUID } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z, type ZodRawShape } from "zod";
import * as C from "@omni-use/core";
import { errMsg } from "@omni-use/core";

export const OMNI_MCP_TOOL_NAMES = [
  "omni_targets",
  "omni_snapshot",
  "omni_act",
  "omni_wait",
  "omni_screenshot",
  "omni_session",
] as const;
export type OmniMcpToolName = (typeof OMNI_MCP_TOOL_NAMES)[number];
export const MCP_SERVER_NAME = "omni-use";
export const MCP_SERVER_VERSION = "0.1.0";
export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 8765;
export const DEFAULT_HTTP_PATH = "/mcp";
export const HTTP_KEEP_ALIVE_TIMEOUT_MS = 120_000;
export const HTTP_HEADERS_TIMEOUT_MS = 125_000;

export interface CreateOmniMcpServerOptions {
  name?: string;
  version?: string;
}
export interface McpTextItem {
  type: "text";
  text: string;
}
export interface OmniMcpToolResult {
  [key: string]: unknown;
  content: McpTextItem[];
  isError?: boolean;
}
export interface HttpServerOptions {
  path?: string;
  host?: string;
  port?: number;
}
export interface RunningHttpServer {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

export const envelopeToToolResult = (env: C.OmniEnvelope<unknown>): OmniMcpToolResult => ({
  content: [{ type: "text", text: JSON.stringify(env) }],
  ...(!env.ok ? { isError: true } : {}),
});

const zS = z.string().optional();
const zB = z.boolean().optional();
const zT = z.string();
const zPos = z.number().int().positive().optional();

type ToolDef = readonly [
  OmniMcpToolName,
  string,
  ZodRawShape,
  (r: C.OmniRouter, a: Record<string, unknown>) => Promise<C.OmniEnvelope<unknown>>,
];

const TOOLS: readonly ToolDef[] = [
  [
    "omni_targets",
    "List available Browser, Desktop, Android and iOS targets.",
    {
      surface: z.enum(["browser", "desktop", "android", "ios"]).optional(),
      includeCapabilities: zB,
    },
    (r, a) => r.targets(a as Parameters<C.OmniRouter["targets"]>[0]),
  ],
  [
    "omni_snapshot",
    "Snapshot compact accessibility tree with @eN refs and treeDiff.",
    { target: zT, interactive: zB, query: zS, maxNodes: zPos, fullTree: zB, sessionId: zS },
    (r, { target, ...o }) => r.snapshot(target as string, o),
  ],
  [
    "omni_act",
    "Perform one atomic UI action on a target surface.",
    {
      target: zT,
      kind: zT,
      ref: zS,
      text: zS,
      url: zS,
      key: zS,
      direction: z.enum(["up", "down", "left", "right"]).optional(),
      amount: z.number().optional(),
      foreground: zB,
      sessionId: zS,
    },
    (r, { target, ...req }) =>
      r.act(target as string, req as unknown as C.ActRequest & { sessionId?: string }),
  ],
  [
    "omni_wait",
    "Wait until text appears, disappears (gone), or element is enabled.",
    {
      target: zT,
      text: zS,
      gone: zS,
      enabled: zS,
      timeoutMs: z.number().int().min(0).optional(),
      sessionId: zS,
    },
    (r, { target, ...req }) => r.wait(target as string, req),
  ],
  [
    "omni_screenshot",
    "Capture a base64 screenshot image of the target.",
    { target: zT, fullPage: zB, format: z.enum(["png", "jpeg", "webp"]).optional(), sessionId: zS },
    (r, { target, ...req }) => r.screenshot(target as string, req),
  ],
  [
    "omni_session",
    "Acquire, release, list or check target session leases.",
    {
      op: z.enum(["acquire", "release", "list", "status"]),
      target: zS,
      sessionId: zS,
      owner: zS,
      ttlMs: zPos,
      force: zB,
    },
    (r, a) => r.session(a as unknown as C.SessionRequest),
  ],
];

export function createOmniMcpServer(router: C.OmniRouter, opts: CreateOmniMcpServerOptions = {}) {
  const server = new McpServer({
    name: opts.name ?? MCP_SERVER_NAME,
    version: opts.version ?? MCP_SERVER_VERSION,
  });
  for (const [name, description, inputSchema, run] of TOOLS)
    server.registerTool(name, { title: name, description, inputSchema }, async (args) =>
      envelopeToToolResult(await run(router, args as Record<string, unknown>)),
    );
  return server;
}

export async function startStdioServer(router: C.OmniRouter) {
  const server = createOmniMcpServer(router);
  await server.connect(new StdioServerTransport());
  return server;
}

const send = (
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
) => {
  if (res.headersSent) return void res.end();
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(payload));
};
const rpcErr = (
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers?: Record<string, string>,
) => send(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);

export function createOmniHttpRequestHandler(
  router: C.OmniRouter,
  options: { path?: string } = {},
) {
  const expected = options.path ?? DEFAULT_HTTP_PATH;
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  return async (req: IncomingMessage, res: ServerResponse) => {
    const { pathname } = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (pathname !== expected && pathname !== "/")
      return send(res, 404, { error: "Not found", hint: `Use POST ${expected}` });
    if (!/^(?:POST|GET|DELETE)$/.test(req.method ?? ""))
      return rpcErr(res, 405, -32000, "Method not allowed", { allow: "POST, GET, DELETE" });
    const rawId = req.headers["mcp-session-id"];
    const sid = Array.isArray(rawId) ? rawId[0] : rawId;
    let tr = sid !== undefined ? sessions.get(sid) : undefined;
    if (sid !== undefined && !tr) return rpcErr(res, 404, -32001, "Session not found");
    if (sid === undefined && req.method !== "POST")
      return rpcErr(res, 400, -32000, "Missing mcp-session-id header");
    let body: unknown;
    if (req.method === "POST") {
      try {
        const t = await C.readHttpBody(req, 4 * 1024 * 1024);
        body = t ? (JSON.parse(t) as unknown) : undefined;
      } catch (e) {
        return rpcErr(res, 400, -32700, errMsg(e));
      }
    }
    if (!tr) {
      const created = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (id) => void sessions.set(id, created),
        onsessionclosed: (id) => void sessions.delete(id),
      });
      const prev = created.onclose;
      created.onclose = () => {
        if (created.sessionId) sessions.delete(created.sessionId);
        prev?.();
      };
      await createOmniMcpServer(router).connect(created);
      tr = created;
    }
    try {
      await tr.handleRequest(req, res, body);
    } catch (e) {
      rpcErr(res, sid !== undefined ? 400 : 500, sid !== undefined ? -32700 : -32603, errMsg(e));
    }
  };
}

export function createOmniHttpServer(router: C.OmniRouter, options: HttpServerOptions = {}) {
  const handler = createOmniHttpRequestHandler(router, options);
  const server = http.createServer((req, res) => {
    void handler(req, res).catch((e: unknown) => rpcErr(res, 500, -32603, errMsg(e)));
  });
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
  return server;
}

export async function startHttpServer(
  router: C.OmniRouter,
  options: HttpServerOptions = {},
): Promise<RunningHttpServer> {
  const host = options.host ?? DEFAULT_HTTP_HOST;
  const port = options.port ?? DEFAULT_HTTP_PORT;
  const server = createOmniHttpServer(router, options);
  await C.listenHttp(server, port, host);
  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    server,
    host,
    port: boundPort,
    url: `http://${host}:${boundPort}${options.path ?? DEFAULT_HTTP_PATH}`,
    close: () => C.closeHttp(server, true),
  };
}
