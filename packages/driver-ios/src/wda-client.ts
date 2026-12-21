import { INTERACTIVE_ROLES, OmniError } from "@omni-use/core";
import type { A11yNode, A11yRect } from "@omni-use/core";

export const DEFAULT_WDA_URL = "http://127.0.0.1:8100";

export const WDA_UNREACHABLE_HINT =
  "Start WebDriverAgent (default http://127.0.0.1:8100) for iOS accessibility tree and touch actions; simctl open/screenshot work without WDA.";

export interface WdaClientOptions {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  sessionId?: string;
  timeoutMs?: number;
}

export interface WdaSwipeOptions {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  duration?: number;
}

export interface WdaScreenshot {
  data: string;
  mimeType: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (whole, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default:
        return whole;
    }
  });
}

/** Map an XCUIElementType* type string to a stable, ARIA-ish role. */
export function roleFromXcuiType(type: string): string {
  const trimmed = type.trim();
  if (trimmed.length === 0) return "view";
  const stripped = trimmed.replace(/^XCUIElementType/, "");
  const lower = stripped.toLowerCase();
  switch (lower) {
    case "button":
      return "button";
    case "link":
      return "link";
    case "textfield":
    case "securetextfield":
    case "textview":
    case "searchfield":
      return "textbox";
    case "searchbar":
      return "searchbox";
    case "checkbox":
      return "checkbox";
    case "radiobutton":
      return "radio";
    case "switch":
    case "toggle":
      return "switch";
    case "slider":
      return "slider";
    case "stepper":
      return "spinbutton";
    case "picker":
    case "pickerwheel":
      return "combobox";
    case "statictext":
      return "text";
    case "image":
    case "icon":
      return "image";
    case "cell":
    case "tablecell":
      return "cell";
    case "table":
      return "table";
    case "collectionview":
    case "outline":
      return "list";
    case "scrollview":
      return "scroll";
    case "webview":
      return "webview";
    case "application":
      return "application";
    case "window":
      return "window";
    case "alert":
      return "alert";
    case "sheet":
    case "popover":
      return "dialog";
    case "navigationbar":
      return "navigation";
    case "tabbar":
      return "tablist";
    case "tab":
      return "tab";
    case "toolbar":
      return "toolbar";
    case "menu":
    case "menuitem":
      return "menuitem";
    case "map":
      return "map";
    case "progressindicator":
    case "activityindicator":
      return "progressbar";
    case "datepicker":
      return "datepicker";
    case "other":
    case "group":
    case "layoutitem":
      return "view";
    default:
      return lower.length > 0 ? lower : "view";
  }
}

const WDA_INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  ...INTERACTIVE_ROLES,
  "cell",
  "menuitem",
  "alert",
  "navigation"
]);

function rectFromRecord(raw: Record<string, unknown>): A11yRect | undefined {
  const nested = isRecord(raw.rect) ? raw.rect : isRecord(raw.frame) ? raw.frame : undefined;
  const source = nested ?? raw;
  const x = asFiniteNumber(source.x);
  const y = asFiniteNumber(source.y);
  const width = asFiniteNumber(source.width);
  const height = asFiniteNumber(source.height);
  if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined;
  return { x, y, width: Math.max(0, width), height: Math.max(0, height) };
}

function convertRawNode(raw: Record<string, unknown>): A11yNode {
  const rawType =
    asNonEmptyString(raw.type) ??
    asNonEmptyString(raw.elementType) ??
    asNonEmptyString(raw.className) ??
    asNonEmptyString(raw.role) ??
    "XCUIElementTypeOther";
  const role = roleFromXcuiType(rawType);
  const label = asNonEmptyString(raw.label) ?? asNonEmptyString(raw["accessibility-label"]) ?? "";
  const identifier = asNonEmptyString(raw.name) ?? asNonEmptyString(raw.identifier) ?? "";
  const name = label.length > 0 ? label : identifier.length > 0 ? identifier : undefined;

  const node: A11yNode = { role };
  if (name !== undefined) node.name = name;
  if (typeof raw.value === "string" || typeof raw.value === "number" || typeof raw.value === "boolean") {
    if (String(raw.value).length > 0) node.value = raw.value;
  }
  const enabled = typeof raw.isEnabled === "boolean" ? raw.isEnabled : typeof raw.enabled === "boolean" ? raw.enabled : undefined;
  if (enabled !== undefined) node.disabled = !enabled;
  else if (typeof raw.disabled === "boolean") node.disabled = raw.disabled;
  if (raw.hasKeyboardFocus === true || raw.focused === true) node.focused = true;

  const rect = rectFromRecord(raw);
  if (rect !== undefined) node.rect = rect;

  if (raw.identifier !== undefined || (identifier.length > 0 && identifier !== label)) {
    const key = asNonEmptyString(raw.identifier) ?? identifier;
    if (key !== undefined) node.key = key;
  }

  if (WDA_INTERACTIVE_ROLES.has(role) || raw.clickable === true || raw.hittable === true) {
    node.interactive = true;
  }

  const childrenRaw = Array.isArray(raw.children) ? raw.children : Array.isArray(raw.nodes) ? raw.nodes : undefined;
  if (childrenRaw !== undefined) {
    const children: A11yNode[] = [];
    for (const child of childrenRaw) {
      if (isRecord(child)) children.push(convertRawNode(child));
    }
    if (children.length > 0) node.children = children;
  }
  return node;
}

interface WdaXmlTag {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  attrs: Record<string, string>;
}

function parseWdaXmlTags(xml: string): WdaXmlTag[] {
  const tags: WdaXmlTag[] = [];
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) break;
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt) || xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    let j = lt + 1;
    let quote: string | null = null;
    for (; j < xml.length; j += 1) {
      const ch = xml[j] as string;
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
    }
    if (j >= xml.length) break;
    let body = xml.slice(lt + 1, j).trim();
    let closing = false;
    let selfClosing = false;
    if (body.startsWith("/")) {
      closing = true;
      body = body.slice(1).trimStart();
    }
    if (body.endsWith("/")) {
      selfClosing = true;
      body = body.slice(0, -1).trimEnd();
    }
    const nameMatch = /^([A-Za-z_][A-Za-z0-9_:.-]*)/.exec(body);
    if (nameMatch !== null) {
      const name = nameMatch[1] as string;
      const attrs: Record<string, string> = {};
      const attrPattern = /([A-Za-z_][A-Za-z0-9_:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let attrMatch: RegExpExecArray | null;
      const rest = body.slice(nameMatch[0].length);
      while ((attrMatch = attrPattern.exec(rest)) !== null) {
        const key = attrMatch[1] as string;
        const rawValue = attrMatch[2] !== undefined ? attrMatch[2] : attrMatch[3] ?? "";
        attrs[key] = decodeXmlEntities(rawValue);
      }
      tags.push({ name, closing, selfClosing, attrs });
    }
    i = j + 1;
  }
  return tags;
}

/** Parse legacy XML `/source` output from WebDriverAgent into A11yNode roots. */
export function parseWdaXml(xml: string): A11yNode[] {
  const tags = parseWdaXmlTags(xml);
  const roots: A11yNode[] = [];
  const stack: A11yNode[] = [];
  for (const tag of tags) {
    if (tag.closing) {
      if (stack.length > 0) stack.pop();
      continue;
    }
    const attrs = tag.attrs;
    const raw: Record<string, unknown> = {
      type: attrs.type ?? tag.name
    };
    if (attrs.label !== undefined) raw.label = attrs.label;
    if (attrs.name !== undefined) raw.name = attrs.name;
    if (attrs.value !== undefined) raw.value = attrs.value;
    if (attrs.enabled !== undefined) raw.isEnabled = attrs.enabled === "true" || attrs.enabled === "1";
    if (attrs.focused !== undefined) raw.hasKeyboardFocus = attrs.focused === "true";
    if (attrs.x !== undefined) raw.x = Number(attrs.x);
    if (attrs.y !== undefined) raw.y = Number(attrs.y);
    if (attrs.width !== undefined) raw.width = Number(attrs.width);
    if (attrs.height !== undefined) raw.height = Number(attrs.height);
    const node = convertRawNode(raw);
    const parent = stack[stack.length - 1];
    if (parent !== undefined) (parent.children ??= []).push(node);
    else roots.push(node);
    if (!tag.selfClosing) stack.push(node);
  }
  return roots;
}

/**
 * Recursively convert a WebDriverAgent `/source?format=json` payload (JSON
 * object tree, JSON string, or legacy XML string) into `@omni-use/core` nodes.
 */
export function parseWdaSource(payload: unknown): A11yNode[] {
  let current: unknown = payload;
  for (let depth = 0; depth < 4; depth += 1) {
    if (isRecord(current) && "value" in current && !("type" in current) && !("children" in current)) {
      current = current.value;
      continue;
    }
    break;
  }
  if (typeof current === "string") {
    const trimmed = current.trim();
    if (trimmed.length === 0) {
      throw new OmniError("internal_error", "WebDriverAgent /source returned an empty payload.", {
        hint: "Retry; make sure an app is in the foreground on the iOS target."
      });
    }
    if (trimmed.startsWith("<")) return parseWdaXml(trimmed);
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new OmniError("internal_error", `WebDriverAgent /source?format=json returned invalid JSON/XML: ${message}`, {
        cause: error,
        hint: "Check the WebDriverAgent version and that `?format=json` is supported."
      });
    }
    return parseWdaSource(parsed);
  }
  if (Array.isArray(current)) {
    const nodes: A11yNode[] = [];
    for (const item of current) {
      if (isRecord(item)) {
        if ("value" in item && !("type" in item) && !("children" in item)) {
          nodes.push(...parseWdaSource(item));
        } else {
          nodes.push(convertRawNode(item));
        }
      }
    }
    return nodes;
  }
  if (isRecord(current)) {
    return [convertRawNode(current)];
  }
  throw new OmniError("internal_error", "WebDriverAgent /source returned an unexpected payload shape.");
}

/** Zero-dependency WebDriverAgent HTTP client using the global `fetch`. */
export class WdaClient {
  readonly baseUrl: string;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private sessionId: string | undefined;

  constructor(options: WdaClientOptions = {}) {
    const base = (options.baseUrl ?? DEFAULT_WDA_URL).trim().replace(/\/+$/, "");
    this.baseUrl = base.length > 0 ? base : DEFAULT_WDA_URL;
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.sessionId = options.sessionId;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  get currentSessionId(): string | undefined {
    return this.sessionId;
  }

  /** Build the standard unsupported_capability error used when WDA is down. */
  unreachableError(detail: string = ""): OmniError {
    const suffix = detail.trim().length > 0 ? ` (${detail.trim()})` : "";
    return new OmniError("unsupported_capability", `WebDriverAgent is not reachable at ${this.baseUrl}${suffix}`, {
      sideEffectDelivered: "no",
      hint: WDA_UNREACHABLE_HINT
    });
  }

  /** True when any HTTP response arrives from `GET /status` within a short timeout. */
  async isReachable(timeoutMs = 1000): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      await this.fetchFn(`${this.baseUrl}/status`, { method: "GET", signal: controller.signal });
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const init: RequestInit = { method, signal: controller.signal };
      if (body !== undefined) {
        init.headers = { "content-type": "application/json" };
        init.body = JSON.stringify(body);
      }
      let response: Response;
      try {
        response = await this.fetchFn(`${this.baseUrl}${path}`, init);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw this.unreachableError(message);
      }
      if (!response.ok) {
        let detail = "";
        try {
          detail = (await response.text()).slice(0, 300);
        } catch {
          detail = "";
        }
        throw new OmniError(
          "internal_error",
          `WebDriverAgent ${method} ${path} failed with HTTP ${response.status}${detail.length > 0 ? `: ${detail}` : ""}.`,
          {
            hint: "Check that WebDriverAgent is running and supports this endpoint, then retry."
          }
        );
      }
      return response;
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestJson<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.request(method, path, body);
    const text = await response.text();
    if (text.trim().length === 0) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch (error) {
      throw new OmniError("internal_error", `WebDriverAgent ${method} ${path} returned invalid JSON.`, {
        cause: error,
        hint: "Check the WebDriverAgent logs and version."
      });
    }
  }

  private static extractSessionId(payload: unknown): string | undefined {
    if (!isRecord(payload)) return undefined;
    const direct = asNonEmptyString(payload.sessionId);
    if (direct !== undefined) return direct;
    if (isRecord(payload.value)) return asNonEmptyString(payload.value.sessionId);
    return undefined;
  }

  /** Create a session once and reuse it across subsequent commands. */
  async ensureSession(): Promise<string> {
    if (this.sessionId !== undefined) return this.sessionId;
    const payload = await this.requestJson("POST", "/session", {
      capabilities: {},
      desiredCapabilities: {}
    });
    const sessionId = WdaClient.extractSessionId(payload);
    if (sessionId === undefined) {
      throw new OmniError("internal_error", "WebDriverAgent POST /session did not return a sessionId.", {
        hint: "Check that WebDriverAgent is running and returns a valid WebDriver session."
      });
    }
    this.sessionId = sessionId;
    return sessionId;
  }

  /** GET /session/:id/source?format=json, returning the raw `value` payload. */
  async source(): Promise<unknown> {
    const sessionId = await this.ensureSession();
    const payload = await this.requestJson<unknown>("GET", `/session/${encodeURIComponent(sessionId)}/source?format=json`);
    if (isRecord(payload) && "value" in payload) return payload.value;
    return payload;
  }

  private async sessionPath(suffix: string): Promise<string> {
    const sessionId = await this.ensureSession();
    return `/session/${encodeURIComponent(sessionId)}${suffix}`;
  }

  /** Tap at viewport coordinates, preferring WDA's `/wda/tap/0` endpoint. */
  async tap(x: number, y: number): Promise<void> {
    const path = await this.sessionPath("/wda/tap/0");
    try {
      await this.requestJson("POST", path, { x, y });
    } catch (error) {
      if (error instanceof OmniError && error.code === "internal_error" && /HTTP (404|405)|unknown command|not implemented/i.test(error.message)) {
        const actionsPath = await this.sessionPath("/actions");
        await this.requestJson("POST", actionsPath, {
          actions: [
            {
              type: "pointer",
              id: "finger1",
              parameters: { pointerType: "touch" },
              actions: [
                { type: "pointerMove", duration: 0, x: Math.round(x), y: Math.round(y), origin: "viewport" },
                { type: "pointerDown", button: 0 },
                { type: "pause", duration: 50 },
                { type: "pointerUp", button: 0 }
              ]
            }
          ]
        });
        return;
      }
      throw error;
    }
  }

  async typeText(text: string): Promise<void> {
    const path = await this.sessionPath("/wda/keys");
    await this.requestJson("POST", path, { value: Array.from(text) });
  }

  async swipe(options: WdaSwipeOptions): Promise<void> {
    const path = await this.sessionPath("/wda/dragfromtoforduration");
    await this.requestJson("POST", path, {
      fromX: options.fromX,
      fromY: options.fromY,
      toX: options.toX,
      toY: options.toY,
      duration: options.duration ?? 0.3
    });
  }

  async pressHome(): Promise<void> {
    try {
      await this.requestJson("POST", "/wda/homescreen", {});
    } catch (error) {
      if (error instanceof OmniError && error.code === "internal_error" && /HTTP (404|405)|unknown command|not implemented/i.test(error.message)) {
        const fallback = await this.sessionPath("/wda/homescreen");
        await this.requestJson("POST", fallback, {});
        return;
      }
      throw error;
    }
  }

  async pressButton(name: string): Promise<void> {
    const path = await this.sessionPath("/wda/pressButton");
    await this.requestJson("POST", path, { name });
  }

  /** Capture a PNG screenshot through WDA (`GET /screenshot`). */
  async screenshot(): Promise<WdaScreenshot> {
    let response: Response;
    try {
      response = await this.request("GET", "/screenshot");
    } catch (error) {
      if (error instanceof OmniError && error.code === "internal_error" && /HTTP 404/.test(error.message)) {
        const path = await this.sessionPath("/screenshot");
        response = await this.request("GET", path);
      } else {
        throw error;
      }
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("json") || contentType.includes("text")) {
      const payload = await response.json() as unknown;
      const value = isRecord(payload) && "value" in payload ? payload.value : payload;
      if (typeof value === "string" && value.length > 0) {
        return { data: value, mimeType: "image/png" };
      }
      throw new OmniError("internal_error", "WebDriverAgent GET /screenshot returned no base64 image data.", {
        hint: "Retry; ensure the iOS target is unlocked and awake."
      });
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length === 0) {
      throw new OmniError("internal_error", "WebDriverAgent GET /screenshot returned an empty image.");
    }
    return { data: buffer.toString("base64"), mimeType: contentType.length > 0 ? contentType : "image/png" };
  }

  async closeSession(): Promise<void> {
    if (this.sessionId === undefined) return;
    const sessionId = this.sessionId;
    this.sessionId = undefined;
    try {
      await this.request("DELETE", `/session/${encodeURIComponent(sessionId)}`);
    } catch {
      // Best-effort cleanup.
    }
  }
}
