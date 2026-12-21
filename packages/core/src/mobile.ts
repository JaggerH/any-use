import { OmniError, type OmniErrorCode } from "./errors.js";
import type {
  ActRequest, ActResult, DriverCapabilities, DriverTargetInfo, OmniDriver, ScreenshotFormat, ScreenshotRequest, ScreenshotResult, SnapshotRequestOptions, WaitRequest, WaitResult
} from "./driver.js";
import type { ParsedTarget } from "./target.js";
import {
  assertNoChallengeDeep, createStdioMcpCaller, defaultExecCommand, imageDimensions, indexInteractiveRefs, isRecord, mapUpstreamError, mcpData, mcpText, mimeForFormat, nodesFromAny, normalizeFormat, num, str, stripDataUrl, waitForSnapshot, type ExecCommandFn, type McpToolCaller, type McpToolResult
} from "./upstream.js";
import { buildSnapshot, type A11yNode, type SnapshotBuildResult } from "./tree.js";

export const MOBILE_MCP_ARGS = ["-y", "@mobilenext/mobile-mcp@latest"];
export type MobileMcpToolResult = McpToolResult;
export type MobileMcpCaller = McpToolCaller;
export type MobileExecFn = ExecCommandFn;

export async function createMobileMcpCaller(
  options: { command?: string; args?: string[] } = {}
): Promise<MobileMcpCaller & { close(): Promise<void> }> {
  return createStdioMcpCaller({
    command: options.command ?? "npx", args: options.args ?? MOBILE_MCP_ARGS, name: "omni-use-driver-mobile"
  });
}

export interface MobileDeviceInfo {
  platform: "android" | "ios";
  id: string;
  name?: string;
  kind?: "sim" | "device";
  state?: string;
}

function deviceFromRaw(raw: Record<string, unknown>): MobileDeviceInfo | undefined {
  const p = String(raw.platform ?? raw.os ?? raw.type ?? raw.deviceType ?? "").toLowerCase();
  const rawType = String(raw.type ?? raw.kind ?? "").toLowerCase();
  const platform: "android" | "ios" | undefined = /android/.test(p)
    ? "android"
    : /ios|iphone|ipad|simulator|apple/.test(p)
      ? "ios"
      : typeof raw.serial === "string"
        ? "android"
        : typeof raw.udid === "string" || raw.isSimulator === true
          ? "ios"
          : undefined
  if (platform === undefined) return undefined
  const id = str(raw.serial) ?? str(raw.udid) ?? str(raw.id) ?? str(raw.deviceId); if (id === undefined) return undefined
  const name = str(raw.name) ?? str(raw.model) ?? str(raw.deviceName) ?? str(raw.title);
  const state = str(raw.state) ?? str(raw.status);
  const kind =
    raw.kind === "sim" || raw.kind === "simulator" || raw.isSimulator === true ||
    /simulator/.test(p) || /simulator/.test(rawType)
      ? "sim"
      : raw.kind === "device" || raw.isDevice === true || /physical|real device/.test(p) ||
          /^(?:real|device|physical)$/.test(rawType)
        ? "device"
        : platform === "ios"
          ? /simulator|\bsim\b/.test(`${p} ${state ?? ""}`.toLowerCase())
            ? "sim"
            : /\bdevice\b|physical/.test(`${p} ${state ?? ""}`.toLowerCase())
              ? "device"
              : "sim"
          : undefined
  return {
    platform, id, ...(name !== undefined ? { name } : {}), ...(kind !== undefined ? { kind: kind as "sim" | "device" } : {}), ...(state !== undefined ? { state } : {})
  };
}

function parseDevices(data: unknown): MobileDeviceInfo[] {
  if (typeof data === "string") {
    return data
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^[-*]\s*/, ""))
      .filter((l) => l !== "" && !l.startsWith("#"))
      .flatMap((line) => {
        const m = /^(android|ios(?:\s+(?:simulator|device))?)\s*[:|-]\s*(.+)$/i.exec(line); const platform =
          m !== null
            ? (m[1] as string).toLowerCase().startsWith("android") ? "android" : "ios"
            : /android/i.test(line)
              ? "android"
              : /ios|iphone|ipad/i.test(line) ? "ios" : undefined
        if (platform === undefined) return [];
        const rest = (m !== null ? (m[2] as string) : line).trim();
        const id = (rest.split(/\s+/)[0] ?? "").replace(/[:,]+$/, "");
        if (id === "") return [];
        const name = rest.slice(id.length).replace(/^[\s:|-]+/, "").replace(/\([^)]*\)/g, "").trim(); const st = /\(([^)]+)\)/.exec(rest);
        const device: MobileDeviceInfo = {
          platform, id, ...(name !== "" ? { name } : {}), ...(st?.[1] !== undefined ? { state: st[1] } : {})
        }; if (platform === "ios") device.kind = /simulator|\bsim\b/i.test(line) || !/\bdevice\b|physical/i.test(line) ? "sim" : "device"; return [device];
      });
  }
  const list = isRecord(data) ? (data.devices ?? data.result ?? data.items ?? data) : data;
  if (Array.isArray(list)) return list.filter(isRecord).map(deviceFromRaw).filter((d): d is MobileDeviceInfo => d !== undefined);
  if (isRecord(list)) { const one = deviceFromRaw(list); return one !== undefined ? [one] : []; }
  return [];
}

function imageData(result: MobileMcpToolResult): { data: string; mimeType?: string } | undefined {
  const image = (result.content ?? []).find((item) => item.type === "image" && typeof item.data === "string");
  if (image?.data !== undefined) {
    return image.mimeType !== undefined
      ? { data: image.data, mimeType: image.mimeType }
      : { data: image.data };
  }
  const data = mcpData(result); if (isRecord(data)) {
    const raw = str(data.data) ?? str(data.base64) ?? str(data.image); if (raw === undefined) return undefined
    const mimeType = str(data.mimeType) ?? str(data.mime); return mimeType !== undefined ? { data: raw, mimeType } : { data: raw };
  }
  return typeof data === "string" ? { data } : undefined;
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

export interface MobileDriverCapabilities extends DriverCapabilities {
  installed: boolean;
  upstream: "@mobilenext/mobile-mcp";
}

const ACTIONS = ["click", "type", "fill", "press", "key", "scroll", "navigate", "goto", "open", "focus"];

// Detection results cached per injected exec function so repeated driver instances
// in the same process (router targets -> snapshot -> act) do not re-spawn npx.
const detectionCache = new WeakMap<MobileExecFn, Map<string, Promise<boolean>>>();

function cachedDetection(exec: MobileExecFn, command: string, args: string[], timeoutMs: number): Promise<boolean> {
  let perExec = detectionCache.get(exec); if (perExec === undefined) { perExec = new Map(); detectionCache.set(exec, perExec); }
  const key = `${command}\u0000${args.join("\u0000")}\u0000${timeoutMs}`;
  let promise = perExec.get(key);
    if (promise === undefined) {
    promise = (async () => (await exec(command, args, { timeoutMs })).exitCode === 0)();
    perExec.set(key, promise);
  }
  return promise;
}

export abstract class MobileBase implements OmniDriver {
  abstract readonly surface: "android" | "ios";
  readonly name = "mobile-mcp";
  protected readonly opts: MobileDriverOptions;
  private caller: MobileMcpCaller | undefined
  private owned: (MobileMcpCaller & { close(): Promise<void> }) | undefined
  private detection?: Promise<boolean>;
  private readonly refs = new Map<string, Map<string, A11yNode>>();

  constructor(opts: MobileDriverOptions = {}) { this.opts = opts; this.caller = opts.caller; }

  protected abstract hint(): string;
  protected abstract format(device: MobileDeviceInfo): { target: string; title?: string } | undefined;

  private async available(): Promise<boolean> {
    if (this.opts.caller !== undefined) return true; if (this.detection === undefined) {
      this.detection = (async () => {
        if (this.opts.detect !== undefined) return Boolean(await this.opts.detect());
        const exec = this.opts.exec ?? defaultExecCommand;
        return cachedDetection(exec, "npx", ["--no-install", "@mobilenext/mobile-mcp", "--help"], this.opts.timeoutMs ?? 5000);
      })();
    }
    return this.detection;
  }

  private async requireAvailable(): Promise<void> {
    if (!(await this.available())) {
      throw new OmniError("unsupported_capability", `Official @mobilenext/mobile-mcp is not available for ${this.surface}.`, {
        hint: this.hint()
      });
    }
  }

  private async tool(name: string, args: Record<string, unknown>): Promise<MobileMcpToolResult> {
    await this.requireAvailable();
        if (this.caller === undefined) {
      this.owned = await createMobileMcpCaller({ command: this.opts.command, args: this.opts.args });
      this.caller = this.owned;
    }
    try {
      const result = await this.caller(name, args); if (result.isError === true) {
        throw mapUpstreamError(mcpText(result) || `mobile-mcp tool ${name} failed`, {
          defaultMessage: "mobile-mcp error", challengeHint: "Stop and ask the user to complete the challenge; omni-use never bypasses CAPTCHAs."
        });
      }
      return result;
    } catch (error) {
      throw mapUpstreamError(error, {
        defaultMessage: "mobile-mcp error", challengeHint: "Stop and ask the user to complete the challenge; omni-use never bypasses CAPTCHAs."
      });
    }
  }

  async capabilities(): Promise<MobileDriverCapabilities> {
    const installed = await this.available(); return {
      snapshot: installed, act: installed, wait: installed, screenshot: installed, targets: installed, actions: ACTIONS, permissions: { installed }, installed, upstream: "@mobilenext/mobile-mcp", notes: installed
        ? "Thin official wrapper around @mobilenext/mobile-mcp; no self-built ADB/uiautomator/simctl/WDA engine."
        : `Official @mobilenext/mobile-mcp not found. ${this.hint()}`
    };
  }

  private deviceId(target: ParsedTarget): string {
    if (this.surface === "android") {
      if (target.surface !== "android") {
        throw new OmniError("invalid_argument", `AndroidDriver only supports android targets, got surface "${target.surface}".`);
      }
      return target.serial;
    }
    if (target.surface !== "ios") {
      throw new OmniError("invalid_argument", `IosDriver only supports ios targets, got surface "${target.surface}".`);
    }
    return target.udid;
  }

  private key(target: ParsedTarget): string {
    if (this.surface === "android") return `android:${target.surface === "android" ? target.serial : ""}`;
    return `ios:${target.surface === "ios" ? `${target.kind}/${target.udid}` : ""}`;
  }

  async targets(): Promise<DriverTargetInfo[]> {
    const result = await this.tool("mobile_list_available_devices", {});
    assertNoChallengeDeep(mcpData(result), mcpText(result));
    return parseDevices(mcpData(result))
      .filter((d) => d.platform === this.surface)
      .flatMap((d) => {
        const formatted = this.format(d); if (formatted === undefined) return []; return [{
          target: formatted.target, surface: this.surface, active: /booted|connected|online|ready/i.test(d.state ?? ""), meta: { deviceId: d.id, upstream: "@mobilenext/mobile-mcp" }, ...(formatted.title !== undefined ? { title: formatted.title } : {})
        }];
      });
  }

  async snapshot(target: ParsedTarget, opts: SnapshotRequestOptions = {}): Promise<SnapshotBuildResult> {
    const device = this.deviceId(target);
    await this.requireAvailable();
    const result = await this.tool("mobile_list_elements_on_screen", { device });
    const data = mcpData(result);
    assertNoChallengeDeep(data, mcpText(result));
    const nodes = nodesFromAny(data ?? mcpText(result));
    const built = buildSnapshot(nodes, opts); this.refs.set(this.key(target), indexInteractiveRefs(nodes)); return built;
  }

  private resolveRef(target: ParsedTarget, ref: string): A11yNode {
    const node = this.refs.get(this.key(target))?.get(ref); if (node === undefined) {
      throw new OmniError("stale_ref", `Ref ${ref} is not in the latest snapshot for ${this.key(target)}.`, {
        hint: "Take a fresh snapshot and use a current @eN ref."
      });
    }
    if (node.disabled === true) {
      throw new OmniError(
        "disabled",
        `Element ${ref} (${node.role}${node.name !== undefined ? ` "${node.name}"` : ""}) is disabled.`
      );
    }
    return node;
  }

  private requireRef(target: ParsedTarget, ref: string | undefined, kind: string): A11yNode {
    if (ref === undefined) {
      throw new OmniError("invalid_argument", `act "${kind}" requires --ref from the latest snapshot.`, {
        hint: "Run snapshot first and pass one of its @eN refs."
      });
    }
    return this.resolveRef(target, ref);
  }

  private center(node: A11yNode, ref: string | undefined): { x: number; y: number } {
    if (node.rect === undefined) {
      throw new OmniError("invalid_argument", `Element ${ref ?? ""} has no bounds in the latest snapshot.`);
    }
    return {
      x: Math.round(node.rect.x + node.rect.width / 2), y: Math.round(node.rect.y + node.rect.height / 2)
    };
  }

  private clickArgs(device: string, node: A11yNode, ref: string | undefined,): Record<string, unknown> { if (node.key !== undefined && /^@\S+$/.test(node.key)) return { device, ref: node.key }; return { device, ...this.center(node, ref) }; }

  async act(target: ParsedTarget, req: ActRequest): Promise<ActResult> {
    const device = this.deviceId(target);
    await this.requireAvailable();
    let tool: string;
    let args: Record<string, unknown>;
    switch (req.kind) {
      case "click":
      case "focus": {
        const node = this.requireRef(target, req.ref, req.kind);
        tool = "mobile_click_on_screen_at_coordinates";
        args = this.clickArgs(device, node, req.ref);
        break;
      }
      case "type":
      case "fill": {
                if (req.ref !== undefined) {
          const node = this.resolveRef(target, req.ref);
          await this.tool("mobile_click_on_screen_at_coordinates", this.clickArgs(device, node, req.ref));
        }
        if (req.kind === "type") {
          tool = "mobile_type_keys"; args = { device, text: req.text ?? "", submit: false };
        } else { tool = "mobile_fill_text"; args = { device, text: req.text ?? "" }; }
        break;
      }
      case "press":
      case "key": {
        const key = req.key ?? req.text;
        if (key === undefined) throw new OmniError("invalid_argument", `act "${req.kind}" requires --key.`);
        tool = "mobile_press_button"; args = { device, button: key };
        break;
      }
      case "scroll": tool = "mobile_swipe_on_screen";
      args = { device, direction: req.direction ?? "down", ...(req.amount !== undefined ? { distance: req.amount } : {}) };
        break;
      case "navigate":
      case "goto": {
        const url = req.url ?? req.text;
        if (url === undefined) throw new OmniError("invalid_argument", `act "${req.kind}" requires --url.`);
        tool = "mobile_open_url"; args = { device, url };
        break;
      }
      case "open":
        if (req.url !== undefined) {
          tool = "mobile_open_url"; args = { device, url: req.url };
        } else if (req.text !== undefined) {
          tool = "mobile_launch_app"; args = { device, packageName: req.text };
        } else throw new OmniError("invalid_argument", 'act "open" requires --url or --text (app id).');
        break;
      default:
        throw new OmniError("unsupported_capability", `Action kind "${req.kind}" is not mapped to mobile-mcp.`, {
          hint: "Use click, type, fill, press, key, scroll, navigate, goto, open or focus."
        });
    }
    const result = await this.tool(tool, args); assertNoChallengeDeep(result); return {
      kind: req.kind, sideEffectDelivered: "yes",
      message: `mobile-mcp ${tool} completed`,
      data: { upstream: "@mobilenext/mobile-mcp", tool }, ...(req.ref !== undefined ? { ref: req.ref } : {})
    };
  }

  async wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult> {
    const now = this.opts.now ?? (() => Date.now());
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    return waitForSnapshot(() => this.snapshot(target, { fullTree: true }), req, { now, sleep });
  }

  async screenshot(target: ParsedTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    const device = this.deviceId(target); const requested = req.format !== undefined ? normalizeFormat(req.format) : undefined
    // mobile_take_screenshot only accepts { device, maxSize?, scale?, clip? }; format is rejected upstream.
    const result = await this.tool("mobile_take_screenshot", { device }); assertNoChallengeDeep(result); const image = imageData(result);
    if (image === undefined) throw new OmniError("internal_error", "mobile-mcp mobile_take_screenshot returned no image data.");
    const base64 = stripDataUrl(image.data);
    const format: ScreenshotFormat =
      image.mimeType !== undefined
        ? image.mimeType.includes("jpeg") || image.mimeType.includes("jpg")
          ? "jpeg"
          : image.mimeType.includes("webp") ? "webp" : "png"
        : requested ?? "png";
    const dims = imageDimensions(base64); const data = mcpData(result); return {
      data: base64, mimeType: image.mimeType ?? mimeForFormat(format), format, width: (isRecord(data) ? num(data.width) : undefined) ?? dims.width, height: (isRecord(data) ? num(data.height) : undefined) ?? dims.height
    };
  }

  async close(): Promise<void> {
    if (this.owned !== undefined) {
      await this.owned.close(); this.owned = undefined
      this.caller = undefined
    }
  }
}

