import { randomUUID } from "node:crypto";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  assertActSecurity,
  parseTarget,
  resolveServerActSecurity,
  toErrorEnvelope,
  type ActSecurityPolicy,
  type AnyEnvelope,
  type AnyRouter
} from "@any-use/core";

/** The strictly limited set of six MCP tools exposed by any-use. */
export const ANY_MCP_TOOL_NAMES = [
  "any_targets",
  "any_snapshot",
  "any_act",
  "any_wait",
  "any_screenshot",
  "any_session"
] as const;

/** @deprecated Use `ANY_MCP_TOOL_NAMES`. */
export const OMNI_MCP_TOOL_NAMES = ANY_MCP_TOOL_NAMES;

export type AnyMcpToolName = (typeof ANY_MCP_TOOL_NAMES)[number];
/** @deprecated Use `AnyMcpToolName`. */
export type OmniMcpToolName = AnyMcpToolName;

export const MCP_SERVER_NAME = "any-use";
export const MCP_SERVER_VERSION = "0.1.0";
export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 8765;
export const DEFAULT_HTTP_PATH = "/mcp";
export const HTTP_KEEP_ALIVE_TIMEOUT_MS = 120_000;
export const HTTP_HEADERS_TIMEOUT_MS = 125_000;

export interface CreateAnyMcpServerOptions {
  name?: string;
  version?: string;
  /** Default-safe policy for `eval`/`upload`; omitted means deny both. */
  security?: ActSecurityPolicy;
}

/** @deprecated Use `CreateAnyMcpServerOptions`. */
export type CreateOmniMcpServerOptions = CreateAnyMcpServerOptions;

export interface AnyMcpTextContent {
  type: "text";
  text: string;
}

/** @deprecated Use `AnyMcpTextContent`. */
export type OmniMcpTextContent = AnyMcpTextContent;

export interface AnyMcpToolResult {
  [key: string]: unknown;
  content: AnyMcpTextContent[];
  isError?: boolean;
}

/** @deprecated Use `AnyMcpToolResult`. */
export type OmniMcpToolResult = AnyMcpToolResult;

/** Serialize an AnyEnvelope as MCP tool content (and flag failures with isError). */
export function envelopeToToolResult(envelope: AnyEnvelope<unknown>): AnyMcpToolResult {
  const result: AnyMcpToolResult = {
    content: [{ type: "text", text: JSON.stringify(envelope) }]
  };
  if (!envelope.ok) result.isError = true;
  return result;
}

/**
 * Create the any-use MCP server with exactly six tools:
 * any_targets, any_snapshot, any_act, any_wait, any_screenshot, any_session.
 */
export function createAnyMcpServer(router: AnyRouter, options: CreateAnyMcpServerOptions = {}): McpServer {
  const server = new McpServer({
    name: options.name ?? MCP_SERVER_NAME,
    version: options.version ?? MCP_SERVER_VERSION
  });
  const actSecurity = resolveServerActSecurity(options.security);

  server.registerTool(
    "any_targets",
    {
      title: "List controllable targets",
      description:
        "List targets across Browser, Desktop, Android and iOS (optionally filtered by surface). Supports configured remote relay hosts: pass host \"<name>\" to query that relay (Target URIs are prefixed with remote:<name>/) or host \"all\" to aggregate local plus every configured relay host. Returns Target URIs plus a driver capability/permission self-check. Call this first.",
      inputSchema: {
        surface: z.enum(["browser", "desktop", "android", "ios"]).optional().describe("Filter targets to one surface"),
        host: z
          .string()
          .optional()
          .describe("Configured relay host name to query, or \"all\" to aggregate local and every configured relay host"),
        includeCapabilities: z
          .boolean()
          .optional()
          .describe("Include driver capabilities and declared permissions for each surface/target")
      }
    },
    async (args) => {
      const envelope = await router.targets({
        surface: args.surface,
        ...(args.host !== undefined ? { host: args.host } : {}),
        includeCapabilities: args.includeCapabilities
      });
      return envelopeToToolResult(envelope);
    }
  );

  server.registerTool(
    "any_snapshot",
    {
      title: "Snapshot an accessibility tree",
      description:
        "Return the accessibility tree of a Target as compact text with @eN refs for interactive elements. Supports interactive-only filtering, case-insensitive query filtering, maxNodes truncation and incremental treeDiff (use fullTree to force a full tree).",
      inputSchema: {
        target: z.string().describe("Target URI, e.g. browser:chrome:1 or desktop:app/Notes"),
        interactive: z.boolean().optional().describe("Only include interactive elements (plus ancestors)"),
        query: z.string().optional().describe("Case-insensitive text filter; matching nodes keep their ancestors"),
        maxNodes: z.number().int().positive().optional().describe("Maximum node lines before a truncation placeholder"),
        maxDepth: z.number().int().positive().optional().describe("Maximum rendered tree depth (roots are level 1); prunes deeper subtrees"),
        rootRef: z.string().optional().describe("Optional subtree root ref (@eN from the latest snapshot); scans only that element and its descendants"),
        fullTree: z.boolean().optional().describe("Ignore the previous snapshot and return the full tree"),
        noCache: z.boolean().optional().describe("Bypass the in-memory snapshot cache and force a fresh scan"),
        sessionId: z.string().optional().describe("Session lease id when the target is currently leased")
      }
    },
    async (args) => {
      const envelope = await router.snapshot(args.target, {
        interactive: args.interactive,
        query: args.query,
        rootRef: args.rootRef,
        maxNodes: args.maxNodes,
        maxDepth: args.maxDepth,
        fullTree: args.fullTree,
        noCache: args.noCache,
        sessionId: args.sessionId
      });
      return envelopeToToolResult(envelope);
    }
  );

  server.registerTool(
    "any_act",
    {
      title: "Act on a target",
      description:
        "Perform one atomic action on a target using refs from the latest snapshot (or a CSS selector on browser targets): click, dblclick, type, fill, select, check, uncheck, press, key, scroll, navigate, goto, open, focus, hover, tab-open, tab-close, eval or upload. Returns a structured envelope with sideEffectDelivered so failures are never ambiguous.",
      inputSchema: {
        target: z.string().describe("Target URI from any_targets"),
        kind: z
          .string()
          .describe("Action kind: click, dblclick, type, fill, select, check, uncheck, press, key, scroll, navigate, goto, open, focus, hover, tab-open, tab-close, eval, upload"),
        ref: z.string().optional().describe("@eN ref from the latest any_snapshot"),
        text: z
          .string()
          .optional()
          .describe("Text to type/fill/select, or visible-text locator for click/dblclick/hover/focus/check/uncheck/upload"),
        html: z
          .string()
          .optional()
          .describe("Optional rich HTML payload for fill on [contenteditable=\"true\"] editors (sets both text/html and text/plain on synthetic paste DataTransfer)"),
        append: z
          .boolean()
          .optional()
          .describe("When true on fill, do not clear existing editor contents; collapse caret to the end and append cleanly"),
        matchText: z
          .string()
          .optional()
          .describe("Explicit visible-text locator (usable on all browser actions including fill/type/select without colliding with input text)"),
        label: z
          .string()
          .optional()
          .describe("Semantic label locator (<label>, aria-label, aria-labelledby, or visual proximity for unlinked SPA labels)"),
        placeholder: z
          .string()
          .optional()
          .describe("Semantic placeholder locator ([placeholder], [data-placeholder], or custom SPA dropdown placeholder text)"),
        near: z
          .string()
          .optional()
          .describe("Proximity anchor text to locate the nearest interactive control or disambiguate multiple matches"),
        role: z
          .string()
          .optional()
          .describe("Semantic ARIA role locator (e.g. button, link, menuitem, clickable) for browser actions"),
        nth: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("0-based index selecting among visible, non-occluded locator matches (browser)"),
        url: z.string().optional().describe("URL for navigate/goto/open"),
        key: z.string().optional().describe("Key name for press (Enter, Tab, Escape, ...)"),
        direction: z.enum(["up", "down", "left", "right"]).optional().describe("Scroll direction"),
        amount: z.number().optional().describe("Scroll amount in pixels"),
        x: z.number().finite().nonnegative().optional().describe("Window-relative logical x coordinate for click/right-click/scroll without a ref (requires foreground on desktop)"),
        y: z.number().finite().nonnegative().optional().describe("Window-relative logical y coordinate for click/right-click/scroll without a ref (requires foreground on desktop)"),
        expression: z.string().optional().describe("JavaScript expression/script for eval"),
        paths: z.array(z.string()).optional().describe("File paths on the browser host for upload"),
        selector: z.string().optional().describe("Optional CSS selector for browser actions (click, dblclick, hover, focus, fill, type, select, check, uncheck, upload) when no snapshot ref is available"),
        expectDownload: z
          .boolean()
          .optional()
          .describe("When true on browser click/dblclick, monitor downloadDir for newly downloaded files and fail with download_not_triggered if none land"),
        downloadDir: z
          .string()
          .optional()
          .describe("Target download directory on the execution host (defaults to ~/Downloads on the execution host)"),
        downloadTimeoutMs: z
          .number()
          .int()
          .min(1)
          .max(60_000)
          .optional()
          .describe("Download wait timeout in ms when expectDownload is true (default 15000, max 60000)"),
        foreground: z.boolean().optional().describe("Bring the target to the foreground when supported"),
        sessionId: z.string().optional().describe("Session lease id when the target is currently leased")
      }
    },
    async (args) => {
      const req = {
        kind: args.kind,
        ref: args.ref,
        text: args.text,
        html: args.html,
        append: args.append,
        matchText: args.matchText,
        label: args.label,
        placeholder: args.placeholder,
        near: args.near,
        role: args.role,
        nth: args.nth,
        url: args.url,
        key: args.key,
        direction: args.direction,
        amount: args.amount,
        x: args.x,
        y: args.y,
        expression: args.expression,
        paths: args.paths,
        selector: args.selector,
        expectDownload: args.expectDownload,
        downloadDir: args.downloadDir,
        downloadTimeoutMs: args.downloadTimeoutMs,
        foreground: args.foreground,
        sessionId: args.sessionId
      };
      let remoteTarget = false;
      try {
        remoteTarget = parseTarget(args.target).remote !== undefined;
      } catch {
        // Malformed targets keep remoteTarget=false so security fails closed.
      }
      try {
        assertActSecurity(actSecurity, req, { remoteTarget });
      } catch (error) {
        return envelopeToToolResult(toErrorEnvelope(error, args.target));
      }
      const envelope = await router.act(args.target, req);
      return envelopeToToolResult(envelope);
    }
  );

  server.registerTool(
    "any_wait",
    {
      title: "Wait for a condition",
      description:
        "Declaratively wait until text appears, text disappears (gone), an element becomes enabled, a CSS selector matches a visible element, or a bounded settle delay (<=10000ms) elapses. Requires at least one of text, gone, enabled, selector or delayMs.",
      inputSchema: {
        target: z.string().describe("Target URI"),
        text: z.string().optional().describe("Wait until this text appears in the accessibility tree"),
        gone: z.string().optional().describe("Wait until this text disappears from the accessibility tree"),
        enabled: z.string().optional().describe("Ref (@eN) or visible text of an element that must become enabled"),
        selector: z.string().optional().describe("CSS selector to wait for until attached/visible in the DOM (browser)"),
        delayMs: z.number().int().min(0).max(10_000).optional().describe("Bounded lightweight settle delay in ms (<=10000ms)"),
        timeoutMs: z.number().int().min(0).optional().describe("Timeout in milliseconds (default 5000)"),
        sessionId: z.string().optional().describe("Session lease id when the target is currently leased")
      }
    },
    async (args) => {
      const envelope = await router.wait(args.target, {
        text: args.text,
        gone: args.gone,
        enabled: args.enabled,
        selector: args.selector,
        delayMs: args.delayMs,
        timeoutMs: args.timeoutMs,
        sessionId: args.sessionId
      });
      return envelopeToToolResult(envelope);
    }
  );

  server.registerTool(
    "any_screenshot",
    {
      title: "Screenshot a target",
      description:
        "Capture a screenshot of a target and return base64 image data with MIME type and dimensions. Background-only by default (never switches or raises Chrome tabs unless foreground=true is explicitly authorized). Pass annotate=true for opt-in Set-of-Mark @eN boxes (cleaned up automatically).",
      inputSchema: {
        target: z.string().describe("Target URI"),
        fullPage: z.boolean().optional().describe("Capture the full scrollable area when supported"),
        format: z.enum(["png", "jpeg", "webp"]).optional().describe("Image format (default png)"),
        annotate: z.boolean().optional().describe("Opt-in Set-of-Mark overlay drawing numbered @eN boxes during capture (default false)"),
        foreground: z
          .boolean()
          .optional()
          .describe("Allow bringing the target to the foreground when background capture is unavailable (only after explicit user approval)"),
        sessionId: z.string().optional().describe("Session lease id when the target is currently leased")
      }
    },
    async (args) => {
      const envelope = await router.screenshot(args.target, {
        fullPage: args.fullPage,
        format: args.format,
        annotate: args.annotate,
        foreground: args.foreground,
        sessionId: args.sessionId
      });
      return envelopeToToolResult(envelope);
    }
  );

  server.registerTool(
    "any_session",
    {
      title: "Manage target session leases",
      description:
        "Coordinate concurrent agents with session leases: acquire a lease on a target (returns sessionId), release it, list active leases, or check status. Operations on a leased target require the owning sessionId.",
      inputSchema: {
        op: z.enum(["acquire", "release", "list", "status"]).describe("Lease operation"),
        target: z.string().optional().describe("Target URI (required for acquire; optional for release/status)"),
        sessionId: z.string().optional().describe("Existing or requested lease id"),
        owner: z.string().optional().describe("Human/agent label recorded on the lease"),
        ttlMs: z.number().int().positive().optional().describe("Lease time-to-live in milliseconds (default 300000)"),
        foreground: z.boolean().optional().describe("Allow steps in this lease to fall back to foreground when background is unavailable")
      }
    },
    async (args) => {
      const envelope = await router.session({
        op: args.op,
        target: args.target,
        sessionId: args.sessionId,
        owner: args.owner,
        ttlMs: args.ttlMs,
        foreground: args.foreground
      });
      return envelopeToToolResult(envelope);
    }
  );

  return server;
}

/** @deprecated Use `createAnyMcpServer`. */
export const createOmniMcpServer = createAnyMcpServer;

/** Serve the 6-tool MCP server over stdio (default transport for CLI/agents). */
export async function startStdioServer(
  router: AnyRouter,
  options: CreateAnyMcpServerOptions = {}
): Promise<McpServer> {
  const server = createAnyMcpServer(router, options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

export interface AnyHttpHandlerOptions {
  path?: string;
  /** Default-safe policy for `eval`/`upload`; omitted means deny both. */
  security?: ActSecurityPolicy;
}

/** @deprecated Use `AnyHttpHandlerOptions`. */
export type OmniHttpHandlerOptions = AnyHttpHandlerOptions;

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buffer.length;
    if (total > 4 * 1024 * 1024) {
      throw new Error("Request body too large");
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return undefined;
  return JSON.parse(text) as unknown;
}

function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(payload));
}

/**
 * Create a Streamable HTTP request handler for the MCP server. Each initialized
 * MCP session gets its own McpServer + StreamableHTTPServerTransport.
 */
export function createAnyHttpRequestHandler(
  router: AnyRouter,
  options: AnyHttpHandlerOptions = {}
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const expectedPath = options.path ?? DEFAULT_HTTP_PATH;
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: McpServer }>();

  return async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (url.pathname !== expectedPath && url.pathname !== "/") {
      sendJson(res, 404, { error: "Not found", hint: `Use POST ${expectedPath}` });
      return;
    }
    if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
      sendJson(
        res,
        405,
        { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null },
        { allow: "POST, GET, DELETE" }
      );
      return;
    }

    const rawSessionId = req.headers["mcp-session-id"];
    const headerSessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;

    if (headerSessionId !== undefined) {
      const session = sessions.get(headerSessionId);
      if (!session) {
        sendJson(res, 404, {
          jsonrpc: "2.0",
          error: { code: -32001, message: "Session not found" },
          id: null
        });
        return;
      }
      try {
        const parsedBody = req.method === "POST" ? await readJsonBody(req) : undefined;
        await session.transport.handleRequest(req, res, parsedBody);
      } catch (error) {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          error: { code: -32700, message: error instanceof Error ? error.message : "Invalid request" },
          id: null
        });
      }
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad Request: missing mcp-session-id header" },
        id: null
      });
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: error instanceof Error ? error.message : "Invalid JSON body" },
        id: null
      });
      return;
    }

    const server = createAnyMcpServer(router, options.security !== undefined ? { security: options.security } : {});
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (sessionId) => {
        sessions.set(sessionId, { transport, server });
      },
      onsessionclosed: (sessionId) => {
        sessions.delete(sessionId);
      }
    });
    const originalOnClose = transport.onclose;
    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid !== undefined) sessions.delete(sid);
      if (originalOnClose) originalOnClose();
    };
    await server.connect(transport);
    try {
      await transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      sendJson(res, 500, {
        jsonrpc: "2.0",
        error: { code: -32603, message: error instanceof Error ? error.message : "Internal error" },
        id: null
      });
    }
  };
}

/** @deprecated Use `createAnyHttpRequestHandler`. */
export const createOmniHttpRequestHandler = createAnyHttpRequestHandler;

export interface HttpServerOptions extends AnyHttpHandlerOptions {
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

/**
 * Create the Node HTTP server for MCP Streamable HTTP.
 * keepAliveTimeout (120s) and headersTimeout (125s) are set explicitly to avoid
 * 5s idle-connection EOFs from Go net/http clients (e.g. `orca bot tools add`).
 */
export function createAnyHttpServer(router: AnyRouter, options: HttpServerOptions = {}): http.Server {
  const handler = createAnyHttpRequestHandler(router, options);
  const server = http.createServer((req, res) => {
    void handler(req, res).catch((error: unknown) => {
      sendJson(res, 500, {
        jsonrpc: "2.0",
        error: { code: -32603, message: error instanceof Error ? error.message : "Internal error" },
        id: null
      });
    });
  });
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
  return server;
}

/** @deprecated Use `createAnyHttpServer`. */
export const createOmniHttpServer = createAnyHttpServer;

/** Start the MCP Streamable HTTP server and resolve with its bound address. */
export async function startHttpServer(router: AnyRouter, options: HttpServerOptions = {}): Promise<RunningHttpServer> {
  const host = options.host ?? DEFAULT_HTTP_HOST;
  const port = options.port ?? DEFAULT_HTTP_PORT;
  const server = createAnyHttpServer(router, options);
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  const path = options.path ?? DEFAULT_HTTP_PATH;
  const url = `http://${host}:${boundPort}${path}`;
  return {
    server,
    host,
    port: boundPort,
    url,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      })
  };
}
