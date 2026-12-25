import { createHash } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Socket } from "node:net";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const MAX_CONNECTIONS = 32;

export interface WebSocketDispatchResult {
  status: number;
  payload: unknown;
}

export interface WebSocketAuthResult {
  authorized: boolean;
  evalAuthorized?: boolean;
}

export interface WebSocketDispatchContext {
  remoteAddr: string;
  caller?: string;
  userAgent?: string;
  evalAuthorized: boolean;
}

export interface WebSocketEndpointOptions {
  /** Return true (or `{ authorized: true, evalAuthorized? }`) when the upgrade request is authorized. */
  authorize(req: IncomingMessage, url: URL): boolean | WebSocketAuthResult;
  /** Execute a routed relay request over the duplex channel. */
  dispatch(
    path: string,
    body: Record<string, unknown>,
    context?: WebSocketDispatchContext
  ): Promise<WebSocketDispatchResult>;
}

export interface WebSocketEndpoint {
  close(): Promise<void>;
  connectionCount(): number;
  broadcast(event: Record<string, unknown>): void;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  return Buffer.concat([header, payload]);
}

interface ConnectionState {
  socket: Socket;
  buffer: Buffer;
  fragments: Buffer[];
  fragmentOpcode: number | null;
  fragmentBytes: number;
  closed: boolean;
  sendText(json: string): void;
  sendFrame(opcode: number, payload: Buffer): void;
  close(code?: number, reason?: string): void;
}

function createConnection(
  socket: Socket,
  dispatch: (
    path: string,
    body: Record<string, unknown>,
    context?: WebSocketDispatchContext
  ) => Promise<WebSocketDispatchResult>,
  baseContext: WebSocketDispatchContext,
  onClosed: () => void
): ConnectionState {
  const state: ConnectionState = {
    socket,
    buffer: Buffer.alloc(0),
    fragments: [],
    fragmentOpcode: null,
    fragmentBytes: 0,
    closed: false,
    sendFrame(opcode: number, payload: Buffer): void {
      if (state.closed || socket.destroyed) return;
      try {
        socket.write(encodeFrame(opcode, payload));
      } catch {
        state.close(1011);
      }
    },
    sendText(json: string): void {
      state.sendFrame(0x1, Buffer.from(json, "utf8"));
    },
    close(code = 1000, reason = ""): void {
      if (state.closed) return;
      state.closed = true;
      const reasonBytes = Buffer.from(reason, "utf8").slice(0, 120);
      const payload = Buffer.alloc(2 + reasonBytes.length);
      payload.writeUInt16BE(code, 0);
      reasonBytes.copy(payload, 2);
      try {
        if (!socket.destroyed) {
          socket.write(encodeFrame(0x8, payload));
          socket.end();
        }
      } catch {
        /* ignore */
      }
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      onClosed();
    }
  };

  const handleMessage = async (text: string): Promise<void> => {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      state.sendText(JSON.stringify({ error: { message: "Invalid JSON WebSocket frame." } }));
      return;
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      state.sendText(JSON.stringify({ error: { message: "WebSocket message must be a JSON object." } }));
      return;
    }
    const record = message as Record<string, unknown>;
    if (record.type === "ping") {
      state.sendText(JSON.stringify({ type: "pong", ...(record.id !== undefined ? { id: record.id } : {}) }));
      return;
    }
    const path = typeof record.path === "string" ? record.path : "";
    const id = record.id;
    if (!path.startsWith("/")) {
      state.sendText(
        JSON.stringify({
          ...(id !== undefined ? { id } : {}),
          status: 400,
          payload: {
            ok: false,
            error: {
              code: "invalid_argument",
              message: 'WebSocket request requires a "path" starting with "/".',
              retryable: false,
              sideEffectDelivered: "no"
            }
          }
        })
      );
      return;
    }
    const rawBody = record.body === undefined ? {} : record.body;
    if (typeof rawBody !== "object" || rawBody === null || Array.isArray(rawBody)) {
      state.sendText(
        JSON.stringify({
          ...(id !== undefined ? { id } : {}),
          status: 400,
          payload: {
            ok: false,
            error: {
              code: "invalid_argument",
              message: 'WebSocket request "body" must be a JSON object.',
              retryable: false,
              sideEffectDelivered: "no"
            }
          }
        })
      );
      return;
    }
    let result: WebSocketDispatchResult;
    const frameCaller = typeof record.caller === "string" && record.caller.trim() !== "" ? record.caller : undefined;
    const callContext: WebSocketDispatchContext = {
      ...baseContext,
      ...(frameCaller !== undefined ? { caller: frameCaller } : {})
    };
    try {
      result = await dispatch(path, rawBody as Record<string, unknown>, callContext);
    } catch (error) {
      result = {
        status: 500,
        payload: {
          ok: false,
          error: {
            code: "internal_error",
            message: error instanceof Error ? error.message : String(error),
            retryable: false,
            sideEffectDelivered: "maybe"
          }
        }
      };
    }
    state.sendText(JSON.stringify({ ...(id !== undefined ? { id } : {}), status: result.status, payload: result.payload }));
  };

  const processBuffer = (): void => {
    while (!state.closed) {
      if (state.buffer.length < 2) return;
      const b0 = state.buffer[0] as number;
      const b1 = state.buffer[1] as number;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (state.buffer.length < 4) return;
        length = state.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (state.buffer.length < 10) return;
        const big = state.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE_BYTES)) {
          state.close(1009, "Message too big");
          return;
        }
        length = Number(big);
        offset = 10;
      }
      if (length > MAX_MESSAGE_BYTES) {
        state.close(1009, "Message too big");
        return;
      }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (state.buffer.length < offset + length) return;
      let payload = state.buffer.subarray(offset, offset + length);
      if (masked) {
        const mask = state.buffer.subarray(maskOffset, maskOffset + 4);
        const unmasked = Buffer.alloc(length);
        for (let i = 0; i < length; i += 1) {
          unmasked[i] = (payload[i] as number) ^ (mask[i % 4] as number);
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      state.buffer = state.buffer.subarray(offset + length);

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        state.close(code);
        return;
      }
      if (opcode === 0x9) {
        state.sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (length > MAX_MESSAGE_BYTES) {
            state.close(1009, "Message too big");
            return;
          }
          void handleMessage(payload.toString("utf8"));
        } else {
          state.fragments = [payload];
          state.fragmentOpcode = opcode;
          state.fragmentBytes = payload.length;
        }
        continue;
      }
      if (opcode === 0x0) {
        if (state.fragmentOpcode === null) {
          state.close(1002, "Unexpected continuation frame");
          return;
        }
        state.fragmentBytes += payload.length;
        if (state.fragmentBytes > MAX_MESSAGE_BYTES) {
          state.close(1009, "Message too big");
          return;
        }
        state.fragments.push(payload);
        if (fin) {
          const combined = Buffer.concat(state.fragments);
          const op = state.fragmentOpcode;
          state.fragments = [];
          state.fragmentOpcode = null;
          state.fragmentBytes = 0;
          if (combined.length > MAX_MESSAGE_BYTES) {
            state.close(1009, "Message too big");
            return;
          }
          if (op === 0x1 || op === 0x2) void handleMessage(combined.toString("utf8"));
        }
        continue;
      }
      state.close(1002, "Unsupported WebSocket opcode");
      return;
    }
  };

  socket.on("data", (chunk: Buffer) => {
    if (state.closed) return;
    state.buffer = state.buffer.length === 0 ? chunk : Buffer.concat([state.buffer, chunk]);
    processBuffer();
  });
  socket.on("error", () => {
    state.close(1011);
  });
  socket.on("close", () => {
    if (!state.closed) {
      state.closed = true;
      onClosed();
    }
  });
  return state;
}

/** Attach a dependency-free RFC 6455 WebSocket endpoint to an HTTP relay server. */
export function attachWebSocketEndpoint(
  server: HttpServer,
  options: WebSocketEndpointOptions
): WebSocketEndpoint {
  const connections = new Set<ConnectionState>();

  const writeHttpRejection = (socket: Socket, statusLine: string): void => {
    try {
      socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch {
      /* ignore */
    }
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  };

  const onUpgrade = (req: IncomingMessage, socket: Socket, head: Buffer): void => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://relay.invalid");
    } catch {
      writeHttpRejection(socket, "400 Bad Request");
      return;
    }
    if (url.pathname !== "/v1/ws") {
      writeHttpRejection(socket, "404 Not Found");
      return;
    }
    if (req.headers.upgrade?.toLowerCase() !== "websocket" || typeof req.headers["sec-websocket-key"] !== "string") {
      writeHttpRejection(socket, "400 Bad Request");
      return;
    }
    const authRaw = options.authorize(req, url);
    const authorized = typeof authRaw === "boolean" ? authRaw : authRaw.authorized;
    const evalAuthorized = typeof authRaw === "boolean" ? false : authRaw.evalAuthorized === true;
    if (!authorized) {
      writeHttpRejection(socket, "401 Unauthorized");
      return;
    }
    if (connections.size >= MAX_CONNECTIONS) {
      writeHttpRejection(socket, "503 Service Unavailable");
      return;
    }
    const key = req.headers["sec-websocket-key"].trim();
    const accept = createHash("sha1").update(key + WS_GUID, "utf8").digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.setNoDelay?.(true);
    const rawCallerHeader = req.headers["x-any-use-caller"];
    const headerCaller = Array.isArray(rawCallerHeader) ? rawCallerHeader[0] : rawCallerHeader;
    const rawUserAgent = req.headers["user-agent"];
    const headerUserAgent = Array.isArray(rawUserAgent) ? rawUserAgent[0] : rawUserAgent;
    const baseContext: WebSocketDispatchContext = {
      remoteAddr: req.socket?.remoteAddress ?? "unknown",
      ...(typeof headerCaller === "string" && headerCaller.trim() !== "" ? { caller: headerCaller } : {}),
      ...(typeof headerUserAgent === "string" ? { userAgent: headerUserAgent } : {}),
      evalAuthorized
    };
    const connection = createConnection(
      socket,
      options.dispatch,
      baseContext,
      () => {
        connections.delete(connection);
      }
    );
    connections.add(connection);
    if (head.length > 0) {
      socket.emit("data", head);
    }
  };

  server.on("upgrade", onUpgrade);

  return {
    close(): Promise<void> {
      server.off("upgrade", onUpgrade);
      for (const connection of [...connections]) {
        connection.close(1001, "Relay server shutting down");
      }
      connections.clear();
      return Promise.resolve();
    },
    connectionCount(): number {
      return connections.size;
    },
    broadcast(event: Record<string, unknown>): void {
      const text = JSON.stringify({ type: "event", ...event });
      for (const connection of connections) connection.sendText(text);
    }
  };
}
