import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ACT_KINDS } from "./driver.js";
import type * as D from "./driver.js";
import { badArg, omniErr } from "./errors.js";
import { OmniRouter, type SnapshotCacheStore } from "./router.js";
import { SessionLeaseManager } from "./session.js";
import { formatTarget, type ParsedTarget, type Surface } from "./target.js";
import { buildSnapshot, isInteractive, type A11yNode, type SnapshotState } from "./tree.js";
import * as U from "./upstream.js";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TEXT_RE = /^(?:textbox|searchbox|combobox|textarea|input)$/i;
const FIELDS: Record<string, string> = {
  search: "searchValue",
  email: "emailValue",
  "note-title": "noteTitle",
  "note-body": "noteBody",
};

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
type Page = BrowserPageState | DesktopPageState;

export interface MockWorldData {
  version: 1;
  browserPages: Record<string, BrowserPageState>;
  desktopPages: Record<string, DesktopPageState>;
  lastSnapshots: Record<string, SnapshotState>;
}
export interface MockStateStore {
  load(): MockWorldData | undefined;
  save(data: MockWorldData): void;
}
export interface MockDriverOptions {
  surface?: "browser" | "desktop";
  asyncDelayMs?: number;
  now?: () => number;
  store?: MockStateStore;
}
export type CreateMockRouterOptions = Omit<MockDriverOptions, "surface"> & {
  leaseManager?: SessionLeaseManager;
  snapshotCacheStore?: SnapshotCacheStore;
};

export class MemoryMockStateStore implements MockStateStore {
  private data?: MockWorldData;
  load = () => (this.data ? structuredClone(this.data) : undefined);
  save = (d: MockWorldData) => void (this.data = structuredClone(d));
}

export class FileMockStateStore implements MockStateStore {
  constructor(readonly filePath: string) {}
  load() {
    try {
      const p = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (
        U.isRecord(p) &&
        p.version === 1 &&
        U.isRecord(p.browserPages) &&
        U.isRecord(p.desktopPages) &&
        U.isRecord(p.lastSnapshots)
      )
        return p as unknown as MockWorldData;
    } catch {}
    return undefined;
  }
  save(data: MockWorldData) {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, `${JSON.stringify(data)}\n`, "utf8");
  }
}

export const createEmptyMockWorld = (): MockWorldData => ({
  version: 1,
  browserPages: {},
  desktopPages: {},
  lastSnapshots: {},
});

const challengeErr = () =>
  omniErr("challenge_detected", "CAPTCHA detected.", "Never bypass challenges. Ask user.");
const nd = (role: string, name?: string, key?: string): A11yNode => U.compact({ role, name, key });
const gr = (role: string, name: string, children: A11yNode[]): A11yNode => ({
  role,
  name,
  children,
});
const btn = (name: string, key: string, disabled?: boolean): A11yNode =>
  U.compact({ role: "button", name, key, disabled: disabled || undefined });
const box = (name: string, key: string, value: string, focus?: string): A11yNode => ({
  role: "textbox",
  name,
  key,
  value,
  focused: focus === key,
});
const ok = (
  kind: string,
  message: string,
  side: "no" | "yes" = "yes",
  ref?: string,
  data?: Record<string, unknown>,
): D.ActResult => U.compact({ kind, ref, sideEffectDelivered: side, message, data });

function walk(nodes: A11yNode[], map = new Map<string, A11yNode>(), keys: string[] = []) {
  for (const n of nodes) {
    if (n.key != null) (map.set(n.key, n), isInteractive(n) && keys.push(n.key));
    if (n.children?.length) walk(n.children, map, keys);
  }
  return [map, keys] as const;
}

function setBrowser(
  p: BrowserPageState,
  url: string,
  title: string,
  challenge = false,
  overlay = !challenge,
) {
  Object.assign(p, {
    url,
    title,
    challenge,
    overlayVisible: overlay,
    results: [],
    loadedMore: false,
    statusText: "",
    focusedKey: undefined,
  });
  delete p.pending;
}

function pageTree(p: Page): A11yNode[] {
  if (p.kind === "desktop") {
    const file = gr("menu", "File", [
      nd("menuitem", "New Note", "new-note"),
      nd("menuitem", "Save", "save-menu"),
    ]);
    const body = [
      box("Note title", "note-title", p.noteTitle, p.focusedKey),
      box("Note body", "note-body", p.noteBody, p.focusedKey),
      btn("Save", "save-btn"),
      ...(p.saved ? [nd("status", "Saved", "saved-status")] : []),
    ];
    return [
      gr("Application", p.appName, [
        gr("menubar", "Menu", [file]),
        gr("window", p.windowTitle, body),
      ]),
    ];
  }
  if (p.challenge)
    return [
      gr("WebArea", p.title, [
        nd("heading", p.title),
        nd("alert", "Verification required"),
        btn("Verify you are human", "challenge"),
      ]),
    ];
  const ch: A11yNode[] = [
    nd("heading", p.title),
    ...(p.overlayVisible
      ? [
          gr("dialog", "Cookie banner", [
            nd("text", "We use cookies."),
            btn("Accept cookies", "accept-cookies"),
          ]),
        ]
      : []),
    box("Search", "search", p.searchValue, p.focusedKey),
    btn("Search", "search-btn"),
    btn("Load more", "load-more"),
    ...(p.results.length
      ? [
          gr(
            "list",
            "Results",
            p.results.map((r) => nd("listitem", r)),
          ),
        ]
      : []),
    box("Email", "email", p.emailValue, p.focusedKey),
    btn("Sign in", "signin"),
    btn("Continue", "continue", !p.emailValue.trim()),
    btn("Submit order", "submit"),
    btn("Verify you are human", "challenge"),
    nd("link", "Help", "help"),
    ...(p.loadedMore ? [nd("status", "Loaded 3 items", "loaded-more")] : []),
    ...(p.statusText ? [nd("status", p.statusText, "status")] : []),
  ];
  return [gr("WebArea", p.title, ch)];
}

export class MockDriver implements D.OmniDriver {
  readonly surface: Surface;
  readonly name = "mock";
  private store: MockStateStore;

  constructor(private opts: MockDriverOptions = {}) {
    this.surface = opts.surface ?? "browser";
    this.store = opts.store ?? new MemoryMockStateStore();
  }

  private now = () => (this.opts.now ? this.opts.now() : Date.now());
  private world = () => this.store.load() ?? createEmptyMockWorld();

  capabilities() {
    const b = this.surface !== "desktop";
    const permissions: Record<string, boolean> = b
      ? { browserControl: true }
      : { accessibility: true, screenRecording: true };
    return U.makeCaps(
      true,
      b ? ACT_KINDS : "click right-click type fill press key focus hover".split(" "),
      {
        permissions,
        notes: `MockDriver (${this.surface}).`,
      },
    );
  }

  targets(): D.DriverTargetInfo[] {
    if (this.surface === "desktop") {
      return [
        { target: "desktop:app/Notes", surface: "desktop", title: "Notes", active: true },
        { target: "desktop:window/101", surface: "desktop", title: "Notes — Untitled" },
      ];
    }
    return ["chrome", "chrome:1", "chrome:2", "edge"].map((id, i) =>
      U.compact({
        target: `browser:${id}`,
        surface: "browser" as const,
        title: "Mock Shop — Checkout",
        url: "https://mock.shop/checkout",
        active: i < 2 || undefined,
      }),
    );
  }

  private tick(w: MockWorldData) {
    const now = this.now();
    let changed = false;
    for (const p of Object.values(w.browserPages)) {
      if (!p.pending?.length) continue;
      const keep = p.pending.filter((e) => {
        if (e.applyAt > now) return true;
        changed = true;
        if (e.kind === "load-more") p.loadedMore = true;
        else {
          const q = (e.query ?? "").trim();
          p.results = q ? [`Result 1 for ${q}`, `Result 2 for ${q}`] : [];
          if (!q) p.statusText = "Enter a search term";
        }
        return false;
      });
      if (keep.length) p.pending = keep;
      else delete p.pending;
    }
    return changed;
  }

  private page(w: MockWorldData, t: ParsedTarget): Page {
    if (t.surface !== this.surface) throw badArg(`Wrong surface ${t.surface}`);
    const id = formatTarget(t);
    if (t.surface === "desktop") {
      const appName = t.kind === "app" ? t.id : t.id === "101" ? "Notes" : `Window ${t.id}`;
      const windowTitle =
        t.kind === "window"
          ? t.id === "101"
            ? "Notes — Untitled"
            : `Window ${t.id}`
          : `${t.id} — Untitled`;
      return (w.desktopPages[id] ??= {
        kind: "desktop",
        target: id,
        appName,
        windowTitle,
        noteTitle: "Untitled",
        noteBody: "",
        saved: false,
      });
    }
    return (w.browserPages[id] ??= {
      kind: "browser",
      target: id,
      title: "Mock Shop — Checkout",
      url: "https://mock.shop/checkout",
      searchValue: "",
      emailValue: "",
      overlayVisible: true,
      results: [],
      loadedMore: false,
      statusText: "",
      challenge: false,
    });
  }

  async snapshot(target: ParsedTarget, opts: D.SnapshotRequestOptions = {}) {
    const w = this.world();
    this.tick(w);
    const p = this.page(w, target);
    if (p.kind === "browser" && p.challenge) throw challengeErr();
    const res = buildSnapshot(pageTree(p), opts);
    w.lastSnapshots[formatTarget(target)] = res.state;
    this.store.save(w);
    return res;
  }

  private resolve(w: MockWorldData, target: ParsedTarget, p: Page, req: D.ActRequest) {
    if (!req.ref?.trim()) throw badArg(`${req.kind} requires ref`);
    const ref = U.normRef(req.ref);
    const entry = w.lastSnapshots[formatTarget(target)]?.entries.find((e) => e.ref === ref);
    const node = entry?.key ? walk(pageTree(p))[0].get(entry.key) : undefined;
    if (!entry?.key || !node)
      throw omniErr("stale_ref", `Ref ${ref} is stale.`, "Take a fresh snapshot.");
    if (p.kind === "browser" && p.challenge) throw challengeErr();
    if (p.kind === "browser" && p.overlayVisible && entry.key !== "accept-cookies")
      throw omniErr(
        "covered",
        `Element ${ref} covered by Cookie banner.`,
        "Dismiss cookie banner (Accept cookies or Escape).",
      );
    if (node.disabled === true) throw omniErr("disabled", `Element ${ref} is disabled.`);
    return [ref, entry.key, node] as const;
  }

  private setVal(p: Page, key: string, text: string, append: boolean) {
    const f = FIELDS[key];
    if (!f || !(f in p)) return false;
    const rec = p as unknown as Record<string, string>;
    rec[f] = append ? rec[f]! + text : text;
    if (p.kind === "desktop") p.saved = false;
    return true;
  }

  private clickKey(p: Page, key: string): string | undefined {
    if (p.kind === "desktop") {
      if (key === "save-btn" || key === "save-menu") return ((p.saved = true), "Saved.");
      if (key !== "new-note") return undefined;
      Object.assign(p, { noteTitle: "", noteBody: "", saved: false, focusedKey: "note-title" });
      return "New note.";
    }
    const q = (kind: "search" | "load-more", query?: string) =>
      (p.pending ??= []).push(
        U.compact({ applyAt: this.now() + (this.opts.asyncDelayMs ?? 30), kind, query }),
      );
    if (key === "accept-cookies")
      return ((p.overlayVisible = false), "Dismissed the cookie banner.");
    if (key === "search-btn") return (q("search", p.searchValue), "Searching.");
    if (key === "load-more") return (q("load-more"), "Loading more.");
    if (key === "submit") return ((p.statusText = "Order placed"), "Order placed.");
    if (key === "continue") return ((p.statusText = "Continued"), "Continued.");
    if (key === "signin") {
      if (!p.emailValue.trim()) throw omniErr("needs_login", "Email required.");
      return (p.statusText = `Signed in as ${p.emailValue.trim()}`);
    }
    if (key === "challenge") throw challengeErr();
    if (key === "help")
      return (
        setBrowser(p, "https://help.example.test/", "Mock Help", false, false),
        "Opened Help."
      );
    return undefined;
  }

  async act(target: ParsedTarget, req: D.ActRequest): Promise<D.ActResult> {
    const k = req.kind;
    if (typeof k !== "string" || !(ACT_KINDS as readonly string[]).includes(k))
      throw badArg(`Unsupported action "${String(k)}"`);
    const w = this.world();
    this.tick(w);
    const p = this.page(w, target);
    const done = (r: D.ActResult) => (this.store.save(w), r);
    if (k === "scroll") {
      const { direction, amount } = U.validateScroll(req);
      return done(ok(k, `Scrolled ${direction} ${amount}px.`, "no"));
    }
    if (k === "navigate" || k === "goto" || k === "open") {
      if (p.kind !== "browser") throw badArg("navigate requires browser");
      const url = req.url?.trim();
      if (!url) throw badArg("navigate requires url");
      let host: string;
      try {
        host = new URL(url).hostname;
      } catch {
        throw badArg(`Invalid URL "${url}"`);
      }
      const ch = /captcha|challenge|verify/i.test(url);
      const title = ch
        ? "Verification required"
        : host.includes("help")
          ? "Mock Help"
          : host.includes("mock.shop")
            ? "Mock Shop — Checkout"
            : `Mock Page — ${host}`;
      setBrowser(p, url, title, ch);
      return done(ok(k, `Navigated to ${url}.`, "yes", undefined, { url, title }));
    }
    let eff = req;
    let keyName = "";
    const isPress = k === "press" || k === "key";
    if (isPress) {
      keyName = (req.key ?? req.text ?? "").trim();
      if (!keyName) throw badArg("press requires key");
      if (p.kind === "browser" && p.challenge) throw challengeErr();
      if (p.kind === "browser" && keyName.toLowerCase() === "escape" && p.overlayVisible)
        return ((p.overlayVisible = false), done(ok(k, "Dismissed the cookie banner.")));
      if (keyName === "Tab") {
        const [, keys] = walk(pageTree(p));
        if (!keys.length) return done(ok(k, "No interactive elements.", "no"));
        p.focusedKey = keys[(keys.indexOf(p.focusedKey ?? "") + 1) % keys.length]!;
        return done(
          ok(k, `Focused ${p.focusedKey}.`, "no", undefined, { focusedKey: p.focusedKey }),
        );
      }
      if (req.ref == null) {
        if (!p.focusedKey) throw badArg("press requires ref or focus");
        const e = w.lastSnapshots[formatTarget(target)]?.entries.find(
          (x) => x.key === p.focusedKey,
        );
        if (!e?.ref) throw omniErr("stale_ref", "Focused element stale.", "Take a fresh snapshot.");
        eff = { ...req, ref: e.ref };
      }
    }
    if ((k === "type" || k === "fill") && (req.text == null || (k === "type" && !req.text)))
      throw badArg(`${k} requires text`);
    const [ref, key, node] = this.resolve(w, target, p, eff);
    const isText = TEXT_RE.test(node.role);
    if (k === "click" || (isPress && !isText && /^(?:Enter| |space)$/i.test(keyName))) {
      const msg = this.clickKey(p, key);
      if (msg) return done(ok(k, msg, "yes", ref));
      if (isText) p.focusedKey = key;
      return done(ok(k, `Clicked ${node.role}.`, "no", ref));
    }
    if (isPress) {
      if (!isText) return done(ok(k, `Pressed ${keyName}.`, "no", ref));
      const add = keyName === "Enter" ? "\n" : keyName.length === 1 ? keyName : undefined;
      if (add == null || !this.setVal(p, key, add, true))
        throw badArg(`Unsupported key "${keyName}".`);
      return ((p.focusedKey = key), done(ok(k, `Pressed ${keyName}.`, "yes", ref)));
    }
    if (k === "type" || k === "fill") {
      if (!isText || !this.setVal(p, key, req.text!, k === "type"))
        throw badArg(`${ref} not writable.`);
      return ((p.focusedKey = key), done(ok(k, `${k} ${JSON.stringify(req.text)}.`, "yes", ref)));
    }
    if (k === "right-click") {
      if (p.kind === "browser" && key === "challenge") throw challengeErr();
      if (isText) p.focusedKey = key;
      return done(ok(k, `Right-clicked ${node.role}.`, "yes", ref, { key, contextMenu: true }));
    }
    if (k === "focus") p.focusedKey = key;
    return done(ok(k, `${k === "focus" ? "Focused" : "Hovered"} ${node.role}.`, "no", ref));
  }

  wait = (target: ParsedTarget, req: D.WaitRequest) =>
    U.waitNodes(
      async () => {
        const w = this.world();
        const ch = this.tick(w);
        const tree = pageTree(this.page(w, target));
        if (ch) this.store.save(w);
        return tree;
      },
      req,
      { now: this.now, sleep: U.defaultSleep },
      (ref) => {
        const entry = this.world().lastSnapshots[formatTarget(target)]?.entries.find(
          (e) => e.ref === ref,
        );
        if (!entry?.key)
          throw omniErr("stale_ref", `Ref ${ref} is stale.`, "Take a fresh snapshot.");
        return entry.key;
      },
      { defaultPollIntervalMs: 20 },
    );

  async screenshot(
    target: ParsedTarget,
    req: D.ScreenshotRequest = {},
  ): Promise<D.ScreenshotResult> {
    const format: D.ScreenshotFormat = req.format ?? "png";
    if (!/^(?:png|jpeg|webp)$/.test(format)) throw badArg(`Unsupported format "${String(format)}"`);
    const b = target.surface === "browser";
    return {
      data: PNG,
      mimeType: U.mimeForFormat(format),
      format,
      width: b ? 1280 : 1024,
      height: req.fullPage ? (b ? 2200 : 1600) : b ? 720 : 768,
    };
  }
}

export function createMockRouter(opts: CreateMockRouterOptions = {}) {
  const router = new OmniRouter({
    leaseManager: opts.leaseManager,
    now: opts.now,
    snapshotCacheStore: opts.snapshotCacheStore,
  });
  const store = opts.store ?? new MemoryMockStateStore();
  for (const surface of ["browser", "desktop"] as const)
    router.registerDriver(
      new MockDriver({ surface, asyncDelayMs: opts.asyncDelayMs, now: opts.now, store }),
    );
  return router;
}
