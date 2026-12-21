import { OmniError } from "@omni-use/core";

/** Minimal standard WebSocket surface used by CdpClient (Node 22 global WebSocket compatible). */
export interface WebSocketLike {
  readonly readyState?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: WebSocketEventLike) => void): void;
  removeEventListener?(type: string, listener: (event: WebSocketEventLike) => void): void;
}

export interface WebSocketEventLike {
  data?: unknown;
  code?: number;
  reason?: string;
  message?: string;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

export type CdpEventListener = (params: Record<string, unknown>, sessionId?: string) => void;

export interface CdpClientOptions {
  wsUrl: string;
  /** Injectable WebSocket constructor (defaults to Node's global WebSocket). */
  WebSocket?: WebSocketConstructor;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface CdpResponseError {
  code?: number;
  message?: string;
  data?: unknown;
}

interface PendingRequest {
  method: string;
  sessionId?: string;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_TIMEOUT_MS = 10_000;

function timeoutError(method: string, timeoutMs: number, kind: "request" | "connect"): OmniError {
  if (kind === "connect") {
    return new OmniError("target_offline", `Timed out connecting to CDP WebSocket after ${timeoutMs}ms.`, {
      retryable: true,
      sideEffectDelivered: "no",
      hint: "Make sure Chrome/Edge native remote debugging is enabled and the DevTools endpoint is still running."
    });
  }
  return new OmniError("internal_error", `CDP request "${method}" timed out after ${timeoutMs}ms.`, {
    retryable: true,
    sideEffectDelivered: "maybe",
    hint: "The browser did not answer in time; take a fresh snapshot before retrying."
  });
}

function closedError(message: string, cause?: unknown): OmniError {
  return new OmniError("target_offline", message, {
    retryable: true,
    sideEffectDelivered: "maybe",
    hint: "The DevTools WebSocket closed; reconnect or pass --cdp-url.",
    ...(cause !== undefined ? { cause } : {})
  });
}

function protocolError(method: string, error: CdpResponseError): OmniError {
  const code = error.code !== undefined ? ` (${error.code})` : "";
  const detail = error.message ?? "unknown CDP error";
  return new OmniError("internal_error", `CDP ${method} failed${code}: ${detail}`, {
    retryable: false,
    sideEffectDelivered: "no",
    hint: "Inspect the browser state and take a fresh snapshot before retrying."
  });
}

function decodeEventData(data: unknown): Promise<string> | string | null {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  if (data !== null && typeof data === "object" && typeof (data as { text?: unknown }).text === "function") {
    return (data as { text: () => Promise<string> }).text().catch(() => "");
  }
  return null;
}

/**
 * Lightweight native CDP WebSocket client: request/response correlation with
 * timeouts, event subscription, and per-target flatten session reuse.
 */
export class CdpClient {
  private readonly wsUrl: string;
  private readonly WebSocketCtor: WebSocketConstructor | undefined;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;

  private ws: WebSocketLike | null = null;
  private wsListeners: Array<{ type: string; listener: (event: WebSocketEventLike) => void }> = [];
  private connectPromise: Promise<void> | null = null;
  private connected = false;
  private closed = false;
  private nextId = 1;

  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Map<string, Set<CdpEventListener>>();
  private readonly closeListeners = new Set<() => void>();
  private readonly sessionsByTarget = new Map<string, string>();
  private readonly targetsBySession = new Map<string, string>();
  private readonly attachingByTarget = new Map<string, Promise<string>>();

  constructor(options: CdpClientOptions) {
    this.wsUrl = options.wsUrl;
    this.WebSocketCtor = options.WebSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  isConnected(): boolean {
    return this.connected && !this.closed && this.ws !== null;
  }

  /** Open the WebSocket. Safe to call once per connection; failures reset for retry. */
  async connect(): Promise<void> {
    if (this.isConnected()) return;
    if (this.connectPromise !== null) return this.connectPromise;
    if (this.closed) {
      throw new OmniError("target_offline", "CDP client has been closed.", {
        retryable: true,
        sideEffectDelivered: "no",
        hint: "Create a new CdpClient to reconnect."
      });
    }
    if (this.WebSocketCtor === undefined) {
      throw new OmniError(
        "target_offline",
        "No standard WebSocket implementation is available in this runtime.",
        {
          retryable: true,
          sideEffectDelivered: "no",
          hint: "Use Node.js 22+ (global WebSocket) or inject a WebSocket constructor."
        }
      );
    }

    const attempt = this.openSocket();
    this.connectPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.connectPromise === attempt) this.connectPromise = null;
    }
  }

  private openSocket(): Promise<void> {
    const WebSocketCtor = this.WebSocketCtor as WebSocketConstructor;
    return new Promise<void>((resolve, reject) => {
      let ws: WebSocketLike;
      try {
        ws = new WebSocketCtor(this.wsUrl);
      } catch (error) {
        reject(closedError(`Unable to open CDP WebSocket at ${this.wsUrl}.`, error));
        return;
      }
      this.ws = ws;

      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanupHandshake = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this.detachSocketListeners();
      };

      const fail = (error: OmniError): void => {
        if (settled) return;
        settled = true;
        cleanupHandshake();
        try {
          ws.close();
        } catch {
          // ignore close failures during handshake
        }
        if (this.ws === ws) this.ws = null;
        reject(error);
      };

      const onOpen = (): void => {
        if (settled) return;
        settled = true;
        cleanupHandshake();
        this.connected = true;
        this.attachRuntimeListeners(ws);
        resolve();
      };
      const onError = (event: WebSocketEventLike): void => {
        fail(closedError(`CDP WebSocket error at ${this.wsUrl}${event.message ? `: ${event.message}` : ""}.`));
      };
      const onClose = (event: WebSocketEventLike): void => {
        fail(closedError(`CDP WebSocket closed before opening${event.reason ? `: ${event.reason}` : ""}.`));
      };

      this.addSocketListener("open", onOpen);
      this.addSocketListener("error", onError);
      this.addSocketListener("close", onClose);

      timer = setTimeout(() => {
        fail(timeoutError("connect", this.connectTimeoutMs, "connect"));
      }, this.connectTimeoutMs);
    });
  }

  private addSocketListener(type: string, listener: (event: WebSocketEventLike) => void): void {
    const ws = this.ws;
    if (ws === null) return;
    ws.addEventListener(type, listener);
    this.wsListeners.push({ type, listener });
  }

  private detachSocketListeners(): void {
    const ws = this.ws;
    if (ws !== null && typeof ws.removeEventListener === "function") {
      for (const item of this.wsListeners) ws.removeEventListener(item.type, item.listener);
    }
    this.wsListeners = [];
  }

  private attachRuntimeListeners(ws: WebSocketLike): void {
    this.wsListeners = [];
    const onMessage = (event: WebSocketEventLike): void => {
      const decoded = decodeEventData(event.data);
      if (decoded === null) return;
      if (typeof decoded === "string") {
        this.handleMessage(decoded);
      } else {
        void decoded.then((text) => this.handleMessage(text)).catch(() => undefined);
      }
    };
    const onClose = (event: WebSocketEventLike): void => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.failAllPending(closedError(`CDP WebSocket closed${event.reason ? `: ${event.reason}` : ""}.`));
      this.emitClose();
    };
    const onError = (event: WebSocketEventLike): void => {
      if (!this.connected) return;
      this.failAllPending(closedError(`CDP WebSocket error${event.message ? `: ${event.message}` : ""}.`));
    };
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onError);
    this.wsListeners = [
      { type: "message", listener: onMessage },
      { type: "close", listener: onClose },
      { type: "error", listener: onError }
    ];
  }

  private handleMessage(raw: string): void {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message === null || typeof message !== "object") return;
    const record = message as {
      id?: unknown;
      method?: unknown;
      params?: unknown;
      sessionId?: unknown;
      result?: unknown;
      error?: CdpResponseError;
    };

    if (typeof record.id === "number") {
      const pending = this.pending.get(record.id);
      if (pending === undefined) return;
      this.pending.delete(record.id);
      clearTimeout(pending.timer);
      if (record.error !== undefined && record.error !== null) {
        if (pending.sessionId !== undefined && /session.*(not found|closed)|no session/i.test(record.error.message ?? "")) {
          this.forgetSession(pending.sessionId);
        }
        pending.reject(protocolError(pending.method, record.error));
      } else {
        pending.resolve(record.result ?? {});
      }
      return;
    }

    if (typeof record.method === "string") {
      const params = (record.params !== null && typeof record.params === "object"
        ? record.params
        : {}) as Record<string, unknown>;
      const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
      if (record.method === "Target.detachedFromTarget") {
        const detached = typeof params.sessionId === "string" ? params.sessionId : undefined;
        if (detached !== undefined) this.forgetSession(detached);
      }
      this.emit(record.method, params, sessionId);
    }
  }

  private emit(method: string, params: Record<string, unknown>, sessionId?: string): void {
    const handlers = this.listeners.get(method);
    if (handlers === undefined) return;
    for (const handler of [...handlers]) {
      try {
        handler(params, sessionId);
      } catch {
        // Event listeners must never break the CDP loop.
      }
    }
  }

  private emitClose(): void {
    for (const listener of [...this.closeListeners]) {
      try {
        listener();
      } catch {
        // ignore
      }
    }
  }

  private failAllPending(error: OmniError): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  private forgetSession(sessionId: string): void {
    const targetId = this.targetsBySession.get(sessionId);
    this.targetsBySession.delete(sessionId);
    if (targetId !== undefined && this.sessionsByTarget.get(targetId) === sessionId) {
      this.sessionsByTarget.delete(targetId);
    }
  }

  /** Register an event listener; returns an unsubscribe function. */
  on(method: string, handler: CdpEventListener): () => void {
    let set = this.listeners.get(method);
    if (set === undefined) {
      set = new Set<CdpEventListener>();
      this.listeners.set(method, set);
    }
    set.add(handler);
    return () => {
      const current = this.listeners.get(method);
      if (current === undefined) return;
      current.delete(handler);
      if (current.size === 0) this.listeners.delete(method);
    };
  }

  /** Subscribe to transport close events. */
  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  /** Send a CDP command and await its result. */
  async send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number
  ): Promise<T> {
    if (!this.isConnected() || this.ws === null) {
      throw new OmniError("target_offline", `Cannot send CDP ${method}: not connected.`, {
        retryable: true,
        sideEffectDelivered: "no",
        hint: "Start or reconnect to Chrome/Edge native remote debugging."
      });
    }
    if (typeof method !== "string" || method.length === 0) {
      throw new OmniError("invalid_argument", "CDP method must be a non-empty string");
    }

    const id = this.nextId;
    this.nextId += 1;
    const effectiveTimeout = timeoutMs ?? this.requestTimeoutMs;
    const message: Record<string, unknown> = { id, method };
    if (params !== undefined) message.params = params;
    if (sessionId !== undefined) message.sessionId = sessionId;
    const payload = JSON.stringify(message);

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (pending === undefined) return;
        this.pending.delete(id);
        pending.reject(timeoutError(method, effectiveTimeout, "request"));
      }, effectiveTimeout);

      this.pending.set(id, {
        method,
        ...(sessionId !== undefined ? { sessionId } : {}),
        resolve: (value) => resolve(value as T),
        reject,
        timer
      });

      try {
        this.ws?.send(payload);
      } catch (error) {
        const pending = this.pending.get(id);
        if (pending !== undefined) {
          this.pending.delete(id);
          clearTimeout(pending.timer);
        }
        reject(closedError(`Failed to send CDP ${method}.`, error));
      }
    });
  }

  /**
   * Attach to a target with `flatten: true` and reuse the session per targetId.
   */
  async attachToTarget(targetId: string, flatten = true): Promise<string> {
    if (typeof targetId !== "string" || targetId.length === 0) {
      throw new OmniError("invalid_argument", "targetId must be a non-empty string");
    }
    const existing = this.sessionsByTarget.get(targetId);
    if (existing !== undefined) return existing;
    const inflight = this.attachingByTarget.get(targetId);
    if (inflight !== undefined) return inflight;

    const promise = this.send<{ sessionId?: unknown }>("Target.attachToTarget", {
      targetId,
      flatten
    }).then((result) => {
      if (typeof result.sessionId !== "string" || result.sessionId.length === 0) {
        throw new OmniError("internal_error", `Target.attachToTarget for ${targetId} returned no sessionId.`, {
          retryable: false,
          sideEffectDelivered: "no"
        });
      }
      const sessionId = result.sessionId;
      this.sessionsByTarget.set(targetId, sessionId);
      this.targetsBySession.set(sessionId, targetId);
      return sessionId;
    });

    this.attachingByTarget.set(targetId, promise);
    try {
      return await promise;
    } finally {
      if (this.attachingByTarget.get(targetId) === promise) this.attachingByTarget.delete(targetId);
    }
  }

  /** Return the cached session id for a target, if any. */
  getSession(targetId: string): string | undefined {
    return this.sessionsByTarget.get(targetId);
  }

  /** Detach a flattened session from its target. */
  async detachFromTarget(sessionId: string): Promise<void> {
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new OmniError("invalid_argument", "sessionId must be a non-empty string");
    }
    try {
      await this.send("Target.detachFromTarget", { sessionId });
    } finally {
      this.forgetSession(sessionId);
    }
  }

  /** Close the WebSocket and reject any in-flight requests. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.connected = false;
    const ws = this.ws;
    this.failAllPending(closedError("CDP client closed."));
    this.sessionsByTarget.clear();
    this.targetsBySession.clear();
    this.attachingByTarget.clear();

    if (ws === null) {
      this.ws = null;
      return;
    }

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this.ws === ws) this.ws = null;
        this.detachSocketListeners();
        resolve();
      };
      const timer = setTimeout(finish, 250);
      try {
        ws.addEventListener("close", finish);
      } catch {
        // ignore
      }
      try {
        ws.close();
      } catch {
        finish();
      }
    });
  }
}
