import {
  ACT_KINDS,
  AnyError,
  buildSnapshot,
  CHALLENGE_ARTIFACT_DIR_ENV,
  CHALLENGE_MAX_ATTEMPTS_ENV,
  CHALLENGE_POLICY_ENV,
  ChallengeResolver,
  challengeDetailsFromError,
  computeAddedInteractiveRefs,
  formatTarget,
  LEGACY_CHALLENGE_ARTIFACT_DIR_ENV,
  LEGACY_CHALLENGE_POLICY_ENV,
  parseChallengeMaxAttempts,
  parseChallengePolicyMode,
  readEnvWithFallback,
  resolveBundledNodeBin,
  withChallengeResolutionDetails,
  type A11yNode,
  type ActRequest,
  type ActResult,
  type BrowserMcpProcessAuditEvent,
  type BrowserTarget,
  type ChallengeResolutionResult,
  type ChallengeSolver,
  type DriverCapabilities,
  type DriverTargetInfo,
  type HandlePinInput,
  type HandlePinTableStats,
  type AnyDriver,
  HandlePinTable,
  type ParsedTarget,
  type ScreenshotRequest,
  type ScreenshotResult,
  type SnapshotBuildResult,
  type SnapshotRequestOptions,
  type SnapshotState,
  type WaitRequest,
  type WaitResult
} from "@any-use/core";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { AgentBrowserUpstream } from "./agent-browser.js";
import {
  ChromeDevtoolsMcpUpstream,
  normalizeUploadDirs,
  type OwnedChromeDevtoolsMcpCaller
} from "./chrome-devtools-mcp.js";
import {
  defaultExecCommand,
  defaultSleep,
  indexInteractiveRefs,
  isRecord,
  type ExecCommandFn,
  type McpToolCaller,
  type WaitClock
} from "./common.js";
import { BrowserChallengeAutomation } from "./challenge-automation.js";
import { CloudflareChallengeSolver } from "./cloudflare-solver.js";
import { DdddOcrClient, DdddOcrSidecar } from "./ddddocr.js";
import { DdddOcrSolver } from "./ddddocr-solver.js";

export type BrowserUpstreamKind = "agent-browser" | "chrome-devtools-mcp";

export interface BrowserUpstreamDetection {
  agentBrowser: boolean;
  chromeDevtoolsMcp: boolean;
}

export interface BrowserDriverCapabilities extends DriverCapabilities {
  installed: boolean;
  upstream: BrowserUpstreamKind;
}

export interface BrowserDriverOptions {
  browser?: "chrome" | "edge";
  upstream?: BrowserUpstreamKind;
  cdpUrl?: string;
  autoConnect?: boolean;
  session?: string;
  agentBrowserBin?: string;
  agentBrowserPrefixArgs?: string[];
  exec?: ExecCommandFn;
  mcpToolCaller?: McpToolCaller;
  /** Injectable factory for the owned chrome-devtools-mcp stdio client (rebuild-after-crash tests). */
  mcpCallerFactory?: () => Promise<OwnedChromeDevtoolsMcpCaller>;
  mcpCommand?: string;
  mcpArgs?: string[];
  mcpPrefixArgs?: string[];
  /** Explicitly allowed upload directories forwarded to chrome-devtools-mcp (`--filesystem-root` + MCP `roots/list`). */
  uploadDirs?: readonly string[];
  /** Optional JSONL audit log path for chrome-devtools-mcp spawn/exit events (false disables). */
  auditLogPath?: string | false;
  /** Max audit log file size in bytes before simple `.1` rotation (default 5 MiB). */
  auditMaxBytes?: number;
  /** Optional stderr sink for concise single-line process audit logs. */
  auditStderr?: ((line: string) => void) | false;
  /** Optional observer for structured browser_mcp_spawn / browser_mcp_exit events. */
  onAuditEvent?: (event: BrowserMcpProcessAuditEvent) => void;
  /** Called right before a new chrome-devtools-mcp --autoConnect process connects. */
  onChromeConnectStart?: (reason: string) => void;
  /** Optional fallback caller label when no async audit context is active. */
  callerIdentity?: string;
  env?: NodeJS.ProcessEnv;
  detect?: () => BrowserUpstreamDetection | Promise<BrowserUpstreamDetection>;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Optional download directory poll interval in ms (default 250ms). */
  downloadPollIntervalMs?: number;
  /** Challenge handling mode; defaults to escalate from ANY_USE_CHALLENGE_POLICY. */
  challengePolicy?: "escalate" | "auto";
  challengeMaxAttempts?: number;
  /** Directory for JSON challenge resolution evidence bundles. */
  challengeArtifactDir?: string;
  /** Save screenshot, DOM and probe evidence when any challenge_detected is observed. */
  challengeCapture?: boolean;
  /** Injectable solver factory (tests / custom solvers). */
  challengeSolverFactory?: (
    target: BrowserTarget,
    automation: BrowserChallengeAutomation
  ) => ChallengeSolver[];
  /** Base URL of a running `python -m ddddocr api` sidecar. */
  ddddocrUrl?: string;
  /** Start a local ddddocr sidecar automatically when no URL is configured. */
  ddddocrAutostart?: boolean;
  ddddocrPython?: string;
  ddddocrTimeoutMs?: number;
  ddddocrCharsetRange?: string;
}

export const BROWSER_INSTALL_HINT =
  "Official upstream engines (Vercel `agent-browser` CLI and Google `chrome-devtools-mcp`) are bundled inside any-use, so no separate global install is required. " +
  "Enable remote debugging in Chrome/Edge at chrome://inspect/#remote-debugging (or pass cdpUrl / --cdp <url>). " +
  "Optional PATH overrides/fallbacks: install `npm i -g agent-browser` or run `npx -y chrome-devtools-mcp@latest --autoConnect`.";

const AGENT_BROWSER_BIN_ENV = "ANY_USE_AGENT_BROWSER_BIN";
const LEGACY_AGENT_BROWSER_BIN_ENV = "OMNI_USE_AGENT_BROWSER_BIN";
const CHROME_DEVTOOLS_MCP_BIN_ENV = "ANY_USE_CHROME_DEVTOOLS_MCP_BIN";
const LEGACY_CHROME_DEVTOOLS_MCP_BIN_ENV = "OMNI_USE_CHROME_DEVTOOLS_MCP_BIN";
const BROWSER_ENGINE_ENV = "ANY_USE_BROWSER_ENGINE";
const LEGACY_BROWSER_ENGINE_ENV = "OMNI_USE_BROWSER_ENGINE";
const UPLOAD_DIRS_ENV = "ANY_USE_UPLOAD_DIRS";
const LEGACY_UPLOAD_DIRS_ENV = "OMNI_USE_UPLOAD_DIRS";
const DDDDOCR_URL_ENV = "ANY_USE_DDDDOCR_URL";
const LEGACY_DDDDOCR_URL_ENV = "OMNI_USE_DDDDOCR_URL";
const DDDDOCR_AUTOSTART_ENV = "ANY_USE_DDDDOCR_AUTOSTART";
const DDDDOCR_PYTHON_ENV = "ANY_USE_DDDDOCR_PYTHON";
const DDDDOCR_CHARSET_ENV = "ANY_USE_DDDDOCR_CHARSET";
const CHALLENGE_CAPTURE_ENV = "ANY_USE_CHALLENGE_CAPTURE";
const LEGACY_CHALLENGE_CAPTURE_ENV = "OMNI_USE_CHALLENGE_CAPTURE";

function envFlag(value: unknown): boolean {
  return typeof value === "string" && /^(?:1|true|on|yes)$/i.test(value.trim());
}

const CHALLENGE_REPLAY_SAFE_ACT_KINDS = new Set(["navigate", "goto", "open"]);

function resolveBrowserUploadDirs(
  options: Pick<BrowserDriverOptions, "uploadDirs" | "env">
): string[] {
  if (options.uploadDirs !== undefined) {
    return normalizeUploadDirs(options.uploadDirs);
  }
  const raw = readEnvWithFallback(UPLOAD_DIRS_ENV, LEGACY_UPLOAD_DIRS_ENV, options.env, false);
  if (typeof raw !== "string" || raw.trim() === "") return [];
  return normalizeUploadDirs(raw.split(delimiter));
}

function envOverride(
  env: NodeJS.ProcessEnv | undefined,
  primary: string,
  fallback: string,
  fallbackToProcessEnv = false
): string | undefined {
  const raw = readEnvWithFallback(primary, fallback, env, fallbackToProcessEnv);
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
}

function commandSpec(bin: string, args: string[]): {
  command: string;
  prefixArgs: string[];
  args: string[]
} {
  if (/\.(?:[cm]?js)$/i.test(bin)) {
    const abs = isAbsolute(bin) ? bin : resolve(bin);
    return { command: process.execPath, prefixArgs: [abs], args };
  }
  return { command: bin, prefixArgs: [], args };
}

export interface ResolvedAgentBrowserBin {
  bin: string;
  prefixArgs: string[];
  bundled: boolean;
}

export function resolveAgentBrowserBin(
  options: Pick<BrowserDriverOptions, "agentBrowserBin" | "agentBrowserPrefixArgs" | "exec" | "env"> = {}
): ResolvedAgentBrowserBin {
  if (options.agentBrowserBin !== undefined) {
    return { bin: options.agentBrowserBin, prefixArgs: options.agentBrowserPrefixArgs ?? [], bundled: false };
  }
  const envBin = envOverride(options.env, AGENT_BROWSER_BIN_ENV, LEGACY_AGENT_BROWSER_BIN_ENV, true);
  if (envBin !== undefined) {
    const spec = commandSpec(envBin, []);
    return { bin: spec.command, prefixArgs: spec.prefixArgs, bundled: false };
  }
  if (options.exec === undefined) {
    const bundled = resolveBundledNodeBin("agent-browser", "bin/agent-browser.js", import.meta.url);
    if (bundled !== undefined) {
      return { bin: bundled.command, prefixArgs: bundled.prefixArgs, bundled: true };
    }
  }
  return { bin: "agent-browser", prefixArgs: [], bundled: false };
}

export interface ResolvedChromeDevtoolsMcp {
  command: string;
  args: string[];
  prefixArgs: string[];
  bundled: boolean;
}

export function buildChromeDevtoolsConnectionArgs(cdpUrl?: string): string[] {
  const trimmed = cdpUrl?.trim();
  if (trimmed === undefined || trimmed === "") {
    return ["--autoConnect"];
  }
  if (/^\d+$/.test(trimmed)) {
    return ["--browserUrl", `http://127.0.0.1:${trimmed}`];
  }
  if (/^wss?:\/\//i.test(trimmed)) {
    return ["--wsEndpoint", trimmed];
  }
  return ["--browserUrl", trimmed];
}

export function resolveChromeDevtoolsMcpBin(
  options: Pick<BrowserDriverOptions, "mcpCommand" | "mcpArgs" | "mcpPrefixArgs" | "cdpUrl" | "exec" | "env"> = {}
): ResolvedChromeDevtoolsMcp {
  const connectionArgs = buildChromeDevtoolsConnectionArgs(options.cdpUrl);
  // Enable chrome-devtools-mcp `click_at(x, y)` (real trusted CDP mouse click,
  // zero bringToFront / focus steal) unless caller explicitly passes mcpArgs.
  const defaultFeatureArgs = [...connectionArgs, "--experimentalVision"];
  if (options.mcpCommand !== undefined || options.mcpArgs !== undefined) {
    return {
      command: options.mcpCommand ?? "npx",
      args: options.mcpArgs ?? ["-y", "chrome-devtools-mcp@latest", ...defaultFeatureArgs],
      prefixArgs: options.mcpPrefixArgs ?? [],
      bundled: false
    };
  }
  const envBin = envOverride(options.env, CHROME_DEVTOOLS_MCP_BIN_ENV, LEGACY_CHROME_DEVTOOLS_MCP_BIN_ENV, true);
  if (envBin !== undefined) {
    const spec = commandSpec(envBin, defaultFeatureArgs);
    return { command: spec.command, args: spec.args, prefixArgs: spec.prefixArgs, bundled: false };
  }
  if (options.exec === undefined) {
    const bundled = resolveBundledNodeBin(
      "chrome-devtools-mcp",
      "out/Default/gen/src/bin/chrome-devtools-mcp.js",
      import.meta.url
    );
    if (bundled !== undefined) {
      return { command: bundled.command, args: defaultFeatureArgs, prefixArgs: bundled.prefixArgs, bundled: true };
    }
  }
  return { command: "npx", args: ["-y", "chrome-devtools-mcp@latest", ...defaultFeatureArgs], prefixArgs: [], bundled: false };
}

interface StoredBrowserSnapshot {
  state: SnapshotState;
  nodes: A11yNode[];
  refMap: Map<string, string>;
  rawText?: string;
  /** Timestamp when nodes were freshly captured from an act includeSnapshot/observe response. */
  postSnapshotCapturedAt?: number;
  options: Pick<SnapshotRequestOptions, "interactive" | "query" | "maxNodes" | "maxDepth">;
}

const POST_SNAPSHOT_REUSE_TTL_MS = 2_000;

const DESTRUCTIVE_CONTROL_NAME_RE = /\b(delete|remove|erase|drop|clear|reset|uninstall|logout|sign\s*out|pay|purchase|buy|checkout|submit|send|confirm)\b/i;

const SAFE_STALE_REF_RECOVERY_KINDS: ReadonlySet<string> = new Set([
  "click",
  "dblclick",
  "right-click",
  "fill",
  "type",
  "hover",
  "focus"
]);

interface BrowserActInternal {
  postSnapshotNodes?: A11yNode[];
  postSnapshotRawText?: string;
  postSnapshotUnchanged?: boolean;
}

function snapshotBuildOptions(opts: SnapshotRequestOptions): StoredBrowserSnapshot["options"] {
  return {
    interactive: opts.interactive,
    query: opts.query,
    maxNodes: opts.maxNodes,
    maxDepth: opts.maxDepth
  };
}

function refMapFor(result: SnapshotBuildResult, nodes: A11yNode[]): Map<string, string> {
  const map = new Map<string, string>();
  const refNodes = indexInteractiveRefs(nodes);
  for (const [ref, info] of Object.entries(result.refs)) {
    map.set(ref, info.key ?? refNodes.get(ref)?.key ?? ref.replace(/^@/, ""));
  }
  return map;
}

function handlePinsWithNodes(
  entries: SnapshotBuildResult["state"]["entries"],
  refNodes: Map<string, A11yNode>
): HandlePinInput[] {
  const pins: HandlePinInput[] = [];
  for (const entry of entries) {
    if (entry.ref === undefined) continue;
    const node = refNodes.get(entry.ref);
    const key = entry.key ?? node?.key;
    const pin: HandlePinInput = { ref: entry.ref, role: entry.role };
    if (key !== undefined) {
      pin.key = key;
      pin.uid = key;
      const indexMatch =
        /^cli-index-(\d+)$/.exec(key) ??
        /^(\d+)$/.exec(key) ??
        /[_:]e?(\d+)$/.exec(key) ??
        /^e(\d+)$/.exec(key);
      if (indexMatch !== null) pin.index = Number.parseInt(indexMatch[1] as string, 10);
    }
    const rect = entry.rect ?? node?.rect;
    if (rect !== undefined) pin.rect = { ...rect };
    const name = entry.name ?? node?.name;
    if (name !== undefined) pin.name = name;
    pins.push(pin);
  }
  return pins;
}

function handlePinsFor(result: SnapshotBuildResult, nodes: A11yNode[]): HandlePinInput[] {
  return handlePinsWithNodes(result.state.entries, indexInteractiveRefs(nodes));
}

/**
 * Thin AnyDriver for the browser surface. It owns no CDP/AX engine: every
 * observation and action is delegated to an official upstream (`agent-browser`
 * CLI or Google `chrome-devtools-mcp`), then normalized into any-use types.
 */
export class BrowserDriver implements AnyDriver {
  readonly surface = "browser" as const;
  readonly name = "browser";
  private readonly browser: "chrome" | "edge";
  private readonly agent: AgentBrowserUpstream;
  private readonly mcp: ChromeDevtoolsMcpUpstream;
  private readonly clock: WaitClock;
  private readonly opts: BrowserDriverOptions;
  private readonly snapshots = new Map<string, StoredBrowserSnapshot>();
  private readonly handles = new HandlePinTable(256);
  private targetChangeListeners = new Set<(target?: string) => void>();
  private detectionPromise?: Promise<BrowserUpstreamDetection>;
  private challengePolicy: "escalate" | "auto";
  private challengeMaxAttempts: number;
  private challengeArtifactDir?: string;
  private challengeCapture: boolean;
  private challengeSolverFactory?: BrowserDriverOptions["challengeSolverFactory"];
  private ddddocrClient?: DdddOcrClient;
  private ddddocrSidecar?: DdddOcrSidecar;
  private ddddocrAutostart: boolean;
  private ddddocrPython: string;
  private ddddocrTimeoutMs: number;
  private ddddocrCharsetRange?: string;
  private ddddocrStartPromise?: Promise<DdddOcrClient | null>;

  constructor(options: BrowserDriverOptions = {}) {
    this.opts = options;
    this.browser = options.browser ?? "chrome";
    const env = options.env ?? process.env;
    this.challengePolicy =
      options.challengePolicy ??
      parseChallengePolicyMode(
        readEnvWithFallback(CHALLENGE_POLICY_ENV, LEGACY_CHALLENGE_POLICY_ENV, env)
      );
    this.challengeMaxAttempts = parseChallengeMaxAttempts(
      options.challengeMaxAttempts ??
        readEnvWithFallback(CHALLENGE_MAX_ATTEMPTS_ENV, CHALLENGE_MAX_ATTEMPTS_ENV, env),
      2
    );
    const artifactDir =
      options.challengeArtifactDir ??
      readEnvWithFallback(CHALLENGE_ARTIFACT_DIR_ENV, LEGACY_CHALLENGE_ARTIFACT_DIR_ENV, env);
    if (artifactDir !== undefined && artifactDir.trim() !== "") {
      this.challengeArtifactDir = artifactDir.trim();
    }
    this.challengeCapture =
      options.challengeCapture ??
      envFlag(readEnvWithFallback(CHALLENGE_CAPTURE_ENV, LEGACY_CHALLENGE_CAPTURE_ENV, env));
    this.challengeSolverFactory = options.challengeSolverFactory;
    const ddddocrUrl =
      options.ddddocrUrl ?? readEnvWithFallback(DDDDOCR_URL_ENV, LEGACY_DDDDOCR_URL_ENV, env);
    this.ddddocrTimeoutMs = options.ddddocrTimeoutMs ?? 15_000;
    this.ddddocrAutostart =
      options.ddddocrAutostart ??
      envFlag(readEnvWithFallback(DDDDOCR_AUTOSTART_ENV, DDDDOCR_AUTOSTART_ENV, env));
    this.ddddocrPython =
      options.ddddocrPython ??
      readEnvWithFallback(DDDDOCR_PYTHON_ENV, DDDDOCR_PYTHON_ENV, env) ??
      "python3";
    const charset =
      options.ddddocrCharsetRange ??
      readEnvWithFallback(DDDDOCR_CHARSET_ENV, DDDDOCR_CHARSET_ENV, env);
    if (charset !== undefined && charset.trim() !== "") {
      this.ddddocrCharsetRange = charset.trim();
    }
    if (ddddocrUrl !== undefined && ddddocrUrl.trim() !== "") {
      this.ddddocrClient = new DdddOcrClient({
        baseUrl: ddddocrUrl.trim(),
        timeoutMs: this.ddddocrTimeoutMs
      });
    }
    const exec = options.exec ?? defaultExecCommand;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const agentBin = resolveAgentBrowserBin(options);
    const mcpBin = resolveChromeDevtoolsMcpBin(options);
    const uploadDirs = resolveBrowserUploadDirs(options);
    this.agent = new AgentBrowserUpstream({
      exec,
      bin: agentBin.bin,
      prefixArgs: agentBin.prefixArgs,
      browser: this.browser,
      ...(options.cdpUrl !== undefined ? { cdpUrl: options.cdpUrl } : {}),
      autoConnect: options.autoConnect !== false,
      session: options.session ?? "any-use",
      timeoutMs
    });
    this.mcp = new ChromeDevtoolsMcpUpstream({
      browser: this.browser,
      ...(options.mcpToolCaller !== undefined ? { caller: options.mcpToolCaller } : {}),
      ...(options.mcpCallerFactory !== undefined ? { callerFactory: options.mcpCallerFactory } : {}),
      command: mcpBin.command,
      args: mcpBin.args,
      prefixArgs: mcpBin.prefixArgs,
      ...(uploadDirs.length > 0 ? { uploadDirs } : {}),
      ...(options.auditLogPath !== undefined ? { auditLogPath: options.auditLogPath } : {}),
      ...(options.auditMaxBytes !== undefined ? { auditMaxBytes: options.auditMaxBytes } : {}),
      ...(options.auditStderr !== undefined ? { auditStderr: options.auditStderr } : {}),
      ...(options.onAuditEvent !== undefined ? { onAuditEvent: options.onAuditEvent } : {}),
      ...(options.onChromeConnectStart !== undefined
        ? { onConnectStart: options.onChromeConnectStart }
        : {}),
      ...(options.callerIdentity !== undefined ? { callerIdentity: options.callerIdentity } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      exec,
      timeoutMs,
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.downloadPollIntervalMs !== undefined
        ? { downloadPollIntervalMs: options.downloadPollIntervalMs }
        : {}),
      onTargetChange: (target) => this.emitTargetChange(target)
    });
    this.clock = { now: options.now ?? (() => Date.now()), sleep: options.sleep ?? defaultSleep };
  }

  private async detect(): Promise<BrowserUpstreamDetection> {
    if (this.detectionPromise === undefined) {
      const pending = (async (): Promise<BrowserUpstreamDetection> => {
        if (this.opts.detect !== undefined) return this.opts.detect();
        const [agentBrowser, chromeDevtoolsMcp] = await Promise.all([this.agent.available(), this.mcp.available()]);
        return { agentBrowser, chromeDevtoolsMcp };
      })().then(
        (result) => {
          const selected = this.selectUpstream(result);
          const selectedInstalled =
            selected === "agent-browser" ? result.agentBrowser : result.chromeDevtoolsMcp;
          if (!selectedInstalled && this.detectionPromise === pending) {
            this.detectionPromise = undefined;
          }
          return result;
        },
        (error) => {
          if (this.detectionPromise === pending) {
            this.detectionPromise = undefined;
          }
          throw error;
        }
      );
      this.detectionPromise = pending;
    }
    return this.detectionPromise;
  }

  private selectUpstream(detection: BrowserUpstreamDetection): BrowserUpstreamKind {
    if (this.opts.upstream !== undefined) return this.opts.upstream;
    const envEngine = envOverride(this.opts.env, BROWSER_ENGINE_ENV, LEGACY_BROWSER_ENGINE_ENV);
    if (envEngine === "agent-browser" || envEngine === "chrome-devtools-mcp") return envEngine;
    if (this.opts.mcpToolCaller !== undefined) return "chrome-devtools-mcp";
    // Hot-path default: prefer the persistent chrome-devtools-mcp stdio MCP
    // channel (one long-lived child + autoConnect) over spawning the
    // agent-browser CLI per step. Explicit overrides and fallbacks still work.
    if (detection.chromeDevtoolsMcp) return "chrome-devtools-mcp";
    if (detection.agentBrowser) return "agent-browser";
    return "chrome-devtools-mcp";
  }

  private async requireAdapter(): Promise<AgentBrowserUpstream | ChromeDevtoolsMcpUpstream> {
    const detection = await this.detect();
    const kind = this.selectUpstream(detection);
    const installed = kind === "agent-browser" ? detection.agentBrowser : detection.chromeDevtoolsMcp;
    if (!installed) {
      throw new AnyError("unsupported_capability", `Browser upstream "${kind}" is not available on this machine.`, {
        hint: BROWSER_INSTALL_HINT
      });
    }
    return kind === "agent-browser" ? this.agent : this.mcp;
  }

  async capabilities(): Promise<BrowserDriverCapabilities> {
    const detection = await this.detect();
    const upstream = this.selectUpstream(detection);
    const installed = upstream === "agent-browser" ? detection.agentBrowser : detection.chromeDevtoolsMcp;
    const label = upstream === "agent-browser" ? "Vercel agent-browser CLI" : "Google chrome-devtools-mcp";
    return {
      snapshot: installed,
      act: installed,
      wait: installed,
      screenshot: installed,
      targets: installed,
      actions: [...ACT_KINDS],
      permissions: { installed, agentBrowser: detection.agentBrowser, chromeDevtoolsMcp: detection.chromeDevtoolsMcp },
      installed,
      upstream,
      notes: installed
        ? `Thin official wrapper around ${label} (bundled inside any-use); no self-built CDP/AX engine.`
        : `No official browser upstream installed. ${BROWSER_INSTALL_HINT}`
    };
  }

  async targets(): Promise<DriverTargetInfo[]> {
    return (await this.requireAdapter()).targets();
  }

  /** Subscribe to upstream-detected target changes (MCP notifications / URL-title changes). */
  onTargetChange(listener: (target?: string) => void): () => void {
    this.targetChangeListeners.add(listener);
    return () => {
      this.targetChangeListeners.delete(listener);
    };
  }

  private clearPostSnapshotFreshness(target?: string): void {
    if (target === undefined || target === "") {
      for (const stored of this.snapshots.values()) {
        delete stored.postSnapshotCapturedAt;
      }
      return;
    }
    const stored = this.snapshots.get(target);
    if (stored !== undefined) delete stored.postSnapshotCapturedAt;
  }

  private emitTargetChange(target?: string): void {
    this.clearPostSnapshotFreshness(target);
    for (const listener of this.targetChangeListeners) {
      try {
        listener(target);
      } catch {
        /* listener errors are isolated */
      }
    }
  }

  /** Diagnostics: bounded optimistic handle table footprint. */
  handleTableStats(): HandlePinTableStats {
    return this.handles.stats();
  }

  /** Normalized upload directories forwarded to the chrome-devtools-mcp upstream. */
  configuredUploadDirs(): readonly string[] {
    return this.mcp.configuredUploadDirs();
  }

  /** Full argument list used when spawning chrome-devtools-mcp over stdio. */
  mcpSpawnArgs(): string[] {
    return this.mcp.resolvedSpawnArgs();
  }

  handleCountFor(target: ParsedTarget): number {
    return this.handles.sizeFor(this.targetKey(this.requireTarget(target)));
  }

  private requireTarget(target: ParsedTarget): BrowserTarget {
    if (target.surface !== "browser") {
      throw new AnyError("invalid_argument", `BrowserDriver only supports browser targets, got surface "${target.surface}".`);
    }
    return target;
  }

  private targetKey(target: BrowserTarget): string {
    return `browser:${target.browser}:${target.tabId ?? ""}`;
  }

  private async ensureDdddOcrClient(): Promise<DdddOcrClient | null> {
    if (this.ddddocrClient !== undefined) return this.ddddocrClient;
    if (!this.ddddocrAutostart) return null;
    if (this.ddddocrStartPromise !== undefined) return this.ddddocrStartPromise;
    this.ddddocrStartPromise = (async () => {
      const sidecar = new DdddOcrSidecar({ python: this.ddddocrPython });
      try {
        const url = await sidecar.start();
        this.ddddocrSidecar = sidecar;
        this.ddddocrClient = new DdddOcrClient({
          baseUrl: url,
          timeoutMs: this.ddddocrTimeoutMs
        });
        return this.ddddocrClient;
      } catch {
        sidecar.close();
        return null;
      }
    })();
    return this.ddddocrStartPromise;
  }

  private async buildChallengeSolvers(
    target: BrowserTarget,
    automation: BrowserChallengeAutomation
  ): Promise<ChallengeSolver[]> {
    if (this.challengeSolverFactory !== undefined) {
      return this.challengeSolverFactory(target, automation);
    }
    const solvers: ChallengeSolver[] = [];
    solvers.push(new CloudflareChallengeSolver({ automation }));
    const client = await this.ensureDdddOcrClient();
    if (client !== null) {
      solvers.push(
        new DdddOcrSolver({
          client,
          automation,
          ...(this.ddddocrCharsetRange !== undefined
            ? { charsetRange: this.ddddocrCharsetRange }
            : {})
        })
      );
    }
    return solvers;
  }

  private sanitizeChallengeRequest(request: unknown): unknown {
    if (!isRecord(request)) return request;
    const copy: Record<string, unknown> = { ...request };
    for (const key of ["text", "expression", "value"]) {
      if (typeof copy[key] === "string") copy[key] = `[redacted:${copy[key].length}]`;
    }
    return copy;
  }

  private resolutionSummary(resolution: ChallengeResolutionResult): Record<string, unknown> {
    return {
      attempted: resolution.attempted,
      solved: resolution.solved,
      attempts: resolution.attempts,
      ...(resolution.solver !== undefined ? { solver: resolution.solver } : {}),
      ...(resolution.artifactPath !== undefined ? { artifactPath: resolution.artifactPath } : {})
    };
  }

  private async runChallengeResolution(
    browserTarget: BrowserTarget,
    operation: string,
    request: unknown,
    error: AnyError
  ): Promise<ChallengeResolutionResult> {
    const adapter = await this.requireAdapter();
    const automation = new BrowserChallengeAutomation(adapter, browserTarget, {
      sleep: this.clock.sleep,
      now: this.clock.now
    });
    const solvers = await this.buildChallengeSolvers(browserTarget, automation);
    const resolver = new ChallengeResolver({
      mode: "auto",
      solvers,
      maxAttempts: this.challengeMaxAttempts,
      now: this.clock.now,
      ...(this.challengeArtifactDir !== undefined
        ? { artifactDir: this.challengeArtifactDir }
        : {})
    });
    const targetText = formatTarget(browserTarget);
    return resolver.resolve({
      details: challengeDetailsFromError(error, targetText),
      target: targetText,
      operation,
      ...(request !== undefined ? { request: this.sanitizeChallengeRequest(request) } : {}),
      ...(this.opts.callerIdentity !== undefined ? { caller: this.opts.callerIdentity } : {})
    });
  }

  private async handleChallengeFailure(
    browserTarget: BrowserTarget,
    operation: string,
    request: unknown,
    error: unknown
  ): Promise<ChallengeResolutionResult | null> {
    if (!(error instanceof AnyError) || error.code !== "challenge_detected") return null;
    if (this.challengeCapture) {
      const evidenceDir = await this.captureChallengeEvidence(browserTarget, operation, request, error).catch(
        () => null
      );
      if (evidenceDir !== null) {
        const details = isRecord(error.details) ? { ...error.details } : {};
        details.evidenceDir = evidenceDir;
        (error as unknown as { details?: Record<string, unknown> }).details = details;
      }
    }
    if (this.challengePolicy !== "auto") return null;
    let resolution: ChallengeResolutionResult;
    try {
      resolution = await this.runChallengeResolution(browserTarget, operation, request, error);
    } catch (runError) {
      resolution = {
        attempted: true,
        solved: false,
        attempts: [
          {
            solver: "browser",
            attempt: 1,
            solved: false,
            reason: runError instanceof Error ? runError.message : "challenge resolution setup failed",
            durationMs: 0
          }
        ]
      };
    }
    if (resolution.solved) return resolution;
    throw withChallengeResolutionDetails(error, resolution);
  }

  private async captureChallengeEvidence(
    browserTarget: BrowserTarget,
    operation: string,
    request: unknown,
    error: AnyError
  ): Promise<string | null> {
    if (!this.challengeArtifactDir) return null;
    const adapter = await this.requireAdapter();
    const automation = new BrowserChallengeAutomation(adapter, browserTarget, {
      sleep: this.clock.sleep,
      now: this.clock.now
    });
    const inspection = await automation.inspect().catch(() => null);
    const screenshot = await automation.screenshotBase64();
    const html = await automation.readPageHtml();
    const nowMs = this.clock.now();
    const iso = new Date(nowMs).toISOString();
    const targetText = formatTarget(browserTarget);
    const details = challengeDetailsFromError(error, targetText);
    const timestamp = iso.replace(/[:.]/g, "-");
    const hash = createHash("sha1")
      .update(`${targetText}|${operation}|${details.url}|${details.detectedAt}`)
      .digest("hex")
      .slice(0, 8);
    const dir = join(this.challengeArtifactDir, `challenge-evidence-${timestamp}-${hash}`);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "context.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          capturedAt: iso,
          target: targetText,
          operation,
          request: this.sanitizeChallengeRequest(request),
          details
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      join(dir, "meta.json"),
      JSON.stringify(
        {
          url: details.url,
          title: details.title,
          target: targetText,
          viewport: inspection?.viewport ?? null,
          userAgent: inspection?.userAgent ?? null,
          language: inspection?.language ?? null,
          capturedAt: iso
        },
        null,
        2
      ),
      "utf8"
    );
    if (screenshot !== null) {
      await writeFile(join(dir, "screenshot.png"), Buffer.from(screenshot, "base64"));
    }
    if (html !== null) {
      await writeFile(join(dir, "page.html"), html, "utf8");
    }
    if (inspection !== null) {
      await writeFile(join(dir, "probe.json"), JSON.stringify(inspection, null, 2), "utf8");
    }
    return dir;
  }

  private async retryAfterResolution<T>(
    resolution: ChallengeResolutionResult,
    retry: () => Promise<T>
  ): Promise<T> {
    try {
      return await retry();
    } catch (error) {
      if (error instanceof AnyError && error.code === "challenge_detected") {
        throw withChallengeResolutionDetails(error, resolution);
      }
      throw error;
    }
  }

  restoreSnapshotState(
    target: ParsedTarget,
    opts: SnapshotRequestOptions,
    result: SnapshotBuildResult
  ): void {
    const browserTarget = this.requireTarget(target);
    const key = this.targetKey(browserTarget);
    const existing = this.snapshots.get(key);
    const refMap = new Map<string, string>();
    for (const entry of result.state.entries) {
      if (entry.ref !== undefined) {
        refMap.set(entry.ref, entry.key ?? entry.ref.replace(/^@/, ""));
      }
    }
    const refNodes = new Map<string, A11yNode>();
    for (const entry of result.state.entries) {
      if (entry.ref === undefined) continue;
      refNodes.set(entry.ref, {
        role: entry.role,
        ...(entry.name !== undefined ? { name: entry.name } : {}),
        ...(entry.key !== undefined ? { key: entry.key } : {}),
        ...(entry.rect !== undefined ? { rect: { ...entry.rect } } : {})
      });
    }
    // Drop rawText from a possibly different filter variant; a mismatched
    // baseline must never be used to apply upstream delta observations.
    this.snapshots.set(key, {
      state: result.state,
      nodes: existing?.nodes ?? [],
      refMap,
      options: snapshotBuildOptions(opts)
    });
    this.handles.replace(key, handlePinsWithNodes(result.state.entries, refNodes));
  }

  async snapshot(target: ParsedTarget, opts: SnapshotRequestOptions = {}): Promise<SnapshotBuildResult> {
    const browserTarget = this.requireTarget(target);
    try {
      return await this.snapshotCore(browserTarget, opts);
    } catch (error) {
      const resolution = await this.handleChallengeFailure(browserTarget, "snapshot", opts, error);
      if (resolution === null) throw error;
      return await this.retryAfterResolution(resolution, () => this.snapshotCore(browserTarget, opts));
    }
  }

  private async snapshotCore(browserTarget: BrowserTarget, opts: SnapshotRequestOptions = {}): Promise<SnapshotBuildResult> {
    const key = this.targetKey(browserTarget);
    const stored = this.snapshots.get(key);
    // Fast path after act/batch: when an interactive (-i) snapshot immediately
    // follows an act that already returned a fresh postSnapshot tree, rebuild
    // the requested filtered view locally without another upstream round-trip.
    if (
      opts.interactive === true &&
      opts.fullTree !== true &&
      opts.noCache !== true &&
      stored !== undefined &&
      stored.nodes.length > 0 &&
      stored.postSnapshotCapturedAt !== undefined &&
      this.clock.now() - stored.postSnapshotCapturedAt <= POST_SNAPSHOT_REUSE_TTL_MS
    ) {
      const result = buildSnapshot(stored.nodes, opts);
      const refMap = refMapFor(result, stored.nodes);
      this.snapshots.set(key, {
        state: result.state,
        nodes: stored.nodes,
        refMap,
        ...(stored.rawText !== undefined ? { rawText: stored.rawText } : {}),
        postSnapshotCapturedAt: stored.postSnapshotCapturedAt,
        options: snapshotBuildOptions(opts)
      });
      this.handles.replace(key, handlePinsFor(result, stored.nodes));
      return result;
    }
    const adapter = await this.requireAdapter();
    const { result, nodes, rawText } = await adapter.snapshot(browserTarget, opts);
    const refMap = refMapFor(result, nodes);
    this.snapshots.set(key, {
      state: result.state,
      nodes,
      refMap,
      ...(rawText !== undefined ? { rawText } : {}),
      options: snapshotBuildOptions(opts)
    });
    this.handles.replace(key, handlePinsFor(result, nodes));
    return result;
  }

  private resolveRef(target: BrowserTarget, ref: string): string {
    if (!ref.startsWith("@")) return ref;
    const key = this.targetKey(target);
    const pinned = this.handles.get(key, ref);
    if (pinned !== null) {
      const stable = pinned.uid ?? pinned.key;
      if (stable !== undefined && stable !== "") return stable;
    }
    const found = this.snapshots.get(key)?.refMap.get(ref);
    if (found === undefined) {
      throw new AnyError("stale_ref", `Ref ${ref} is not in the latest snapshot for ${key}.`, {
        hint: "Take a fresh snapshot and use a current @eN ref."
      });
    }
    return found;
  }

  private async snapshotAndPin(
    adapter: AgentBrowserUpstream | ChromeDevtoolsMcpUpstream,
    target: BrowserTarget,
    key: string,
    stored: StoredBrowserSnapshot | undefined,
    opts: SnapshotRequestOptions = {}
  ): Promise<SnapshotBuildResult> {
    const options = stored?.options ?? snapshotBuildOptions(opts);
    const fresh = await adapter.snapshot(target, { ...options });
    const built = buildSnapshot(fresh.nodes, {
      ...options,
      ...(stored !== undefined ? { previous: stored.state } : {})
    });
    const rawText = fresh.rawText ?? stored?.rawText;
    this.snapshots.set(key, {
      state: built.state,
      nodes: fresh.nodes,
      refMap: refMapFor(built, fresh.nodes),
      ...(rawText !== undefined ? { rawText } : {}),
      options
    });
    this.handles.replace(key, handlePinsFor(built, fresh.nodes));
    return built;
  }

  /**
   * On an explicit upstream stale_ref/not_found with sideEffectDelivered:"no",
   * rescan once and retry ONLY when the original ref resolved to a named
   * control whose role+name is unique. Never replays ambiguous/maybe effects.
   */
  private async recoverStaleRef(
    adapter: AgentBrowserUpstream | ChromeDevtoolsMcpUpstream,
    browserTarget: BrowserTarget,
    req: ActRequest,
    upstreamRef: string | undefined,
    error: unknown,
    stored: StoredBrowserSnapshot | undefined
  ): Promise<{
    rawResult: ActResult & BrowserActInternal;
    req: ActRequest;
    recovery: NonNullable<ActResult["recovery"]>;
  } | null> {
    if (!(error instanceof AnyError)) return null;
    if (error.code !== "stale_ref" && error.code !== "not_found") return null;
    if (error.sideEffectDelivered !== "no") return null;
    if (!req.ref || !SAFE_STALE_REF_RECOVERY_KINDS.has(req.kind)) return null;
    const key = this.targetKey(browserTarget);
    const normalizedRef = req.ref.startsWith("@") ? req.ref : `@${req.ref}`;
    const pinned = this.handles.get(key, normalizedRef);
    if (pinned === null || pinned.role === "" || pinned.name === undefined || pinned.name === "") return null;
    if (this.handles.countByRoleAndName(key, pinned.role, pinned.name) !== 1) return null;
    if (DESTRUCTIVE_CONTROL_NAME_RE.test(pinned.name)) return null;

    // One lightweight rescan to validate the handle table.
    await this.snapshotAndPin(adapter, browserTarget, key, stored);
    const next = this.handles.uniqueByRoleAndName(key, pinned.role, pinned.name);
    if (next === null) return null;
    const nextUpstream = next.uid ?? next.key;
    if (nextUpstream === undefined || nextUpstream === "") return null;
    const retryReq: ActRequest = { ...req, ref: next.ref };
    const freshStored = this.snapshots.get(key);
    const rawResult = (await adapter.act(
      browserTarget,
      retryReq,
      nextUpstream,
      freshStored?.rawText !== undefined ? { previousText: freshStored.rawText } : undefined,
    )) as ActResult & BrowserActInternal;
    if (req.ref !== next.ref) retryReq.ref = req.ref;
    void upstreamRef;
    return {
      rawResult: { ...rawResult, ref: req.ref },
      req: retryReq,
      recovery: {
        staleRef: {
          rescanned: true,
          retried: true,
          fromRef: normalizedRef,
          ref: next.ref
        }
      }
    };
  }

  async act(target: ParsedTarget, req: ActRequest): Promise<ActResult> {
    const browserTarget = this.requireTarget(target);
    try {
      return await this.actCore(browserTarget, req);
    } catch (error) {
      const resolution = await this.handleChallengeFailure(browserTarget, `act:${req.kind}`, req, error);
      if (resolution === null) throw error;
      if (CHALLENGE_REPLAY_SAFE_ACT_KINDS.has(req.kind)) {
        return await this.retryAfterResolution(resolution, () => this.actCore(browserTarget, req));
      }
      const originalDetails =
        error instanceof AnyError && isRecord(error.details) ? error.details : {};
      throw new AnyError(
        "challenge_resolved",
        `Human verification resolved automatically; original "${req.kind}" was not replayed to avoid duplicate side effects.`,
        {
          retryable: true,
          sideEffectDelivered: "no",
          hint: "Take a fresh snapshot and re-issue the action only if it is still needed.",
          details: {
            ...originalDetails,
            challengeResolution: this.resolutionSummary(resolution)
          }
        }
      );
    }
  }

  private async actCore(target: ParsedTarget, req: ActRequest): Promise<ActResult> {
    const browserTarget = this.requireTarget(target);
    const adapter = await this.requireAdapter();
    const key = this.targetKey(browserTarget);
    const stored = this.snapshots.get(key);
    const started = this.clock.now();
    const upstreamRef = req.ref !== undefined ? this.resolveRef(browserTarget, req.ref) : undefined;
    const normalizedRef = req.ref !== undefined ? (req.ref.startsWith("@") ? req.ref : `@${req.ref}`) : undefined;
    const targetEntry =
      normalizedRef !== undefined && stored !== undefined
        ? stored.state.entries.find((entry) => entry.ref === normalizedRef)
        : undefined;
    const findNodeByKey = (list: readonly A11yNode[], targetKey: string): A11yNode | undefined => {
      for (const node of list) {
        if (node.key === targetKey) return node;
        if (node.children !== undefined) {
          const found = findNodeByKey(node.children, targetKey);
          if (found !== undefined) return found;
        }
      }
      return undefined;
    };
    const targetNode =
      req.ref !== undefined && stored !== undefined
        ? (upstreamRef !== undefined ? findNodeByKey(stored.nodes, upstreamRef) : undefined) ??
          indexInteractiveRefs(stored.nodes).get(normalizedRef as string)
        : undefined;
    const resolvedRole = targetEntry?.role ?? targetNode?.role;
    const actContext = {
      ...(stored?.rawText !== undefined ? { previousText: stored.rawText } : {}),
      ...(stored !== undefined && stored.nodes.length > 0 ? { previousNodes: stored.nodes } : {}),
      ...(targetNode?.editable === true ? { targetNodeEditable: true } : {}),
      ...(resolvedRole !== undefined ? { targetNodeRole: resolvedRole } : {})
    };
    let activeReq = req;
    let activeUpstreamRef = upstreamRef;
    let rawResult: ActResult & BrowserActInternal;
    let recovery: ActResult["recovery"] | undefined;
    try {
      rawResult = (await adapter.act(
        browserTarget,
        activeReq,
        activeUpstreamRef,
        Object.keys(actContext).length > 0 ? actContext : undefined,
      )) as ActResult & BrowserActInternal;
    } catch (error) {
      const recovered = await this.recoverStaleRef(adapter, browserTarget, activeReq, activeUpstreamRef, error, stored);
      if (recovered === null) throw error;
      rawResult = recovered.rawResult;
      activeReq = recovered.req;
      recovery = recovered.recovery;
      activeUpstreamRef = undefined;
      void activeUpstreamRef;
    }
    const upstreamMs = Math.max(0, this.clock.now() - started);
    const {
      postSnapshotNodes,
      postSnapshotRawText,
      postSnapshotUnchanged,
      ...publicResult
    } = rawResult;
    let out: ActResult = {
      ...publicResult,
      ...(postSnapshotUnchanged === true ? { snapshotUnchanged: true } : {}),
      ...(recovery !== undefined ? { recovery } : {})
    };
    // "No change" / unchanged replies carry no tree and must never clobber
    // the cached ref table. Only a usable post-action tree refreshes it.
    if (postSnapshotNodes !== undefined && postSnapshotNodes.length > 0) {
      const prevOpts = stored?.options;
      const hadFilters =
        prevOpts?.interactive === true ||
        (prevOpts?.query !== undefined && prevOpts.query !== "") ||
        prevOpts?.maxNodes !== undefined ||
        prevOpts?.maxDepth !== undefined;
      const options = hadFilters ? {} : (prevOpts ?? {});
      let built = buildSnapshot(postSnapshotNodes, {
        ...options,
        ...(!hadFilters && stored !== undefined ? { previous: stored.state } : {})
      });
      let addedRefs: ActResult["addedRefs"];
      if (
        activeReq.kind === "click" &&
        activeReq.skipPostSnapshot !== true &&
        activeReq.revealDiff !== false &&
        stored !== undefined
      ) {
        const diff = computeAddedInteractiveRefs(stored.state, built);
        if (Object.keys(diff.addedRefs).length > 0) {
          addedRefs = diff.addedRefs;
          built = { ...built, text: diff.annotatedText };
        }
      }
      const rawText = postSnapshotRawText ?? stored?.rawText;
      this.snapshots.set(key, {
        state: built.state,
        nodes: postSnapshotNodes,
        refMap: refMapFor(built, postSnapshotNodes),
        ...(rawText !== undefined ? { rawText } : {}),
        postSnapshotCapturedAt: this.clock.now(),
        options
      });
      this.handles.replace(key, handlePinsFor(built, postSnapshotNodes));
      out = { ...out, snapshot: built, ...(addedRefs !== undefined ? { addedRefs } : {}) };
    } else if (postSnapshotUnchanged !== true) {
      this.clearPostSnapshotFreshness(key);
    }
    const totalMs = Math.max(0, this.clock.now() - started);
    void activeReq;
    return { ...out, timingsMs: { total: totalMs, upstream: upstreamMs } };
  }

  async wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult> {
    const browserTarget = this.requireTarget(target);
    try {
      return await this.waitCore(browserTarget, req);
    } catch (error) {
      const resolution = await this.handleChallengeFailure(browserTarget, "wait", req, error);
      if (resolution === null) throw error;
      return await this.retryAfterResolution(resolution, () => this.waitCore(browserTarget, req));
    }
  }

  private async waitCore(browserTarget: BrowserTarget, req: WaitRequest): Promise<WaitResult> {
    const adapter = await this.requireAdapter();
    this.clearPostSnapshotFreshness(this.targetKey(browserTarget));
    return adapter.wait(browserTarget, req, this.clock);
  }

  async screenshot(target: ParsedTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    const browserTarget = this.requireTarget(target);
    try {
      return await this.screenshotCore(browserTarget, req);
    } catch (error) {
      const resolution = await this.handleChallengeFailure(browserTarget, "screenshot", req, error);
      if (resolution === null) throw error;
      return await this.retryAfterResolution(resolution, () => this.screenshotCore(browserTarget, req));
    }
  }

  private async screenshotCore(browserTarget: BrowserTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    const adapter = await this.requireAdapter();
    if (req.annotate === true && adapter === this.mcp) {
      const stored = this.snapshots.get(this.targetKey(browserTarget));
      const annotateRefs = (stored?.state.entries ?? [])
        .filter((entry) => entry.ref !== undefined)
        .map((entry) => ({
          ref: entry.ref as string,
          ...(entry.key !== undefined ? { key: entry.key } : {}),
          ...(entry.rect !== undefined ? { rect: { ...entry.rect } } : {})
        }));
      return this.mcp.screenshot(browserTarget, req, annotateRefs);
    }
    return adapter.screenshot(browserTarget, req);
  }

  async close(): Promise<void> {
    this.snapshots.clear();
    this.handles.clear();
    this.targetChangeListeners.clear();
    this.ddddocrSidecar?.close();
    this.ddddocrSidecar = undefined;
    this.ddddocrClient = undefined;
    this.ddddocrStartPromise = undefined
    await this.mcp.close();
  }
}

export function createBrowserDriver(options: BrowserDriverOptions = {}): BrowserDriver {
  return new BrowserDriver(options);
}
