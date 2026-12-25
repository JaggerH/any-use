import http from "node:http";
import https from "node:https";
import { AnyError } from "@any-use/core";

export class RelayRequestTimeoutError extends Error {
  readonly code = "ETIMEDOUT";
  constructor(readonly timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`);
    this.name = "RelayRequestTimeoutError";
  }
}

export interface KeepAlivePoolOptions {
  keepAliveMsecs?: number;
  maxSockets?: number;
  maxFreeSockets?: number;
}

export interface KeepAliveRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface KeepAliveRawResponse {
  status: number;
  ok: boolean;
  text: string;
  etag?: string;
}

export interface KeepAlivePoolStats {
  freeSockets: number;
  activeRequests: number;
  maxSockets: number;
}

/**
 * Minimal zero-dependency HTTP/HTTPS keep-alive transport pooled through
 * Node's native Agents. Reuses TCP sockets across relay calls (eliminating the
 * cross-machine handshake per request) and tears everything down on close().
 */
export class HttpKeepAlivePool {
  private httpAgent: http.Agent;
  private httpsAgent: https.Agent;
  private active = new Set<http.ClientRequest>();
  private closed = false;
  private maxSockets: number;

  constructor(options: KeepAlivePoolOptions = {}) {
    const keepAliveMsecs = options.keepAliveMsecs ?? 30_000;
    const maxSockets = options.maxSockets ?? 16;
    const maxFreeSockets = options.maxFreeSockets ?? maxSockets;
    this.maxSockets = maxSockets;
    const common = {
      keepAlive: true,
      keepAliveMsecs,
      maxSockets,
      maxFreeSockets,
      scheduling: "lifo" as const
    };
    this.httpAgent = new http.Agent(common);
    this.httpsAgent = new https.Agent(common);
  }

  request(urlString: string, options: KeepAliveRequestOptions = {}): Promise<KeepAliveRawResponse> {
    const url = new URL(urlString);
    const isHttps = url.protocol === "https:";
    if (url.protocol !== "http:" && !isHttps) {
      return Promise.reject(new Error(`Unsupported protocol "${url.protocol}"`));
    }
    const method = (options.method ?? "GET").toUpperCase();
    const bodyBuffer = options.body !== undefined ? Buffer.from(options.body, "utf8") : undefined;
    const headers: http.OutgoingHttpHeaders = { ...(options.headers ?? {}) };
    if (bodyBuffer !== undefined && headers["Content-Length"] === undefined && headers["content-length"] === undefined) {
      headers["Content-Length"] = bodyBuffer.length;
    }
    if (!headers.Connection && !headers.connection) headers.Connection = "keep-alive";

    return new Promise<KeepAliveRawResponse>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        cleanup();
        fn();
      };
      const onAbort = (): void => {
        req.destroy(new Error("This operation was aborted"));
      };
      const cleanup = (): void => {
        this.active.delete(req);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const req = (isHttps ? https : http).request(
        url,
        {
          method,
          headers,
          agent: isHttps ? this.httpsAgent : this.httpAgent
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on("error", (error) => {
            finish(() => reject(error));
          });
          res.on("end", () => {
            const status = res.statusCode ?? 0;
            const text = Buffer.concat(chunks).toString("utf8");
            const etag = typeof res.headers.etag === "string" ? res.headers.etag : undefined;
            finish(() =>
              resolve({
                status,
                ok: status >= 200 && status < 300,
                text,
                ...(etag !== undefined ? { etag } : {})
              })
            );
          });
        }
      );
      this.active.add(req);
      const timeoutMs = options.timeoutMs ?? 0;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          req.destroy(new RelayRequestTimeoutError(timeoutMs));
        }, timeoutMs);
        timer.unref?.();
      }
      if (options.signal !== undefined) {
        if (options.signal.aborted) {
          onAbort();
        } else {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      }
      req.on("error", (error) => {
        finish(() => reject(error));
      });
      if (bodyBuffer !== undefined) req.end(bodyBuffer);
      else req.end();
    });
  }

  /** Destroy all pooled/idle sockets and abort in-flight requests. */
  close(): void {
    if (this.closed) {
      // Still destroy any sockets that may have been created after an earlier close.
      this.httpAgent.destroy();
      this.httpsAgent.destroy();
      return;
    }
    this.closed = true;
    for (const req of this.active) {
      try {
        req.destroy();
      } catch {
        /* already gone */
      }
    }
    this.active.clear();
    for (const agent of [this.httpAgent, this.httpsAgent]) {
      for (const sockets of Object.values(agent.freeSockets)) {
        for (const socket of sockets ?? []) {
          try { socket.destroy(); } catch { /* ignore */ }
        }
      }
      agent.destroy();
    }
  }

  stats(): KeepAlivePoolStats {
    if (this.closed) return { freeSockets: 0, activeRequests: this.active.size, maxSockets: this.maxSockets };
    const free = (agent: http.Agent): number => {
      let count = 0;
      for (const sockets of Object.values(agent.freeSockets)) count += (sockets ?? []).length;
      return count;
    };
    return {
      freeSockets: free(this.httpAgent) + free(this.httpsAgent),
      activeRequests: this.active.size,
      maxSockets: this.maxSockets
    };
  }
}

export interface RelayWebSocketOptions {
  url: string;
  reconnect?: boolean;
  reconnectInitialMs?: number;
  reconnectMaxMs?: number;
  timeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: { status: number; ok: boolean; payload: unknown }) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  sideEffectDelivered: "no" | "maybe" | "yes";
}

export interface RelayChannelResponse {
  status: number;
  ok: boolean;
  payload: unknown;
}

/**
 * Persistent duplex WebSocket channel multiplexing JSON request/response frames
 * over one TCP connection, with optional automatic reconnect + backoff.
 * Uses Node's built-in global WebSocket (no external dependency).
 */
export class RelayWebSocketChannel {
  private ws: WebSocket | null = null;
  private openPromise: Promise<void> | null = null;
  private pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private closed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempts = 0;
  private listeners = new Set<(event: unknown) => void>();
  private connectedCount = 0;

  constructor(private opts: RelayWebSocketOptions) {}

  get isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === 1;
  }

  get connections(): number {
    return this.connectedCount;
  }

  onEvent(listener: (event: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private connect(): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error("WebSocket channel is closed."));
    }
    if (this.isOpen) return Promise.resolve();
    if (this.openPromise !== null) return this.openPromise;
    this.openPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeoutMs = this.opts.timeoutMs ?? 5_000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.opts.url);
      } catch (error) {
        this.openPromise = null;
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const done = (error?: Error): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (error !== undefined) {
          this.openPromise = null;
          reject(error);
        } else {
          resolve();
        }
      };
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          try { ws.close(); } catch { /* ignore */ }
          done(new Error("WebSocket connect timed out"));
        }, timeoutMs);
        timer.unref?.();
      }
      ws.addEventListener("open", () => {
        this.ws = ws;
        this.connectedCount += 1;
        this.reconnectAttempts = 0;
        done();
        this.openPromise = null;
      });
      ws.addEventListener("message", (event: MessageEvent) => {
        this.handleMessage(event.data);
      });
      ws.addEventListener("error", () => {
        done(new Error("WebSocket connection failed"));
      });
      ws.addEventListener("close", () => {
        if (this.ws === ws) this.ws = null;
        this.openPromise = null;
        done(new Error("WebSocket closed before opening"));
        if (!this.closed && this.ws === null) this.scheduleReconnect();
        this.rejectPendingForSocket(ws);
      });
    });
    return this.openPromise;
  }

  private rejectPendingForSocket(ws: WebSocket): void {
    void ws;
    for (const [id, pending] of this.pending) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(
        new AnyError("target_offline", "Relay WebSocket channel closed before the response arrived.", {
          retryable: true,
          sideEffectDelivered: pending.sideEffectDelivered,
          hint: "Check the relay connection and retry."
        })
      );
      this.pending.delete(id);
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.opts.reconnect === false) return;
    if (this.reconnectTimer !== undefined) return;
    const initial = this.opts.reconnectInitialMs ?? 100;
    const max = this.opts.reconnectMaxMs ?? 5_000;
    const delay = Math.min(max, initial * 2 ** Math.min(this.reconnectAttempts, 6));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed) return;
      void this.connect().catch(() => {
        if (!this.closed) this.scheduleReconnect();
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private handleMessage(raw: unknown): void {
    let text: string;
    if (typeof raw === "string") text = raw;
    else if (raw instanceof ArrayBuffer) text = Buffer.from(raw).toString("utf8");
    else if (ArrayBuffer.isView(raw)) text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
    else return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) return;
    const message = parsed as Record<string, unknown>;
    if (message.type === "event") {
      for (const listener of this.listeners) {
        try {
          listener(message);
        } catch {
          /* isolate listeners */
        }
      }
      return;
    }
    const id = typeof message.id === "number" ? message.id : undefined;
    if (id === undefined) return;
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    const status = typeof message.status === "number" ? message.status : 200;
    if (message.error !== undefined) {
      const messageText =
        typeof message.error === "object" && message.error !== null && typeof (message.error as Record<string, unknown>).message === "string"
          ? (message.error as { message: string }).message
          : "Relay WebSocket request failed.";
      pending.reject(new AnyError("internal_error", messageText));
      return;
    }
    pending.resolve({ status, ok: status >= 200 && status < 300, payload: message.payload });
  }

  async request(
    path: string,
    body: Record<string, unknown> = {},
    options: { timeoutMs?: number; signal?: AbortSignal; caller?: string } = {}
  ): Promise<RelayChannelResponse> {
    try {
      await this.connect();
    } catch (error) {
      throw new AnyError("target_offline", `Relay WebSocket is unreachable at ${this.opts.url}: ${error instanceof Error ? error.message : String(error)}`, {
        retryable: true,
        sideEffectDelivered: "no",
        hint: "Check that the relay server is running and reachable, then retry.",
        cause: error
      });
    }
    const ws = this.ws;
    if (ws === null || ws.readyState !== 1) {
      throw new AnyError("target_offline", `Relay WebSocket at ${this.opts.url} is not open.`, {
        retryable: true,
        sideEffectDelivered: "no"
      });
    }
    const id = this.nextId;
    this.nextId = (this.nextId + 1) >>> 0;
    const timeoutMs = options.timeoutMs ?? this.opts.timeoutMs ?? 30_000;
    const sideEffectDelivered = path === "/v1/act" || path === "/v1/batch" ? "maybe" : "no";
    return new Promise<RelayChannelResponse>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const pending: PendingRequest = { resolve, reject, sideEffectDelivered };
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const settleResolve = (value: RelayChannelResponse): void => {
        cleanup();
        resolve(value);
      };
      const settleReject = (error: Error): void => {
        cleanup();
        reject(error);
      };
      pending.resolve = settleResolve;
      pending.reject = settleReject;
      const onAbort = (): void => {
        if (this.pending.delete(id)) {
          settleReject(
            new AnyError("target_offline", "Relay WebSocket request aborted.", {
              retryable: true,
              sideEffectDelivered
            })
          );
        }
      };
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            const isHealth = path === "/health";
            settleReject(
              new AnyError(
                isHealth ? "target_offline" : "wait_timeout",
                `Relay WebSocket request ${path} timed out after ${timeoutMs}ms.`,
                {
                  retryable: true,
                  sideEffectDelivered,
                  ...(isHealth
                    ? {}
                    : {
                        hint: "The relay host may still be online while the remote operation stalled; retry or check relay health."
                      })
                }
              )
            );
          }
        }, timeoutMs);
        timer.unref?.();
      }
      if (options.signal !== undefined) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(id, pending);
      try {
        ws.send(
          JSON.stringify({
            id,
            path,
            body,
            ...(options.caller !== undefined ? { caller: options.caller } : {})
          })
        );
      } catch (error) {
        this.pending.delete(id);
        settleReject(
          new AnyError("target_offline", `Relay WebSocket send failed: ${error instanceof Error ? error.message : String(error)}`, {
            retryable: true,
            sideEffectDelivered
          })
        );
      }
    });
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const ws = this.ws;
    this.ws = null;
    if (ws !== null) {
      try {
        ws.close();
      } catch {
        /* already gone */
      }
      this.rejectPendingForSocket(ws);
    } else {
      this.rejectPendingForSocket({} as WebSocket);
    }
  }
}
