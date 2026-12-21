import * as C from "@omni-use/core";
import {
  OmniError,
  badArg,
  compact,
  intErr,
  isRecord,
  omniErr,
  pickId,
  pickNum,
  pickStr,
  unsupErr,
} from "@omni-use/core";

export type { ExecCommandFn, ExecCommandOptions, ExecCommandResult } from "@omni-use/core";
export {
  defaultExecCommand,
  normalizeA11yNodes,
  parseJsonLoose,
  parseOrcaTreeText,
} from "@omni-use/core";

export type DesktopPlatform = "darwin" | "win32" | "linux" | "unsupported";
export type DesktopBackendKind = "agent-desktop" | "orca-computer" | "open-computer-use";
export interface DesktopPermissions {
  accessibility: boolean;
  screenRecording: boolean;
}
export interface DesktopActContext {
  ref?: string;
  key?: string;
  node?: C.A11yNode;
  index?: number;
}
export interface DesktopBackend {
  readonly kind: DesktopBackendKind;
  readonly platform: DesktopPlatform;
  capabilities(): C.DriverCapabilities | Promise<C.DriverCapabilities>;
  permissions(): Promise<DesktopPermissions>;
  targets(): Promise<C.DriverTargetInfo[]>;
  snapshot(target: C.DesktopTarget, opts?: C.SnapshotRequestOptions): Promise<C.A11yNode[]>;
  act(target: C.DesktopTarget, req: C.ActRequest, ctx?: DesktopActContext): Promise<C.ActResult>;
  screenshot(target: C.DesktopTarget, req?: C.ScreenshotRequest): Promise<C.ScreenshotResult>;
  close?(): Promise<void> | void;
}
export interface DesktopBackendDetectOptions {
  exec?: C.ExecCommandFn;
  platform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}
export type OpenComputerUseMcpToolResult = C.McpToolResult;
export type OpenComputerUseMcpCaller = C.McpToolCaller;

export const UNSUPPORTED_ENGINE_HINT =
  "Install an official desktop engine (e.g. agent-desktop, open-computer-use, or orca computer).";
export const DESKTOP_INSTALL_HINTS: readonly string[] = [
  "agent-desktop: `npm i -g agent-desktop`",
  "orca computer: `orca computer --help`",
  "open-computer-use: `npm i -g open-computer-use` (`open-computer-use mcp`)",
];
const FG_HINT = "Pass foreground:true with approval.";
const CLI_ACTS = "click right-click type fill press key scroll focus open".split(" ");
const PERM_HINT: Record<DesktopPlatform, string> = {
  darwin: "Grant Accessibility and Screen Recording in System Settings.",
  win32: "Allow desktop automation in an interactive Windows session.",
  linux: "Enable desktop accessibility and screen capture permissions.",
  unsupported: UNSUPPORTED_ENGINE_HINT,
};

const kv = (s: string) =>
  Object.fromEntries(s.split(" ").map((p) => p.split(":"))) as Record<string, string>;
const ORCA_KEY = kv("enter:Return return:Return esc:Escape escape:Escape space:Space");
const AD_MOD = kv(
  "control:ctrl ctl:ctrl command:cmd super:cmd meta:cmd win:cmd option:alt opt:alt",
);
const AD_END = kv("enter:return esc:escape spacebar:space");
const AX_K = "accessibility accessibilityPermission ax axPermission uia".split(" ");
const SR_K =
  "screen_recording screenRecording screenRecordingPermission screen_capture screenCapture".split(
    " ",
  );
const ACT_K =
  "is_focused focused isFocused active frontmost isFrontmost is_frontmost isActive is_active".split(
    " ",
  );
const KNOWN = new Set<string>(C.OMNI_ERROR_CODES);
const PERM_RE =
  /permission|not authori[sz]ed|assistive|screen recording|operation not permitted|tcc|unauthorized|denied/;
const BG_RE =
  /background unavailable|requires foreground|needs foreground|foreground required|restore-window required/;

const need = <T>(v: T | undefined | null | false, m: string): T => {
  if (v == null || v === false || v === "") throw badArg(m);
  return v;
};
const needDef = (v: string | undefined, m: string) => {
  if (v == null) throw badArg(m);
  return v;
};
export const normalizeDesktopPlatform = (p: NodeJS.Platform | string): DesktopPlatform =>
  p === "darwin" || p === "win32" || p === "linux" ? p : "unsupported";
export const unsupportedDesktopEngineError = () =>
  unsupErr("No desktop engine installed.", UNSUPPORTED_ENGINE_HINT);
const permErr = (p: DesktopPlatform, w: string) =>
  omniErr("permission_denied", `Desktop ${w} denied.`, PERM_HINT[p]);
const tArgs = (t: C.DesktopTarget) => (t.kind === "app" ? ["--app", t.id] : ["--window-id", t.id]);
const isActive = (r: Record<string, unknown>) => ACT_K.some((k) => Boolean(r[k]));
const defSide = (k: string): C.SideEffectDelivered =>
  k === "focus" || k === "scroll" ? "no" : "yes";
const openApp = (t: C.DesktopTarget, req: C.ActRequest) => {
  const app = C.firstStr(req.text, t.kind === "app" ? t.id : undefined);
  return need(
    app && !req.url?.trim() ? app : undefined,
    app ? "open rejects url" : "open needs app",
  );
};
const keyArg = (req: C.ActRequest) =>
  need((req.key ?? req.text ?? "").trim(), `${req.kind} needs key`);
const scrollPages = (req: C.ActRequest) => {
  const { direction, amount } = C.validateScroll(req);
  return [direction, Math.max(1, Math.ceil(amount / 300))] as const;
};
const delivery = (v: unknown): C.SideEffectDelivered | undefined => {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  if (s === "no" || s === "not_delivered") return "no";
  if (/^(?:yes|delivered|verified|delivered_verified)$/.test(s)) return "yes";
  return /^(?:maybe|unknown|uncertain|delivered_unverified|delivery_uncertain)$/.test(s)
    ? "maybe"
    : undefined;
};
const permFlag = (v: unknown): boolean | undefined => {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (/^(?:granted|allowed|authorized|ok|true|not[_-]required)$/.test(s)) return true;
    if (/^(?:denied|missing|not_granted|restricted|false|unknown|pending)$/.test(s)) return false;
  }
  return isRecord(v)
    ? typeof v.granted === "boolean"
      ? v.granted
      : permFlag(v.state ?? v.status)
    : undefined;
};

const adCode = (uc: string): C.OmniErrorCode =>
  uc === "STALE_REF" || uc === "SNAPSHOT_NOT_FOUND"
    ? "stale_ref"
    : uc === "AMBIGUOUS_TARGET" || uc === "INVALID_ARGS"
      ? "invalid_argument"
      : uc.endsWith("_NOT_FOUND")
        ? "not_found"
        : uc === "TIMEOUT"
          ? "wait_timeout"
          : uc.endsWith("_NOT_SUPPORTED")
            ? "unsupported_capability"
            : uc === "APP_UNRESPONSIVE"
              ? "target_offline"
              : "internal_error";

function mapErr(
  raw: unknown,
  p: DesktopPlatform,
  ctx: string,
  fb: C.OmniErrorCode = "internal_error",
  isAd = false,
): OmniError {
  if (raw instanceof OmniError) return raw;
  if (isRecord(raw)) {
    const rc = (pickStr(raw, "code") ?? "").trim();
    const msg = pickStr(raw, "message detail") ?? `${ctx} failed`;
    if (C.isChallengeText(msg, rc)) return C.challengeError(msg);
    const hint = pickStr(raw, "suggestion hint");
    const disp = isRecord(raw.disposition) ? raw.disposition : undefined;
    const rb = raw.retryable ?? (isRecord(raw.recovery) ? raw.recovery.retryable : undefined);
    const rr = C.firstStr(disp?.retry, raw.retry)?.toLowerCase();
    let retryable =
      typeof rb === "boolean"
        ? rb
        : rr === "safe"
          ? true
          : rr === "unsafe" || rr === "unknown"
            ? false
            : undefined;
    let side = delivery(disp?.delivery ?? raw.delivery ?? raw.sideEffectDelivered);
    if (!isAd && !KNOWN.has(rc)) return mapErr(msg, p, ctx, fb);
    let code = rc as C.OmniErrorCode;
    let dh: string | undefined;
    if (isAd) {
      const uc = rc.toUpperCase();
      if (uc === "PERM_DENIED")
        return permErr(p, /screen/i.test(msg) ? "screenRecording" : "accessibility");
      if (uc === "POLICY_DENIED") {
        const bg = /headed|foreground|physical|focus/i.test(`${msg} ${hint ?? ""}`);
        code = bg ? "background_unavailable" : "permission_denied";
        retryable ??= bg;
      } else if (uc === "TEXT_DROPPED") {
        code = "internal_error";
        retryable = false;
        side = "maybe";
        dh = "Read back before retyping.";
      } else {
        code = adCode(uc);
        if (uc === "AMBIGUOUS_TARGET") dh = "Pass desktop:window/<id>.";
      }
      side ??= code === "internal_error" ? "maybe" : "no";
    }
    dh ??=
      code === "permission_denied"
        ? PERM_HINT[p]
        : code === "background_unavailable"
          ? FG_HINT
          : code === "stale_ref"
            ? "Take a fresh snapshot."
            : undefined;
    return new OmniError(
      code,
      msg,
      compact({ retryable, sideEffectDelivered: side, hint: hint ?? dh }),
    );
  }
  const t =
    typeof raw === "string" ? raw.trim() : raw instanceof Error ? raw.message : String(raw ?? "");
  if (C.isChallengeText(t)) return C.challengeError(t.slice(0, 300));
  const lc = t.toLowerCase();
  const msg = t ? `${ctx}: ${t.slice(0, 500)}` : `${ctx}: failed`;
  if (PERM_RE.test(lc) && !/denied\s*=\s*false/.test(lc))
    return permErr(p, lc.includes("screen") ? "screenRecording" : "accessibility");
  if (BG_RE.test(lc)) return omniErr("background_unavailable", "Requires foreground.", FG_HINT);
  const m = C.mapUpstreamError(t || msg);
  if (m.code === "wait_timeout" || m.code === "stale_ref")
    return omniErr(m.code, msg, "Take a fresh snapshot.");
  if (m.code === "not_found" || /no such app|unknown app|no window/.test(lc))
    return omniErr("not_found", msg, "Re-list targets.");
  return m.code !== "internal_error"
    ? new OmniError(m.code, msg)
    : new OmniError(fb, msg, { sideEffectDelivered: fb === "internal_error" ? "maybe" : "no" });
}

abstract class BaseBackend {
  abstract readonly kind: DesktopBackendKind;
  readonly platform: DesktopPlatform;
  protected exec: C.ExecCommandFn;
  protected env?: NodeJS.ProcessEnv;
  protected timeoutMs: number;
  protected winApp = new Map<string, string>();
  protected permsCache?: [DesktopPermissions, number];

  constructor(opts: DesktopBackendDetectOptions) {
    this.platform = normalizeDesktopPlatform(opts.platform ?? process.platform);
    this.exec = opts.exec ?? C.defaultExecCommand;
    this.env = opts.env && Object.keys(opts.env).length ? opts.env : undefined;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  capabilities() {
    return C.makeCaps(true, this.kind === "open-computer-use" ? CLI_ACTS.slice(0, 7) : CLI_ACTS, {
      notes: `Wrapper over ${this.kind}.`,
    });
  }
  protected execCli = (cmd: string, args: string[], input?: string) =>
    C.safeExec(this.exec, cmd, args, compact({ timeoutMs: this.timeoutMs, env: this.env, input }));

  protected async cliPerms(run: () => Promise<C.ExecCommandResult>) {
    const now = Date.now();
    if (this.permsCache && this.permsCache[1] > now) return this.permsCache[0];
    const res = await run();
    const p = C.parseJsonLoose(res.stdout);
    const rp = C.findField(p, ["permissions", "permission_report"]);
    const get = (ks: string[]) =>
      permFlag((rp ? C.findField(rp, ks) : undefined) ?? C.findField(p, ks));
    const [ax, sr] = [get(AX_K), get(SR_K)];
    const denied =
      res.exitCode === 127 ||
      (res.exitCode !== 0 && PERM_RE.test(`${res.stderr}\n${res.stdout}`.toLowerCase()));
    const val =
      denied && (ax == null || sr == null)
        ? { accessibility: false, screenRecording: false }
        : { accessibility: ax ?? true, screenRecording: sr ?? true };
    return (this.permsCache = [val, now + 30_000])[0];
  }

  protected async ensurePerm(req: "accessibility" | "screenRecording") {
    if (!(await (this as unknown as DesktopBackend).permissions())[req])
      throw permErr(this.platform, req);
  }

  protected async resolveApp(t: C.DesktopTarget) {
    if (t.kind === "app") return t.id;
    let app = this.winApp.get(t.id);
    if (!app) (await (this as unknown as DesktopBackend).targets(), (app = this.winApp.get(t.id)));
    if (!app) throw omniErr("not_found", `Unknown window ${t.id}`, "Run targets.");
    return app;
  }

  protected info(
    kind: "app" | "window",
    id: string | undefined,
    title: string,
    active: boolean,
    pid?: number,
    extra?: Record<string, unknown>,
  ) {
    const c = id?.trim() ?? "";
    if (!c || (kind === "app" ? /[/:]/.test(c) : !/^[A-Za-z0-9._-]+$/.test(c))) return undefined;
    return compact({
      target: `desktop:${kind}/${c}`,
      surface: "desktop" as const,
      title,
      pid: pid != null ? Math.trunc(pid) : undefined,
      active,
      meta: { kind, ...extra, backend: this.kind },
    });
  }

  protected add(out: C.DriverTargetInfo[], seen: Set<string>, item?: C.DriverTargetInfo) {
    if (item && !seen.has(item.target)) (seen.add(item.target), out.push(item));
  }

  protected addApp(
    out: C.DriverTargetInfo[],
    seen: Set<string>,
    raw: Record<string, unknown>,
    keys: string,
    bundle?: string,
  ) {
    const name = pickStr(raw, keys);
    if (!name) return undefined;
    const pid = pickNum(raw, "pid processId unixId");
    this.add(
      out,
      seen,
      this.info(
        "app",
        name,
        name,
        isActive(raw) || raw.running === true,
        pid,
        bundle && bundle !== name ? { bundleId: bundle } : undefined,
      ),
    );
    return [name, pid] as const;
  }

  protected addWin(
    out: C.DriverTargetInfo[],
    seen: Set<string>,
    rw: unknown,
    app: string,
    pid?: number,
  ) {
    if (!isRecord(rw)) return;
    const wid = pickId(rw, "id windowId window_id windowIndex index");
    const item = wid
      ? this.info("window", wid, pickStr(rw, "title name") ?? app, isActive(rw), pid, { app })
      : undefined;
    if (wid && item) (this.winApp.set(wid, app), this.add(out, seen, item));
  }

  protected checkExit(res: C.ExecCommandResult, ctx: string) {
    if (res.exitCode !== 0)
      throw mapErr(
        [res.stderr, res.stdout].filter((s) => s.trim()).join("\n"),
        this.platform,
        `${ctx} (exit ${res.exitCode})`,
        res.exitCode === 127 ? "unsupported_capability" : "internal_error",
      );
  }

  protected finishAct(
    req: C.ActRequest,
    data: unknown,
    fallbackMsg: string,
    rawSide?: unknown,
  ): C.ActResult {
    C.assertNoChallengeDeep(data);
    const rec = isRecord(data) ? data : undefined;
    const disp = rec && isRecord(rec.disposition) ? rec.disposition : undefined;
    return compact({
      kind: req.kind,
      ref: req.ref,
      sideEffectDelivered:
        delivery(rawSide ?? disp?.delivery ?? rec?.delivery ?? rec?.sideEffectDelivered) ??
        defSide(req.kind),
      message:
        (rec
          ? pickStr(rec, "message summary status")
          : typeof data === "string"
            ? data
            : undefined) ?? fallbackMsg,
      data: rec,
    });
  }

  close(): void | Promise<void> {
    this.winApp.clear();
    this.permsCache = undefined;
  }
}

export class ExternalDesktopCliBackend extends BaseBackend implements DesktopBackend {
  readonly kind: DesktopBackendKind;
  private orca: boolean;
  private idxMap = new Map<string, Map<string, number>>();

  constructor(options: DesktopBackendDetectOptions & { kind: DesktopBackendKind }) {
    super(options);
    this.kind = options.kind;
    this.orca = options.kind === "orca-computer";
  }

  permissions = () => this.cliPerms(() => this.invoke(["capabilities"]));
  private invoke = (args: string[]) =>
    this.execCli(this.orca ? "orca" : this.kind === "open-computer-use" ? "ocu" : "agent-desktop", [
      ...(this.orca ? ["computer"] : []),
      ...args,
      "--json",
    ]);
  private async runJson(args: string[], ctx: string) {
    const res = await this.invoke(args);
    if (res.exitCode !== 0)
      throw mapErr(res.stderr || res.stdout, this.platform, `${this.kind} ${ctx}`);
    return C.parseJsonLoose(res.stdout);
  }
  private cliArgs = async (t: C.DesktopTarget) =>
    this.orca && t.kind === "window"
      ? ["--app", await this.resolveApp(t), "--window-id", t.id]
      : tArgs(t);
  private launch = (app: string, r: string[]) =>
    this.orca ? ["launch-app", app, ...r] : ["launch-app", "--app", app, ...r];

  async targets() {
    await this.ensurePerm("accessibility");
    const out: C.DriverTargetInfo[] = [];
    const seen = new Set<string>();
    for (const raw of C.listOf(
      await this.runJson(["list-apps"], "list-apps"),
      "apps targets items",
    )) {
      const added = isRecord(raw)
        ? this.addApp(out, seen, raw, "name appName title id")
        : undefined;
      if (!added || !isRecord(raw)) continue;
      let wins = Array.isArray(raw.windows)
        ? raw.windows
        : Array.isArray(raw.windowList)
          ? raw.windowList
          : [];
      if (!wins.length) {
        const w = await this.invoke(["list-windows", "--app", added[0]]);
        if (w.exitCode === 0) wins = C.listOf(C.parseJsonLoose(w.stdout), "windows targets items");
        else {
          const e = mapErr(w.stderr || w.stdout, this.platform, `list-windows ${added[0]}`);
          if (e.code === "permission_denied") throw e;
        }
      }
      for (const rw of wins) this.addWin(out, seen, rw, added[0], added[1]);
    }
    return out;
  }

  async snapshot(target: C.DesktopTarget, opts: C.SnapshotRequestOptions = {}) {
    await this.ensurePerm("accessibility");
    const extra = this.orca
      ? [
          ...(opts.query != null ? ["--query", opts.query] : []),
          ...(opts.maxNodes != null ? ["--max-elements", String(opts.maxNodes)] : []),
          "--no-screenshot",
        ]
      : [];
    const payload = await this.runJson(
      ["get-app-state", ...(await this.cliArgs(target)), ...extra],
      "get-app-state",
    );
    if (payload === undefined) throw intErr("get-app-state: no JSON");
    C.assertNoChallengeDeep(payload);
    const map = new Map<string, number>();
    const nodes = C.normalizeA11yNodes(payload, (k, i) => map.set(k, i));
    C.assertNoChallengeDeep(nodes);
    this.idxMap.set(`${target.kind}/${target.id}`, map);
    return nodes;
  }

  async act(target: C.DesktopTarget, req: C.ActRequest, ctx?: DesktopActContext) {
    await this.ensurePerm("accessibility");
    const key = ctx?.key ?? ctx?.node?.key;
    const idx =
      ctx?.index ??
      (key ? this.idxMap.get(`${target.kind}/${target.id}`)?.get(key) : undefined) ??
      (key?.startsWith("cli-index-") ? +key.slice(10) : undefined);
    const cli = await this.cliArgs(target);
    const fg = req.foreground === true;
    const restore = fg ? ["--restore-window"] : [];
    const tail = this.orca ? ["--no-screenshot", ...restore] : restore;
    const el = idx != null ? ["--element-index", String(idx)] : [];
    const mk = (sub: string, ...x: string[]) => [sub, ...cli, ...el, ...x, ...tail];
    const k = req.kind;
    let args: string[];
    if (k === "click") (need(idx != null, "click needs ref"), (args = mk("click")));
    else if (k === "right-click")
      (need(idx != null, "right-click needs ref"),
        (args = this.orca
          ? mk("click", "--mouse-button", "right")
          : ["right-click", ...cli, ...el, ...restore]));
    else if (k === "type") args = mk("type-text", "--text", need(req.text, "type needs text"));
    else if (k === "fill")
      (need(idx != null, "fill needs ref"),
        (args = mk("set-value", "--value", needDef(req.text, "fill needs text"))));
    else if (k === "press" || k === "key") {
      const r = keyArg(req);
      args = [
        "press-key",
        ...cli,
        "--key",
        ORCA_KEY[r.toLowerCase()] ?? (r === " " ? "Space" : r),
        ...tail,
      ];
    } else if (k === "scroll") {
      const [dir, pages] = scrollPages(req);
      args = mk("scroll", "--direction", dir, "--pages", String(pages));
    } else if (k === "focus") {
      if (idx != null) args = mk("click");
      else if (target.kind === "app") args = this.launch(target.id, restore);
      else if (fg) args = ["get-app-state", ...cli, "--restore-window"];
      else throw omniErr("background_unavailable", "Requires foreground.", FG_HINT);
    } else if (k === "open") args = this.launch(openApp(target, req), restore);
    else throw badArg(`Unsupported action "${String(k)}"`);
    const res = await this.invoke(args);
    const label = `${this.kind} ${k} ${target.id}`;
    this.checkExit(res, label);
    const p = C.parseJsonLoose(res.stdout);
    if (isRecord(p) && (p.ok === false || p.error != null))
      throw mapErr(p.error ?? p.message, this.platform, label);
    const data = isRecord(p) ? (isRecord(p.data) ? p.data : undefined) : p;
    const msg = isRecord(p)
      ? pickStr(p, "message summary status")
      : typeof p === "string"
        ? p
        : C.firstStr(res.stdout);
    return this.finishAct(
      req,
      data,
      msg ?? `${k} completed`,
      isRecord(p) ? p.sideEffectDelivered : undefined,
    );
  }

  async screenshot(target: C.DesktopTarget, req: C.ScreenshotRequest = {}) {
    await this.ensurePerm("screenRecording");
    const fmt = req.format ?? "png";
    const cli = await this.cliArgs(target);
    const p = await this.runJson(
      this.orca
        ? ["get-app-state", ...cli, "--screenshot-format", fmt]
        : ["screenshot", ...cli, "--format", fmt],
      "screenshot",
    );
    C.assertNoChallengeDeep(p);
    return C.normalizeScreenshotResult(p, fmt, `${this.kind} screenshot`);
  }

  override close() {
    this.idxMap.clear();
    super.close();
  }
}

const adCombo = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p, i, a) => (i === a.length - 1 ? AD_END[p] : AD_MOD[p]) ?? p)
    .join("+");
const adRef = (req: C.ActRequest, ctx?: DesktopActContext) => {
  const raw = need((ctx?.key ?? ctx?.node?.key ?? req.ref ?? "").trim(), `${req.kind} needs ref`);
  if (/^@e\d+$/.test(raw))
    throw badArg(`Reject bare ref "${raw}".`, "Pass qualified ref_id, e.g. @s8f3k2p9:e8.");
  need(/^@[^:\s]+:e\d+$/i.test(raw), `Invalid ref "${raw}".`);
  return raw;
};
const markAd = (nodes: C.A11yNode[]): C.A11yNode[] =>
  nodes.map((n) => ({
    ...n,
    interactive: Boolean(n.key?.startsWith("@")),
    ...(n.children ? { children: markAd(n.children) } : {}),
  }));

export class AgentDesktopCliBackend extends BaseBackend implements DesktopBackend {
  readonly kind = "agent-desktop" as const;
  private cmd: string;

  constructor(options: DesktopBackendDetectOptions & { command?: string } = {}) {
    super(options);
    this.cmd = options.command ?? "agent-desktop";
  }

  permissions = () => this.cliPerms(() => this.execCli(this.cmd, ["status"]));

  private async runEnv(args: string[], ctx: string, input?: string) {
    const res = await this.execCli(this.cmd, args, input);
    const out =
      C.parseJsonLoose(res.stdout) ??
      (!res.stdout.trim() ? C.parseJsonLoose(res.stderr) : undefined);
    const env = isRecord(out) ? out : undefined;
    if (env && (env.ok === false || env.error != null))
      throw mapErr(env.error ?? env.message, this.platform, ctx, "internal_error", true);
    this.checkExit(res, ctx);
    if (!env) throw intErr(`${ctx}: no JSON envelope`);
    return env.data;
  }

  async targets() {
    await this.ensurePerm("accessibility");
    let windows: unknown[] = [];
    try {
      windows = C.listOf(await this.runEnv(["list-windows"], "list-windows"), "windows");
    } catch (e) {
      if (e instanceof OmniError && e.code === "permission_denied") throw e;
    }
    const out: C.DriverTargetInfo[] = [];
    const seen = new Set<string>();
    if (!windows.length) {
      for (const raw of C.listOf(await this.runEnv(["list-apps"], "list-apps"), "apps"))
        if (isRecord(raw)) this.addApp(out, seen, raw, "name app_name appName title bundle_id id");
      return out;
    }
    const byApp = new Map<string, C.DriverTargetInfo[]>();
    const orphans: C.DriverTargetInfo[] = [];
    for (const raw of windows) {
      if (!isRecord(raw)) continue;
      const wid = pickId(raw, "id window_id windowId windowIndex");
      const app = pickStr(raw, "app_name appName app");
      const item = wid
        ? this.info(
            "window",
            wid,
            pickStr(raw, "title name") ?? app ?? wid,
            isActive(raw),
            pickNum(raw, "pid processId"),
            app ? { app } : undefined,
          )
        : undefined;
      if (!wid || !item) continue;
      if (!app) orphans.push(item);
      else
        (this.winApp.set(wid, app),
          (byApp.get(app) ?? (byApp.set(app, []), byApp.get(app)!)).push(item));
    }
    for (const [name, wins] of byApp) {
      this.add(
        out,
        seen,
        this.info(
          "app",
          name,
          name,
          wins.some((w) => w.active),
          wins.find((w) => w.pid != null)?.pid,
        ),
      );
      out.push(...wins);
    }
    return [...out, ...orphans];
  }

  async snapshot(target: C.DesktopTarget, opts: C.SnapshotRequestOptions = {}) {
    await this.ensurePerm("accessibility");
    const data = await this.runEnv(
      [
        "snapshot",
        ...tArgs(target),
        ...(opts.interactive ? ["-i"] : []),
        ...(opts.maxDepth != null ? ["--max-depth", String(opts.maxDepth)] : []),
        "--include-bounds",
      ],
      "snapshot",
    );
    C.assertNoChallengeDeep(data);
    const tree = isRecord(data)
      ? (data.tree ?? data.root ?? data.nodes ?? (typeof data.role === "string" ? data : undefined))
      : Array.isArray(data)
        ? data
        : undefined;
    return tree === undefined ? [] : markAd(C.nodesFromAny(tree));
  }

  async act(target: C.DesktopTarget, req: C.ActRequest, ctx?: DesktopActContext) {
    await this.ensurePerm("accessibility");
    const k = req.kind;
    let args: string[];
    let input: string | undefined;
    if (k === "click" || k === "right-click") args = [k, adRef(req, ctx)];
    else if (k === "type")
      ((input = needDef(req.text, "type needs text")),
        (args = ["type", adRef(req, ctx), "--stdin"]));
    else if (k === "fill")
      args = ["set-value", adRef(req, ctx), needDef(req.text, "fill needs text")];
    else if (k === "focus")
      args = (ctx?.key ?? ctx?.node?.key)?.trim()
        ? ["focus", adRef(req, ctx)]
        : ["focus-window", ...tArgs(target)];
    else if (k === "press" || k === "key") args = ["press", adCombo(keyArg(req)), ...tArgs(target)];
    else if (k === "scroll") {
      const { direction, amount } = C.validateScroll(req);
      args = [
        "scroll",
        adRef(req, ctx),
        "--direction",
        direction,
        "--amount",
        String(Math.max(1, Math.trunc(amount))),
      ];
    } else if (k === "open") args = ["launch", openApp(target, req)];
    else throw badArg(`Unsupported action "${String(k)}"`);
    return this.finishAct(
      req,
      await this.runEnv(
        req.foreground === true ? ["--headed", ...args] : args,
        `${this.kind} ${k}`,
        input,
      ),
      `${this.kind} ${k} completed`,
    );
  }

  async screenshot(target: C.DesktopTarget, req: C.ScreenshotRequest = {}) {
    await this.ensurePerm("screenRecording");
    return C.normalizeScreenshotResult(
      await this.runEnv(["screenshot", ...tArgs(target)], "screenshot"),
      req.format ?? "png",
      `${this.kind} screenshot`,
      true,
    );
  }
}

export interface OcuCallerOpts {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
}
export const createOpenComputerUseMcpCaller = (opts: OcuCallerOpts = {}) =>
  C.createStdioMcpCaller(
    compact({
      command: opts.command ?? "open-computer-use",
      args: opts.args ?? ["mcp"],
      env: opts.env,
      name: "omni-use-driver-desktop",
    }),
  );

const ocuCache = new WeakMap<C.ExecCommandFn, Map<string, Promise<string | null>>>();

function parseOcuAppsText(text: string): Record<string, unknown>[] {
  return text.split(/\r?\n/).flatMap((raw) => {
    const line = raw.trim();
    const m =
      line && !/^No running/i.test(line)
        ? /^(.+?)(?:\s+(?:—|–|--|-)\s+(\S+))?(?:\s+\(pid\s+(\d+)\))?(?:\s+\[([^\]]*)\])?$/.exec(
            line,
          )
        : null;
    const name = m?.[1]?.replace(/\s*\(pid\s+\d+\)\s*$/i, "").trim();
    if (!name) return [];
    const pid = m?.[3] ?? /\bpid=(\d+)/.exec(line)?.[1];
    return [
      compact({
        name,
        pid: pid ? +pid : undefined,
        active: /\b(?:frontmost|focused|active)\b/i.test(m?.[4] ?? ""),
        bundleId: m?.[2],
      }),
    ];
  });
}

export class OpenComputerUseMcpBackend extends BaseBackend implements DesktopBackend {
  readonly kind = "open-computer-use" as const;
  private mcp: C.LazyMcpClient;
  private cmd: string;
  private avail?: Promise<boolean>;
  private secMap = new Map<string, Map<string, string[]>>();

  constructor(
    private options: DesktopBackendDetectOptions & {
      caller?: C.McpToolCaller;
      mcpToolCaller?: C.McpToolCaller;
      command?: string;
      args?: string[];
    } = {},
  ) {
    super(options);
    this.cmd = options.command ?? "open-computer-use";
    this.mcp = new C.LazyMcpClient(
      options.caller ?? options.mcpToolCaller,
      async () => {
        if (!(await this.available()))
          throw unsupErr("open-computer-use MCP unavailable.", DESKTOP_INSTALL_HINTS[2]);
        return createOpenComputerUseMcpCaller(
          compact({ command: this.cmd, args: options.args ?? ["mcp"], env: this.env }),
        );
      },
      (e) => mapErr(e, this.platform, "open-computer-use"),
    );
  }

  available() {
    if (this.options.caller || this.options.mcpToolCaller) return Promise.resolve(true);
    const key = `${this.options.command ?? "*"}:${this.timeoutMs}:${JSON.stringify(this.env ?? {})}`;
    return (this.avail ??= C.cachedByExec(ocuCache, this.exec, key, async () => {
      const o = compact({ timeoutMs: Math.min(this.timeoutMs, 5_000), env: this.env });
      for (const cmd of this.options.command
        ? [this.options.command]
        : ["open-computer-use", "ocu"]) {
        const v = await C.safeExec(this.exec, cmd, ["--version"], o);
        if (
          v.exitCode === 0 ||
          (v.exitCode !== 127 && (await C.safeExec(this.exec, cmd, ["-h"], o)).exitCode === 0)
        )
          return cmd;
      }
      return null;
    }).then((found) => (found ? ((this.cmd = found), true) : false)));
  }

  async permissions() {
    const ok = await this.available();
    return { accessibility: ok, screenRecording: ok };
  }

  async targets() {
    const res = await this.mcp.call("list_apps", {});
    const out: C.DriverTargetInfo[] = [];
    const seen = new Set<string>();
    const rawList = C.listOf(C.mcpData(res), "apps");
    const appNames: string[] = [];
    for (const raw of rawList.length ? rawList : parseOcuAppsText(C.mcpText(res))) {
      const added = isRecord(raw)
        ? this.addApp(
            out,
            seen,
            raw,
            "name appName app_name title bundleIdentifier bundle_id id",
            pickStr(raw, "bundleIdentifier bundle_id bundleId"),
          )
        : undefined;
      if (added) appNames.push(added[0]);
    }
    if (this.platform === "darwin" || this.platform === "win32") {
      const seenW = new Set<string>();
      for (const app of appNames) {
        try {
          for (const w of C.listOf(
            C.mcpData(await this.mcp.call("list_windows", { app })),
            "windows",
          ))
            this.addWin(out, seenW, w, app);
        } catch {}
      }
    }
    return out;
  }

  private stateArgs(
    app: string,
    t: C.DesktopTarget,
    include_ax: boolean,
    include_screenshot: boolean,
  ) {
    return compact({
      app,
      window_id: t.kind === "window" ? (/^\d+$/.test(t.id) ? +t.id : t.id) : undefined,
      include_ax,
      include_screenshot,
    });
  }

  async snapshot(target: C.DesktopTarget) {
    const res = await this.mcp.call(
      "get_app_state",
      this.stateArgs(await this.resolveApp(target), target, true, false),
    );
    const text = C.mcpText(res);
    C.assertNoChallengeDeep(text, res.structuredContent);
    const actions = new Map<string, string[]>();
    const nodes = C.parseOrcaTreeText(text, undefined, actions);
    this.secMap.set(`${target.kind}/${target.id}`, actions);
    return nodes;
  }

  async act(target: C.DesktopTarget, req: C.ActRequest, ctx?: DesktopActContext) {
    const app = await this.resolveApp(target);
    const idx =
      (ctx?.key ?? ctx?.node?.key)?.trim() || (ctx?.index != null ? String(ctx.index) : undefined);
    const k = req.kind;
    let tool: string;
    let args: Record<string, unknown>;
    if (k === "click") {
      if (idx != null) [tool, args] = ["click", { app, element_index: idx }];
      else {
        const r = need(ctx?.node?.rect, "click needs ref");
        [tool, args] = [
          "click",
          { app, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) },
        ];
      }
    } else if (k === "right-click") {
      const i = need(idx, "right-click needs ref");
      const acts = this.secMap.get(`${target.kind}/${target.id}`)?.get(i) ?? [];
      const action =
        req.text?.trim() ||
        acts.find((a) => /show menu|context menu|menu|secondary/i.test(a)) ||
        acts[0] ||
        "Show Menu";
      [tool, args] = ["perform_secondary_action", { app, element_index: i, action }];
    } else if (k === "type")
      [tool, args] = ["type_text", { app, text: needDef(req.text, "type needs text") }];
    else if (k === "fill")
      [tool, args] = [
        "set_value",
        {
          app,
          element_index: need(idx, "fill needs ref"),
          value: needDef(req.text, "fill needs text"),
        },
      ];
    else if (k === "press" || k === "key") [tool, args] = ["press_key", { app, key: keyArg(req) }];
    else if (k === "scroll") {
      const [direction, pages] = scrollPages(req);
      [tool, args] = ["scroll", compact({ app, element_index: idx, direction, pages })];
    } else throw unsupErr(`Action "${String(k)}" unsupported.`);
    const res = await this.mcp.call(tool, args);
    C.assertNoChallengeDeep(C.mcpText(res), res.structuredContent);
    return this.finishAct(
      req,
      { upstream: "open-computer-use", tool },
      `open-computer-use ${tool} completed`,
      k === "scroll" ? "no" : "yes",
    );
  }

  async screenshot(target: C.DesktopTarget, req: C.ScreenshotRequest = {}) {
    const res = await this.mcp.call(
      "get_app_state",
      this.stateArgs(await this.resolveApp(target), target, false, true),
    );
    C.assertNoChallengeDeep(C.mcpText(res));
    const img = C.mcpImage(res);
    if (!img) throw intErr("No screenshot returned.");
    return C.normalizeScreenshotResult(img, req.format ?? "png", "open-computer-use screenshot");
  }

  override async close() {
    await this.mcp.close();
    this.secMap.clear();
    super.close();
  }
}

const PROBES: ReadonlyArray<readonly [DesktopBackendKind, string, string[]]> = [
  ["agent-desktop", "agent-desktop", ["--version"]],
  ["orca-computer", "orca", ["computer", "--help"]],
  ["open-computer-use", "ocu", ["--version"]],
  ["open-computer-use", "open-computer-use", ["--version"]],
];
const detectCache = new WeakMap<C.ExecCommandFn, Map<string, Promise<DesktopBackend | null>>>();

export function detectDesktopBackend(options: DesktopBackendDetectOptions = {}) {
  const exec = options.exec ?? C.defaultExecCommand;
  const platform = normalizeDesktopPlatform(options.platform ?? process.platform);
  const key = `${platform}:${options.timeoutMs ?? 5000}:${JSON.stringify(options.env ?? {})}`;
  return C.cachedByExec(detectCache, exec, key, async () => {
    const shared = compact({ exec, platform, env: options.env, timeoutMs: options.timeoutMs });
    const probeOpts = compact({ env: options.env, timeoutMs: options.timeoutMs ?? 5_000 });
    for (const [kind, command, args] of PROBES) {
      if ((await C.safeExec(exec, command, args, probeOpts)).exitCode !== 0) continue;
      if (kind === "agent-desktop") return new AgentDesktopCliBackend({ ...shared, command });
      if (kind === "open-computer-use")
        return new OpenComputerUseMcpBackend({ ...shared, command });
      return new ExternalDesktopCliBackend({ kind: "orca-computer", ...shared });
    }
    return null;
  });
}
