import {
  INTERACTIVE_ROLES,
  OmniError,
  buildSnapshot,
  formatTarget,
  type A11yNode,
  type A11yRect,
  type ActRequest,
  type ActResult,
  type DriverCapabilities,
  type DriverTargetInfo,
  type IosTarget,
  type OmniDriver,
  type ParsedTarget,
  type ScreenshotRequest,
  type ScreenshotResult,
  type SnapshotBuildResult,
  type SnapshotRequestOptions,
  type WaitRequest,
  type WaitResult
} from "@omni-use/core";
import { SimctlClient, type CommandExecutor } from "./simctl.js";
import { WdaClient, parseWdaSource } from "./wda-client.js";

const REF_PATTERN = /^@?e[0-9]+$/;
const DEFAULT_WAIT_TIMEOUT_MS = 5000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_SCREEN = { x: 0, y: 0, width: 390, height: 844 };
const SWIPE_DURATION_SECONDS = 0.3;

export interface IosRefEntry {
  ref: string;
  id: string;
  x: number;
  y: number;
  rect?: A11yRect;
  disabled: boolean;
  role: string;
  name?: string;
  key?: string;
}

export interface IosDriverOptions {
  name?: string;
  wdaUrl?: string;
  wdaClient?: WdaClient;
  simctl?: SimctlClient;
  executor?: CommandExecutor;
  platform?: NodeJS.Platform;
  xcrunPath?: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  defaultTimeoutMs?: number;
  pollIntervalMs?: number;
  /** Logical screen rect used for coordinate-based scroll gestures. */
  screenRect?: A11yRect;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function asIosTarget(target: ParsedTarget, driverName: string): IosTarget {
  if (!target || target.surface !== "ios") {
    throw new OmniError("invalid_argument", `${driverName} only supports ios: targets.`, {
      hint: "Use ios:sim/<udid> or ios:device/<udid>."
    });
  }
  return target;
}

function isInteractiveNode(node: A11yNode): boolean {
  if (typeof node.interactive === "boolean") return node.interactive;
  return INTERACTIVE_ROLES.has(node.role.toLowerCase());
}

function collectInteractiveNodes(nodes: A11yNode[], out: A11yNode[] = []): A11yNode[] {
  for (const node of nodes) {
    if (isInteractiveNode(node)) out.push(node);
    if (node.children !== undefined && node.children.length > 0) collectInteractiveNodes(node.children, out);
  }
  return out;
}

function normalizeRef(rawRef: string): string {
  const trimmed = rawRef.trim();
  if (!REF_PATTERN.test(trimmed)) {
    throw new OmniError("invalid_argument", `Invalid ref "${rawRef}"`, {
      hint: "Refs come from snapshot output and look like @e1, @e2, ..."
    });
  }
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

function resolveCachedRef(cache: ReadonlyMap<string, IosRefEntry> | undefined, rawRef: string, canonical: string): IosRefEntry {
  const ref = normalizeRef(rawRef);
  if (cache === undefined || cache.size === 0) {
    throw new OmniError("stale_ref", `No snapshot has been taken for ${canonical}; cannot resolve ${ref}.`, {
      retryable: true,
      hint: "Run snapshot first and use the returned @eN refs."
    });
  }
  const entry = cache.get(ref);
  if (entry === undefined) {
    throw new OmniError("stale_ref", `Ref ${ref} is not present in the latest snapshot for ${canonical}.`, {
      retryable: true,
      hint: "Take a fresh snapshot and use its current @eN refs."
    });
  }
  return entry;
}

function parsePngDimensionsFromBase64(base64: string): { width: number; height: number } {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(base64, "base64");
  } catch {
    return { width: 0, height: 0 };
  }
  if (bytes.length < 24) return { width: 0, height: 0 };
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[i] !== signature[i]) return { width: 0, height: 0 };
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length < 24) return { width: 0, height: 0 };
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[i] !== signature[i]) return { width: 0, height: 0 };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
}

/**
 * `OmniDriver` for iOS Simulators (`xcrun simctl`) and physical devices via a
 * pluggable WebDriverAgent HTTP endpoint. simctl `open`/`screenshot` work
 * without WDA; accessibility snapshots, waits and touch actions require WDA.
 */
export class IosDriver implements OmniDriver {
  readonly surface = "ios" as const;
  readonly name: string;

  private readonly simctl: SimctlClient;
  private readonly wda: WdaClient;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly defaultTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly configuredScreenRect: A11yRect;
  private readonly refCaches = new Map<string, Map<string, IosRefEntry>>();
  private readonly screenRects = new Map<string, A11yRect>();

  constructor(options: IosDriverOptions = {}) {
    this.name = options.name ?? "ios-simctl+wda";
    this.simctl = options.simctl ?? new SimctlClient({
      executor: options.executor,
      platform: options.platform,
      xcrunPath: options.xcrunPath
    });
    this.wda = options.wdaClient ?? new WdaClient({
      baseUrl: options.wdaUrl,
      fetch: options.fetch
    });
    this.now = options.now ?? (() => Date.now());
    this.sleepFn = options.sleep ?? defaultSleep;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.configuredScreenRect = options.screenRect ?? { ...DEFAULT_SCREEN };
  }

  private async requireWda(): Promise<void> {
    if (!(await this.wda.isReachable())) throw this.wda.unreachableError();
  }

  async capabilities(): Promise<DriverCapabilities> {
    let simctlReady = false;
    if (this.simctl.isSupported()) {
      try {
        await this.simctl.listDevices({ bootedOnly: true });
        simctlReady = true;
      } catch {
        simctlReady = false;
      }
    }
    const wdaReachable = await this.wda.isReachable();
    const actions: string[] = [];
    if (wdaReachable) {
      actions.push("click", "type", "fill", "press", "key", "scroll", "swipe", "focus");
    }
    if (simctlReady) actions.push("open", "navigate", "goto");
    let notes: string;
    if (wdaReachable && simctlReady) {
      notes = "WebDriverAgent is reachable and simctl is available for simulator open/screenshot.";
    } else if (wdaReachable) {
      notes = "WebDriverAgent is reachable; simctl is unavailable on this host (open/screenshot use WDA).";
    } else if (simctlReady) {
      notes = "simctl is available (open/screenshot work without WDA); start WebDriverAgent for accessibility snapshot, wait and touch actions.";
    } else {
      notes = "Neither simctl (macOS) nor WebDriverAgent is available. Start WDA at the configured wdaUrl or run on macOS with Xcode.";
    }
    return {
      snapshot: wdaReachable,
      act: wdaReachable || simctlReady,
      wait: wdaReachable,
      screenshot: simctlReady || wdaReachable,
      targets: simctlReady,
      actions,
      permissions: { simctl: simctlReady, wda: wdaReachable },
      notes
    };
  }

  async targets(): Promise<DriverTargetInfo[]> {
    if (!this.simctl.isSupported()) {
      throw new OmniError("unsupported_capability", "iOS target discovery via simctl requires macOS with Xcode.", {
        hint: "Run on macOS with Xcode installed, or connect to a known target directly via ios:sim/<udid> / ios:device/<udid>."
      });
    }
    const devices = await this.simctl.listDevices({ bootedOnly: true });
    return devices.map((device) => {
      const meta: Record<string, unknown> = { kind: "sim", state: device.state };
      if (device.runtime !== undefined) meta.runtime = device.runtime;
      if (device.deviceTypeIdentifier !== undefined) meta.deviceTypeIdentifier = device.deviceTypeIdentifier;
      return {
        target: `ios:sim/${device.udid}`,
        surface: "ios" as const,
        title: device.name,
        active: device.state.toLowerCase() === "booted",
        meta
      };
    });
  }

  private rememberSnapshot(canonical: string, result: SnapshotBuildResult, nodes: A11yNode[]): void {
    const interactiveNodes = collectInteractiveNodes(nodes);
    const cache = new Map<string, IosRefEntry>();
    let index = 0;
    for (const node of interactiveNodes) {
      index += 1;
      const ref = `@e${index}`;
      if (result.refs[ref] === undefined) continue;
      const entry = result.state.entries.find((item) => item.ref === ref);
      const center = node.rect !== undefined
        ? { x: node.rect.x + node.rect.width / 2, y: node.rect.y + node.rect.height / 2 }
        : { x: 0, y: 0 };
      cache.set(ref, {
        ref,
        id: entry?.id ?? ref,
        x: center.x,
        y: center.y,
        rect: node.rect !== undefined ? { ...node.rect } : undefined,
        disabled: node.disabled === true,
        role: node.role,
        name: node.name,
        key: node.key
      });
    }
    this.refCaches.set(canonical, cache);

    const rootWithRect = nodes.find((node) => node.rect !== undefined && (node.role === "application" || node.role === "window"))
      ?? nodes.find((node) => node.rect !== undefined);
    this.screenRects.set(canonical, rootWithRect?.rect !== undefined
      ? { ...rootWithRect.rect }
      : { ...this.configuredScreenRect });
  }

  async snapshot(target: ParsedTarget, opts: SnapshotRequestOptions = {}): Promise<SnapshotBuildResult> {
    const iosTarget = asIosTarget(target, this.name);
    const payload = await this.wda.source();
    const nodes = parseWdaSource(payload);
    const { fullTree: _fullTree, ...snapshotOptions } = opts;
    const result = buildSnapshot(nodes, snapshotOptions);
    this.rememberSnapshot(formatTarget(iosTarget), result, nodes);
    return result;
  }

  private resolveRef(target: IosTarget, rawRef: string): IosRefEntry {
    const canonical = formatTarget(target);
    const entry = resolveCachedRef(this.refCaches.get(canonical), rawRef, canonical);
    if (entry.disabled) {
      throw new OmniError(
        "disabled",
        `Element ${entry.ref} (${entry.role} ${JSON.stringify(entry.name ?? entry.key ?? entry.ref)}) is disabled.`,
        {
          sideEffectDelivered: "no",
          hint: "Wait for the element to become enabled (wait --enabled @eN) or satisfy its prerequisite first."
        }
      );
    }
    return entry;
  }

  private async tapEntry(entry: IosRefEntry, sideEffect: "no" | "maybe" = "no"): Promise<void> {
    try {
      await this.wda.tap(entry.x, entry.y);
    } catch (error) {
      if (error instanceof OmniError && error.code === "internal_error" && sideEffect === "maybe") {
        throw new OmniError(error.code, error.message, {
          sideEffectDelivered: "maybe",
          hint: error.hint
        });
      }
      throw error;
    }
  }

  private screenRectFor(target: IosTarget): A11yRect {
    const canonical = formatTarget(target);
    return this.screenRects.get(canonical) ?? this.configuredScreenRect;
  }

  async act(target: ParsedTarget, req: ActRequest): Promise<ActResult> {
    const iosTarget = asIosTarget(target, this.name);
    if (!req || typeof req.kind !== "string" || req.kind.trim() === "") {
      throw new OmniError("invalid_argument", 'act requires a non-empty "kind"', {
        hint: "Supported kinds: click, type, fill, press, key, scroll, swipe, navigate, goto, open, focus"
      });
    }
    const kind = req.kind.trim();

    switch (kind) {
      case "open":
      case "navigate":
      case "goto": {
        if (req.url === undefined || typeof req.url !== "string" || req.url.trim() === "") {
          throw new OmniError("invalid_argument", `"${kind}" requires a non-empty "url"`, {
            hint: "Example: act ios:sim/<udid> open --url https://example.com"
          });
        }
        const url = req.url.trim();
        if (iosTarget.kind === "sim" && this.simctl.isSupported()) {
          await this.simctl.openurl(iosTarget.udid, url);
          return {
            kind,
            sideEffectDelivered: "yes",
            message: `Opened ${url} on simulator ${iosTarget.udid}.`,
            data: { url, mode: "simctl-openurl" }
          };
        }
        throw new OmniError("unsupported_capability", `"${kind}" via simctl requires an iOS Simulator target on macOS.`, {
          sideEffectDelivered: "no",
          hint: "Use ios:sim/<udid> on macOS with Xcode, or start WebDriverAgent for accessibility/touch actions on this device."
        });
      }
      case "click": {
        if (req.ref === undefined || req.ref.trim() === "") {
          throw new OmniError("invalid_argument", 'click requires "ref" (e.g. @e1 from snapshot)', {
            hint: "Run snapshot, then pass the [ref=@eN] of the target element."
          });
        }
        await this.requireWda();
        const entry = this.resolveRef(iosTarget, req.ref);
        await this.tapEntry(entry, "no");
        return {
          kind,
          ref: entry.ref,
          sideEffectDelivered: "yes",
          message: `Tapped ${entry.ref} (${entry.role} ${JSON.stringify(entry.name ?? entry.key ?? entry.ref)}) at (${Math.round(entry.x)}, ${Math.round(entry.y)}).`
        };
      }
      case "type":
      case "fill": {
        if (typeof req.text !== "string" || req.text.length === 0) {
          throw new OmniError("invalid_argument", `"${kind}" requires a non-empty "text"`, {
            hint: `Example: act ios:sim/<udid> ${kind} --text "hello"`
          });
        }
        await this.requireWda();
        let ref: string | undefined;
        if (req.ref !== undefined && req.ref.trim() !== "") {
          const entry = this.resolveRef(iosTarget, req.ref);
          ref = entry.ref;
          await this.tapEntry(entry, "no");
        }
        try {
          await this.wda.typeText(req.text);
        } catch (error) {
          if (error instanceof OmniError && error.code === "internal_error" && ref !== undefined) {
            throw new OmniError(error.code, error.message, { sideEffectDelivered: "maybe", hint: error.hint });
          }
          throw error;
        }
        const result: ActResult = {
          kind,
          sideEffectDelivered: "yes",
          message: ref !== undefined
            ? `Focused ${ref} and typed ${req.text.length} character(s).`
            : `Typed ${req.text.length} character(s) into the focused field.`
        };
        if (ref !== undefined) result.ref = ref;
        return result;
      }
      case "press":
      case "key": {
        const key = req.key;
        if (typeof key !== "string" || key.trim() === "") {
          throw new OmniError("invalid_argument", `"${kind}" requires a non-empty "key"`, {
            hint: "Examples: Home, Enter, VolumeUp, VolumeDown."
          });
        }
        await this.requireWda();
        const normalized = key.trim().toLowerCase().replace(/^keycode_/, "").replace(/[\s_-]+/g, "");
        if (normalized === "home" || normalized === "homescreen") {
          await this.wda.pressHome();
          return { kind, sideEffectDelivered: "yes", message: "Pressed Home.", data: { key: key.trim(), action: "homescreen" } };
        }
        if (normalized === "enter" || normalized === "return") {
          await this.wda.typeText("\n");
          return { kind, sideEffectDelivered: "yes", message: "Pressed Enter.", data: { key: key.trim(), action: "return" } };
        }
        if (normalized === "volumeup") {
          await this.wda.pressButton("volumeUp");
          return { kind, sideEffectDelivered: "yes", message: "Pressed VolumeUp.", data: { key: key.trim(), action: "volumeUp" } };
        }
        if (normalized === "volumedown") {
          await this.wda.pressButton("volumeDown");
          return { kind, sideEffectDelivered: "yes", message: "Pressed VolumeDown.", data: { key: key.trim(), action: "volumeDown" } };
        }
        throw new OmniError("unsupported_capability", `Key "${key.trim()}" is not supported by the iOS WDA driver.`, {
          sideEffectDelivered: "no",
          hint: "Use a supported key: Home, Enter, VolumeUp, or VolumeDown."
        });
      }
      case "scroll":
      case "swipe": {
        const direction = req.direction ?? "down";
        if (direction !== "up" && direction !== "down" && direction !== "left" && direction !== "right") {
          throw new OmniError("invalid_argument", `Invalid scroll direction "${String(direction)}"`, {
            hint: "Use one of: up, down, left, right"
          });
        }
        const amount = req.amount ?? 300;
        if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
          throw new OmniError("invalid_argument", `Scroll amount must be a positive number, got ${String(amount)}`);
        }
        await this.requireWda();
        const screen = this.screenRectFor(iosTarget);
        const cx = screen.x + screen.width / 2;
        const cy = screen.y + screen.height / 2;
        const horizontal = direction === "left" || direction === "right";
        const maxDistance = (horizontal ? screen.width : screen.height) * 0.8;
        const distance = Math.min(amount, maxDistance);
        const half = distance / 2;
        let fromX: number;
        let fromY: number;
        let toX: number;
        let toY: number;
        if (direction === "down") {
          fromX = cx;
          fromY = cy + half;
          toX = cx;
          toY = cy - half;
        } else if (direction === "up") {
          fromX = cx;
          fromY = cy - half;
          toX = cx;
          toY = cy + half;
        } else if (direction === "left") {
          fromX = cx + half;
          fromY = cy;
          toX = cx - half;
          toY = cy;
        } else {
          fromX = cx - half;
          fromY = cy;
          toX = cx + half;
          toY = cy;
        }
        const clampX = (value: number): number => Math.max(screen.x, Math.min(screen.x + screen.width, value));
        const clampY = (value: number): number => Math.max(screen.y, Math.min(screen.y + screen.height, value));
        const gesture = {
          fromX: Math.round(clampX(fromX)),
          fromY: Math.round(clampY(fromY)),
          toX: Math.round(clampX(toX)),
          toY: Math.round(clampY(toY)),
          duration: SWIPE_DURATION_SECONDS
        };
        await this.wda.swipe(gesture);
        return {
          kind,
          sideEffectDelivered: "yes",
          message: `Swiped ${direction} by ${distance}pt.`,
          data: { direction, amount: distance, ...gesture }
        };
      }
      case "focus": {
        if (req.ref === undefined || req.ref.trim() === "") {
          throw new OmniError("invalid_argument", 'focus requires "ref" (e.g. @e1 from snapshot)', {
            hint: "Run snapshot, then pass the [ref=@eN] of the element to focus."
          });
        }
        await this.requireWda();
        const entry = this.resolveRef(iosTarget, req.ref);
        await this.tapEntry(entry, "no");
        return {
          kind,
          ref: entry.ref,
          sideEffectDelivered: "yes",
          message: `Focused ${entry.ref} (${entry.role} ${JSON.stringify(entry.name ?? entry.key ?? entry.ref)}).`
        };
      }
      case "hover":
        throw new OmniError("unsupported_capability", "hover is not supported on iOS touch surfaces.", {
          sideEffectDelivered: "no",
          hint: "Use click or scroll instead."
        });
      default:
        throw new OmniError("invalid_argument", `Unsupported action kind "${kind}"`, {
          hint: "Supported kinds: click, type, fill, press, key, scroll, swipe, navigate, goto, open, focus"
        });
    }
  }

  async wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult> {
    const iosTarget = asIosTarget(target, this.name);
    const hasText = req?.text !== undefined;
    const hasGone = req?.gone !== undefined;
    const hasEnabled = req?.enabled !== undefined;
    if (!hasText && !hasGone && !hasEnabled) {
      throw new OmniError("invalid_argument", "wait requires at least one of: text, gone, enabled", {
        hint: 'Example: wait ios:sim/<udid> --text "Settings" --timeout 3000'
      });
    }
    if (hasText && typeof req.text !== "string") throw new OmniError("invalid_argument", 'wait "text" must be a string');
    if (hasGone && typeof req.gone !== "string") throw new OmniError("invalid_argument", 'wait "gone" must be a string');
    if (hasEnabled && typeof req.enabled !== "string") throw new OmniError("invalid_argument", 'wait "enabled" must be a string');
    if (hasText && req.text === "") throw new OmniError("invalid_argument", 'wait "text" must be non-empty');
    if (hasGone && req.gone === "") throw new OmniError("invalid_argument", 'wait "gone" must be non-empty');
    if (hasEnabled && req.enabled === "") throw new OmniError("invalid_argument", 'wait "enabled" must be non-empty');
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new OmniError("invalid_argument", `timeoutMs must be a number >= 0, got ${String(timeoutMs)}`);
    }
    const pollIntervalMs = req.pollIntervalMs ?? this.pollIntervalMs;
    if (typeof pollIntervalMs !== "number" || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new OmniError("invalid_argument", `pollIntervalMs must be a number > 0, got ${String(pollIntervalMs)}`);
    }

    const canonical = formatTarget(iosTarget);
    await this.requireWda();

    let enabledRefEntry: IosRefEntry | undefined;
    let enabledRef = "";
    const enabledValue = req.enabled;
    if (hasEnabled && enabledValue !== undefined && REF_PATTERN.test(enabledValue.trim())) {
      enabledRef = normalizeRef(enabledValue);
      const cache = this.refCaches.get(canonical);
      if (cache === undefined || cache.size === 0) {
        throw new OmniError("stale_ref", `No snapshot has been taken for ${canonical}; cannot resolve ${enabledRef}.`, {
          retryable: true,
          hint: "Run snapshot first."
        });
      }
      const entry = cache.get(enabledRef);
      if (entry === undefined) {
        throw new OmniError("stale_ref", `Ref ${enabledRef} is not present in the latest snapshot for ${canonical}.`, {
          retryable: true,
          hint: "Take a fresh snapshot and retry."
        });
      }
      enabledRefEntry = entry;
    }

    const conditions: string[] = [];
    if (hasText) conditions.push(`text=${JSON.stringify(req.text)}`);
    if (hasGone) conditions.push(`gone=${JSON.stringify(req.gone)}`);
    if (hasEnabled) conditions.push(`enabled=${JSON.stringify(req.enabled)}`);

    const started = this.now();
    const deadline = started + timeoutMs;
    for (;;) {
      const payload = await this.wda.source();
      const nodes = parseWdaSource(payload);
      const built = buildSnapshot(nodes, {});
      const treeText = built.text.toLowerCase();
      let ok = true;
      const matched: NonNullable<WaitResult["matched"]> = {};

      if (hasText) {
        if (treeText.includes((req.text as string).toLowerCase())) matched.text = req.text;
        else ok = false;
      }
      if (hasGone) {
        if (!treeText.includes((req.gone as string).toLowerCase())) matched.gone = req.gone;
        else ok = false;
      }
      if (hasEnabled) {
        const interactiveNodes = collectInteractiveNodes(nodes);
        if (enabledRefEntry !== undefined) {
          const entry = built.state.entries.find(
            (item) => item.ref !== undefined && (item.id === enabledRefEntry.id || (enabledRefEntry.key !== undefined && item.key === enabledRefEntry.key))
          );
          const node = entry?.ref !== undefined ? interactiveNodes[Number.parseInt(entry.ref.slice(2), 10) - 1] : undefined;
          const enabled = entry !== undefined && entry.disabled !== true && node !== undefined && node.disabled !== true;
          if (enabled) {
            matched.enabledRef = enabledRef;
            if (entry.key !== undefined) matched.enabledKey = entry.key;
          } else {
            ok = false;
          }
        } else {
          const lowered = (enabledValue as string).toLowerCase();
          let matchedEntry: (typeof built.state.entries)[number] | undefined;
          for (const entry of built.state.entries) {
            if (entry.ref === undefined || entry.disabled === true) continue;
            const node = interactiveNodes[Number.parseInt(entry.ref.slice(2), 10) - 1];
            if (node === undefined || node.disabled === true) continue;
            const haystack = `${node.role} ${node.name ?? ""} ${node.value !== undefined ? String(node.value) : ""}`.toLowerCase();
            if (haystack.includes(lowered)) {
              matchedEntry = entry;
              break;
            }
          }
          if (matchedEntry !== undefined) {
            matched.enabledRef = matchedEntry.ref;
            if (matchedEntry.key !== undefined) matched.enabledKey = matchedEntry.key;
          } else {
            ok = false;
          }
        }
      }

      const current = this.now();
      if (ok) {
        return {
          satisfied: true,
          elapsedMs: Math.max(0, current - started),
          conditions,
          matched
        };
      }
      if (current >= deadline) {
        throw new OmniError("wait_timeout", `Timed out after ${timeoutMs}ms waiting for ${conditions.join(" and ")}.`, {
          retryable: true,
          sideEffectDelivered: "no",
          hint: "Take a fresh snapshot to inspect the current state, or increase timeoutMs."
        });
      }
      const remaining = deadline - current;
      await this.sleepFn(Math.max(1, Math.min(pollIntervalMs, remaining)));
    }
  }

  async screenshot(target: ParsedTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    const iosTarget = asIosTarget(target, this.name);
    const format = req.format ?? "png";
    if (format !== "png" && format !== "jpeg" && format !== "webp") {
      throw new OmniError("invalid_argument", `Unsupported screenshot format "${String(format)}"`, {
        hint: "Use one of: png, jpeg, webp"
      });
    }
    if (format !== "png") {
      throw new OmniError("unsupported_capability", `iOS screenshots are returned as PNG; requested "${format}".`, {
        sideEffectDelivered: "no",
        hint: "Omit format or request png."
      });
    }

    if (iosTarget.kind === "sim" && this.simctl.isSupported()) {
      try {
        const bytes = await this.simctl.screenshot(iosTarget.udid, "png");
        const { width, height } = parsePngDimensions(bytes);
        return {
          data: Buffer.from(bytes).toString("base64"),
          mimeType: "image/png",
          format: "png",
          width,
          height
        };
      } catch (error) {
        if (!(error instanceof OmniError) || error.code !== "unsupported_capability" || !(await this.wda.isReachable())) {
          throw error;
        }
      }
    }

    const shot = await this.wda.screenshot();
    const { width, height } = parsePngDimensionsFromBase64(shot.data);
    return {
      data: shot.data,
      mimeType: "image/png",
      format: "png",
      width,
      height
    };
  }

  async close(): Promise<void> {
    await this.wda.closeSession();
  }
}

/** Factory returning a router-ready iOS driver. */
export function createIosDriver(options: IosDriverOptions = {}): IosDriver {
  return new IosDriver(options);
}
