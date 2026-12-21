import { badArg, omniErr, unsupErr } from "./errors.js";
import type * as D from "./driver.js";
import type { ParsedTarget } from "./target.js";
import * as U from "./upstream.js";
import { buildSnapshot, type A11yNode } from "./tree.js";

export const MOBILE_MCP_ARGS = ["-y", "@mobilenext/mobile-mcp@latest"];
export type MobileMcpToolResult = U.McpToolResult;
export type MobileMcpCaller = U.McpToolCaller;
export type MobileExecFn = U.ExecCommandFn;

export interface MobileMcpCallerOptions {
  command?: string;
  args?: string[];
}
export const createMobileMcpCaller = (opts: MobileMcpCallerOptions = {}) =>
  U.createStdioMcpCaller({
    command: opts.command ?? "npx",
    args: opts.args ?? MOBILE_MCP_ARGS,
    name: "omni-use-driver-mobile",
  });

export interface MobileDeviceInfo {
  platform: "android" | "ios";
  id: string;
  name?: string;
  kind?: "sim" | "device";
  state?: string;
}
export interface MobileDriverOptions {
  caller?: MobileMcpCaller;
  detect?: () => boolean | Promise<boolean>;
  command?: string;
  args?: string[];
  exec?: MobileExecFn;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}
export interface MobileDriverCapabilities extends D.DriverCapabilities {
  installed: boolean;
  upstream: "@mobilenext/mobile-mcp";
}
export interface FormattedMobileTarget {
  target: string;
  title?: string;
}

const ACTIONS = "click type fill press key scroll navigate goto open focus".split(" ");
const CHALLENGE_HINT =
  "Stop and ask the user to complete the challenge. omni-use never bypasses CAPTCHAs.";
const inferIosKind = (txt: string): "sim" | "device" =>
  /\bdevice\b|physical/i.test(txt) && !/simulator|\bsim\b/i.test(txt) ? "device" : "sim";

function deviceFromRaw(raw: Record<string, unknown>): MobileDeviceInfo | undefined {
  const p = String(raw.platform ?? raw.os ?? raw.type ?? raw.deviceType ?? "").toLowerCase();
  const rt = String(raw.type ?? raw.kind ?? "").toLowerCase();
  const platform: "android" | "ios" | undefined =
    /android/.test(p) || typeof raw.serial === "string"
      ? "android"
      : /ios|iphone|ipad|simulator|apple/.test(p) ||
          typeof raw.udid === "string" ||
          raw.isSimulator === true
        ? "ios"
        : undefined;
  const id = U.pickStr(raw, "serial udid id deviceId");
  if (!platform || !id) return undefined;
  const state = U.pickStr(raw, "state status");
  const isSim =
    raw.kind === "sim" ||
    raw.kind === "simulator" ||
    raw.isSimulator === true ||
    /simulator/.test(`${p} ${rt}`);
  const isDev =
    raw.kind === "device" ||
    raw.isDevice === true ||
    /physical|real device/.test(p) ||
    /^(?:real|device|physical)$/.test(rt);
  const kind = isSim
    ? "sim"
    : isDev
      ? "device"
      : platform === "ios"
        ? inferIosKind(`${p} ${rt} ${state ?? ""}`)
        : undefined;
  return U.compact({
    platform,
    id,
    name: U.pickStr(raw, "name model deviceName title"),
    kind,
    state,
  });
}

function parseDevices(data: unknown): MobileDeviceInfo[] {
  if (typeof data !== "string") {
    const list = U.listOf(data, "devices items");
    return (list.length ? list : [data])
      .filter(U.isRecord)
      .map(deviceFromRaw)
      .filter((d): d is MobileDeviceInfo => Boolean(d));
  }
  return data.split(/\r?\n/).flatMap((raw) => {
    const line = raw.trim().replace(/^[-*]\s*/, "");
    if (!line || line.startsWith("#")) return [];
    const m = /^(android|ios(?:\s+(?:simulator|device))?)\s*[:|-]\s*(.+)$/i.exec(line);
    const src = m ? m[1]! : line;
    const platform: "android" | "ios" | undefined = /android/i.test(src)
      ? "android"
      : /ios|iphone|ipad/i.test(src)
        ? "ios"
        : undefined;
    const rest = (m ? m[2]! : line).trim();
    const id = (rest.split(/\s+/)[0] ?? "").replace(/[:,]+$/, "");
    if (!platform || !id) return [];
    const name =
      rest
        .slice(id.length)
        .replace(/^[\s:|-]+/, "")
        .replace(/\([^)]*\)/g, "")
        .trim() || undefined;
    return [
      U.compact({
        platform,
        id,
        name,
        state: /\(([^)]+)\)/.exec(rest)?.[1],
        kind: platform === "ios" ? inferIosKind(line) : undefined,
      }),
    ];
  });
}

export abstract class MobileBase implements D.OmniDriver {
  abstract readonly surface: "android" | "ios";
  readonly name = "mobile-mcp";
  private mcp: U.LazyMcpClient;
  private det?: Promise<boolean>;
  private refs = new Map<string, Map<string, A11yNode>>();

  constructor(protected opts: MobileDriverOptions = {}) {
    this.mcp = new U.LazyMcpClient(
      opts.caller,
      () => createMobileMcpCaller({ command: opts.command, args: opts.args }),
      (e) =>
        U.mapUpstreamError(e, {
          defaultMessage: "mobile-mcp error",
          challengeHint: CHALLENGE_HINT,
        }),
    );
  }

  protected abstract hint(): string;
  protected abstract format(device: MobileDeviceInfo): FormattedMobileTarget | undefined;

  private available() {
    if (this.opts.caller) return Promise.resolve(true);
    if (this.det) return this.det;
    if (this.opts.detect) return (this.det = Promise.resolve(this.opts.detect()).then(Boolean));
    const exec = this.opts.exec ?? U.defaultExecCommand;
    const timeoutMs = this.opts.timeoutMs ?? 5000;
    return (this.det = U.cachedExecProbe(
      exec,
      `mobile-mcp:${timeoutMs}`,
      async () =>
        (await exec("npx", ["--no-install", "@mobilenext/mobile-mcp", "--help"], { timeoutMs }))
          .exitCode === 0,
    ));
  }

  private async reqAvail() {
    if (!(await this.available()))
      throw unsupErr(`@mobilenext/mobile-mcp unavailable for ${this.surface}.`, this.hint());
  }

  private async tool(name: string, args: Record<string, unknown>) {
    await this.reqAvail();
    return this.mcp.call(name, args);
  }

  async capabilities(): Promise<MobileDriverCapabilities> {
    const installed = await this.available();
    const notes = installed
      ? "Wrapper around @mobilenext/mobile-mcp."
      : `@mobilenext/mobile-mcp not found. ${this.hint()}`;
    return {
      ...U.makeCaps(installed, ACTIONS, { permissions: { installed }, notes }),
      installed,
      upstream: "@mobilenext/mobile-mcp",
    };
  }

  private devId(t: ParsedTarget) {
    if (t.surface !== this.surface) throw badArg(`Expected ${this.surface} target.`);
    return t.surface === "android" ? t.serial : t.udid;
  }
  private tKey = (t: ParsedTarget) =>
    t.surface === "android"
      ? `android:${t.serial}`
      : t.surface === "ios"
        ? `ios:${t.kind}/${t.udid}`
        : this.surface;

  async targets() {
    const res = await this.tool("mobile_list_available_devices", {});
    const data = U.mcpData(res);
    U.assertNoChallengeDeep(data, U.mcpText(res));
    return parseDevices(data)
      .filter((d) => d.platform === this.surface)
      .flatMap((d) => {
        const fmt = this.format(d);
        return fmt
          ? [
              U.compact({
                target: fmt.target,
                surface: this.surface,
                active: /booted|connected|online|ready/i.test(d.state ?? ""),
                meta: { deviceId: d.id, upstream: "@mobilenext/mobile-mcp" },
                title: fmt.title,
              }),
            ]
          : [];
      });
  }

  async snapshot(target: ParsedTarget, opts: D.SnapshotRequestOptions = {}) {
    const res = await this.tool("mobile_list_elements_on_screen", { device: this.devId(target) });
    const data = U.mcpData(res);
    U.assertNoChallengeDeep(data, U.mcpText(res));
    const nodes = U.nodesFromAny(data ?? U.mcpText(res));
    this.refs.set(this.tKey(target), U.indexInteractiveRefs(nodes));
    return buildSnapshot(nodes, opts);
  }

  private clickArgs(device: string, target: ParsedTarget, ref: string | undefined, kind: string) {
    if (!ref) throw badArg(`act "${kind}" requires --ref.`);
    const node = this.refs.get(this.tKey(target))?.get(ref);
    if (!node) throw omniErr("stale_ref", `Ref ${ref} is stale.`, "Take a fresh snapshot.");
    if (node.disabled === true) throw omniErr("disabled", `Element ${ref} is disabled.`);
    if (node.key && /^@\S+$/.test(node.key)) return { device, ref: node.key };
    if (!node.rect) throw badArg(`Element ${ref} has no bounds.`);
    return {
      device,
      x: Math.round(node.rect.x + node.rect.width / 2),
      y: Math.round(node.rect.y + node.rect.height / 2),
    };
  }

  async act(target: ParsedTarget, req: D.ActRequest): Promise<D.ActResult> {
    const device = this.devId(target);
    await this.reqAvail();
    const k = req.kind;
    let tool: string;
    let args: Record<string, unknown>;
    if (k === "click" || k === "focus")
      [tool, args] = [
        "mobile_click_on_screen_at_coordinates",
        this.clickArgs(device, target, req.ref, k),
      ];
    else if (k === "type" || k === "fill") {
      if (req.ref != null)
        await this.tool(
          "mobile_click_on_screen_at_coordinates",
          this.clickArgs(device, target, req.ref, k),
        );
      [tool, args] =
        k === "type"
          ? ["mobile_type_keys", { device, text: req.text ?? "", submit: false }]
          : ["mobile_fill_text", { device, text: req.text ?? "" }];
    } else if (k === "press" || k === "key") {
      const button = req.key ?? req.text;
      if (!button) throw badArg(`act "${k}" requires --key.`);
      [tool, args] = ["mobile_press_button", { device, button }];
    } else if (k === "scroll")
      [tool, args] = [
        "mobile_swipe_on_screen",
        U.compact({ device, direction: req.direction ?? "down", distance: req.amount }),
      ];
    else if (k === "navigate" || k === "goto" || (k === "open" && req.url != null)) {
      const url = req.url ?? req.text;
      if (!url) throw badArg(`act "${k}" requires --url.`);
      [tool, args] = ["mobile_open_url", { device, url }];
    } else if (k === "open" && req.text != null)
      [tool, args] = ["mobile_launch_app", { device, packageName: req.text }];
    else if (k === "open") throw badArg('act "open" requires --url or --text.');
    else throw unsupErr(`Action "${k}" unsupported by mobile-mcp.`);
    U.assertNoChallengeDeep(await this.tool(tool, args));
    return U.compact({
      kind: k,
      ref: req.ref,
      sideEffectDelivered: "yes" as const,
      message: `mobile-mcp ${tool} completed`,
      data: { upstream: "@mobilenext/mobile-mcp", tool },
    });
  }

  wait = (t: ParsedTarget, req: D.WaitRequest) =>
    U.waitForSnapshot(() => this.snapshot(t, { fullTree: true }), req, {
      now: this.opts.now ?? (() => Date.now()),
      sleep: this.opts.sleep ?? U.defaultSleep,
    });

  async screenshot(target: ParsedTarget, req: D.ScreenshotRequest = {}) {
    const res = await this.tool("mobile_take_screenshot", { device: this.devId(target) });
    U.assertNoChallengeDeep(res);
    const img = U.mcpImage(res);
    const data = U.mcpData(res);
    return U.normalizeScreenshotResult(
      img ? { ...(U.isRecord(data) ? data : {}), ...img } : data,
      req.format ? U.normalizeFormat(req.format) : "png",
      "mobile-mcp screenshot",
    );
  }

  close = () => this.mcp.close();
}
