import * as C from "@omni-use/core";
import { badArg, compact, omniErr, unsupErr } from "@omni-use/core";
import {
  DESKTOP_INSTALL_HINTS,
  UNSUPPORTED_ENGINE_HINT,
  detectDesktopBackend,
  normalizeDesktopPlatform,
  unsupportedDesktopEngineError,
  type DesktopBackend,
  type DesktopBackendDetectOptions,
  type DesktopBackendKind,
  type DesktopPermissions,
  type DesktopPlatform,
} from "./backend.js";

const ACTIONS = "click right-click type fill press key scroll focus open".split(" ");
export const SUPPORTED_DESKTOP_ACTIONS = ACTIONS as readonly string[];

export interface DesktopDriverCapabilities extends C.DriverCapabilities {
  platform: DesktopPlatform;
  backend: DesktopBackendKind | "none";
  installed: boolean;
  permissions: DesktopPermissions & Record<string, boolean>;
  actions: string[];
  installHints?: string[];
}
export interface DesktopA11yDriverOptions extends DesktopBackendDetectOptions {
  backend?: DesktopBackend;
  now?: () => number;
  defaultWaitTimeoutMs?: number;
  defaultPollIntervalMs?: number;
}
export interface DesktopBackendInfo {
  kind: DesktopBackendKind | "none";
  platform: DesktopPlatform;
  installed: boolean;
}

const asDesktop = (t: C.ParsedTarget): C.DesktopTarget => {
  if (t.surface !== "desktop") throw badArg(`Cannot handle ${t.surface} target`);
  return t;
};

export class DesktopA11yDriver implements C.OmniDriver {
  readonly surface = "desktop" as const;
  readonly name = "desktop-a11y";
  private backendP?: Promise<DesktopBackend | null>;
  private snaps = new Map<string, [C.SnapshotState, Map<string, C.A11yNode>]>();

  constructor(private opts: DesktopA11yDriverOptions = {}) {}

  private getBackend() {
    return (this.backendP ??=
      this.opts.backend != null
        ? Promise.resolve(this.opts.backend)
        : detectDesktopBackend(
            compact({
              exec: this.opts.exec,
              platform: this.opts.platform,
              env: this.opts.env,
              timeoutMs: this.opts.timeoutMs,
            }),
          ));
  }

  private async reqBackend() {
    const b = await this.getBackend();
    if (!b) throw unsupportedDesktopEngineError();
    return b;
  }

  async backendInfo(): Promise<DesktopBackendInfo> {
    const b = await this.getBackend();
    return {
      kind: b?.kind ?? "none",
      platform: b?.platform ?? normalizeDesktopPlatform(this.opts.platform ?? process.platform),
      installed: b !== null,
    };
  }

  async capabilities(): Promise<DesktopDriverCapabilities> {
    const b = await this.getBackend();
    const installed = b !== null;
    const perms = b ? await b.permissions() : { accessibility: false, screenRecording: false };
    return {
      ...C.makeCaps(installed, ACTIONS),
      actions: [...ACTIONS],
      permissions: { ...perms },
      platform: b?.platform ?? normalizeDesktopPlatform(this.opts.platform ?? process.platform),
      backend: b?.kind ?? "none",
      installed,
      installHints: [...DESKTOP_INSTALL_HINTS],
      notes: b
        ? `Desktop engine (${b.kind}) on ${b.platform}.`
        : `No desktop engine. ${UNSUPPORTED_ENGINE_HINT}`,
    };
  }

  async targets() {
    const b = await this.reqBackend();
    return (await b.targets()).map((info) => ({
      ...info,
      target: C.formatTarget(C.parseTarget(info.target)),
      surface: "desktop" as const,
      meta: { ...info.meta, backend: info.meta?.backend ?? b.kind },
    }));
  }

  async snapshot(target: C.ParsedTarget, opts: C.SnapshotRequestOptions = {}) {
    const desktop = asDesktop(target);
    const nodes = await (await this.reqBackend()).snapshot(desktop, opts);
    const res = C.buildSnapshot(nodes, {
      ...opts,
      previous: opts.fullTree ? undefined : opts.previous,
    });
    this.snaps.set(C.formatTarget(desktop), [res.state, C.indexInteractiveRefs(nodes)]);
    return res;
  }

  async act(target: C.ParsedTarget, req: C.ActRequest) {
    const desktop = asDesktop(target);
    const b = await this.reqBackend();
    const k = req.kind;
    if (typeof k !== "string" || !k.trim()) throw badArg("act requires kind");
    if (!ACTIONS.includes(k))
      throw (C.ACT_KINDS as readonly string[]).includes(k)
        ? unsupErr(`Unsupported action "${k}".`)
        : badArg(`Unsupported action "${k}".`);
    if (k === "type" && !req.text) throw badArg("type requires text");
    if (k === "fill" && req.text == null) throw badArg("fill requires text");
    if ((k === "press" || k === "key") && !(req.key ?? req.text ?? "").trim())
      throw badArg(`${k} requires key`);
    if (k === "scroll") C.validateScroll(req);
    let res: [string, C.A11yNode] | undefined;
    if (req.ref?.trim()) {
      const ref = C.normRef(req.ref);
      const st = this.snaps.get(C.formatTarget(desktop));
      const node = st?.[0].entries.some((e) => e.ref === ref) ? st[1].get(ref) : undefined;
      if (!node)
        throw omniErr(
          "stale_ref",
          `Ref ${ref} is stale.`,
          "Take a fresh snapshot and use current @eN refs.",
        );
      res = [ref, node];
    } else if (/^(?:click|right-click|type|fill)$/.test(k)) throw badArg(`${k} requires ref`);
    return b.act(
      desktop,
      res ? { ...req, ref: res[0] } : { ...req },
      res ? compact({ ref: res[0], key: res[1].key, node: res[1] }) : undefined,
    );
  }

  async wait(target: C.ParsedTarget, req: C.WaitRequest) {
    const desktop = asDesktop(target);
    const b = await this.reqBackend();
    return C.waitNodes(
      () => b.snapshot(desktop),
      req,
      { now: this.opts.now ?? (() => Date.now()), sleep: C.defaultSleep },
      (ref) => {
        const st = this.snaps.get(C.formatTarget(desktop));
        const entry = st?.[0].entries.find((e) => e.ref === ref);
        if (!st || !entry) throw omniErr("stale_ref", `Ref ${ref} is stale.`);
        return entry.key ?? st[1].get(ref)?.key;
      },
      {
        defaultTimeoutMs: this.opts.defaultWaitTimeoutMs ?? 5000,
        defaultPollIntervalMs: this.opts.defaultPollIntervalMs ?? 25,
      },
    );
  }

  async screenshot(target: C.ParsedTarget, req: C.ScreenshotRequest = {}) {
    const desktop = asDesktop(target);
    const format = req.format ?? "png";
    if (!/^(?:png|jpeg|webp)$/.test(format)) throw badArg(`Unsupported format "${String(format)}"`);
    return (await this.reqBackend()).screenshot(desktop, { ...req, format });
  }

  async close() {
    if (!this.backendP) return void (await this.opts.backend?.close?.());
    try {
      await (await this.backendP)?.close?.();
    } finally {
      this.backendP = undefined;
      this.snaps.clear();
    }
  }
}
