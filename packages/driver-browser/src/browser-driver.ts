import {
  ACT_KINDS,
  OmniError,
  buildSnapshot,
  formatTarget,
  type ActRequest,
  type ActResult,
  type A11yNode,
  type DriverCapabilities,
  type DriverTargetInfo,
  type OmniDriver,
  type ParsedTarget,
  type ScreenshotFormat,
  type ScreenshotRequest,
  type ScreenshotResult,
  type SnapshotBuildResult,
  type SnapshotEntry,
  type SnapshotRequestOptions,
  type SnapshotState,
  type WaitRequest,
  type WaitResult
} from "@omni-use/core";
import {
  assertNoBrowserChallenge,
  challengeDetectedError,
  convertAxTree,
  detectBrowserChallenge,
  type CdpAXTree,
  type ConvertedAxNode,
  type ConvertedAxTree
} from "./ax-adapter.js";
import { CdpClient, type WebSocketConstructor } from "./cdp-client.js";
import {
  resolveCdpEndpoint,
  type BrowserKind,
  type CdpEndpoint,
  type DiscoveryFetch,
  type DiscoveryFs
} from "./discovery.js";

export interface BrowserCdpDriverOptions {
  browser?: BrowserKind;
  cdpUrl?: string;
  /** Alias for cdpUrl (ws:// URL convenience). */
  wsUrl?: string;
  userDataDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fs?: DiscoveryFs;
  fetch?: DiscoveryFetch;
  /** Pre-resolved endpoint (mainly for tests). */
  endpoint?: CdpEndpoint;
  /** Pre-constructed CdpClient (mainly for tests). */
  client?: CdpClient;
  /** Injectable WebSocket constructor (defaults to Node's global WebSocket). */
  WebSocket?: WebSocketConstructor;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
  now?: () => number;
  /** Mark tabs created by `open` as ephemeral (reclaimed by cleanupIdleTabs/close). */
  ephemeral?: boolean;
  idleTabTimeoutMs?: number;
}

export interface BrowserActRequest extends ActRequest {
  ephemeral?: boolean;
}

export interface ManagedTabInfo {
  targetId: string;
  url: string;
  browser: BrowserKind;
  createdAt: number;
  lastUsedAt: number;
  ephemeral: boolean;
  background: boolean;
}

interface SnapshotRef {
  ref: string;
  key: string;
  backendDOMNodeId: number;
  entry: SnapshotEntry;
}

interface ResolvedRef extends SnapshotRef {
  live: ConvertedAxNode;
}

interface PageTargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
}

interface TargetInfoLite {
  url?: string;
  title?: string;
  type?: string;
}

interface LivePage {
  targetId: string;
  sessionId: string;
  info: TargetInfoLite;
  converted: ConvertedAxTree;
}

interface BoxCenter {
  x: number;
  y: number;
}

interface KeyDefinition {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const REF_PATTERN = /^@?e[0-9]+$/;
const INTERNAL_URL_PATTERN = /^(?:devtools|chrome-extension|edge-extension|extension|chrome|edge|chrome-untrusted|chrome-error):\/\//i;

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_WAIT_TIMEOUT_MS = 5_000;
const DEFAULT_WAIT_POLL_MS = 20;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function normalizeRef(raw: string): string {
  const trimmed = raw.trim();
  if (!REF_PATTERN.test(trimmed)) {
    throw new OmniError("invalid_argument", `Invalid ref "${raw}"`, {
      hint: "Refs come from snapshot output and look like @e1, @e2, ..."
    });
  }
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

function normalizeUrlForCompare(raw: string): string {
  try {
    return new URL(raw).href;
  } catch {
    return raw.trim();
  }
}

function isInternalUrl(url: string): boolean {
  return INTERNAL_URL_PATTERN.test(url);
}

function isTextEntryRole(role: string): boolean {
  return ["textbox", "searchbox", "combobox", "textarea", "input", "textfield"].includes(role.toLowerCase());
}

const KEY_ALIASES: Record<string, KeyDefinition> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " }
};

function keyDefinition(keyName: string): KeyDefinition {
  const lowered = keyName.toLowerCase();
  const known = KEY_ALIASES[lowered];
  if (known !== undefined) return known;
  if (keyName.length === 1) {
    const upper = keyName.toUpperCase();
    const isLetter = /^[A-Z]$/.test(upper);
    const isDigit = /^[0-9]$/.test(keyName);
    const code = isLetter ? `Key${upper}` : isDigit ? `Digit${keyName}` : keyName;
    return {
      key: keyName,
      code,
      keyCode: upper.charCodeAt(0),
      text: keyName
    };
  }
  return { key: keyName, code: keyName, keyCode: 0 };
}

function isMacPlatform(platform: NodeJS.Platform): boolean {
  return platform === "darwin";
}

/**
 * Native Chrome 144+ / Edge CDP browser driver (`--autoConnect` / DevToolsActivePort,
 * zero extension). Implements the six omni-use verbs with background tab creation,
 * per-tab incremental snapshots, hit-test occlusion checks, write-back verification,
 * and non-bypassable challenge detection.
 */
export class BrowserCdpDriver implements OmniDriver {
  readonly surface = "browser" as const;
  readonly name = "browser-cdp";

  private readonly opts: BrowserCdpDriverOptions;
  private endpoint: CdpEndpoint | null;
  private client: CdpClient | null = null;
  private injectedClient: CdpClient | null;
  private connectPromise: Promise<CdpClient> | null = null;
  private browserKind: BrowserKind;
  private readonly explicitEndpoint: boolean;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly requestTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly defaultEphemeral: boolean;
  private readonly idleTabTimeoutMs: number | undefined;

  private readonly managed = new Map<string, ManagedTabInfo>();
  private lastSnapshots = new Map<string, SnapshotState>();
  private lastRefs = new Map<string, Map<string, SnapshotRef>>();
  private pageInfo = new Map<string, TargetInfoLite>();
  private enabledAccessibility = new Set<string>();
  private activeTargetId: string | undefined;
  private eventUnsubscribers: Array<() => void> = [];

  constructor(options: BrowserCdpDriverOptions = {}) {
    this.opts = options;
    this.now = options.now ?? (() => Date.now());
    this.platform = options.platform ?? process.platform;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.defaultEphemeral = options.ephemeral ?? false;
    this.idleTabTimeoutMs = options.idleTabTimeoutMs;
    this.explicitEndpoint =
      options.endpoint !== undefined ||
      options.cdpUrl !== undefined ||
      options.wsUrl !== undefined;
    this.endpoint = options.endpoint ?? null;
    this.browserKind = options.browser ?? "chrome";
    if (this.endpoint !== null) this.browserKind = this.endpoint.browser;
    this.injectedClient = options.client ?? null;
    if (options.client !== undefined) this.client = options.client;
  }

  /** Current browser kind (chrome or edge), after discovery when connected. */
  get browser(): BrowserKind {
    return this.browserKind;
  }

  private async ensureConnected(): Promise<CdpClient> {
    if (this.client !== null && this.client.isConnected()) return this.client;
    if (this.connectPromise !== null) return this.connectPromise;
    const attempt = this.connectInternal();
    this.connectPromise = attempt;
    try {
      return await attempt;
    } finally {
      if (this.connectPromise === attempt) this.connectPromise = null;
    }
  }

  private async connectInternal(): Promise<CdpClient> {
    let endpoint = this.endpoint;
    if (endpoint === null) {
      endpoint = await resolveCdpEndpoint({
        browser: this.opts.browser,
        cdpUrl: this.opts.cdpUrl ?? this.opts.wsUrl,
        userDataDir: this.opts.userDataDir,
        platform: this.opts.platform,
        env: this.opts.env,
        fs: this.opts.fs,
        fetch: this.opts.fetch
      });
      this.endpoint = endpoint;
      this.browserKind = endpoint.browser;
    }

    let client = this.injectedClient;
    if (client === null) {
      client = new CdpClient({
        wsUrl: endpoint.wsUrl,
        WebSocket: this.opts.WebSocket,
        requestTimeoutMs: this.requestTimeoutMs,
        connectTimeoutMs: this.connectTimeoutMs
      });
    }

    try {
      await client.connect();
    } catch (error) {
      if (!this.explicitEndpoint) this.endpoint = null;
      throw error;
    }

    this.client = client;
    this.enabledAccessibility.clear();
    this.setupClientEvents(client);
    return client;
  }

  private setupClientEvents(client: CdpClient): void {
    this.clearEventSubscribers();
    const unsubscribers: Array<() => void> = [];
    unsubscribers.push(client.on("Target.targetDestroyed", (params) => {
      const targetId = params.targetId;
      if (typeof targetId === "string") this.forgetTarget(targetId);
    }));
    unsubscribers.push(client.on("Target.detachedFromTarget", (params) => {
      const sessionId = params.sessionId;
      if (typeof sessionId === "string") this.enabledAccessibility.delete(sessionId);
    }));
    unsubscribers.push(client.on("Target.targetInfoChanged", (params) => {
      const raw = params.targetInfo;
      if (raw === null || typeof raw !== "object") return;
      const info = raw as Record<string, unknown>;
      if (typeof info.targetId !== "string") return;
      this.pageInfo.set(info.targetId, {
        ...(typeof info.url === "string" ? { url: info.url } : {}),
        ...(typeof info.title === "string" ? { title: info.title } : {}),
        ...(typeof info.type === "string" ? { type: info.type } : {})
      });
    }));
    this.eventUnsubscribers = unsubscribers;
  }

  private clearEventSubscribers(): void {
    for (const unsubscribe of this.eventUnsubscribers) {
      try {
        unsubscribe();
      } catch {
        // ignore
      }
    }
    this.eventUnsubscribers = [];
  }

  private forgetTarget(targetId: string): void {
    this.managed.delete(targetId);
    for (const key of [...this.lastSnapshots.keys()]) {
      if (key === targetId || key.startsWith(`${targetId}|`)) this.lastSnapshots.delete(key);
    }
    this.lastRefs.delete(targetId);
    this.pageInfo.delete(targetId);
    if (this.activeTargetId === targetId) this.activeTargetId = undefined;
  }

  private async send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number
  ): Promise<T> {
    const client = await this.ensureConnected();
    return client.send<T>(method, params, sessionId, timeoutMs);
  }

  /** Managed tabs created by this driver (for cleanup/inspection). */
  managedTabs(): ManagedTabInfo[] {
    return [...this.managed.values()].map((tab) => ({ ...tab }));
  }

  async capabilities(): Promise<DriverCapabilities> {
    let reachable = false;
    try {
      const client = await this.ensureConnected();
      await client.send("Target.getTargets", {});
      reachable = client.isConnected();
    } catch {
      reachable = false;
    }
    const attachedVia = this.endpoint?.source === "devtools-active-port"
      ? "DevToolsActivePort --autoConnect"
      : "explicit --cdp-url";
    return {
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true,
      actions: [...ACT_KINDS],
      permissions: { remoteDebugging: reachable },
      notes: reachable
        ? `Native CDP attached via ${attachedVia} (zero extension). New tabs open in the background by default; managed tabs are reclaimed by cleanupIdleTabs/close.`
        : "No reachable Chrome/Edge DevTools endpoint. Enable native remote debugging in chrome://inspect/#remote-debugging (or edge://inspect/#remote-debugging), or pass --cdp-url."
    };
  }

  private async listPageTargets(): Promise<PageTargetInfo[]> {
    const response = await this.send<{
      targetInfos?: Array<{
        targetId?: unknown;
        type?: unknown;
        title?: unknown;
        url?: unknown;
      }>;
    }>("Target.getTargets", {});
    const infos = Array.isArray(response.targetInfos) ? response.targetInfos : [];
    const liveIds = new Set<string>();
    const pages: PageTargetInfo[] = [];
    for (const raw of infos) {
      if (raw === null || typeof raw !== "object" || typeof raw.targetId !== "string" || typeof raw.type !== "string") {
        continue;
      }
      const targetId = raw.targetId;
      const type = raw.type;
      const url = typeof raw.url === "string" ? raw.url : "";
      const title = typeof raw.title === "string" ? raw.title : "";
      liveIds.add(targetId);
      this.pageInfo.set(targetId, { url, title, type });
      if (type !== "page") continue;
      if (isInternalUrl(url)) continue;
      pages.push({ targetId, type, title, url });
    }
    for (const targetId of [...this.managed.keys()]) {
      if (!liveIds.has(targetId)) this.forgetTarget(targetId);
    }
    return pages;
  }

  async targets(): Promise<DriverTargetInfo[]> {
    const pages = await this.listPageTargets();
    return pages.map((page, index) => {
      const active = this.activeTargetId !== undefined
        ? page.targetId === this.activeTargetId
        : index === 0;
      return {
        target: `browser:${this.browserKind}:${page.targetId}`,
        surface: "browser",
        title: page.title,
        url: page.url,
        active,
        meta: { targetId: page.targetId, type: page.type }
      };
    });
  }

  private async resolveTabId(target: ParsedTarget): Promise<string> {
    if (target.surface !== "browser") {
      throw new OmniError(
        "invalid_argument",
        `BrowserCdpDriver only supports browser targets, got ${target.surface} (${formatTarget(target)}).`
      );
    }
    if (target.tabId !== undefined) return target.tabId;
    const pages = await this.listPageTargets();
    if (pages.length === 0) {
      throw new OmniError("not_found", `No open page target found for ${formatTarget(target)}.`, {
        retryable: false,
        sideEffectDelivered: "no",
        hint: "Open a tab first, e.g. act browser:chrome open --url https://example.com"
      });
    }
    if (this.activeTargetId !== undefined) {
      const active = pages.find((page) => page.targetId === this.activeTargetId);
      if (active !== undefined) return active.targetId;
    }
    return (pages[0] as PageTargetInfo).targetId;
  }

  private async attachSession(targetId: string): Promise<string> {
    const client = await this.ensureConnected();
    try {
      return await client.attachToTarget(targetId, true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/no target|not found|target closed|unknown target|no session/i.test(message)) {
        throw new OmniError("not_found", `Browser tab "${targetId}" was not found.`, {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Call targets to list open tabs, or open a new tab first."
        });
      }
      throw error;
    }
  }

  private async getTargetInfo(targetId: string): Promise<TargetInfoLite> {
    const cached = this.pageInfo.get(targetId);
    let info: TargetInfoLite = cached !== undefined ? { ...cached } : {};
    try {
      const response = await this.send<{
        targetInfo?: { url?: unknown; title?: unknown; type?: unknown };
      }>("Target.getTargetInfo", { targetId });
      const raw = response.targetInfo;
      if (raw !== null && typeof raw === "object") {
        info = {
          ...(typeof raw.url === "string" ? { url: raw.url } : {}),
          ...(typeof raw.title === "string" ? { title: raw.title } : {}),
          ...(typeof raw.type === "string" ? { type: raw.type } : {})
        };
        this.pageInfo.set(targetId, info);
      }
    } catch {
      // Fall back to cached metadata when Target.getTargetInfo is unavailable.
    }
    return info;
  }

  private async fetchLivePage(targetId: string, sessionId: string): Promise<LivePage> {
    const info = await this.getTargetInfo(targetId);
    if (!this.enabledAccessibility.has(sessionId)) {
      try {
        await this.send("Accessibility.enable", {}, sessionId);
      } catch {
        // Optional on some builds; getFullAXTree still works.
      }
      this.enabledAccessibility.add(sessionId);
    }
    const tree = await this.send<CdpAXTree>("Accessibility.getFullAXTree", {}, sessionId);
    const converted = convertAxTree(tree);
    assertNoBrowserChallenge({ url: info.url, title: info.title, nodes: converted.nodes });
    return { targetId, sessionId, info, converted };
  }

  async snapshot(target: ParsedTarget, opts: SnapshotRequestOptions = {}): Promise<SnapshotBuildResult> {
    const targetId = await this.resolveTabId(target);
    const sessionId = await this.attachSession(targetId);
    const live = await this.fetchLivePage(targetId, sessionId);
    const filterKey = `${targetId}|${JSON.stringify({
      interactive: opts.interactive === true,
      query: (opts.query ?? "").trim().toLowerCase(),
      maxNodes: opts.maxNodes ?? null,
      maxDepth: opts.maxDepth ?? null
    })}`;
    const previous = opts.fullTree === true
      ? undefined
      : opts.previous ?? this.lastSnapshots.get(filterKey);
    const result = buildSnapshot(live.converted.nodes, {
      ...(opts.interactive !== undefined ? { interactive: opts.interactive } : {}),
      ...(opts.query !== undefined ? { query: opts.query } : {}),
      ...(opts.maxNodes !== undefined ? { maxNodes: opts.maxNodes } : {}),
      ...(opts.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}),
      ...(previous !== undefined ? { previous } : {})
    });

    this.lastSnapshots.set(filterKey, result.state);
    const refMap = new Map<string, SnapshotRef>();
    for (const entry of result.state.entries) {
      if (entry.ref === undefined || entry.key === undefined) continue;
      const backendDOMNodeId = live.converted.backendByKey.get(entry.key);
      if (backendDOMNodeId === undefined) continue;
      refMap.set(entry.ref, {
        ref: entry.ref,
        key: entry.key,
        backendDOMNodeId,
        entry
      });
    }
    this.lastRefs.set(targetId, refMap);
    return result;
  }

  private resolveRef(targetId: string, live: LivePage, req: ActRequest): ResolvedRef {
    if (req.ref === undefined || req.ref.trim() === "") {
      throw new OmniError("invalid_argument", `"${req.kind}" requires "ref" (e.g. @e1 from snapshot)`, {
        hint: "Run snapshot, then pass the [ref=@eN] of the target element."
      });
    }
    const ref = normalizeRef(req.ref);
    const refs = this.lastRefs.get(targetId);
    const info = refs?.get(ref);
    if (info === undefined) {
      throw new OmniError("stale_ref", `Ref ${ref} is not present in the latest snapshot for this tab.`, {
        retryable: true,
        sideEffectDelivered: "no",
        hint: "Take a fresh snapshot and use its current @eN refs."
      });
    }
    const liveNode = live.converted.byBackendId.get(info.backendDOMNodeId);
    if (liveNode === undefined) {
      const label = info.entry.name !== undefined ? ` ${JSON.stringify(info.entry.name)}` : "";
      throw new OmniError(
        "stale_ref",
        `Element referenced by ${ref} (${info.entry.role}${label}) is no longer present in the current tree.`,
        {
          retryable: true,
          sideEffectDelivered: "no",
          hint: "Take a fresh snapshot to see the current tree."
        }
      );
    }
    return { ...info, live: liveNode };
  }

  private assertEnabled(resolved: ResolvedRef): void {
    if (resolved.live.node.disabled !== true) return;
    const label = resolved.live.node.name !== undefined ? ` ${JSON.stringify(resolved.live.node.name)}` : "";
    throw new OmniError(
      "disabled",
      `Element ${resolved.ref} (${resolved.live.node.role}${label}) is disabled.`,
      {
        retryable: false,
        sideEffectDelivered: "no",
        hint: "Wait for the element to become enabled (wait --enabled @eN) or satisfy its prerequisite first."
      }
    );
  }

  private async getBoxCenter(sessionId: string, backendDOMNodeId: number): Promise<BoxCenter> {
    try {
      await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: backendDOMNodeId }, sessionId);
    } catch {
      // Best-effort; the element may already be in view.
    }
    let model: { model?: { border?: unknown; content?: unknown; padding?: unknown } };
    try {
      model = await this.send<{ model?: { border?: unknown; content?: unknown; padding?: unknown } }>(
        "DOM.getBoxModel",
        { backendNodeId: backendDOMNodeId },
        sessionId
      );
    } catch {
      throw new OmniError("outside_viewport", `Element has no visible box model (backendDOMNodeId=${backendDOMNodeId}).`, {
        retryable: true,
        sideEffectDelivered: "no",
        hint: "Scroll the element into view, then take a fresh snapshot."
      });
    }
    const rawQuad = model.model?.border ?? model.model?.content ?? model.model?.padding;
    if (!Array.isArray(rawQuad) || rawQuad.length < 8) {
      throw new OmniError("outside_viewport", `Element has no valid box quad (backendDOMNodeId=${backendDOMNodeId}).`, {
        retryable: true,
        sideEffectDelivered: "no",
        hint: "Scroll the element into view, then take a fresh snapshot."
      });
    }
    const quad = rawQuad.slice(0, 8);
    if (quad.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
      throw new OmniError("outside_viewport", `Element has a non-finite box quad (backendDOMNodeId=${backendDOMNodeId}).`, {
        retryable: true,
        sideEffectDelivered: "no",
        hint: "Scroll the element into view, then take a fresh snapshot."
      });
    }
    const x1 = quad[0] as number;
    const y1 = quad[1] as number;
    const x3 = quad[4] as number;
    const y3 = quad[5] as number;
    return { x: Math.round((x1 + x3) / 2), y: Math.round((y1 + y3) / 2) };
  }

  private async backendIdForNodeId(sessionId: string, nodeId: number): Promise<number | undefined> {
    try {
      const described = await this.send<{ node?: { backendNodeId?: unknown } }>(
        "DOM.describeNode",
        { nodeId },
        sessionId
      );
      return typeof described.node?.backendNodeId === "number" ? described.node.backendNodeId : undefined;
    } catch {
      return undefined;
    }
  }

  private async isDescendant(
    sessionId: string,
    candidateBackendId: number,
    ancestorBackendId: number
  ): Promise<boolean> {
    let current = candidateBackendId;
    for (let depth = 0; depth < 16; depth += 1) {
      if (current === ancestorBackendId) return true;
      let parentId: number | undefined;
      try {
        const described = await this.send<{ node?: { parentId?: unknown } }>(
          "DOM.describeNode",
          { backendNodeId: current, depth: 0 },
          sessionId
        );
        if (typeof described.node?.parentId === "number") parentId = described.node.parentId;
      } catch {
        return false;
      }
      if (parentId === undefined || parentId <= 0) return false;
      let nextBackendId: number | undefined;
      try {
        const parent = await this.send<{ node?: { backendNodeId?: unknown } }>(
          "DOM.describeNode",
          { nodeId: parentId, depth: 0 },
          sessionId
        );
        if (typeof parent.node?.backendNodeId === "number") nextBackendId = parent.node.backendNodeId;
      } catch {
        return false;
      }
      if (nextBackendId === undefined || nextBackendId === current) return false;
      current = nextBackendId;
    }
    return false;
  }

  /**
   * Resolve the element, compute its box center, verify the element at that
   * point via DOM.getNodeForLocation (occlusion -> `covered`), then check disabled.
   */
  private async checkClickable(live: LivePage, resolved: ResolvedRef): Promise<BoxCenter> {
    const center = await this.getBoxCenter(live.sessionId, resolved.backendDOMNodeId);
    let hit: { backendNodeId?: unknown; nodeId?: unknown };
    try {
      hit = await this.send<{ backendNodeId?: unknown; nodeId?: unknown }>(
        "DOM.getNodeForLocation",
        { x: center.x, y: center.y, includeUserAgentShadowDOM: false },
        live.sessionId
      );
    } catch {
      hit = {};
    }
    let hitBackendId = typeof hit.backendNodeId === "number"
      ? hit.backendNodeId
      : typeof hit.nodeId === "number"
        ? await this.backendIdForNodeId(live.sessionId, hit.nodeId)
        : undefined;

    let covered = false;
    if (hitBackendId !== undefined && hitBackendId !== resolved.backendDOMNodeId) {
      const descendant = await this.isDescendant(live.sessionId, hitBackendId, resolved.backendDOMNodeId);
      if (!descendant) covered = true;
    }

    if (covered) {
      const label = resolved.live.node.name !== undefined
        ? ` ${JSON.stringify(resolved.live.node.name)}`
        : "";
      throw new OmniError(
        "covered",
        `Element ${resolved.ref} (${resolved.live.node.role}${label}) is covered by another element at (${center.x}, ${center.y}) (hit backendDOMNodeId=${String(hitBackendId)}).`,
        {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Dismiss the overlay/modal covering it, then take a fresh snapshot."
        }
      );
    }

    this.assertEnabled(resolved);
    return center;
  }

  private async click(live: LivePage, req: ActRequest): Promise<ActResult> {
    const resolved = this.resolveRef(live.targetId, live, req);
    const center = await this.checkClickable(live, resolved);
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: center.x,
      y: center.y,
      button: "none",
      buttons: 0
    }, live.sessionId);
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: center.x,
      y: center.y,
      button: "left",
      buttons: 1,
      clickCount: 1
    }, live.sessionId);
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: center.x,
      y: center.y,
      button: "left",
      buttons: 0,
      clickCount: 1
    }, live.sessionId);
    const label = resolved.live.node.name !== undefined
      ? ` ${JSON.stringify(resolved.live.node.name)}`
      : "";
    return {
      kind: req.kind,
      ref: resolved.ref,
      sideEffectDelivered: "yes",
      message: `Clicked ${resolved.live.node.role}${label} at (${center.x}, ${center.y}).`,
      data: { x: center.x, y: center.y }
    };
  }

  private async hover(live: LivePage, req: ActRequest): Promise<ActResult> {
    const resolved = this.resolveRef(live.targetId, live, req);
    const center = await this.checkClickable(live, resolved);
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: center.x,
      y: center.y,
      button: "none",
      buttons: 0
    }, live.sessionId);
    return {
      kind: req.kind,
      ref: resolved.ref,
      sideEffectDelivered: "no",
      message: `Hovered ${resolved.live.node.role} at (${center.x}, ${center.y}).`,
      data: { x: center.x, y: center.y }
    };
  }

  private async focus(live: LivePage, req: ActRequest): Promise<ActResult> {
    const resolved = this.resolveRef(live.targetId, live, req);
    this.assertEnabled(resolved);
    await this.send("DOM.focus", { backendNodeId: resolved.backendDOMNodeId }, live.sessionId);
    const label = resolved.live.node.name !== undefined
      ? ` ${JSON.stringify(resolved.live.node.name)}`
      : "";
    return {
      kind: req.kind,
      ref: resolved.ref,
      sideEffectDelivered: "no",
      message: `Focused ${resolved.live.node.role}${label}.`
    };
  }

  private async typeInto(live: LivePage, req: ActRequest, kind: "type" | "fill"): Promise<ActResult> {
    const text = req.text;
    if (text === undefined || typeof text !== "string") {
      throw new OmniError("invalid_argument", `${kind} requires "text"`, {
        hint: `Example: act <target> ${kind} --ref @e1 --text "hello"`
      });
    }
    if (kind === "type" && text.length === 0) {
      throw new OmniError("invalid_argument", '"type" requires non-empty "text" (use "fill" to clear a field)');
    }
    const resolved = this.resolveRef(live.targetId, live, req);
    this.assertEnabled(resolved);
    if (!isTextEntryRole(resolved.live.node.role)) {
      throw new OmniError(
        "invalid_argument",
        `Cannot ${kind} into ${resolved.live.node.role}; expected a textbox.`,
        { hint: "Pass the ref of a textbox/searchbox element." }
      );
    }

    await this.send("DOM.focus", { backendNodeId: resolved.backendDOMNodeId }, live.sessionId);
    const previousValue = resolved.live.node.value !== undefined ? String(resolved.live.node.value) : "";

    if (kind === "fill") {
      const modifier = isMacPlatform(this.platform) ? 4 : 2;
      await this.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        modifiers: modifier,
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65
      }, live.sessionId);
      await this.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        modifiers: modifier,
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65
      }, live.sessionId);
    }

    if (text.length > 0) {
      await this.send("Input.insertText", { text }, live.sessionId);
    } else {
      await this.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8
      }, live.sessionId);
      await this.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8
      }, live.sessionId);
    }

    const afterTree = await this.send<CdpAXTree>("Accessibility.getFullAXTree", {}, live.sessionId);
    const afterConverted = convertAxTree(afterTree);
    const afterNode = afterConverted.byBackendId.get(resolved.backendDOMNodeId);
    const actual = afterNode?.node.value !== undefined ? String(afterNode.node.value) : "";
    const expected = kind === "fill" ? text : `${previousValue}${text}`;
    if (afterNode === undefined || actual !== expected) {
      throw new OmniError(
        "verification_failed",
        `${kind === "fill" ? "Filled" : "Typed"} value read-back mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.`,
        {
          retryable: false,
          sideEffectDelivered: "maybe",
          hint: "The input may not have been applied; take a fresh snapshot to inspect the field before retrying."
        }
      );
    }
    const label = resolved.live.node.name !== undefined
      ? ` ${JSON.stringify(resolved.live.node.name)}`
      : "";
    return {
      kind,
      ref: resolved.ref,
      sideEffectDelivered: "yes",
      message: `${kind === "fill" ? "Filled" : "Typed"} ${JSON.stringify(text)} into ${resolved.live.node.role}${label}.`,
      data: { value: actual }
    };
  }

  private async pressKey(live: LivePage, req: ActRequest): Promise<ActResult> {
    const keyName = (req.key ?? req.text ?? "").trim();
    if (keyName === "") {
      throw new OmniError("invalid_argument", 'press requires "key" (e.g. Enter, Tab, Escape)', {
        hint: "Example: act <target> press --key Enter"
      });
    }
    let ref: string | undefined;
    let targetNode: A11yNode | undefined;
    if (req.ref !== undefined && req.ref.trim() !== "") {
      const resolved = this.resolveRef(live.targetId, live, req);
      this.assertEnabled(resolved);
      ref = resolved.ref;
      targetNode = resolved.live.node;
      await this.send("DOM.focus", { backendNodeId: resolved.backendDOMNodeId }, live.sessionId);
    }

    const definition = keyDefinition(keyName);
    const base = {
      key: definition.key,
      code: definition.code,
      windowsVirtualKeyCode: definition.keyCode,
      nativeVirtualKeyCode: definition.keyCode
    };
    await this.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      ...base,
      ...(definition.text !== undefined ? { text: definition.text } : {})
    }, live.sessionId);
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      ...base
    }, live.sessionId);

    const targetLabel = targetNode !== undefined && targetNode.name !== undefined
      ? ` on ${targetNode.role} ${JSON.stringify(targetNode.name)}`
      : targetNode !== undefined
        ? ` on ${targetNode.role}`
        : "";
    return {
      kind: req.kind,
      ...(ref !== undefined ? { ref } : {}),
      sideEffectDelivered: "yes",
      message: `Pressed ${keyName}${targetLabel}.`,
      data: { key: definition.key, code: definition.code }
    };
  }

  private async viewportCenter(sessionId: string): Promise<BoxCenter> {
    try {
      const metrics = await this.send<{
        cssLayoutViewport?: { clientWidth?: unknown; clientHeight?: unknown };
      }>("Page.getLayoutMetrics", {}, sessionId);
      const viewport = metrics.cssLayoutViewport;
      if (
        viewport !== undefined &&
        typeof viewport.clientWidth === "number" &&
        typeof viewport.clientHeight === "number" &&
        viewport.clientWidth > 0 &&
        viewport.clientHeight > 0
      ) {
        return {
          x: Math.round(viewport.clientWidth / 2),
          y: Math.round(viewport.clientHeight / 2)
        };
      }
    } catch {
      // fall back to a reasonable default viewport
    }
    return { x: 400, y: 300 };
  }

  private async scroll(live: LivePage, req: ActRequest): Promise<ActResult> {
    const direction = (req.direction ?? "down") as string;
    if (!["up", "down", "left", "right"].includes(direction)) {
      throw new OmniError("invalid_argument", `Invalid scroll direction "${String(direction)}"`, {
        hint: "Use one of: up, down, left, right"
      });
    }
    const amount = req.amount ?? 300;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      throw new OmniError("invalid_argument", `Scroll amount must be a positive number, got ${String(amount)}`);
    }
    const center = await this.viewportCenter(live.sessionId);
    const deltaX = direction === "left" ? -amount : direction === "right" ? amount : 0;
    const deltaY = direction === "up" ? -amount : direction === "down" ? amount : 0;
    await this.send("Input.dispatchMouseWheel", {
      x: center.x,
      y: center.y,
      deltaX,
      deltaY
    }, live.sessionId);
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `Scrolled ${direction} by ${amount}px.`,
      data: { direction, amount, x: center.x, y: center.y }
    };
  }

  private async navigate(live: LivePage, req: ActRequest): Promise<ActResult> {
    if (typeof req.url !== "string" || req.url.trim() === "") {
      throw new OmniError("invalid_argument", 'navigate requires "url"', {
        hint: "Example: act browser:chrome:1 navigate --url https://example.com"
      });
    }
    const url = req.url.trim();
    const challenge = detectBrowserChallenge({ url });
    if (challenge !== null) throw challengeDetectedError(challenge);
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new OmniError("invalid_argument", `Invalid URL "${url}"`, {
        hint: "Include a scheme, e.g. https://example.com/page"
      });
    }
    const response = await this.send<{ errorText?: unknown }>(
      "Page.navigate",
      { url: parsedUrl.href },
      live.sessionId
    );
    if (typeof response.errorText === "string" && response.errorText !== "") {
      throw new OmniError("internal_error", `Navigation to ${parsedUrl.href} failed: ${response.errorText}`, {
        retryable: true,
        sideEffectDelivered: "maybe",
        hint: "Check the URL and network access, then take a fresh snapshot."
      });
    }
    this.pageInfo.set(live.targetId, { ...this.pageInfo.get(live.targetId), url: parsedUrl.href, title: "" });
    const managed = this.managed.get(live.targetId);
    if (managed !== undefined) {
      managed.url = parsedUrl.href;
      managed.lastUsedAt = this.now();
    }
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `Navigated to ${parsedUrl.href}.`,
      data: { url: parsedUrl.href }
    };
  }

  private async open(target: ParsedTarget, req: ActRequest): Promise<ActResult> {
    if (target.surface !== "browser") {
      throw new OmniError(
        "invalid_argument",
        `BrowserCdpDriver only supports browser targets, got ${target.surface} (${formatTarget(target)}).`
      );
    }
    if (typeof req.url !== "string" || req.url.trim() === "") {
      throw new OmniError("invalid_argument", 'open requires "url"', {
        hint: "Example: act browser:chrome open --url https://example.com"
      });
    }
    const url = req.url.trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new OmniError("invalid_argument", `Invalid URL "${url}"`, {
        hint: "Include a scheme, e.g. https://example.com/page"
      });
    }
    const challenge = detectBrowserChallenge({ url: parsedUrl.href });
    if (challenge !== null) throw challengeDetectedError(challenge);

    const foreground = req.foreground === true;
    const ephemeralOverride = (req as BrowserActRequest).ephemeral;
    const ephemeral = typeof ephemeralOverride === "boolean" ? ephemeralOverride : this.defaultEphemeral;
    const pages = await this.listPageTargets();
    const wanted = normalizeUrlForCompare(parsedUrl.href);
    const existing = pages.find((page) => normalizeUrlForCompare(page.url) === wanted);

    if (existing !== undefined) {
      const sessionId = await this.attachSession(existing.targetId);
      // Safety check: never reuse/hand back a tab sitting on a challenge page.
      await this.fetchLivePage(existing.targetId, sessionId);
      const now = this.now();
      const managed = this.managed.get(existing.targetId);
      if (managed !== undefined) {
        managed.url = parsedUrl.href;
        managed.lastUsedAt = now;
        if (typeof ephemeralOverride === "boolean") managed.ephemeral = ephemeral;
      }
      if (foreground) {
        try {
          await this.send("Target.activateTarget", { targetId: existing.targetId });
        } catch {
          // Best-effort foreground activation.
        }
        this.activeTargetId = existing.targetId;
      }
      return {
        kind: req.kind,
        sideEffectDelivered: "no",
        message: `Reused existing tab for ${parsedUrl.href}.`,
        data: {
          targetId: existing.targetId,
          url: parsedUrl.href,
          reused: true,
          background: !foreground,
          ephemeral: managed?.ephemeral ?? false
        }
      };
    }

    const created = await this.send<{ targetId?: unknown }>("Target.createTarget", {
      url: parsedUrl.href,
      background: !foreground
    });
    if (typeof created.targetId !== "string" || created.targetId === "") {
      throw new OmniError("internal_error", "Target.createTarget did not return a targetId.", {
        retryable: true,
        sideEffectDelivered: "no"
      });
    }
    const targetId = created.targetId;
    const now = this.now();
    this.managed.set(targetId, {
      targetId,
      url: parsedUrl.href,
      browser: this.browserKind,
      createdAt: now,
      lastUsedAt: now,
      ephemeral,
      background: !foreground
    });
    this.pageInfo.set(targetId, { url: parsedUrl.href, title: "", type: "page" });
    if (foreground) this.activeTargetId = targetId;
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `Opened ${parsedUrl.href} in a ${foreground ? "foreground" : "background"} tab.`,
      data: {
        targetId,
        url: parsedUrl.href,
        reused: false,
        background: !foreground,
        ephemeral
      }
    };
  }

  async act(target: ParsedTarget, req: ActRequest): Promise<ActResult> {
    const kind = req.kind;
    if (typeof kind !== "string" || !(ACT_KINDS as readonly string[]).includes(kind)) {
      throw new OmniError("invalid_argument", `Unsupported action kind "${String(kind)}"`, {
        hint: `Supported kinds: ${ACT_KINDS.join(", ")}`
      });
    }
    if (target.surface !== "browser") {
      throw new OmniError(
        "invalid_argument",
        `BrowserCdpDriver only supports browser targets, got ${target.surface} (${formatTarget(target)}).`
      );
    }
    if (kind === "open") {
      return this.open(target, req);
    }

    const targetId = await this.resolveTabId(target);
    const sessionId = await this.attachSession(targetId);
    // Fresh tree check: challenge page blocks every action before any side effect;
    // stale refs are detected against the live tree below.
    const live = await this.fetchLivePage(targetId, sessionId);

    let result: ActResult;
    switch (kind) {
      case "click":
        result = await this.click(live, req);
        break;
      case "hover":
        result = await this.hover(live, req);
        break;
      case "focus":
        result = await this.focus(live, req);
        break;
      case "type":
        result = await this.typeInto(live, req, "type");
        break;
      case "fill":
        result = await this.typeInto(live, req, "fill");
        break;
      case "press":
      case "key":
        result = await this.pressKey(live, req);
        break;
      case "scroll":
        result = await this.scroll(live, req);
        break;
      case "navigate":
      case "goto":
        result = await this.navigate(live, req);
        break;
      default:
        throw new OmniError("invalid_argument", `Unsupported action kind "${kind}"`, {
          hint: `Supported kinds: ${ACT_KINDS.join(", ")}`
        });
    }

    const managed = this.managed.get(targetId);
    if (managed !== undefined) managed.lastUsedAt = this.now();
    return result;
  }

  async wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult> {
    const hasText = req.text !== undefined;
    const hasGone = req.gone !== undefined;
    const hasEnabled = req.enabled !== undefined;
    if (!hasText && !hasGone && !hasEnabled) {
      throw new OmniError("invalid_argument", "wait requires at least one of: text, gone, enabled", {
        hint: 'Example: wait browser:chrome:1 --text "Order placed" --timeout 3000'
      });
    }
    if (hasText && req.text === "") {
      throw new OmniError("invalid_argument", 'wait "text" must be non-empty');
    }
    if (hasGone && req.gone === "") {
      throw new OmniError("invalid_argument", 'wait "gone" must be non-empty');
    }
    if (hasEnabled && req.enabled === "") {
      throw new OmniError("invalid_argument", 'wait "enabled" must be non-empty');
    }
    const timeoutMs = req.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new OmniError("invalid_argument", `timeoutMs must be a number >= 0, got ${String(timeoutMs)}`);
    }
    const pollIntervalMs = req.pollIntervalMs ?? DEFAULT_WAIT_POLL_MS;
    if (typeof pollIntervalMs !== "number" || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new OmniError("invalid_argument", `pollIntervalMs must be a number > 0, got ${String(pollIntervalMs)}`);
    }

    const conditions: string[] = [];
    if (hasText) conditions.push(`text=${JSON.stringify(req.text)}`);
    if (hasGone) conditions.push(`gone=${JSON.stringify(req.gone)}`);
    if (hasEnabled) conditions.push(`enabled=${JSON.stringify(req.enabled)}`);

    const targetId = await this.resolveTabId(target);
    const sessionId = await this.attachSession(targetId);

    let enabledRef: { normalized: string; key: string; backendDOMNodeId: number } | undefined;
    if (hasEnabled && REF_PATTERN.test((req.enabled as string).trim())) {
      const normalized = normalizeRef(req.enabled as string);
      const refs = this.lastRefs.get(targetId);
      const info = refs?.get(normalized);
      if (info === undefined) {
        throw new OmniError(
          "stale_ref",
          `No live snapshot ref ${normalized} for this tab; cannot resolve it for wait --enabled.`,
          {
            retryable: true,
            sideEffectDelivered: "no",
            hint: "Take a fresh snapshot first, then retry with its current @eN ref."
          }
        );
      }
      enabledRef = {
        normalized,
        key: info.key,
        backendDOMNodeId: info.backendDOMNodeId
      };
    }

    const started = Date.now();
    const deadline = started + timeoutMs;
    for (;;) {
      const live = await this.fetchLivePage(targetId, sessionId);
      const treeResult = buildSnapshot(live.converted.nodes, {});
      const lowerText = treeResult.text.toLowerCase();
      const matched: NonNullable<WaitResult["matched"]> = {};
      let ok = true;

      if (hasText && typeof req.text === "string") {
        if (lowerText.includes(req.text.toLowerCase())) matched.text = req.text;
        else ok = false;
      }
      if (hasGone && typeof req.gone === "string") {
        if (!lowerText.includes(req.gone.toLowerCase())) matched.gone = req.gone;
        else ok = false;
      }
      if (hasEnabled && typeof req.enabled === "string") {
        if (enabledRef !== undefined) {
          const node = live.converted.byBackendId.get(enabledRef.backendDOMNodeId);
          const enabled = node !== undefined && node.node.disabled !== true && node.interactive;
          if (enabled) {
            matched.enabledRef = enabledRef.normalized;
            matched.enabledKey = enabledRef.key;
          } else {
            ok = false;
          }
        } else {
          const lowered = req.enabled.toLowerCase();
          let matchedNode: ConvertedAxNode | undefined;
          for (const candidate of live.converted.flat) {
            if (!candidate.interactive || candidate.node.disabled === true) continue;
            const haystack = `${candidate.node.role} ${candidate.node.name ?? ""} ${candidate.node.value !== undefined ? String(candidate.node.value) : ""}`.toLowerCase();
            if (haystack.includes(lowered)) {
              matchedNode = candidate;
              break;
            }
          }
          if (matchedNode !== undefined) {
            matched.enabledKey = matchedNode.key;
            matched.enabledRef = req.enabled;
          } else {
            ok = false;
          }
        }
      }

      const now = Date.now();
      if (ok) {
        return {
          satisfied: true,
          elapsedMs: Math.max(0, now - started),
          conditions,
          matched
        };
      }
      if (now >= deadline) {
        throw new OmniError(
          "wait_timeout",
          `Timed out after ${timeoutMs}ms waiting for ${conditions.join(" and ")}.`,
          {
            retryable: true,
            sideEffectDelivered: "no",
            hint: "Take a fresh snapshot to inspect the current state, or increase timeoutMs."
          }
        );
      }
      const remaining = deadline - now;
      await sleep(Math.max(1, Math.min(pollIntervalMs, remaining)));
    }
  }

  async screenshot(target: ParsedTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    const format: ScreenshotFormat = req.format ?? "png";
    if (format !== "png" && format !== "jpeg" && format !== "webp") {
      throw new OmniError("invalid_argument", `Unsupported screenshot format "${String(format)}"`, {
        hint: "Use one of: png, jpeg, webp"
      });
    }
    const targetId = await this.resolveTabId(target);
    const sessionId = await this.attachSession(targetId);
    const fullPage = req.fullPage === true;
    const shot = await this.send<{ data?: unknown }>(
      "Page.captureScreenshot",
      {
        format,
        fromSurface: true,
        ...(fullPage ? { captureBeyondViewport: true } : {})
      },
      sessionId
    );
    if (typeof shot.data !== "string" || shot.data === "") {
      throw new OmniError("internal_error", "Page.captureScreenshot returned no image data.", {
        retryable: true,
        sideEffectDelivered: "no"
      });
    }

    let width: number | undefined;
    let height: number | undefined;
    try {
      const metrics = await this.send<{
        cssContentSize?: { width?: unknown; height?: unknown };
        contentSize?: { width?: unknown; height?: unknown };
        cssLayoutViewport?: { clientWidth?: unknown; clientHeight?: unknown };
        layoutViewport?: { clientWidth?: unknown; clientHeight?: unknown };
      }>("Page.getLayoutMetrics", {}, sessionId);
      if (fullPage) {
        const size = metrics.cssContentSize ?? metrics.contentSize;
        if (size !== undefined && typeof size.width === "number" && typeof size.height === "number") {
          width = Math.round(size.width);
          height = Math.round(size.height);
        }
      } else {
        const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport;
        if (
          viewport !== undefined &&
          typeof viewport.clientWidth === "number" &&
          typeof viewport.clientHeight === "number"
        ) {
          width = Math.round(viewport.clientWidth);
          height = Math.round(viewport.clientHeight);
        }
      }
    } catch {
      // fall back to base64 PNG header or defaults
    }

    if ((width === undefined || height === undefined) && format === "png") {
      const buffer = Buffer.from(shot.data, "base64");
      if (buffer.length >= 24 && buffer.readUInt32BE(0) === 0x89504e47) {
        width = buffer.readUInt32BE(16);
        height = buffer.readUInt32BE(20);
      }
    }

    const mimeType = format === "png" ? "image/png" : format === "jpeg" ? "image/jpeg" : "image/webp";
    return {
      data: shot.data,
      mimeType,
      format,
      width: width ?? 1280,
      height: height ?? 720
    };
  }

  /**
   * Close managed tabs whose last activity is older than `maxIdleMs` (and any
   * ephemeral managed tabs). Returns the target ids that were closed.
   */
  async cleanupIdleTabs(maxIdleMs: number = this.idleTabTimeoutMs ?? 0): Promise<string[]> {
    if (typeof maxIdleMs !== "number" || !Number.isFinite(maxIdleMs) || maxIdleMs < 0) {
      throw new OmniError("invalid_argument", `maxIdleMs must be a number >= 0, got ${String(maxIdleMs)}`);
    }
    if (this.managed.size === 0) return [];
    const client = this.client;
    if (client === null || !client.isConnected()) return [];

    const now = this.now();
    const closed: string[] = [];
    for (const [targetId, tab] of [...this.managed.entries()]) {
      const idleFor = now - tab.lastUsedAt;
      if (!tab.ephemeral && idleFor < maxIdleMs) continue;
      try {
        await client.send("Target.closeTarget", { targetId });
      } catch {
        // Tab might already be closed; still forget it locally.
      }
      this.forgetTarget(targetId);
      closed.push(targetId);
    }
    return closed;
  }

  async close(): Promise<void> {
    this.clearEventSubscribers();
    const client = this.client;
    if (client !== null && client.isConnected()) {
      for (const targetId of [...this.managed.keys()]) {
        try {
          await client.send("Target.closeTarget", { targetId }, undefined, Math.min(this.requestTimeoutMs, 2000));
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    this.managed.clear();
    this.lastSnapshots.clear();
    this.lastRefs.clear();
    this.pageInfo.clear();
    this.enabledAccessibility.clear();
    this.activeTargetId = undefined;
    this.client = null;
    this.connectPromise = null;
    if (!this.explicitEndpoint) this.endpoint = null;
    if (client !== null) await client.close();
  }
}

