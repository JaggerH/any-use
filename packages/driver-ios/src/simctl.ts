import { spawn } from "node:child_process";
import { OmniError } from "@omni-use/core";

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

/** Injectable command runner so tests never need a real macOS xcrun. */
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

export interface SimDevice {
  udid: string;
  name: string;
  state: string;
  runtime?: string;
  isAvailable?: boolean;
  deviceTypeIdentifier?: string;
}

export interface SimctlListOptions {
  bootedOnly?: boolean;
}

export interface SimctlClientOptions {
  xcrunPath?: string;
  executor?: CommandExecutor;
  /** Override `process.platform` in tests to exercise macOS-only behavior. */
  platform?: NodeJS.Platform;
  timeoutMs?: number;
}

interface RawSimDevice {
  udid?: unknown;
  name?: unknown;
  state?: unknown;
  isAvailable?: unknown;
  deviceTypeIdentifier?: unknown;
}

const XCRUN_HINT = "Install Xcode and its command-line tools on macOS (`xcode-select --install`); simctl ships with Xcode.";

function stripSurroundingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1);
  return trimmed;
}

/** Thin, injectable wrapper around `xcrun simctl` for iOS Simulator control. */
export class SimctlClient {
  private readonly xcrunPath: string;
  private readonly executor: CommandExecutor;
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number | undefined;

  constructor(options: SimctlClientOptions = {}) {
    this.xcrunPath = options.xcrunPath ?? "xcrun";
    this.executor = options.executor ?? new NodeCommandExecutor();
    this.platform = options.platform ?? process.platform;
    this.timeoutMs = options.timeoutMs;
  }

  /** True only on macOS; simctl cannot run on other hosts. */
  isSupported(): boolean {
    return this.platform === "darwin";
  }

  private unsupportedHostError(): OmniError {
    return new OmniError("unsupported_capability", "iOS Simulator control via xcrun simctl requires macOS with Xcode.", {
      sideEffectDelivered: "no",
      hint: "Run omni-use on macOS with Xcode installed, or point the iOS driver at a reachable WebDriverAgent (wdaUrl)."
    });
  }

  private xcrunUnavailableError(cause: string): OmniError {
    return new OmniError("unsupported_capability", `xcrun simctl is unavailable: ${cause}`, {
      sideEffectDelivered: "no",
      hint: XCRUN_HINT
    });
  }

  private isXcrunMissing(result: CommandResult): boolean {
    const combined = `${result.stderr ?? ""}\n${result.stdout ?? ""}`;
    return (
      result.code === 127 ||
      /unable to find utility|xcrun: error|not a developer tool|install the command line developer tools|command line tools|spawn\s+\S+\s+ENOENT/i.test(combined)
    );
  }

  private async run(args: string[], options: CommandOptions = {}, context = "command"): Promise<CommandResult> {
    if (!this.isSupported()) throw this.unsupportedHostError();
    let result: CommandResult;
    try {
      const raw = await this.executor.run(
        this.xcrunPath,
        ["simctl", ...args],
        {
          ...options,
          timeoutMs: options.timeoutMs ?? this.timeoutMs
        }
      );
      result = {
        stdout: typeof raw?.stdout === "string" ? raw.stdout : "",
        stderr: raw?.stderr,
        code: raw?.code ?? 0,
        stdoutBytes: raw?.stdoutBytes
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result = { stdout: "", stderr: message, code: /ENOENT|not found/i.test(message) ? 127 : 1 };
    }
    if ((result.code ?? 0) !== 0) {
      if (this.isXcrunMissing(result)) throw this.xcrunUnavailableError(`${result.stderr ?? ""}`.trim());
      const combined = `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim();
      throw new OmniError("internal_error", `xcrun simctl ${context} failed (exit ${String(result.code ?? 1)}): ${combined || "no output"}`, {
        hint: "Check that the simulator/device UDID exists and is booted (`xcrun simctl list devices`)."
      });
    }
    return result;
  }

  /** Parse `xcrun simctl list devices available -j`, optionally filtering to booted devices. */
  async listDevices(options: SimctlListOptions = {}): Promise<SimDevice[]> {
    const result = await this.run(["list", "devices", "available", "-j"], {}, "list devices");
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new OmniError("internal_error", `xcrun simctl list returned invalid JSON: ${message}`, {
        hint: "Confirm `xcrun simctl list devices available -j` prints a JSON document."
      });
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new OmniError("internal_error", "xcrun simctl list returned an unexpected payload.");
    }
    const buckets = (parsed as { devices?: unknown }).devices;
    if (typeof buckets !== "object" || buckets === null || Array.isArray(buckets)) return [];

    const devices: SimDevice[] = [];
    for (const [runtime, bucket] of Object.entries(buckets as Record<string, unknown>)) {
      if (!Array.isArray(bucket)) continue;
      for (const rawItem of bucket) {
        if (typeof rawItem !== "object" || rawItem === null) continue;
        const item = rawItem as RawSimDevice;
        if (typeof item.udid !== "string" || item.udid.length === 0) continue;
        if (typeof item.name !== "string") continue;
        const state = typeof item.state === "string" ? item.state : "Shutdown";
        const isAvailable = typeof item.isAvailable === "boolean" ? item.isAvailable : true;
        if (!isAvailable) continue;
        if (options.bootedOnly === true && state.toLowerCase() !== "booted") continue;
        const device: SimDevice = { udid: item.udid, name: item.name, state, isAvailable };
        if (runtime.length > 0) device.runtime = runtime;
        if (typeof item.deviceTypeIdentifier === "string") device.deviceTypeIdentifier = item.deviceTypeIdentifier;
        devices.push(device);
      }
    }
    return devices;
  }

  async boot(udid: string): Promise<void> {
    await this.run(["boot", udid], {}, `boot ${udid}`);
  }

  async openurl(udid: string, url: string): Promise<void> {
    if (typeof url !== "string" || url.trim().length === 0) {
      throw new OmniError("invalid_argument", 'simctl openurl requires a non-empty "url"');
    }
    await this.run(["openurl", udid, url.trim()], {}, `openurl ${url.trim()}`);
  }

  async launch(udid: string, bundleId: string, args: string[] = []): Promise<string> {
    if (typeof bundleId !== "string" || bundleId.trim().length === 0) {
      throw new OmniError("invalid_argument", 'simctl launch requires a non-empty "bundleId"');
    }
    const result = await this.run(["launch", udid, bundleId.trim(), ...args], {}, `launch ${bundleId.trim()}`);
    return stripSurroundingQuotes(result.stdout ?? "");
  }

  async screenshot(udid: string, format = "png"): Promise<Uint8Array> {
    if (format !== "png") {
      throw new OmniError("unsupported_capability", `simctl screenshot only supports png in this driver (requested "${format}").`, {
        sideEffectDelivered: "no",
        hint: "Omit format or request png."
      });
    }
    const result = await this.run(["io", udid, "screenshot", "-"], { binary: true }, `io ${udid} screenshot`);
    const bytes = result.stdoutBytes ?? Buffer.from(result.stdout ?? "", "binary");
    if (bytes.length === 0) {
      throw new OmniError("internal_error", "xcrun simctl screenshot returned no image data.", {
        hint: "Make sure the simulator is booted and unlocked, then retry."
      });
    }
    return bytes;
  }
}
