import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export interface FakeBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FakeNodeSpec {
  id: number;
  role: string;
  name?: string;
  value?: string;
  disabled?: boolean;
  focused?: boolean;
  parentId?: number;
  box?: FakeBox;
}

export interface FakeTargetSpec {
  targetId?: string;
  type?: string;
  title?: string;
  url?: string;
  nodes?: FakeNodeSpec[];
  hitTest?: (x: number, y: number) => number | undefined;
  onNavigate?: (url: string) => void;
  navigateError?: string;
  ignoreInput?: boolean;
}

export interface FakeCdpCommand {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

export interface FakeCdpServerOptions {
  browserVersion?: string;
  screenshotBase64?: string;
  cssViewportSize?: { width: number; height: number };
  cssContentSize?: { width: number; height: number };
  onNavigate?: (target: FakeTarget, url: string) => void;
  onCreateTarget?: (target: FakeTarget, url: string, background: boolean | undefined) => void;
  /** Methods that never reply, used to exercise CdpClient request timeouts. */
  hangMethods?: string[];
}

export const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export class FakeTarget {
  readonly targetId: string;
  type: string;
  title: string;
  url: string;
  readonly nodes = new Map<number, FakeNodeSpec>();
  readonly values = new Map<number, string>();
  focusedBackendId: number | undefined;
  selectedBackendId: number | undefined;
  ignoreInput: boolean;
  navigateError: string | undefined;
  hitTest: ((x: number, y: number) => number | undefined) | undefined;
  onNavigate: ((url: string) => void) | undefined;

  constructor(spec: FakeTargetSpec & { targetId: string }) {
    this.targetId = spec.targetId;
    this.type = spec.type ?? "page";
    this.title = spec.title ?? "";
    this.url = spec.url ?? "about:blank";
    this.ignoreInput = spec.ignoreInput ?? false;
    this.navigateError = spec.navigateError;
    this.hitTest = spec.hitTest;
    this.onNavigate = spec.onNavigate;
    for (const node of spec.nodes ?? []) this.addNode(node);
  }

  addNode(spec: FakeNodeSpec): this {
    this.nodes.set(spec.id, { ...spec });
    if (spec.value !== undefined) this.values.set(spec.id, spec.value);
    return this;
  }

  removeNode(id: number): this {
    this.nodes.delete(id);
    this.values.delete(id);
    return this;
  }

  patchNode(id: number, patch: Partial<FakeNodeSpec>): this {
    const current = this.nodes.get(id);
    if (current === undefined) throw new Error(`fake target ${this.targetId} has no node ${id}`);
    this.nodes.set(id, { ...current, ...patch });
    if (patch.value !== undefined) this.values.set(id, patch.value);
    return this;
  }

  setNodes(specs: FakeNodeSpec[]): this {
    this.nodes.clear();
    this.values.clear();
    this.focusedBackendId = undefined;
    this.selectedBackendId = undefined;
    for (const spec of specs) this.addNode(spec);
    return this;
  }

  setValue(id: number, value: string): this {
    this.values.set(id, value);
    return this;
  }

  valueOf(id: number): string | undefined {
    if (this.values.has(id)) return this.values.get(id);
    return this.nodes.get(id)?.value;
  }

  toTargetInfo(): Record<string, unknown> {
    return {
      targetId: this.targetId,
      type: this.type,
      title: this.title,
      url: this.url,
      attached: false,
      canAccessOpener: false
    };
  }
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

class FakeSocketConnection {
  readonly socket: Socket;
  private readonly server: FakeCdpServer;
  private buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private closed = false;

  constructor(socket: Socket, server: FakeCdpServer) {
    this.socket = socket;
    this.server = server;
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("close", () => {
      this.closed = true;
    });
    socket.on("error", () => {
      this.closed = true;
    });
  }

  sendText(text: string): void {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeFrame(0x1, Buffer.from(text, "utf8")));
  }

  sendClose(): void {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(0x8, Buffer.alloc(0)));
    } catch {
      // ignore
    }
    this.closed = true;
    this.socket.end();
  }

  destroy(): void {
    this.closed = true;
    this.socket.destroy();
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) return;
      const first = this.buffer[0] as number;
      const second = this.buffer[1] as number;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      let maskKey: Buffer | undefined;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + length) return;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      if (maskKey !== undefined) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] = (payload[i] as number) ^ (maskKey[i % 4] as number);
        }
      }
      this.buffer = this.buffer.subarray(offset + length);

      if (opcode === 0x8) {
        this.sendClose();
        return;
      }
      if (opcode === 0x9) {
        if (!this.closed) this.socket.write(encodeFrame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        this.fragments.push(payload);
        if (!fin) continue;
        const full = Buffer.concat(this.fragments);
        this.fragments = [];
        const text = full.toString("utf8");
        void this.handleRawMessage(text);
      }
    }
  }

  private async handleRawMessage(raw: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (parsed === null || typeof parsed !== "object") return;
    const record = parsed as Record<string, unknown>;
    if (typeof record.id !== "number" || typeof record.method !== "string") return;
    const params = record.params !== null && typeof record.params === "object"
      ? record.params as Record<string, unknown>
      : {};
    const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
    const response = await this.server.dispatch({
      id: record.id,
      method: record.method,
      params,
      ...(sessionId !== undefined ? { sessionId } : {})
    });
    this.sendText(JSON.stringify(response));
  }
}

export class FakeCdpServer {
  readonly targets = new Map<string, FakeTarget>();
  readonly calls: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
  readonly createCalls: Array<{ url: string; background: unknown; targetId: string }> = [];
  readonly closedTargetIds: string[] = [];
  readonly activatedTargetIds: string[] = [];
  readonly navigateCalls: Array<{ url: string; sessionId?: string }> = [];
  attachCalls = 0;
  port = 0;
  browserVersion: string;
  screenshotBase64: string;
  cssViewportSize: { width: number; height: number };
  cssContentSize: { width: number; height: number };
  readonly options: FakeCdpServerOptions;

  private readonly httpServer: Server;
  private readonly connections = new Set<FakeSocketConnection>();
  private readonly rawSockets = new Set<Socket>();
  private readonly sessions = new Map<string, string>();
  private targetSeq = 0;
  private sessionSeq = 0;

  constructor(options: FakeCdpServerOptions = {}) {
    this.options = options;
    this.browserVersion = options.browserVersion ?? "Chrome/144.0.0.0";
    this.screenshotBase64 = options.screenshotBase64 ?? TINY_PNG_BASE64;
    this.cssViewportSize = options.cssViewportSize ?? { width: 1280, height: 720 };
    this.cssContentSize = options.cssContentSize ?? { width: 1280, height: 2400 };
    this.httpServer = createServer((req, res) => this.handleHttp(req, res));
    this.httpServer.on("upgrade", (req: IncomingMessage, socket: Socket) => this.handleUpgrade(req, socket));
  }

  get httpUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get wsUrl(): string {
    return `ws://127.0.0.1:${this.port}/devtools/browser/fake-browser`;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const address = this.httpServer.address();
    if (address === null || typeof address === "string") throw new Error("fake server has no TCP address");
    this.port = address.port;
  }

  async stop(): Promise<void> {
    for (const connection of [...this.connections]) connection.destroy();
    this.connections.clear();
    for (const socket of [...this.rawSockets]) socket.destroy();
    this.rawSockets.clear();
    await new Promise<void>((resolve) => {
      this.httpServer.close(() => resolve());
      this.httpServer.closeAllConnections?.();
    });
  }

  addTarget(spec: FakeTargetSpec = {}): FakeTarget {
    const targetId = spec.targetId ?? `t${++this.targetSeq}`;
    const target = new FakeTarget({ ...spec, targetId });
    if (spec.nodes === undefined) {
      target.addNode({ id: 1, role: "WebArea", name: spec.title ?? "" });
    }
    this.targets.set(targetId, target);
    return target;
  }

  getTarget(targetId: string): FakeTarget {
    const target = this.targets.get(targetId);
    if (target === undefined) throw new Error(`fake target ${targetId} not found`);
    return target;
  }

  emitEvent(method: string, params: Record<string, unknown> = {}, sessionId?: string): void {
    const payload = JSON.stringify({
      method,
      params,
      ...(sessionId !== undefined ? { sessionId } : {})
    });
    for (const connection of [...this.connections]) connection.sendText(payload);
  }

  resetCalls(): void {
    this.calls.length = 0;
    this.createCalls.length = 0;
    this.closedTargetIds.length = 0;
    this.activatedTargetIds.length = 0;
    this.navigateCalls.length = 0;
    this.attachCalls = 0;
  }

  callsOf(method: string): Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> {
    return this.calls.filter((call) => call.method === method);
  }

  async dispatch(command: FakeCdpCommand): Promise<Record<string, unknown>> {
    this.calls.push({
      method: command.method,
      params: command.params,
      ...(command.sessionId !== undefined ? { sessionId: command.sessionId } : {})
    });
    try {
      if (this.options.hangMethods?.includes(command.method) === true) {
        return new Promise<Record<string, unknown>>(() => {});
      }
      const result = await this.handleCommand(command.method, command.params, command.sessionId);
      return { id: command.id, result };
    } catch (error) {
      const typed = error as { code?: number; message?: string };
      return {
        id: command.id,
        error: {
          code: typed.code ?? -32000,
          message: typed.message ?? String(error)
        }
      };
    }
  }

  private sessionTarget(sessionId: string | undefined): FakeTarget {
    if (sessionId === undefined) throw Object.assign(new Error("Missing sessionId"), { code: -32602 });
    const targetId = this.sessions.get(sessionId);
    if (targetId === undefined) throw Object.assign(new Error("Session with given id not found"), { code: -32001 });
    const target = this.targets.get(targetId);
    if (target === undefined) throw Object.assign(new Error("No target with given id"), { code: -32001 });
    return target;
  }

  private buildAXNodes(target: FakeTarget): Array<Record<string, unknown>> {
    const specs = [...target.nodes.values()];
    const ids = new Set(specs.map((spec) => spec.id));
    const children = new Map<number, number[]>();
    for (const spec of specs) {
      if (spec.parentId !== undefined && ids.has(spec.parentId)) {
        const list = children.get(spec.parentId);
        if (list === undefined) children.set(spec.parentId, [spec.id]);
        else list.push(spec.id);
      }
    }
    const out: Array<Record<string, unknown>> = [];
    for (const spec of specs) {
      const node: Record<string, unknown> = {
        nodeId: `ax-${spec.id}`,
        ignored: false,
        role: { type: "role", value: spec.role },
        name: { type: "computedString", value: spec.name ?? "" },
        backendDOMNodeId: spec.id,
        childIds: (children.get(spec.id) ?? []).map((childId) => `ax-${childId}`)
      };
      const value = target.values.has(spec.id) ? target.values.get(spec.id) : spec.value;
      if (value !== undefined) node.value = { type: "string", value };
      const properties: Array<Record<string, unknown>> = [];
      if (spec.disabled === true) {
        properties.push({ name: "disabled", value: { type: "boolean", value: true } });
      }
      if (spec.focused === true || target.focusedBackendId === spec.id) {
        properties.push({ name: "focused", value: { type: "boolean", value: true } });
      }
      if (["textbox", "searchbox", "textarea", "combobox"].includes(spec.role)) {
        properties.push({ name: "focusable", value: { type: "boolean", value: true } });
      }
      node.properties = properties;
      if (spec.parentId !== undefined && ids.has(spec.parentId)) {
        node.parentId = `ax-${spec.parentId}`;
      }
      out.push(node);
    }
    return out;
  }

  private hitTestTarget(target: FakeTarget, x: number, y: number): number {
    if (target.hitTest !== undefined) {
      const custom = target.hitTest(x, y);
      if (custom !== undefined) return custom;
    }
    const specs = [...target.nodes.values()].reverse();
    for (const spec of specs) {
      const box = spec.box;
      if (box === undefined) continue;
      if (x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height) {
        return spec.id;
      }
    }
    const root = [...target.nodes.values()].find((spec) => spec.parentId === undefined);
    return root?.id ?? 0;
  }

  private async handleCommand(
    method: string,
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): Promise<unknown> {
    switch (method) {
      case "Target.getTargets": {
        return {
          targetInfos: [...this.targets.values()].map((target) => target.toTargetInfo())
        };
      }
      case "Target.getTargetInfo": {
        const targetId = typeof params.targetId === "string" ? params.targetId : undefined;
        const target = targetId !== undefined ? this.targets.get(targetId) : undefined;
        if (target === undefined) throw new Error("No target with given id");
        return { targetInfo: target.toTargetInfo() };
      }
      case "Target.attachToTarget": {
        const targetId = typeof params.targetId === "string" ? params.targetId : undefined;
        const target = targetId !== undefined ? this.targets.get(targetId) : undefined;
        if (target === undefined) throw new Error("No target with given id");
        this.attachCalls += 1;
        const session = `session-${target.targetId}-${++this.sessionSeq}`;
        this.sessions.set(session, target.targetId);
        return { sessionId: session };
      }
      case "Target.detachFromTarget": {
        if (typeof params.sessionId === "string") this.sessions.delete(params.sessionId);
        return {};
      }
      case "Target.closeTarget": {
        const targetId = typeof params.targetId === "string" ? params.targetId : undefined;
        const target = targetId !== undefined ? this.targets.get(targetId) : undefined;
        if (target === undefined) return { success: false };
        for (const [session, mappedTarget] of [...this.sessions.entries()]) {
          if (mappedTarget === target.targetId) this.sessions.delete(session);
        }
        this.targets.delete(target.targetId);
        this.closedTargetIds.push(target.targetId);
        this.emitEvent("Target.targetDestroyed", { targetId: target.targetId });
        return { success: true };
      }
      case "Target.createTarget": {
        const url = typeof params.url === "string" ? params.url : "about:blank";
        const background = typeof params.background === "boolean" ? params.background : undefined;
        const targetId = `t${++this.targetSeq}`;
        const target = new FakeTarget({
          targetId,
          type: "page",
          title: "",
          url,
          nodes: [{ id: 1, role: "WebArea", name: "" }]
        });
        this.targets.set(targetId, target);
        this.createCalls.push({ url, background, targetId });
        this.options.onCreateTarget?.(target, url, background);
        return { targetId };
      }
      case "Target.activateTarget": {
        const targetId = typeof params.targetId === "string" ? params.targetId : undefined;
        if (targetId === undefined || !this.targets.has(targetId)) throw new Error("No target with given id");
        this.activatedTargetIds.push(targetId);
        return {};
      }
      case "Accessibility.enable":
      case "Page.enable":
      case "DOM.enable":
      case "Runtime.enable":
      case "DOM.scrollIntoViewIfNeeded":
      case "Page.bringToFront": {
        if (method !== "Page.bringToFront" && method !== "Accessibility.enable" && method !== "DOM.scrollIntoViewIfNeeded") {
          this.sessionTarget(sessionId);
        }
        return {};
      }
      case "Accessibility.getFullAXTree": {
        const target = this.sessionTarget(sessionId);
        return { nodes: this.buildAXNodes(target) };
      }
      case "DOM.getBoxModel": {
        const target = this.sessionTarget(sessionId);
        const backendNodeId = typeof params.backendNodeId === "number" ? params.backendNodeId : undefined;
        const spec = backendNodeId !== undefined ? target.nodes.get(backendNodeId) : undefined;
        if (spec === undefined || spec.box === undefined) throw new Error("Could not compute box model.");
        const { x, y, width, height } = spec.box;
        const quad = [x, y, x + width, y, x + width, y + height, x, y + height];
        return {
          model: {
            content: quad,
            padding: quad,
            border: quad,
            margin: quad,
            width,
            height
          }
        };
      }
      case "DOM.getNodeForLocation": {
        const target = this.sessionTarget(sessionId);
        const x = typeof params.x === "number" ? params.x : 0;
        const y = typeof params.y === "number" ? params.y : 0;
        const hit = this.hitTestTarget(target, x, y);
        return {
          nodeId: hit,
          backendNodeId: hit,
          frameId: "frame-1"
        };
      }
      case "DOM.describeNode": {
        const target = this.sessionTarget(sessionId);
        const id = typeof params.backendNodeId === "number"
          ? params.backendNodeId
          : typeof params.nodeId === "number"
            ? params.nodeId
            : undefined;
        if (id === undefined) throw new Error("Missing backendNodeId or nodeId");
        const spec = target.nodes.get(id);
        if (spec === undefined) throw new Error("Node not found");
        const node: Record<string, unknown> = {
          nodeId: spec.id,
          backendNodeId: spec.id,
          nodeType: 1,
          nodeName: spec.role.toUpperCase()
        };
        if (spec.parentId !== undefined && target.nodes.has(spec.parentId)) {
          node.parentId = spec.parentId;
        }
        return { node };
      }
      case "DOM.focus": {
        const target = this.sessionTarget(sessionId);
        const backendNodeId = typeof params.backendNodeId === "number" ? params.backendNodeId : undefined;
        if (backendNodeId === undefined || !target.nodes.has(backendNodeId)) {
          throw new Error("Node not found");
        }
        target.focusedBackendId = backendNodeId;
        return {};
      }
      case "Input.insertText": {
        const target = this.sessionTarget(sessionId);
        const text = typeof params.text === "string" ? params.text : "";
        if (target.ignoreInput) return {};
        const focused = target.focusedBackendId;
        if (focused === undefined) return {};
        const spec = target.nodes.get(focused);
        if (spec === undefined) return {};
        let current = target.values.has(focused) ? target.values.get(focused) as string : spec.value ?? "";
        if (target.selectedBackendId === focused) {
          current = "";
          target.selectedBackendId = undefined;
        }
        target.values.set(focused, current + text);
        return {};
      }
      case "Input.dispatchKeyEvent": {
        const target = this.sessionTarget(sessionId);
        const type = typeof params.type === "string" ? params.type : "";
        if (type === "keyDown" || type === "rawKeyDown" || type === "char") {
          const key = typeof params.key === "string" ? params.key : "";
          const modifiers = typeof params.modifiers === "number" ? params.modifiers : 0;
          const text = typeof params.text === "string" ? params.text : undefined;
          const focused = target.focusedBackendId;
          if (focused !== undefined) {
            const spec = target.nodes.get(focused);
            if (spec !== undefined) {
              const current = (): string => target.values.has(focused)
                ? target.values.get(focused) as string
                : spec.value ?? "";
              if ((modifiers & (2 | 4)) !== 0 && key.toLowerCase() === "a") {
                target.selectedBackendId = focused;
              } else if (target.ignoreInput) {
                // Simulate a browser that drops synthesized input.
              } else if (target.selectedBackendId === focused && (key === "Backspace" || key === "Delete")) {
                target.values.set(focused, "");
                target.selectedBackendId = undefined;
              } else if (key === "Backspace") {
                target.values.set(focused, current().slice(0, -1));
              } else if (key === "Delete") {
                target.values.set(focused, current().slice(1));
              } else if (text !== undefined && text !== "" && (modifiers & (2 | 4)) === 0) {
                if (target.selectedBackendId === focused) target.selectedBackendId = undefined;
                const insertion = text === "\r" ? "\n" : text;
                target.values.set(focused, current() + insertion);
              }
            }
          }
        }
        return {};
      }
      case "Input.dispatchMouseEvent": {
        const target = this.sessionTarget(sessionId);
        if (params.type === "mousePressed") {
          const x = typeof params.x === "number" ? params.x : 0;
          const y = typeof params.y === "number" ? params.y : 0;
          target.focusedBackendId = this.hitTestTarget(target, x, y);
        }
        return {};
      }
      case "Input.dispatchMouseWheel": {
        this.sessionTarget(sessionId);
        return {};
      }
      case "Page.navigate": {
        const target = this.sessionTarget(sessionId);
        const url = typeof params.url === "string" ? params.url : "";
        this.navigateCalls.push({
          url,
          ...(sessionId !== undefined ? { sessionId } : {})
        });
        target.url = url;
        target.onNavigate?.(url);
        this.options.onNavigate?.(target, url);
        if (target.navigateError !== undefined) {
          return { frameId: "frame-1", loaderId: "loader-1", errorText: target.navigateError };
        }
        return { frameId: "frame-1", loaderId: "loader-1" };
      }
      case "Page.captureScreenshot": {
        this.sessionTarget(sessionId);
        return { data: this.screenshotBase64 };
      }
      case "Page.getLayoutMetrics": {
        this.sessionTarget(sessionId);
        const viewport = {
          pageX: 0,
          pageY: 0,
          clientWidth: this.cssViewportSize.width,
          clientHeight: this.cssViewportSize.height
        };
        const content = {
          x: 0,
          y: 0,
          width: this.cssContentSize.width,
          height: this.cssContentSize.height
        };
        return {
          layoutViewport: viewport,
          visualViewport: { ...viewport, scale: 1 },
          cssLayoutViewport: viewport,
          cssVisualViewport: { ...viewport, scale: 1 },
          contentSize: content,
          cssContentSize: content
        };
      }
      default: {
        throw Object.assign(new Error(`'${method}' wasn't found`), { code: -32601 });
      }
    }
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const url = req.url ?? "/";
    if (url === "/json/version" || url.endsWith("/json/version")) {
      const body = JSON.stringify({
        Browser: this.browserVersion,
        "Protocol-Version": "1.3",
        "User-Agent": "FakeCDP/1.0",
        webSocketDebuggerUrl: this.wsUrl
      });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  }

  private handleUpgrade(req: IncomingMessage, socket: Socket): void {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(`${key}${WS_GUID}`, "binary").digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    this.rawSockets.add(socket);
    const connection = new FakeSocketConnection(socket, this);
    this.connections.add(connection);
    socket.on("close", () => {
      this.rawSockets.delete(socket);
      this.connections.delete(connection);
    });
  }
}
