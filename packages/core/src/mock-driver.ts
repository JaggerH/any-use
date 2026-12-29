import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  ACT_KINDS,
  type ActRequest,
  type ActResult,
  type DriverCapabilities,
  type DriverTargetInfo,
  type AnyDriver,
  type ScreenshotFormat,
  type ScreenshotRequest,
  type ScreenshotResult,
  type SnapshotRequestOptions,
  type WaitRequest,
  type WaitResult
} from "./driver.js";
import { AnyError } from "./errors.js";
import { createChallengeError } from "./challenge.js";
import { AnyRouter, hasSemanticLocator, type SnapshotCacheStore } from "./router.js";
import { SessionLeaseManager } from "./session.js";
import { formatTarget, type BrowserTarget, type ParsedTarget, type Surface } from "./target.js";
import { buildSnapshot, INTERACTIVE_ROLES, type A11yNode, type SnapshotBuildResult, type SnapshotState } from "./tree.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const REF_PATTERN = new RegExp("^@?e[0-9]+$");

export interface BrowserPendingEffect {
  applyAt: number;
  kind: "search" | "load-more";
  query?: string;
}

export interface BrowserPageState {
  kind: "browser";
  target: string;
  title: string;
  url: string;
  searchValue: string;
  emailValue: string;
  overlayVisible: boolean;
  results: string[];
  loadedMore: boolean;
  statusText: string;
  focusedKey?: string;
  challenge: boolean;
  pending?: BrowserPendingEffect[];
}

export interface DesktopPageState {
  kind: "desktop";
  target: string;
  appName: string;
  windowTitle: string;
  noteTitle: string;
  noteBody: string;
  saved: boolean;
  focusedKey?: string;
}

type MockPageState = BrowserPageState | DesktopPageState;

/** Serializable state of the offline mock world (shared across CLI invocations). */
export interface MockWorldData {
  version: 1;
  browserPages: Record<string, BrowserPageState>;
  desktopPages: Record<string, DesktopPageState>;
  lastSnapshots: Record<string, SnapshotState>;
  /** Canonical targets closed with `tab-close` (filtered from targets()). */
  closedTabs?: string[];
}

export interface MockStateStore {
  load(): MockWorldData | null;
  save(data: MockWorldData): void;
}

export class MemoryMockStateStore implements MockStateStore {
  private data: MockWorldData | null = null;

  load(): MockWorldData | null {
    return this.data === null ? null : structuredClone(this.data);
  }

  save(data: MockWorldData): void {
    this.data = structuredClone(data);
  }
}

/** JSON file-backed mock state so `any-use --mock` remembers state across CLI calls. */
export class FileMockStateStore implements MockStateStore {
  constructor(readonly filePath: string) {}

  load(): MockWorldData | null {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<MockWorldData> | null;
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        parsed.version !== 1 ||
        typeof parsed.browserPages !== "object" || parsed.browserPages === null ||
        typeof parsed.desktopPages !== "object" || parsed.desktopPages === null ||
        typeof parsed.lastSnapshots !== "object" || parsed.lastSnapshots === null
      ) {
        return null;
      }
      const closedTabs = Array.isArray(parsed.closedTabs)
        ? parsed.closedTabs.filter((item): item is string => typeof item === "string")
        : undefined;
      return {
        version: 1,
        browserPages: parsed.browserPages,
        desktopPages: parsed.desktopPages,
        lastSnapshots: parsed.lastSnapshots,
        ...(closedTabs !== undefined ? { closedTabs } : {})
      };
    } catch {
      return null;
    }
  }

  save(data: MockWorldData): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, `${JSON.stringify(data)}\n`, "utf8");
  }
}

export function createEmptyMockWorld(): MockWorldData {
  return { version: 1, browserPages: {}, desktopPages: {}, lastSnapshots: {}, closedTabs: [] };
}

export interface MockDriverOptions {
  surface?: "browser" | "desktop";
  asyncDelayMs?: number;
  now?: () => number;
  store?: MockStateStore;
}

export interface CreateMockRouterOptions extends Omit<MockDriverOptions, "surface"> {
  leaseManager?: SessionLeaseManager;
  snapshotCacheStore?: SnapshotCacheStore;
  security?: import("./security.js").ActSecurityPolicy;
  challengeWebhookUrl?: string;
  challengeWebhookHost?: string;
  challengeWebhookFetch?: typeof fetch;
  challengeWebhookDedupeMs?: number;
  challengeWebhookTimeoutMs?: number;
}

interface ResolvedElement {
  ref: string;
  key: string;
  node: A11yNode;
  entryId: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isInteractiveNode(node: A11yNode): boolean {
  if (typeof node.interactive === "boolean") return node.interactive;
  return INTERACTIVE_ROLES.has(node.role.toLowerCase());
}

function isTextEntryRole(role: string): boolean {
  return ["textbox", "searchbox", "combobox", "textarea", "input"].includes(role.toLowerCase());
}

function collectKeyed(nodes: A11yNode[], map = new Map<string, A11yNode>()): Map<string, A11yNode> {
  for (const node of nodes) {
    if (node.key !== undefined) map.set(node.key, node);
    if (node.children && node.children.length > 0) collectKeyed(node.children, map);
  }
  return map;
}

function interactiveKeys(nodes: A11yNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (node.key !== undefined && isInteractiveNode(node)) out.push(node.key);
    if (node.children && node.children.length > 0) interactiveKeys(node.children, out);
  }
  return out;
}

function updateBrowserText(page: BrowserPageState, key: string, updater: (current: string) => string): boolean {
  if (key === "search") {
    page.searchValue = updater(page.searchValue);
    return true;
  }
  if (key === "email") {
    page.emailValue = updater(page.emailValue);
    return true;
  }
  return false;
}

function updateDesktopText(page: DesktopPageState, key: string, updater: (current: string) => string): boolean {
  if (key === "note-title") {
    page.noteTitle = updater(page.noteTitle);
    page.saved = false;
    return true;
  }
  if (key === "note-body") {
    page.noteBody = updater(page.noteBody);
    page.saved = false;
    return true;
  }
  return false;
}

function titleForUrl(url: string): string {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    throw new AnyError("invalid_argument", `Invalid URL "${url}"`, {
      hint: "Include a scheme, e.g. https://example.com/page"
    });
  }
  if (hostname.includes("help")) return "Mock Help";
  if (hostname.includes("mock.shop")) return "Mock Shop — Checkout";
  return `Mock Page — ${hostname}`;
}

/**
 * Programmable in-memory/file-backed driver used by unit tests and `any-use --mock`.
 * Simulates Browser + Desktop targets: clickable buttons, text entry with
 * write-back, a covering cookie banner, a CAPTCHA challenge, and async state
 * changes for wait (stored as due-time effects so they survive CLI invocations).
 */
export class MockDriver implements AnyDriver {
  readonly surface: Surface;
  readonly name = "mock";
  private readonly asyncDelayMs: number;
  private readonly now: () => number;
  private readonly store: MockStateStore;

  constructor(options: MockDriverOptions = {}) {
    this.surface = options.surface ?? "browser";
    this.asyncDelayMs = options.asyncDelayMs ?? 30;
    this.now = options.now ?? (() => Date.now());
    this.store = options.store ?? new MemoryMockStateStore();
  }

  capabilities(): DriverCapabilities {
    if (this.surface === "desktop") {
      return {
        snapshot: true,
        act: true,
        wait: true,
        screenshot: true,
        targets: true,
        actions: ["click", "right-click", "type", "fill", "press", "key", "focus", "hover"],
        permissions: { accessibility: true, screenRecording: true },
        notes: "Offline MockDriver (desktop). Native A11y + Relay driver ships in M3."
      };
    }
    return {
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true,
      actions: ["click", "dblclick", "right-click", "type", "fill", "select", "check", "uncheck", "press", "key", "scroll", "navigate", "goto", "open", "focus", "hover", "tab-open", "tab-close", "eval", "upload"],
      permissions: { browserControl: true },
      notes: "Offline MockDriver (browser). Native Chrome/Edge DevToolsActivePort --autoConnect driver ships in M2."
    };
  }

  targets(): DriverTargetInfo[] {
    if (this.surface === "desktop") {
      return [
        { target: "desktop:app/Notes", surface: "desktop", title: "Notes", active: true },
        { target: "desktop:window/101", surface: "desktop", title: "Notes — Untitled" }
      ];
    }
    const world = this.readWorld();
    const closed = new Set(world.closedTabs ?? []);
    const allBase: DriverTargetInfo[] = [
      { target: "browser:chrome", surface: "browser", title: "Mock Shop — Checkout", url: "https://mock.shop/checkout", active: true },
      { target: "browser:chrome:1", surface: "browser", title: "Mock Shop — Checkout", url: "https://mock.shop/checkout", active: true },
      { target: "browser:chrome:2", surface: "browser", title: "Mock Shop — Checkout", url: "https://mock.shop/checkout" },
      { target: "browser:edge", surface: "browser", title: "Mock Shop — Checkout", url: "https://mock.shop/checkout" }
    ];
    const base = allBase.filter((info) => !closed.has(info.target));
    const known = new Set(base.map((info) => info.target));
    const extras: DriverTargetInfo[] = Object.keys(world.browserPages)
      .filter((key) => !known.has(key) && !closed.has(key))
      .sort()
      .map((key) => {
        const page = world.browserPages[key] as BrowserPageState;
        const info: DriverTargetInfo = {
          target: key,
          surface: "browser",
          title: page.title,
          url: page.url,
          meta: { upstream: "mock" }
        };
        return info;
      });
    return [...base, ...extras];
  }

  private readWorld(): MockWorldData {
    const loaded = this.store.load();
    if (loaded !== null) return loaded;
    return createEmptyMockWorld();
  }

  private writeWorld(world: MockWorldData): void {
    this.store.save(world);
  }

  private applyDueBrowser(page: BrowserPageState): boolean {
    if (page.pending === undefined || page.pending.length === 0) return false;
    const now = this.now();
    let changed = false;
    const remaining: BrowserPendingEffect[] = [];
    for (const effect of page.pending) {
      if (effect.applyAt <= now) {
        changed = true;
        if (effect.kind === "load-more") {
          page.loadedMore = true;
        } else if (effect.kind === "search") {
          const query = (effect.query ?? "").trim();
          page.results = query !== "" ? [`Result 1 for ${query}`, `Result 2 for ${query}`] : [];
          if (query === "") page.statusText = "Enter a search term";
        }
      } else {
        remaining.push(effect);
      }
    }
    if (remaining.length === 0) delete page.pending;
    else page.pending = remaining;
    return changed;
  }

  private applyDueEffects(world: MockWorldData): boolean {
    let changed = false;
    for (const page of Object.values(world.browserPages)) {
      if (this.applyDueBrowser(page)) changed = true;
    }
    return changed;
  }

  private getBrowserPage(world: MockWorldData, target: ParsedTarget): BrowserPageState {
    if (target.surface !== "browser") {
      throw new AnyError("invalid_argument", `MockDriver (browser) cannot handle ${target.surface} target`);
    }
    const canonical = formatTarget(target);
    let page = world.browserPages[canonical];
    if (!page) {
      page = {
        kind: "browser",
        target: canonical,
        title: "Mock Shop — Checkout",
        url: "https://mock.shop/checkout",
        searchValue: "",
        emailValue: "",
        overlayVisible: true,
        results: [],
        loadedMore: false,
        statusText: "",
        challenge: false
      };
      world.browserPages[canonical] = page;
    }
    this.applyDueBrowser(page);
    return page;
  }

  private getDesktopPage(world: MockWorldData, target: ParsedTarget): DesktopPageState {
    if (target.surface !== "desktop") {
      throw new AnyError("invalid_argument", `MockDriver (desktop) cannot handle ${target.surface} target`);
    }
    const canonical = formatTarget(target);
    let page = world.desktopPages[canonical];
    if (!page) {
      const appName = target.kind === "app" ? target.id : target.id === "101" ? "Notes" : `Window ${target.id}`;
      const windowTitle = target.kind === "window"
        ? target.id === "101" ? "Notes — Untitled" : `Window ${target.id}`
        : `${target.id} — Untitled`;
      page = {
        kind: "desktop",
        target: canonical,
        appName,
        windowTitle,
        noteTitle: "Untitled",
        noteBody: "",
        saved: false
      };
      world.desktopPages[canonical] = page;
    }
    return page;
  }

  private getPage(world: MockWorldData, target: ParsedTarget): MockPageState {
    return target.surface === "desktop" ? this.getDesktopPage(world, target) : this.getBrowserPage(world, target);
  }

  private browserTree(page: BrowserPageState): A11yNode[] {
    const children: A11yNode[] = [{ role: "heading", name: page.title }];
    if (page.challenge) {
      children.push({ role: "alert", name: "Verification required" });
      children.push({ role: "text", name: "Complete the human verification challenge to continue." });
      children.push({ role: "button", name: "Verify you are human", key: "challenge" });
      return [{ role: "WebArea", name: page.title, children }];
    }
    if (page.overlayVisible) {
      children.push({
        role: "dialog",
        name: "Cookie banner",
        children: [
          { role: "text", name: "We use cookies to improve your mock experience." },
          { role: "button", name: "Accept cookies", key: "accept-cookies" }
        ]
      });
    }
    children.push({
      role: "textbox",
      name: "Search",
      value: page.searchValue,
      focused: page.focusedKey === "search",
      key: "search"
    });
    children.push({ role: "button", name: "Search", key: "search-btn" });
    children.push({ role: "button", name: "Load more", key: "load-more" });
    if (page.results.length > 0) {
      children.push({
        role: "list",
        name: "Results",
        children: page.results.map((result) => ({ role: "listitem", name: result }))
      });
    }
    children.push({
      role: "textbox",
      name: "Email",
      value: page.emailValue,
      focused: page.focusedKey === "email",
      key: "email"
    });
    children.push({ role: "button", name: "Sign in", key: "signin" });
    children.push({
      role: "button",
      name: "Continue",
      key: "continue",
      disabled: page.emailValue.trim() === ""
    });
    children.push({ role: "button", name: "Submit order", key: "submit" });
    children.push({ role: "button", name: "Verify you are human", key: "challenge" });
    children.push({ role: "link", name: "Help", key: "help" });
    if (page.loadedMore) {
      children.push({ role: "status", name: "Loaded 3 items", key: "loaded-more" });
    }
    if (page.statusText !== "") {
      children.push({ role: "status", name: page.statusText, key: "status" });
    }
    return [{ role: "WebArea", name: page.title, children }];
  }

  private desktopTree(page: DesktopPageState): A11yNode[] {
    const windowChildren: A11yNode[] = [
      {
        role: "textbox",
        name: "Note title",
        value: page.noteTitle,
        focused: page.focusedKey === "note-title",
        key: "note-title"
      },
      {
        role: "textbox",
        name: "Note body",
        value: page.noteBody,
        focused: page.focusedKey === "note-body",
        key: "note-body"
      },
      { role: "button", name: "Save", key: "save-btn" }
    ];
    if (page.saved) {
      windowChildren.push({ role: "status", name: "Saved", key: "saved-status" });
    }
    return [
      {
        role: "Application",
        name: page.appName,
        children: [
          {
            role: "menubar",
            name: "Menu",
            children: [
              {
                role: "menu",
                name: "File",
                children: [
                  { role: "menuitem", name: "New Note", key: "new-note" },
                  { role: "menuitem", name: "Save", key: "save-menu" }
                ]
              }
            ]
          },
          { role: "window", name: page.windowTitle, children: windowChildren }
        ]
      }
    ];
  }

  private treeFor(world: MockWorldData, target: ParsedTarget): A11yNode[] {
    const page = this.getPage(world, target);
    return page.kind === "browser" ? this.browserTree(page) : this.desktopTree(page);
  }

  restoreSnapshotState(
    target: ParsedTarget,
    _opts: SnapshotRequestOptions,
    result: SnapshotBuildResult
  ): void {
    const world = this.readWorld();
    world.lastSnapshots[formatTarget(target)] = result.state;
    this.writeWorld(world);
  }

  async snapshot(target: ParsedTarget, opts: SnapshotRequestOptions = {}): Promise<SnapshotBuildResult> {
    const world = this.readWorld();
    if (opts.rootRef !== undefined && opts.rootRef.trim() !== "") {
      const normalized = this.normalizeRef(opts.rootRef);
      const canonical = formatTarget(target);
      const state = world.lastSnapshots[canonical];
      if (state === undefined || !state.entries.some((item) => item.ref === normalized)) {
        throw new AnyError("stale_ref", `Ref ${normalized} is not present in the latest snapshot for ${canonical}.`, {
          retryable: true,
          sideEffectDelivered: "no",
          hint: "Take a fresh snapshot and pass one of its current @eN refs as rootRef."
        });
      }
    }
    const result = buildSnapshot(this.treeFor(world, target), {
      interactive: opts.interactive,
      query: opts.query,
      maxNodes: opts.maxNodes,
      maxDepth: opts.maxDepth,
      previous: opts.previous
    });
    world.lastSnapshots[formatTarget(target)] = result.state;
    this.writeWorld(world);
    return result;
  }

  private normalizeRef(ref: string): string {
    const trimmed = ref.trim();
    if (!REF_PATTERN.test(trimmed)) {
      throw new AnyError("invalid_argument", `Invalid ref "${ref}"`, {
        hint: "Refs come from snapshot output and look like @e1, @e2, ..."
      });
    }
    return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
  }

  private resolveElement(
    world: MockWorldData,
    target: ParsedTarget,
    req: ActRequest,
    required: boolean): ResolvedElement | undefined {
    if (req.ref === undefined || req.ref.trim() === "") {
      if (required) {
        throw new AnyError("invalid_argument", `"${req.kind}" requires "ref" (e.g. @e1 from snapshot)`, {
          hint: "Run snapshot, then pass the [ref=@eN] of the target element."
        });
      }
      return undefined;
    }
    const ref = this.normalizeRef(req.ref);
    const canonical = formatTarget(target);
    const state = world.lastSnapshots[canonical];
    if (!state) {
      throw new AnyError("stale_ref", `No snapshot has been taken for ${canonical}; cannot resolve ${ref}.`, {
        retryable: true,
        hint: "Run snapshot first and use the returned @eN refs."
      });
    }
    const entry = state.entries.find((item) => item.ref === ref);
    if (!entry || entry.key === undefined) {
      throw new AnyError("stale_ref", `Ref ${ref} is not present in the latest snapshot for ${canonical}.`, {
        retryable: true,
        hint: "Take a fresh snapshot and use its current @eN refs."
      });
    }
    const node = collectKeyed(this.treeFor(world, target)).get(entry.key);
    if (!node) {
      throw new AnyError("stale_ref", `Element referenced by ${ref} is no longer present in the current tree.`, {
        retryable: true,
        hint: "Take a fresh snapshot to see the current tree."
      });
    }
    return { ref, key: entry.key, node, entryId: entry.id };
  }

  private challengeError(page?: BrowserPageState): AnyError {
    return createChallengeError("Human verification / CAPTCHA challenge detected.", {
      provider: "text_challenge",
      signal: "mock:challenge",
      url: page?.url ?? "",
      title: page?.title ?? "",
      target: page?.target ?? ""
    });
  }

  private resolveChecked(world: MockWorldData, target: ParsedTarget, page: MockPageState, req: ActRequest): ResolvedElement {
    const resolved = this.resolveElement(world, target, req, true) as ResolvedElement;
    if (page.kind === "browser" && page.challenge) {
      throw this.challengeError(page);
    }
    if (page.kind === "browser" && page.overlayVisible && resolved.key !== "accept-cookies") {
      throw new AnyError(
        "covered",
        `Element ${resolved.ref} (${resolved.node.role} ${JSON.stringify(resolved.node.name ?? resolved.key)}) is covered by the "Cookie banner" dialog.`,
        {
          retryable: false,
          sideEffectDelivered: "no",
          hint: 'Dismiss the cookie banner first, e.g. click the "Accept cookies" button or press Escape.'
        }
      );
    }
    if (resolved.node.disabled === true) {
      throw new AnyError(
        "disabled",
        `Element ${resolved.ref} (${resolved.node.role} ${JSON.stringify(resolved.node.name ?? resolved.key)}) is disabled.`,
        {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Wait for the element to become enabled (wait --enabled @eN) or satisfy its prerequisite first."
        }
      );
    }
    return resolved;
  }

  async act(target: ParsedTarget, req: ActRequest): Promise<ActResult> {
    const actStarted = this.now();
    const kind = req.kind;
    if (typeof kind !== "string" || !(ACT_KINDS as readonly string[]).includes(kind)) {
      throw new AnyError("invalid_argument", `Unsupported action kind "${String(kind)}"`, {
        hint: `Supported kinds: ${ACT_KINDS.join(", ")}`
      });
    }
    const world = this.readWorld();
    this.applyDueEffects(world);
    const page = this.getPage(world, target);
    const hasCoords = req.x !== undefined || req.y !== undefined
    if (hasCoords) {
      if (
        typeof req.x !== "number" ||
        typeof req.y !== "number" ||
        !Number.isFinite(req.x) ||
        !Number.isFinite(req.y) ||
        req.x < 0 ||
        req.y < 0
      ) {
        throw new AnyError("invalid_argument", 'Coordinates require finite non-negative numeric "x" and "y".');
      }
      if (kind === "click" || kind === "right-click" || kind === "scroll") {
        if (req.foreground !== true) {
          throw new AnyError(
            "background_unavailable",
            "This desktop action only supports foreground coordinates/input and cannot run in the background.",
            {
              retryable: true,
              sideEffectDelivered: "no",
              hint: "Pass foreground:true only with explicit user approval."
            }
          );
        }
      }
    }
    let result: ActResult;
    switch (kind) {
      case "click":
      case "dblclick":
        result = this.click(world, target, page, req);
        break;
      case "right-click":
        result = this.rightClick(world, target, page, req);
        break;
      case "type":
      case "fill":
        result = this.typeInto(world, target, page, req, kind);
        break;
      case "select":
        result = this.selectOption(world, target, page, req);
        break;
      case "check":
      case "uncheck":
        result = this.toggleChecked(world, target, page, req, kind === "check");
        break;
      case "press":
      case "key":
        result = this.pressKey(world, target, page, req);
        break;
      case "scroll":
        result = this.scroll(req);
        break;
      case "navigate":
      case "goto":
      case "open":
        result = this.navigate(page, req);
        break;
      case "focus":
      case "hover":
        result = this.focusOrHover(world, target, page, req, kind);
        break;
      case "tab-open":
        result = this.tabOpen(world, target, req);
        break;
      case "tab-close":
        result = this.tabClose(world, target);
        break;
      case "eval":
        result = this.evalExpression(page, req);
        break;
      case "upload":
        result = this.upload(world, target, page, req);
        break;
      default:
        throw new AnyError("invalid_argument", `Unsupported action kind "${kind}"`);
    }
    const canonical = formatTarget(target);
    let snapshot: SnapshotBuildResult | undefined;
    if (kind !== "tab-close") {
      const previousState = world.lastSnapshots[canonical];
      snapshot = buildSnapshot(this.treeFor(world, target), {
        ...(previousState !== undefined ? { previous: previousState } : {})
      });
      world.lastSnapshots[canonical] = snapshot.state;
    }
    this.writeWorld(world);
    const elapsedMs = Math.max(0, this.now() - actStarted);
    return {
      ...result,
      delivery: req.foreground === true ? "foreground" : "background",
      ...(snapshot !== undefined ? { snapshot } : {}),
      timingsMs: { total: elapsedMs, upstream: elapsedMs }
    };
  }

  private requireBrowserTarget(target: ParsedTarget, kind: string): BrowserTarget {
    if (target.surface !== "browser") {
      throw new AnyError("invalid_argument", `"${kind}" is only supported for browser targets`);
    }
    return target;
  }

  private tabOpen(world: MockWorldData, target: ParsedTarget, req: ActRequest): ActResult {
    const browserTarget = this.requireBrowserTarget(target, "tab-open");
    const browser = browserTarget.browser;
    const closed = new Set(world.closedTabs ?? []);
    const used = new Set<string>();
    for (const key of Object.keys(world.browserPages)) {
      const match = /^browser:([^:]+):(.+)$/.exec(key);
      if (match !== null && match[1] === browser) used.add(match[2] as string);
    }
    for (const info of this.targets()) {
      const match = /^browser:([^:]+):(.+)$/.exec(info.target);
      if (match !== null && match[1] === browser) used.add(match[2] as string);
    }
    let next = 1;
    while (used.has(String(next)) || closed.has(`browser:${browser}:${next}`)) next += 1;
    const tabId = String(next);
    const canonical = `browser:${browser}:${tabId}`;
    const requestUrl = typeof req.url === "string" && req.url.trim() !== "" ? req.url.trim() : undefined;
    const url = requestUrl ?? "about:blank";
    const lower = url.toLowerCase();
    const isChallenge = lower.includes("captcha") || lower.includes("challenge") || lower.includes("verify");
    const title = requestUrl === undefined
      ? "New Tab"
      : isChallenge
        ? "Verification required"
        : titleForUrl(url);
    world.browserPages[canonical] = {
      kind: "browser",
      target: canonical,
      title,
      url,
      searchValue: "",
      emailValue: "",
      overlayVisible: !isChallenge && requestUrl !== undefined,
      results: [],
      loadedMore: false,
      statusText: "",
      challenge: isChallenge
    };
    if (world.closedTabs !== undefined) {
      world.closedTabs = world.closedTabs.filter((item) => item !== canonical);
    }
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `Opened new tab ${canonical}.`,
      data: { upstream: "mock", tool: "tab-open", tabId, target: canonical, url }
    };
  }

  private tabClose(world: MockWorldData, target: ParsedTarget): ActResult {
    const browserTarget = this.requireBrowserTarget(target, "tab-close");
    const tabId = browserTarget.tabId;
    if (tabId === undefined || tabId.trim() === "") {
      throw new AnyError("invalid_argument", 'act "tab-close" requires a tab target such as browser:chrome:1', {
        hint: "Pass the tab id returned by tab-open or listed by targets."
      });
    }
    const canonical = formatTarget(browserTarget);
    const closed = new Set(world.closedTabs ?? []);
    closed.add(canonical);
    world.closedTabs = [...closed].sort();
    delete world.browserPages[canonical];
    delete world.lastSnapshots[canonical];
    return {
      kind: "tab-close",
      sideEffectDelivered: "yes",
      message: `Closed tab ${canonical}.`,
      data: { upstream: "mock", tool: "tab-close", closed: true, tabId, target: canonical }
    };
  }

  private evalExpression(page: MockPageState, req: ActRequest): ActResult {
    if (page.kind !== "browser") {
      throw new AnyError("invalid_argument", 'act "eval" is only supported for browser targets');
    }
    const expression = req.expression ?? req.text;
    if (typeof expression !== "string" || expression.trim() === "") {
      throw new AnyError("invalid_argument", 'act "eval" requires "expression"', {
        hint: 'Example: act browser:chrome:1 eval --expression "document.title"'
      });
    }
    if (page.challenge) throw this.challengeError();
    const documentStub: Record<string, unknown> = {
      title: page.title,
      URL: page.url,
      location: { href: page.url },
      body: { innerText: page.statusText },
      querySelectorAll: () => [] as unknown[],
      querySelector: () => null
    };
    const windowStub: Record<string, unknown> = { location: { href: page.url }, document: documentStub };
    let value: unknown;
    try {
      const fn = new Function("document", "window", `"use strict"; return (${expression});`) as (
        document: Record<string, unknown>,
        window: Record<string, unknown>
      ) => unknown;
      value = fn(documentStub, windowStub);
    } catch (error) {
      throw new AnyError(
        "invalid_argument",
        `Mock eval could not evaluate expression: ${error instanceof Error ? error.message : String(error)}`,
        { hint: 'Use a JavaScript expression such as "document.title" or "1 + 1".' }
      );
    }
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: "Evaluated JavaScript expression.",
      data: { upstream: "mock", tool: "eval", value: value === undefined ? null : value }
    };
  }

  private upload(world: MockWorldData, target: ParsedTarget, page: MockPageState, req: ActRequest): ActResult {
    if (page.kind !== "browser") {
      throw new AnyError("invalid_argument", 'act "upload" is only supported for browser targets');
    }
    if (!Array.isArray(req.paths) || req.paths.length === 0) {
      throw new AnyError("invalid_argument", 'act "upload" requires non-empty "paths"', {
        hint: "Pass one or more file paths (CLI: repeatable --file <path>)."
      });
    }
    const paths: string[] = [];
    for (const item of req.paths) {
      if (typeof item !== "string" || item.trim() === "") {
        throw new AnyError("invalid_argument", 'act "upload" requires non-empty string "paths"');
      }
      paths.push(item);
    }
    const hasRef = req.ref !== undefined && req.ref.trim() !== "";
    const locatorMeta = this.locatorData(req);
    if (!hasRef && locatorMeta === undefined) {
      throw new AnyError("invalid_argument", 'act "upload" requires --ref, --selector, or a semantic locator', {
        hint: "Point at a file input with --ref @eN from snapshot, --selector, or --label / --near."
      });
    }
    let resolvedRef: string | undefined;
    if (hasRef) {
      resolvedRef = this.resolveChecked(world, target, page, req).ref;
    } else if (page.challenge) {
      throw this.challengeError();
    }
    return {
      kind: req.kind,
      ...(resolvedRef !== undefined ? { ref: resolvedRef } : {}),
      sideEffectDelivered: "yes",
      message: `Uploaded ${paths.length} file${paths.length === 1 ? "" : "s"}.`,
      data: {
        upstream: "mock",
        tool: "upload",
        paths,
        ...(locatorMeta ?? {})
      }
    };
  }

  private locatorData(req: ActRequest): Record<string, string> | undefined {
    const out: Record<string, string> = {};
    if (typeof req.selector === "string" && req.selector.trim() !== "") out.selector = req.selector.trim();
    if (typeof req.matchText === "string" && req.matchText.trim() !== "") out.matchText = req.matchText.trim();
    if (typeof req.label === "string" && req.label.trim() !== "") out.label = req.label.trim();
    if (typeof req.placeholder === "string" && req.placeholder.trim() !== "") out.placeholder = req.placeholder.trim();
    if (typeof req.near === "string" && req.near.trim() !== "") out.near = req.near.trim();
    if (
      req.kind !== "fill" &&
      req.kind !== "type" &&
      req.kind !== "select" &&
      typeof req.text === "string" &&
      req.text.trim() !== ""
    ) {
      out.text = req.text.trim();
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  private hasBrowserDirectLocator(req: ActRequest): boolean {
    return (
      (typeof req.selector === "string" && req.selector.trim() !== "") ||
      hasSemanticLocator(req)
    );
  }

  private click(world: MockWorldData, target: ParsedTarget, page: MockPageState, req: ActRequest): ActResult {
    if ((req.ref === undefined || req.ref.trim() === "") && typeof req.x === "number" && typeof req.y === "number") {
      return {
        kind: req.kind,
        sideEffectDelivered: "yes",
        message: `Clicked (${req.x}, ${req.y}) on ${page.kind} target.`
      };
    }
    if (page.kind === "browser" && (req.ref === undefined || req.ref.trim() === "") && this.hasBrowserDirectLocator(req)) {
      if (page.challenge) throw this.challengeError();
      const loc = this.locatorData(req) ?? {};
      const desc = loc.selector !== undefined ? `selector ${JSON.stringify(loc.selector)}` : `locator ${JSON.stringify(loc)}`;
      return {
        kind: req.kind,
        sideEffectDelivered: "yes",
        message: `${req.kind === "dblclick" ? "Double-clicked" : "Clicked"} ${desc}.`,
        data: { upstream: "mock", tool: req.kind, ...loc }
      };
    }
    const resolved = this.resolveChecked(world, target, page, req);
    const { ref, key, node } = resolved;
    if (page.kind === "desktop") {
      if (key === "save-btn" || key === "save-menu") {
        page.saved = true;
        return { kind: req.kind, ref, sideEffectDelivered: "yes", message: "Saved the note." };
      }
      if (key === "new-note") {
        page.noteTitle = "";
        page.noteBody = "";
        page.saved = false;
        page.focusedKey = "note-title";
        return { kind: req.kind, ref, sideEffectDelivered: "yes", message: "Created a new note." };
      }
      if (isTextEntryRole(node.role)) {
        page.focusedKey = key;
        return { kind: req.kind, ref, sideEffectDelivered: "no", message: `Focused ${node.role} ${JSON.stringify(node.name ?? key)}.` };
      }
      return { kind: req.kind, ref, sideEffectDelivered: "no", message: `Clicked ${node.role} ${JSON.stringify(node.name ?? key)}.` };
    }

    switch (key) {
      case "accept-cookies":
        page.overlayVisible = false;
        return { kind: req.kind, ref, sideEffectDelivered: "yes", message: "Dismissed the cookie banner." };
      case "search-btn": {
        const query = page.searchValue.trim();
        const pending = page.pending ?? [];
        pending.push({ applyAt: this.now() + this.asyncDelayMs, kind: "search", query: page.searchValue });
        page.pending = pending;
        return {
          kind: req.kind,
          ref,
          sideEffectDelivered: "yes",
          message: query !== "" ? `Started search for "${query}".` : "Submitted an empty search."
        };
      }
      case "load-more": {
        const pending = page.pending ?? [];
        pending.push({ applyAt: this.now() + this.asyncDelayMs, kind: "load-more" });
        page.pending = pending;
        return { kind: req.kind, ref, sideEffectDelivered: "yes", message: "Requested more results." };
      }
      case "submit":
        page.statusText = "Order placed";
        return { kind: req.kind, ref, sideEffectDelivered: "yes", message: "Order placed." };
      case "continue":
        page.statusText = "Continued";
        return { kind: req.kind, ref, sideEffectDelivered: "yes", message: "Continued." };
      case "signin":
        if (page.emailValue.trim() === "") {
          throw new AnyError("needs_login", 'Sign in requires an email address; the "Email" field is empty.', {
            retryable: false,
            sideEffectDelivered: "no",
            hint: 'Type an email into the "Email" textbox first, then click Sign in.'
          });
        }
        page.statusText = `Signed in as ${page.emailValue.trim()}`;
        return { kind: req.kind, ref, sideEffectDelivered: "yes", message: page.statusText };
      case "challenge":
        throw this.challengeError();
      case "help":
        page.url = "https://help.example.test/";
        page.title = "Mock Help";
        page.results = [];
        page.loadedMore = false;
        page.statusText = "";
        page.focusedKey = undefined;
        return { kind: req.kind, ref, sideEffectDelivered: "yes", message: "Opened Help." };
      default:
        if (isTextEntryRole(node.role)) {
          page.focusedKey = key;
          return { kind: req.kind, ref, sideEffectDelivered: "no", message: `Focused ${node.role} ${JSON.stringify(node.name ?? key)}.` };
        }
        return { kind: req.kind, ref, sideEffectDelivered: "no", message: `Clicked ${node.role} ${JSON.stringify(node.name ?? key)}.` };
    }
  }

  private rightClick(world: MockWorldData, target: ParsedTarget, page: MockPageState, req: ActRequest): ActResult {
    if ((req.ref === undefined || req.ref.trim() === "") && typeof req.x === "number" && typeof req.y === "number") {
      return {
        kind: req.kind,
        sideEffectDelivered: "yes",
        message: `Right-clicked (${req.x}, ${req.y}) on ${page.kind} target.`,
        data: { x: req.x, y: req.y, contextMenu: true }
      };
    }
    const resolved = this.resolveChecked(world, target, page, req);
    const { ref, key, node } = resolved;
    if (page.kind === "browser" && key === "challenge") {
      throw this.challengeError();
    }
    if (isTextEntryRole(node.role)) page.focusedKey = key;
    return {
      kind: req.kind,
      ref,
      sideEffectDelivered: "yes",
      message: `Right-clicked ${node.role} ${JSON.stringify(node.name ?? key)}.`,
      data: { key, contextMenu: true }
    };
  }

  private typeInto(world: MockWorldData, target: ParsedTarget, page: MockPageState, req: ActRequest, kind: "type" | "fill"): ActResult {
    const hasHtml = kind === "fill" && typeof req.html === "string";
    const append = kind === "fill" && req.append === true;
    if (req.text === undefined && !hasHtml) {
      throw new AnyError("invalid_argument", `${kind} requires "text"${kind === "fill" ? ' or "html"' : ""}`, {
        hint: `Example: act <target> ${kind} --ref @e1 --text "hello"`
      });
    }
    if (kind === "type" && (req.text ?? "").length === 0) {
      throw new AnyError("invalid_argument", '"type" requires non-empty "text" (use "fill" to clear a field)');
    }
    const effectiveText =
      req.text !== undefined
        ? req.text
        : (req.html ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const richMeta: Record<string, unknown> = {
      ...(req.text !== undefined ? { text: req.text } : {}),
      ...(hasHtml ? { html: req.html } : {}),
      ...(append ? { append: true } : {})
    };
    if (page.kind === "browser" && (req.ref === undefined || req.ref.trim() === "") && this.hasBrowserDirectLocator(req)) {
      if (page.challenge) throw this.challengeError();
      const loc = this.locatorData(req) ?? {};
      const desc = loc.selector !== undefined ? `selector ${JSON.stringify(loc.selector)}` : `locator ${JSON.stringify(loc)}`;
      return {
        kind,
        sideEffectDelivered: "yes",
        message: `${kind === "fill" ? "Filled" : "Typed"} ${JSON.stringify(effectiveText)} into ${desc}.`,
        data: { upstream: "mock", tool: kind, ...loc, ...richMeta }
      };
    }
    const resolved = this.resolveChecked(world, target, page, req);
    const { ref, key, node } = resolved;
    if (!isTextEntryRole(node.role)) {
      throw new AnyError(
        "invalid_argument",
        `Cannot ${kind} into ${node.role} ${JSON.stringify(node.name ?? key)} (${ref}); expected a textbox.`,
        { hint: "Pass the ref of a textbox/searchbox element." }
      );
    }
    let updated: boolean;
    const applyText = (current: string): string => (kind === "fill" && !append ? effectiveText : current + effectiveText);
    if (page.kind === "browser") {
      updated = updateBrowserText(page, key, applyText);
      if (updated) page.focusedKey = key;
    } else {
      updated = updateDesktopText(page, key, applyText);
      if (updated) page.focusedKey = key;
    }
    if (!updated) {
      throw new AnyError("invalid_argument", `Element ${ref} is not a writable text field.`);
    }
    return {
      kind,
      ref,
      sideEffectDelivered: "yes",
      message: `${kind === "fill" ? "Filled" : "Typed"} ${JSON.stringify(effectiveText)} into ${node.role} ${JSON.stringify(node.name ?? key)}.`,
      ...(hasHtml || append ? { data: { upstream: "mock", tool: kind, ...richMeta } } : {})
    };
  }

  private pressKey(world: MockWorldData, target: ParsedTarget, page: MockPageState, req: ActRequest): ActResult {
    const keyName = (req.key ?? req.text ?? "").trim();
    if (keyName === "") {
      throw new AnyError("invalid_argument", 'press requires "key" (e.g. Enter, Tab, Escape)', {
        hint: "Example: act <target> press --key Enter"
      });
    }
    if (page.kind === "browser" && page.challenge) {
      throw this.challengeError();
    }
    if (page.kind === "browser" && keyName.toLowerCase() === "escape" && page.overlayVisible) {
      page.overlayVisible = false;
      return { kind: req.kind, sideEffectDelivered: "yes", message: "Dismissed the cookie banner with Escape." };
    }
    if (keyName === "Tab") {
      const keys = interactiveKeys(this.treeFor(world, target));
      if (keys.length === 0) {
        return { kind: req.kind, sideEffectDelivered: "no", message: "No interactive elements to focus." };
      }
      const current = page.focusedKey;
      const index = current !== undefined ? keys.indexOf(current) : -1;
      const nextKey = keys[(index + 1) % keys.length] as string;
      page.focusedKey = nextKey;
      return { kind: req.kind, sideEffectDelivered: "no", message: `Focused ${nextKey}.`, data: { focusedKey: nextKey } };
    }

    let resolved: ResolvedElement;
    if (req.ref !== undefined) {
      resolved = this.resolveChecked(world, target, page, req);
    } else {
      const canonical = formatTarget(target);
      const focusedKey = page.focusedKey;
      if (focusedKey === undefined) {
        throw new AnyError("invalid_argument", 'press without "ref" requires a focused element first', {
          hint: "Click/type into a field first or pass --ref @eN."
        });
      }
      const state = world.lastSnapshots[canonical];
      const entry = state?.entries.find((item) => item.key === focusedKey);
      if (!state || !entry || entry.ref === undefined) {
        throw new AnyError("stale_ref", `Focused element "${focusedKey}" is not in the latest snapshot.`, {
          retryable: true,
          hint: "Take a fresh snapshot and pass --ref @eN explicitly."
        });
      }
      resolved = this.resolveChecked(world, target, page, { ...req, ref: entry.ref });
    }

    const { ref, key, node } = resolved;
    if (isTextEntryRole(node.role)) {
      let addition: string;
      if (keyName === "Enter") addition = "\n";
      else if (keyName.length === 1) addition = keyName;
      else {
        throw new AnyError("invalid_argument", `Unsupported key "${keyName}" for ${node.role}.`, {
          hint: "Use single printable characters, Enter, Tab or Escape."
        });
      }
      const updated = page.kind === "browser"
        ? updateBrowserText(page, key, (current) => current + addition)
        : updateDesktopText(page, key, (current) => current + addition);
      if (!updated) throw new AnyError("invalid_argument", `Element ${ref} is not a writable text field.`);
      page.focusedKey = key;
      return { kind: req.kind, ref, sideEffectDelivered: "yes", message: `Pressed ${keyName} in ${node.role} ${JSON.stringify(node.name ?? key)}.` };
    }
    if (keyName === "Enter" || keyName === " " || keyName.toLowerCase() === "space") {
      const clicked = this.click(world, target, page, { ...req, ref, kind: "click" });
      return { ...clicked, kind: req.kind };
    }
    return { kind: req.kind, ref, sideEffectDelivered: "no", message: `Pressed ${keyName} on ${node.role} ${JSON.stringify(node.name ?? key)} (no effect).` };
  }

  private scroll(req: ActRequest): ActResult {
    const direction = req.direction ?? "down";
    if (!["up", "down", "left", "right"].includes(direction)) {
      throw new AnyError("invalid_argument", `Invalid scroll direction "${String(direction)}"`, {
        hint: "Use one of: up, down, left, right"
      });
    }
    const amount = req.amount ?? 300;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      throw new AnyError("invalid_argument", `Scroll amount must be a positive number, got ${String(amount)}`);
    }
    return { kind: req.kind, sideEffectDelivered: "no", message: `Scrolled ${direction} by ${amount}px.` };
  }

  private navigate(page: MockPageState, req: ActRequest): ActResult {
    if (page.kind !== "browser") {
      throw new AnyError("invalid_argument", "navigate is only supported for browser targets");
    }
    if (typeof req.url !== "string" || req.url.trim() === "") {
      throw new AnyError("invalid_argument", 'navigate requires "url"', {
        hint: "Example: act browser:chrome:1 navigate --url https://example.com"
      });
    }
    const url = req.url.trim();
    const lower = url.toLowerCase();
    const isChallenge = lower.includes("captcha") || lower.includes("challenge") || lower.includes("verify");
    page.url = url;
    page.challenge = isChallenge;
    page.title = isChallenge ? "Verification required" : titleForUrl(url);
    page.overlayVisible = !isChallenge;
    page.results = [];
    page.loadedMore = false;
    page.statusText = "";
    page.focusedKey = undefined;
    delete page.pending;
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `Navigated to ${url}.`,
      data: { url, title: page.title }
    };
  }

  private selectOption(world: MockWorldData, target: ParsedTarget, page: MockPageState, req: ActRequest): ActResult {
    if (page.kind === "browser" && (req.ref === undefined || req.ref.trim() === "") && this.hasBrowserDirectLocator(req)) {
      if (page.challenge) throw this.challengeError();
      const loc = this.locatorData(req) ?? {};
      const desc = loc.selector !== undefined ? `selector ${JSON.stringify(loc.selector)}` : `locator ${JSON.stringify(loc)}`;
      return {
        kind: req.kind,
        sideEffectDelivered: "yes",
        message: `Selected ${JSON.stringify(req.text ?? "")} on ${desc}.`,
        data: { upstream: "mock", tool: "select", ...loc, ...(req.text !== undefined ? { value: req.text } : {}) }
      };
    }
    const resolved = this.resolveChecked(world, target, page, req);
    return {
      kind: req.kind,
      ref: resolved.ref,
      sideEffectDelivered: "yes",
      message: `Selected ${JSON.stringify(req.text ?? "")} on ${resolved.node.role} ${JSON.stringify(resolved.node.name ?? resolved.key)}.`,
      data: { upstream: "mock", tool: "select", ...(req.text !== undefined ? { value: req.text } : {}) }
    };
  }

  private toggleChecked(world: MockWorldData, target: ParsedTarget, page: MockPageState, req: ActRequest, checked: boolean): ActResult {
    if (page.kind === "browser" && (req.ref === undefined || req.ref.trim() === "") && this.hasBrowserDirectLocator(req)) {
      if (page.challenge) throw this.challengeError();
      const loc = this.locatorData(req) ?? {};
      const desc = loc.selector !== undefined ? `selector ${JSON.stringify(loc.selector)}` : `locator ${JSON.stringify(loc)}`;
      return {
        kind: req.kind,
        sideEffectDelivered: "yes",
        message: `${checked ? "Checked" : "Unchecked"} ${desc}.`,
        data: { upstream: "mock", tool: req.kind, ...loc, checked }
      };
    }
    const resolved = this.resolveChecked(world, target, page, req);
    return {
      kind: req.kind,
      ref: resolved.ref,
      sideEffectDelivered: "yes",
      message: `${checked ? "Checked" : "Unchecked"} ${resolved.node.role} ${JSON.stringify(resolved.node.name ?? resolved.key)}.`,
      data: { upstream: "mock", tool: req.kind, checked }
    };
  }

  private focusOrHover(world: MockWorldData, target: ParsedTarget, page: MockPageState, req: ActRequest, kind: "focus" | "hover"): ActResult {
    if (page.kind === "browser" && (req.ref === undefined || req.ref.trim() === "") && this.hasBrowserDirectLocator(req)) {
      if (page.challenge) throw this.challengeError();
      const loc = this.locatorData(req) ?? {};
      const desc = loc.selector !== undefined ? `selector ${JSON.stringify(loc.selector)}` : `locator ${JSON.stringify(loc)}`;
      return {
        kind,
        sideEffectDelivered: "no",
        message: `${kind === "focus" ? "Focused" : "Hovered"} ${desc}.`,
        data: { upstream: "mock", tool: kind, ...loc }
      };
    }
    const resolved = this.resolveChecked(world, target, page, req);
    const { ref, key, node } = resolved;
    if (kind === "focus") {
      page.focusedKey = key;
      return { kind, ref, sideEffectDelivered: "no", message: `Focused ${node.role} ${JSON.stringify(node.name ?? key)}.` };
    }
    return { kind, ref, sideEffectDelivered: "no", message: `Hovered ${node.role} ${JSON.stringify(node.name ?? key)}.` };
  }

  async wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult> {
    const hasText = req.text !== undefined;
    const hasGone = req.gone !== undefined;
    const hasEnabled = req.enabled !== undefined;
    const hasSelector = req.selector !== undefined;
    const hasDelay = req.delayMs !== undefined;
    if (!hasText && !hasGone && !hasEnabled && !hasSelector && !hasDelay) {
      throw new AnyError("invalid_argument", "wait requires at least one of: text, gone, enabled, selector, delayMs", {
        hint: 'Example: wait browser:chrome:1 --text "Order placed" --timeout 3000'
      });
    }
    if (hasText && req.text === "") throw new AnyError("invalid_argument", 'wait "text" must be non-empty');
    if (hasGone && req.gone === "") throw new AnyError("invalid_argument", 'wait "gone" must be non-empty');
    if (hasEnabled && req.enabled === "") throw new AnyError("invalid_argument", 'wait "enabled" must be non-empty');
    if (hasSelector && (typeof req.selector !== "string" || req.selector.trim() === "")) {
      throw new AnyError("invalid_argument", 'wait "selector" must be non-empty');
    }
    if (hasDelay && !hasText && !hasGone && !hasEnabled && !hasSelector) {
      const delayMs = req.delayMs as number;
      const started = this.now();
      if (delayMs > 0) await sleep(delayMs);
      return {
        satisfied: true,
        elapsedMs: Math.max(0, this.now() - started),
        conditions: [`delayMs=${delayMs}`],
        matched: { delayMs }
      };
    }
    const timeoutMs = req.timeoutMs ?? 5000;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new AnyError("invalid_argument", `timeoutMs must be a number >= 0, got ${String(timeoutMs)}`);
    }
    const pollIntervalMs = req.pollIntervalMs ?? 20;
    if (typeof pollIntervalMs !== "number" || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new AnyError("invalid_argument", `pollIntervalMs must be a number > 0, got ${String(pollIntervalMs)}`);
    }

    const canonical = formatTarget(target);
    const conditions: string[] = [];
    if (hasText) conditions.push(`text=${JSON.stringify(req.text)}`);
    if (hasGone) conditions.push(`gone=${JSON.stringify(req.gone)}`);
    if (hasEnabled) conditions.push(`enabled=${JSON.stringify(req.enabled)}`);
    if (hasSelector) conditions.push(`selector=${JSON.stringify(req.selector)}`);

    let enabledRefInfo: { normalized: string; key: string } | undefined;
    if (hasEnabled && REF_PATTERN.test((req.enabled as string).trim())) {
      const normalized = this.normalizeRef(req.enabled as string);
      const initialState = this.readWorld().lastSnapshots[canonical];
      if (!initialState) {
        throw new AnyError("stale_ref", `No snapshot has been taken for ${canonical}; cannot resolve ${normalized}.`, {
          retryable: true,
          hint: "Run snapshot first."
        });
      }
      const entry = initialState.entries.find((item) => item.ref === normalized);
      if (!entry || entry.key === undefined) {
        throw new AnyError("stale_ref", `Ref ${normalized} is not present in the latest snapshot for ${canonical}.`, {
          retryable: true,
          hint: "Take a fresh snapshot and retry."
        });
      }
      enabledRefInfo = { normalized, key: entry.key };
    }

    const started = this.now();
    const deadline = started + timeoutMs;
    for (;;) {
      const world = this.readWorld();
      const changed = this.applyDueEffects(world);
      const tree = this.treeFor(world, target);
      if (changed) this.writeWorld(world);
      const keyed = collectKeyed(tree);
      const treeText = buildSnapshot(tree, {}).text;
      let ok = true;
      const matched: NonNullable<WaitResult["matched"]> = {};

      if (hasText) {
        const found = treeText.toLowerCase().includes((req.text as string).toLowerCase());
        if (found) matched.text = req.text;
        else ok = false;
      }
      if (hasGone) {
        const stillThere = treeText.toLowerCase().includes((req.gone as string).toLowerCase());
        if (!stillThere) matched.gone = req.gone;
        else ok = false;
      }
      if (hasSelector) {
        const sel = (req.selector as string).trim();
        const selectorMissing = /\bmissing\b|\bnot-found\b|\bnonexistent\b/i.test(sel);
        if (!selectorMissing) matched.selector = sel;
        else ok = false;
      }
      if (hasEnabled) {
        const enabledValue = req.enabled as string;
        if (enabledRefInfo) {
          const node = keyed.get(enabledRefInfo.key);
          const enabled = node !== undefined && node.disabled !== true && isInteractiveNode(node);
          if (enabled) {
            matched.enabledRef = enabledRefInfo.normalized;
            matched.enabledKey = enabledRefInfo.key;
          } else {
            ok = false;
          }
        } else {
          const lowered = enabledValue.toLowerCase();
          let matchedKey: string | undefined;
          for (const [candidateKey, node] of keyed) {
            if (!isInteractiveNode(node) || node.disabled === true) continue;
            const haystack = `${node.role} ${node.name ?? ""} ${String(node.value ?? "")}`.toLowerCase();
            if (haystack.includes(lowered)) {
              matchedKey = candidateKey;
              break;
            }
          }
          if (matchedKey !== undefined) {
            matched.enabledKey = matchedKey;
            matched.enabledRef = enabledValue;
          } else {
            ok = false;
          }
        }
      }

      const now = this.now();
      if (ok) {
        return { satisfied: true, elapsedMs: Math.max(0, now - started), conditions, matched };
      }
      if (now >= deadline) {
        throw new AnyError(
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
      throw new AnyError("invalid_argument", `Unsupported screenshot format "${String(format)}"`, {
        hint: "Use one of: png, jpeg, webp"
      });
    }
    const mimeType = format === "png" ? "image/png" : format === "jpeg" ? "image/jpeg" : "image/webp";
    const isBrowser = target.surface === "browser";
    return {
      data: TINY_PNG_BASE64,
      mimeType,
      format,
      width: isBrowser ? 1280 : 1024,
      height: req.fullPage ? (isBrowser ? 2200 : 1600) : (isBrowser ? 720 : 768)
    };
  }
}

/** Create a router wired with offline MockDriver instances for Browser + Desktop. */
export function createMockRouter(options: CreateMockRouterOptions = {}): AnyRouter {
  const router = new AnyRouter({
    leaseManager: options.leaseManager,
    now: options.now,
    snapshotCacheStore: options.snapshotCacheStore,
    ...(options.security !== undefined ? { security: options.security } : {}),
    ...(options.challengeWebhookUrl !== undefined ? { challengeWebhookUrl: options.challengeWebhookUrl } : {}),
    ...(options.challengeWebhookHost !== undefined ? { challengeWebhookHost: options.challengeWebhookHost } : {}),
    ...(options.challengeWebhookFetch !== undefined ? { challengeWebhookFetch: options.challengeWebhookFetch } : {}),
    ...(options.challengeWebhookDedupeMs !== undefined ? { challengeWebhookDedupeMs: options.challengeWebhookDedupeMs } : {}),
    ...(options.challengeWebhookTimeoutMs !== undefined ? { challengeWebhookTimeoutMs: options.challengeWebhookTimeoutMs } : {})
  });
  const store = options.store ?? new MemoryMockStateStore();
  router.registerDriver(new MockDriver({
    surface: "browser",
    asyncDelayMs: options.asyncDelayMs,
    now: options.now,
    store
  }));
  router.registerDriver(new MockDriver({
    surface: "desktop",
    asyncDelayMs: options.asyncDelayMs,
    now: options.now,
    store
  }));
  return router;
}
