import { spawn } from "node:child_process";
import {
  INTERACTIVE_ROLES,
  OmniError,
  buildSnapshot,
  formatTarget,
  type A11yNode,
  type A11yRect,
  type ActRequest,
  type ActResult,
  type AndroidTarget,
  type DriverCapabilities,
  type DriverTargetInfo,
  type OmniDriver,
  type ParsedTarget,
  type ScreenshotRequest,
  type ScreenshotResult,
  type SnapshotBuildResult,
  type SnapshotRequestOptions,
  type WaitRequest,
  type WaitResult
} from "@omni-use/core";
import { boundsCenter, parseUiAutomatorXml, type UiBoundsWithCenter } from "./uiautomator-xml.js";

export interface CommandResult {
  stdout: string;
  stderr?: string;
  code?: number;
  /** Raw stdout bytes when `binary: true` was requested. */
  stdoutBytes?: Uint8Array;
}

export interface CommandOptions {
  binary?: boolean;
  timeoutMs?: number;
}

/** Injectable command runner so tests never need a real adb/device. */
export interface CommandExecutor {
  run(command: string, args: string[], options?: CommandOptions): Promise<CommandResult>;
}

/** Default executor backed by `node:child_process` without a host shell. */
export class NodeCommandExecutor implements CommandExecutor {
  run(command: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: CommandResult): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve(result);
      };

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        resolve({ stdout: "", stderr: `spawn ${command} failed: ${message}`, code: 127 });
        return;
      }

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      const timer = options.timeoutMs !== undefined && options.timeoutMs > 0
        ? setTimeout(() => {
            child.kill("SIGKILL");
            finish({ stdout: "", stderr: `Command "${command}" timed out after ${options.timeoutMs}ms`, code: 124 });
          }, options.timeoutMs)
        : undefined;

      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdoutChunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderrChunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        finish({
          stdout: "",
          stderr: `spawn ${command} failed: ${error.code ?? ""} ${error.message}`.trim(),
          code: error.code === "ENOENT" ? 127 : 1
        });
      });
      child.on("close", (code) => {
        const out = Buffer.concat(stdoutChunks);
        const result: CommandResult = {
          stdout: out.toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          code: code ?? 1
        };
        if (options.binary) result.stdoutBytes = new Uint8Array(out);
        finish(result);
      });
    });
  }
}

export interface AdbDevice {
  serial: string;
  state: string;
  model?: string;
  product?: string;
  device?: string;
  transportId?: string;
}

const DEVICE_STATES = new Set([
  "device",
  "offline",
  "unauthorized",
  "authorizing",
  "recovery",
  "sideload",
  "bootloader",
  "host",
  "connecting"
]);

/**
 * Parse the output of `adb devices -l`, including `unauthorized`/`offline`
 * entries and `product:` / `model:` / `device:` / `transport_id:` metadata.
 */
export function parseAdbDevices(output: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  if (typeof output !== "string") return devices;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (/^List of devices attached/i.test(line)) continue;
    if (line.startsWith("*")) continue;
    if (/^adb server/i.test(line) || /^daemon /i.test(line)) continue;

    const tokens = line.split(/\s+/).filter((token) => token.length > 0);
    if (tokens.length < 2) continue;
    const serial = tokens[0] as string;

    let state: string | undefined;
    let nextIndex = 2;
    if (tokens[1] === "no" && tokens[2] === "permissions") {
      state = "no permissions";
      nextIndex = 3;
    } else if (tokens[1] === "device" || DEVICE_STATES.has(tokens[1] as string)) {
      state = tokens[1] as string;
    } else if (tokens[1] === "product:" || tokens[1]?.includes(":")) {
      // Header-less weird line: treat missing state as offline.
      state = "offline";
      nextIndex = 1;
    }
    if (state === undefined) continue;

    const device: AdbDevice = { serial, state };
    for (let i = nextIndex; i < tokens.length; i += 1) {
      const token = tokens[i] as string;
      const colon = token.indexOf(":");
      if (colon <= 0) continue;
      const key = token.slice(0, colon);
      const value = token.slice(colon + 1);
      if (value.length === 0) continue;
      if (key === "model") device.model = value;
      else if (key === "product") device.product = value;
      else if (key === "device") device.device = value;
      else if (key === "transport_id") device.transportId = value;
    }
    devices.push(device);
  }
  return devices;
}

const REF_PATTERN = /^@?e[0-9]+$/;

const KEYCODES: Record<string, number> = {
  ENTER: 66,
  RETURN: 66,
  BACK: 4,
  HOME: 3,
  TAB: 61,
  BACKSPACE: 67,
  DEL: 67,
  DELETE: 67,
  FORWARD_DEL: 112,
  ESCAPE: 111,
  ESC: 111,
  SPACE: 62,
  MENU: 82,
  SEARCH: 84,
  POWER: 26,
  APP_SWITCH: 187,
  RECENTS: 187,
  VOLUME_UP: 24,
  VOLUME_DOWN: 25,
  VOLUME_MUTE: 164,
  ARROW_UP: 19,
  DPAD_UP: 19,
  UP: 19,
  ARROW_DOWN: 20,
  DPAD_DOWN: 20,
  DOWN: 20,
  ARROW_LEFT: 21,
  DPAD_LEFT: 21,
  LEFT: 21,
  ARROW_RIGHT: 22,
  DPAD_RIGHT: 22,
  RIGHT: 22,
  PAGE_UP: 92,
  PAGE_DOWN: 93,
  MOVE_HOME: 122,
  MOVE_END: 123,
  CAMERA: 27,
  CALL: 5,
  ENDCALL: 6
};

/** Resolve a key name (e.g. `Enter`, `Back`, `KEYCODE_HOME`) to an Android keycode. */
export function resolveKeycode(key: string): number | undefined {
  const trimmed = key.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : undefined;
  }
  let normalized = trimmed.toUpperCase().replace(/^KEYCODE_/, "").replace(/[\s-]+/g, "_");
  const direct = KEYCODES[normalized];
  if (direct !== undefined) return direct;
  normalized = normalized.replace(/_/g, "");
  for (const [name, code] of Object.entries(KEYCODES)) {
    if (name.replace(/_/g, "") === normalized) return code;
  }
  if (/^[A-Z0-9]$/.test(normalized)) {
    const ch = normalized.charCodeAt(0);
    if (ch >= 65 && ch <= 90) return 29 + (ch - 65);
    if (ch >= 48 && ch <= 57) return 7 + (ch - 48);
  }
  return undefined;
}

/**
 * Escape text for `adb shell input text`: spaces become `%s` and remote shell
 * metacharacters are backslash-escaped.
 */
export function escapeAdbInputText(text: string): string {
  const pieces: string[] = [];
  for (const ch of text) {
    if (ch === " ") {
      pieces.push("%s");
    } else if (ch === "\n" || ch === "\r") {
      pieces.push("%s");
    } else if (/[\\'"$`&|;<>()*?{}[\]!#~^]/.test(ch)) {
      pieces.push(`\\${ch}`);
    } else {
      pieces.push(ch);
    }
  }
  return pieces.join("");
}

export interface CenterPoint {
  x: number;
  y: number;
}

export interface RefEntry {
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

/** Locate an element's center from a ref cached by the last snapshot. */
export function resolveRefCenter(
  cache: ReadonlyMap<string, RefEntry> | undefined,
  rawRef: string,
  canonicalTarget: string
): RefEntry {
  const trimmed = rawRef.trim();
  if (!REF_PATTERN.test(trimmed)) {
    throw new OmniError("invalid_argument", `Invalid ref "${rawRef}"`, {
      hint: "Refs come from snapshot output and look like @e1, @e2, ..."
    });
  }
  const ref = trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
  if (cache === undefined || cache.size === 0) {
    throw new OmniError("stale_ref", `No snapshot has been taken for ${canonicalTarget}; cannot resolve ${ref}.`, {
      retryable: true,
      hint: "Run snapshot first and use the returned @eN refs."
    });
  }
  const entry = cache.get(ref);
  if (entry === undefined) {
    throw new OmniError("stale_ref", `Ref ${ref} is not present in the latest snapshot for ${canonicalTarget}.`, {
      retryable: true,
      hint: "Take a fresh snapshot and use its current @eN refs."
    });
  }
  return entry;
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

function extractHierarchyXml(output: string | undefined): string | null {
  if (typeof output !== "string") return null;
  const text = output.trim();
  if (text.length === 0) return null;
  const hierarchyStart = text.search(/<hierarchy[\s>]/);
  if (hierarchyStart >= 0) {
    const hierarchyEnd = text.lastIndexOf("</hierarchy>");
    if (hierarchyEnd > hierarchyStart) {
      return text.slice(hierarchyStart, hierarchyEnd + "</hierarchy>".length);
    }
    return text.slice(hierarchyStart);
  }
  const nodeStart = text.search(/<node[\s>/]/);
  if (nodeStart >= 0) return text.slice(nodeStart);
  return null;
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24) return { width: 0, height: 0 };
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[i] !== signature[i]) return { width: 0, height: 0 };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return { width, height };
}

export interface AndroidAdbDriverOptions {
  adbPath?: string;
  executor?: CommandExecutor;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  defaultTimeoutMs?: number;
  pollIntervalMs?: number;
  /** Logical screen size used for coordinate-based scroll swipes. */
  screenSize?: { width: number; height: number };
}

const DEFAULT_SCREEN_SIZE = { width: 1080, height: 1920 };
const DEFAULT_WAIT_TIMEOUT_MS = 5000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const SWIPE_DURATION_MS = 300;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function asAndroidTarget(target: ParsedTarget, driverName: string): AndroidTarget {
  if (!target || target.surface !== "android") {
    throw new OmniError("invalid_argument", `${driverName} only supports android: targets.`, {
      hint: "Use a target like android:<serial>."
    });
  }
  return target;
}

/** `OmniDriver` for Android devices/emulators driven through standard adb + uiautomator. */
export class AndroidAdbDriver implements OmniDriver {
  readonly surface = "android" as const;
  readonly name = "android-adb";

  private readonly adbPath: string;
  private readonly executor: CommandExecutor;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly defaultTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly screenSize: { width: number; height: number };
  private readonly refCaches = new Map<string, Map<string, RefEntry>>();

  constructor(options: AndroidAdbDriverOptions = {}) {
    this.adbPath = options.adbPath ?? "adb";
    this.executor = options.executor ?? new NodeCommandExecutor();
    this.now = options.now ?? (() => Date.now());
    this.sleepFn = options.sleep ?? defaultSleep;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.screenSize = options.screenSize ?? DEFAULT_SCREEN_SIZE;
  }

  private async adb(args: string[], options: CommandOptions = {}): Promise<CommandResult> {
    try {
      const result = await this.executor.run(this.adbPath, args, options);
      return {
        stdout: typeof result?.stdout === "string" ? result.stdout : "",
        stderr: result?.stderr,
        code: result?.code ?? 0,
        stdoutBytes: result?.stdoutBytes
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const enoent = /ENOENT|not found|No such file/i.test(message);
      return { stdout: "", stderr: message, code: enoent ? 127 : 1 };
    }
  }

  private adbMissing(result: CommandResult): boolean {
    const combined = `${result.stderr ?? ""}\n${result.stdout ?? ""}`;
    return (
      result.code === 127 &&
      (/ENOENT/i.test(combined) || /not found/i.test(combined) || /NO such file/i.test(combined) || combined.trim().length === 0)
    ) || /adb.*(command not found|not found)/i.test(combined) || /spawn\s+\S*adb\S*\s+ENOENT/i.test(combined);
  }

  private adbUnavailableError(): OmniError {
    return new OmniError("unsupported_capability", "adb is not available on this host.", {
      hint: "Install Android platform-tools and make sure `adb` is on PATH (or pass adbPath)."
    });
  }

  private deviceUnauthorizedError(serial: string): OmniError {
    return new OmniError(
      "permission_denied",
      `Android device "${serial}" is unauthorized for adb.`,
      {
        sideEffectDelivered: "no",
        hint: "Unlock the device and tap Allow on the USB debugging prompt (allow USB debugging), then retry."
      }
    );
  }

  private deviceOfflineError(serial: string): OmniError {
    return new OmniError("target_offline", `Android device "${serial}" is offline or not connected.`, {
      retryable: true,
      sideEffectDelivered: "no",
      hint: "Reconnect the device/emulator, confirm it shows as `device` in `adb devices -l`, then retry."
    });
  }

  private throwForFailure(result: CommandResult, serial: string, context: string, sideEffect: "no" | "maybe" = "no"): never {
    const combined = `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim();
    if (/unauthorized|allow USB debugging/i.test(combined)) throw this.deviceUnauthorizedError(serial);
    if (this.adbMissing(result)) throw this.adbUnavailableError();
    if (/device offline|device '.*' not found|no devices\/emulators found|device not found|error: closed/i.test(combined)) {
      const error = this.deviceOfflineError(serial);
      throw new OmniError("target_offline", error.message, {
        retryable: true,
        sideEffectDelivered: sideEffect,
        hint: error.hint
      });
    }
    throw new OmniError("internal_error", `${context} failed (exit ${String(result.code ?? 1)}): ${combined || "adb returned no output"}`, {
      sideEffectDelivered: sideEffect,
      hint: "Retry; if it persists, check `adb devices -l` and the device state."
    });
  }

  private async ensureDeviceReady(serial: string): Promise<void> {
    const result = await this.adb(["devices", "-l"]);
    if ((result.code ?? 0) !== 0) {
      if (this.adbMissing(result)) throw this.adbUnavailableError();
      return;
    }
    const device = parseAdbDevices(result.stdout).find((item) => item.serial === serial);
    if (device === undefined) return; // Let the real adb command surface a precise failure.
    if (device.state === "unauthorized" || device.state === "authorizing" || device.state === "no permissions") {
      throw this.deviceUnauthorizedError(serial);
    }
    if (device.state === "offline") throw this.deviceOfflineError(serial);
  }

  async capabilities(): Promise<DriverCapabilities> {
    const version = await this.adb(["version"]);
    const adbAvailable = (version.code ?? 1) === 0 && !this.adbMissing(version);
    let authorized = false;
    let hasUnauthorized = false;
    let deviceCount = 0;
    if (adbAvailable) {
      const devicesResult = await this.adb(["devices", "-l"]);
      if ((devicesResult.code ?? 1) === 0) {
        const devices = parseAdbDevices(devicesResult.stdout);
        deviceCount = devices.length;
        authorized = devices.some((device) => device.state === "device");
        hasUnauthorized = devices.some((device) => device.state === "unauthorized" || device.state === "no permissions");
      }
    }
    let notes: string;
    if (!adbAvailable) {
      notes = "adb is not available; install Android platform-tools and put adb on PATH.";
    } else if (hasUnauthorized && !authorized) {
      notes = "A connected Android device is unauthorized; unlock it and allow USB debugging.";
    } else if (deviceCount === 0) {
      notes = "adb is available but no Android devices/emulators are connected.";
    } else if (authorized) {
      notes = `adb is available with ${deviceCount} connected device(s).`;
    } else {
      notes = "adb is available but no connected device is ready (authorized).";
    }
    return {
      snapshot: adbAvailable,
      act: adbAvailable,
      wait: adbAvailable,
      screenshot: adbAvailable,
      targets: adbAvailable,
      actions: ["click", "type", "fill", "press", "key", "scroll", "navigate", "goto", "open", "focus"],
      permissions: { adbAvailable, deviceAuthorized: authorized },
      notes
    };
  }

  async targets(): Promise<DriverTargetInfo[]> {
    const result = await this.adb(["devices", "-l"]);
    if ((result.code ?? 0) !== 0) this.throwForFailure(result, "*", "adb devices -l");
    return parseAdbDevices(result.stdout).map((device) => {
      const meta: Record<string, unknown> = { state: device.state };
      if (device.model !== undefined) meta.model = device.model;
      if (device.product !== undefined) meta.product = device.product;
      if (device.device !== undefined) meta.device = device.device;
      if (device.transportId !== undefined) meta.transportId = device.transportId;
      return {
        target: `android:${device.serial}`,
        surface: "android" as const,
        title: device.model ?? device.serial,
        active: device.state === "device",
        meta
      };
    });
  }

  private async dumpHierarchy(serial: string): Promise<A11yNode[]> {
    const primary = await this.adb(["-s", serial, "exec-out", "uiautomator", "dump", "/dev/tty"]);
    const primaryCombined = `${primary.stderr ?? ""}\n${primary.stdout ?? ""}`;
    if (/unauthorized|allow USB debugging/i.test(primaryCombined)) throw this.deviceUnauthorizedError(serial);
    if (this.adbMissing(primary)) throw this.adbUnavailableError();
    if ((primary.code ?? 0) === 0) {
      const xml = extractHierarchyXml(primary.stdout);
      if (xml !== null) {
        try {
          return parseUiAutomatorXml(xml);
        } catch {
          // Fall through to the on-device file dump fallback.
        }
      }
    }

    const dump = await this.adb(["-s", serial, "shell", "uiautomator", "dump", "/sdcard/window_dump.xml"]);
    if ((dump.code ?? 0) !== 0) this.throwForFailure(dump, serial, "uiautomator dump");
    const cat = await this.adb(["-s", serial, "exec-out", "cat", "/sdcard/window_dump.xml"]);
    if ((cat.code ?? 0) !== 0) this.throwForFailure(cat, serial, "reading /sdcard/window_dump.xml");
    const xml = extractHierarchyXml(cat.stdout);
    if (xml === null) {
      throw new OmniError("internal_error", "uiautomator dump succeeded but no <hierarchy> XML was returned.", {
        hint: "Retry; on some devices lock the screen/unlock and ensure a visible app window is present."
      });
    }
    try {
      return parseUiAutomatorXml(xml);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new OmniError("internal_error", `Failed to parse uiautomator XML: ${message}`, { cause: error });
    }
  }

  private rememberSnapshot(canonical: string, result: SnapshotBuildResult, nodes: A11yNode[]): void {
    const interactiveNodes = collectInteractiveNodes(nodes);
    const entryById = new Map(result.state.entries.map((entry) => [entry.id, entry]));
    const cache = new Map<string, RefEntry>();
    let index = 0;
    for (const node of interactiveNodes) {
      index += 1;
      const ref = `@e${index}`;
      if (result.refs[ref] === undefined) continue;
      const entry = result.state.entries.find((item) => item.ref === ref);
      const associated = entry !== undefined ? entryById.get(entry.id) : undefined;
      let center: CenterPoint | undefined;
      let rect: A11yRect | undefined;
      if (node.rect !== undefined) {
        rect = { ...node.rect };
        center = boundsCenter(node.rect);
      }
      if (center === undefined) continue;
      cache.set(ref, {
        ref,
        id: associated?.id ?? entry?.id ?? ref,
        x: center.x,
        y: center.y,
        rect,
        disabled: node.disabled === true,
        role: node.role,
        name: node.name,
        key: node.key
      });
    }
    this.refCaches.set(canonical, cache);
  }

  async snapshot(target: ParsedTarget, opts: SnapshotRequestOptions = {}): Promise<SnapshotBuildResult> {
    const androidTarget = asAndroidTarget(target, this.name);
    await this.ensureDeviceReady(androidTarget.serial);
    const nodes = await this.dumpHierarchy(androidTarget.serial);
    const { fullTree: _fullTree, ...snapshotOptions } = opts;
    const result = buildSnapshot(nodes, snapshotOptions);
    this.rememberSnapshot(formatTarget(androidTarget), result, nodes);
    return result;
  }

  private resolveRef(serial: string, target: AndroidTarget, rawRef: string): RefEntry {
    const canonical = formatTarget(target);
    const entry = resolveRefCenter(this.refCaches.get(canonical), rawRef, canonical);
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
    void serial;
    return entry;
  }

  private async tapPoint(serial: string, point: CenterPoint, sideEffect: "no" | "maybe" = "no"): Promise<void> {
    const x = Math.round(point.x);
    const y = Math.round(point.y);
    const result = await this.adb(["-s", serial, "shell", "input", "tap", String(x), String(y)]);
    if ((result.code ?? 0) !== 0) this.throwForFailure(result, serial, `input tap ${x} ${y}`, sideEffect);
  }

  private async launchUrl(serial: string, rawUrl: string, kind: string, sideEffect: "no" | "maybe" = "no"): Promise<{ url: string; mode: string }> {
    const url = rawUrl.trim();
    if (url.length === 0) {
      throw new OmniError("invalid_argument", `"${kind}" requires a non-empty "url"`, {
        hint: "Pass an https:// URL, a deep link (scheme://...), or an Android package name like com.android.settings."
      });
    }
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url) && !/^[A-Za-z0-9_.]+(\.[A-Za-z0-9_]+)+$/.test(url)) {
      const result = await this.adb([
        "-s",
        serial,
        "shell",
        "am",
        "start",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        url
      ]);
      if ((result.code ?? 0) !== 0) this.throwForFailure(result, serial, `am start -d ${url}`, sideEffect);
      return { url, mode: "deeplink" };
    }
    if (/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(url)) {
      const result = await this.adb([
        "-s",
        serial,
        "shell",
        "monkey",
        "-p",
        url,
        "-c",
        "android.intent.category.LAUNCHER",
        "1"
      ]);
      if ((result.code ?? 0) !== 0) this.throwForFailure(result, serial, `monkey -p ${url}`, sideEffect);
      return { url, mode: "package" };
    }
    throw new OmniError("invalid_argument", `"${url}" is not a URL, deep link, or Android package name.`, {
      hint: "Use https://..., a scheme:// deep link, or a package name like com.android.settings."
    });
  }

  async act(target: ParsedTarget, req: ActRequest): Promise<ActResult> {
    const androidTarget = asAndroidTarget(target, this.name);
    if (!req || typeof req.kind !== "string" || req.kind.trim() === "") {
      throw new OmniError("invalid_argument", 'act requires a non-empty "kind"', {
        hint: "Supported kinds: click, type, fill, press, key, scroll, navigate, goto, open, focus"
      });
    }
    const serial = androidTarget.serial;
    const kind = req.kind.trim();
    await this.ensureDeviceReady(serial);

    switch (kind) {
      case "click": {
        if (req.ref === undefined || req.ref.trim() === "") {
          throw new OmniError("invalid_argument", 'click requires "ref" (e.g. @e1 from snapshot)', {
            hint: "Run snapshot, then pass the [ref=@eN] of the target element."
          });
        }
        const entry = this.resolveRef(serial, androidTarget, req.ref);
        await this.tapPoint(serial, entry, "no");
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
            hint: `Example: act android:<serial> ${kind} --text "hello world"`
          });
        }
        let ref: string | undefined;
        if (req.ref !== undefined && req.ref.trim() !== "") {
          const entry = this.resolveRef(serial, androidTarget, req.ref);
          ref = entry.ref;
          await this.tapPoint(serial, entry, "no");
        }
        const escaped = escapeAdbInputText(req.text);
        const result = await this.adb(["-s", serial, "shell", "input", "text", escaped]);
        if ((result.code ?? 0) !== 0) this.throwForFailure(result, serial, "input text", ref !== undefined ? "maybe" : "no");
        const actResult: ActResult = {
          kind,
          sideEffectDelivered: "yes",
          message: ref !== undefined ? `Focused ${ref} and typed ${req.text.length} character(s).` : `Typed ${req.text.length} character(s) into the focused field.`
        };
        if (ref !== undefined) actResult.ref = ref;
        return actResult;
      }
      case "press":
      case "key": {
        const key = req.key;
        if (typeof key !== "string" || key.trim() === "") {
          throw new OmniError("invalid_argument", `"${kind}" requires a non-empty "key"`, {
            hint: "Examples: Enter, Back, Home, Tab, Backspace, Escape, or KEYCODE_ENTER."
          });
        }
        const keycode = resolveKeycode(key);
        if (keycode === undefined) {
          throw new OmniError("invalid_argument", `Unsupported key "${key}"`, {
            hint: "Use a name like Enter, Back, Home, Tab, Backspace, Escape, or a numeric keycode."
          });
        }
        const result = await this.adb(["-s", serial, "shell", "input", "keyevent", String(keycode)]);
        if ((result.code ?? 0) !== 0) this.throwForFailure(result, serial, `input keyevent ${keycode}`);
        return {
          kind,
          sideEffectDelivered: "yes",
          message: `Pressed ${key.trim()} (keycode ${keycode}).`,
          data: { key: key.trim(), keycode }
        };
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
        const { width, height } = this.screenSize;
        const cx = width / 2;
        const cy = height / 2;
        const horizontal = direction === "left" || direction === "right";
        const maxDistance = (horizontal ? width : height) * 0.8;
        const distance = Math.min(amount, maxDistance);
        const half = distance / 2;
        let from: CenterPoint;
        let to: CenterPoint;
        if (direction === "down") {
          from = { x: cx, y: cy + half };
          to = { x: cx, y: cy - half };
        } else if (direction === "up") {
          from = { x: cx, y: cy - half };
          to = { x: cx, y: cy + half };
        } else if (direction === "left") {
          from = { x: cx + half, y: cy };
          to = { x: cx - half, y: cy };
        } else {
          from = { x: cx - half, y: cy };
          to = { x: cx + half, y: cy };
        }
        const clampX = (value: number): number => Math.max(0, Math.min(width, Math.round(value)));
        const clampY = (value: number): number => Math.max(0, Math.min(height, Math.round(value)));
        const x1 = clampX(from.x);
        const y1 = clampY(from.y);
        const x2 = clampX(to.x);
        const y2 = clampY(to.y);
        const result = await this.adb([
          "-s",
          serial,
          "shell",
          "input",
          "swipe",
          String(x1),
          String(y1),
          String(x2),
          String(y2),
          String(SWIPE_DURATION_MS)
        ]);
        if ((result.code ?? 0) !== 0) this.throwForFailure(result, serial, "input swipe");
        return {
          kind,
          sideEffectDelivered: "yes",
          message: `Swiped ${direction} by ${distance}px.`,
          data: { direction, amount: distance, from: { x: x1, y: y1 }, to: { x: x2, y: y2 } }
        };
      }
      case "navigate":
      case "goto":
      case "open": {
        if (req.url === undefined) {
          throw new OmniError("invalid_argument", `"${kind}" requires "url"`, {
            hint: "Example: act android:<serial> open --url https://example.com"
          });
        }
        const launched = await this.launchUrl(serial, req.url, kind, "no");
        return {
          kind,
          sideEffectDelivered: "yes",
          message: launched.mode === "package" ? `Launched Android package ${launched.url}.` : `Opened ${launched.url}.`,
          data: launched
        };
      }
      case "focus": {
        if (req.ref === undefined || req.ref.trim() === "") {
          throw new OmniError("invalid_argument", 'focus requires "ref" (e.g. @e1 from snapshot)', {
            hint: "Run snapshot, then pass the [ref=@eN] of the element to focus."
          });
        }
        const entry = this.resolveRef(serial, androidTarget, req.ref);
        await this.tapPoint(serial, entry, "no");
        return {
          kind,
          ref: entry.ref,
          sideEffectDelivered: "yes",
          message: `Focused ${entry.ref} (${entry.role} ${JSON.stringify(entry.name ?? entry.key ?? entry.ref)}).`
        };
      }
      case "hover":
        throw new OmniError("unsupported_capability", "hover is not supported on Android touch surfaces.", {
          hint: "Use click or scroll instead."
        });
      default:
        throw new OmniError("invalid_argument", `Unsupported action kind "${kind}"`, {
          hint: "Supported kinds: click, type, fill, press, key, scroll, navigate, goto, open, focus"
        });
    }
  }

  async wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult> {
    const androidTarget = asAndroidTarget(target, this.name);
    const hasText = req?.text !== undefined;
    const hasGone = req?.gone !== undefined;
    const hasEnabled = req?.enabled !== undefined;
    if (!hasText && !hasGone && !hasEnabled) {
      throw new OmniError("invalid_argument", "wait requires at least one of: text, gone, enabled", {
        hint: 'Example: wait android:<serial> --text "Settings" --timeout 3000'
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

    const serial = androidTarget.serial;
    const canonical = formatTarget(androidTarget);
    await this.ensureDeviceReady(serial);

    let enabledRefEntry: RefEntry | undefined;
    let enabledRef = "";
    const enabledValue = req.enabled;
    if (hasEnabled && enabledValue !== undefined && REF_PATTERN.test(enabledValue.trim())) {
      enabledRef = enabledValue.trim().startsWith("@") ? enabledValue.trim() : `@${enabledValue.trim()}`;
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
      const nodes = await this.dumpHierarchy(serial);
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
          let matchedNode: A11yNode | undefined;
          for (const entry of built.state.entries) {
            if (entry.ref === undefined || entry.disabled === true) continue;
            const node = interactiveNodes[Number.parseInt(entry.ref.slice(2), 10) - 1];
            if (node === undefined || node.disabled === true) continue;
            const haystack = `${node.role} ${node.name ?? ""} ${node.value !== undefined ? String(node.value) : ""}`.toLowerCase();
            if (haystack.includes(lowered)) {
              matchedEntry = entry;
              matchedNode = node;
              break;
            }
          }
          if (matchedEntry !== undefined && matchedNode !== undefined) {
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
    const androidTarget = asAndroidTarget(target, this.name);
    const format = req.format ?? "png";
    if (format !== "png" && format !== "jpeg" && format !== "webp") {
      throw new OmniError("invalid_argument", `Unsupported screenshot format "${String(format)}"`, {
        hint: "Use one of: png, jpeg, webp"
      });
    }
    if (format !== "png") {
      throw new OmniError("unsupported_capability", `Android screencap only returns PNG; requested "${format}".`, {
        sideEffectDelivered: "no",
        hint: "Omit format or pass format=png."
      });
    }
    const serial = androidTarget.serial;
    await this.ensureDeviceReady(serial);
    const result = await this.adb(["-s", serial, "exec-out", "screencap", "-p"], { binary: true });
    if ((result.code ?? 0) !== 0) this.throwForFailure(result, serial, "screencap -p");
    const bytes = result.stdoutBytes ?? Buffer.from(result.stdout ?? "", "binary");
    if (bytes.length === 0) {
      throw new OmniError("internal_error", "adb screencap returned no image data.", {
        hint: "Retry; make sure the device is unlocked and responsive."
      });
    }
    const { width, height } = parsePngDimensions(bytes);
    return {
      data: Buffer.from(bytes).toString("base64"),
      mimeType: "image/png",
      format: "png",
      width,
      height
    };
  }
}

/** Factory returning a router-ready Android driver. */
export function createAndroidDriver(options: AndroidAdbDriverOptions = {}): AndroidAdbDriver {
  return new AndroidAdbDriver(options);
}
