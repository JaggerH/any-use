import {
  ACT_KINDS,
  OmniError,
  buildSnapshot,
  resolveBundledNodeBin,
  type A11yNode,
  type ActRequest,
  type ActResult,
  type BrowserTarget,
  type DriverCapabilities,
  type DriverTargetInfo,
  type OmniDriver,
  type ParsedTarget,
  type ScreenshotRequest,
  type ScreenshotResult,
  type SnapshotBuildResult,
  type SnapshotRequestOptions,
  type SnapshotState,
  type WaitRequest,
  type WaitResult
} from "@omni-use/core";
import { isAbsolute, resolve } from "node:path";
import { AgentBrowserUpstream } from "./agent-browser.js";
import { ChromeDevtoolsMcpUpstream } from "./chrome-devtools-mcp.js";
import {
  defaultExecCommand,
  defaultSleep,
  indexInteractiveRefs,
  type ExecCommandFn,
  type McpToolCaller,
  type WaitClock
} from "./common.js";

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
  mcpCallerFactory?: () => Promise<McpToolCaller & { close(): Promise<void> }>;
  mcpCommand?: string;
  mcpArgs?: string[];
  mcpPrefixArgs?: string[];
  env?: NodeJS.ProcessEnv;
  detect?: () => BrowserUpstreamDetection | Promise<BrowserUpstreamDetection>;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const BROWSER_INSTALL_HINT =
  "Official upstream engines (Vercel `agent-browser` CLI and Google `chrome-devtools-mcp`) are bundled inside omni-use, so no separate global install is required. " +
  "Enable remote debugging in Chrome/Edge at chrome://inspect/#remote-debugging (or pass cdpUrl / --cdp <url>). " +
  "Optional PATH overrides/fallbacks: install `npm i -g agent-browser` or run `npx -y chrome-devtools-mcp@latest --autoConnect`.";

const DEFAULT_MCP_ARGS = ["-y", "chrome-devtools-mcp@latest", "--autoConnect"];
const AGENT_BROWSER_BIN_ENV = "OMNI_USE_AGENT_BROWSER_BIN";
const CHROME_DEVTOOLS_MCP_BIN_ENV = "OMNI_USE_CHROME_DEVTOOLS_MCP_BIN";

function envOverride(env: NodeJS.ProcessEnv | undefined, name: string): string | undefined {
  const raw = env?.[name];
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
  const envBin = envOverride(options.env ?? process.env, AGENT_BROWSER_BIN_ENV);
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

export function resolveChromeDevtoolsMcpBin(
  options: Pick<BrowserDriverOptions, "mcpCommand" | "mcpArgs" | "mcpPrefixArgs" | "exec" | "env"> = {}
): ResolvedChromeDevtoolsMcp {
  if (options.mcpCommand !== undefined || options.mcpArgs !== undefined) {
    return {
      command: options.mcpCommand ?? "npx",
      args: options.mcpArgs ?? DEFAULT_MCP_ARGS,
      prefixArgs: options.mcpPrefixArgs ?? [],
      bundled: false
    };
  }
  const envBin = envOverride(options.env ?? process.env, CHROME_DEVTOOLS_MCP_BIN_ENV);
  if (envBin !== undefined) {
    const spec = commandSpec(envBin, ["--autoConnect"]);
    return { command: spec.command, args: spec.args, prefixArgs: spec.prefixArgs, bundled: false };
  }
  if (options.exec === undefined) {
    const bundled = resolveBundledNodeBin(
      "chrome-devtools-mcp",
      "out/Default/gen/src/bin/chrome-devtools-mcp.js",
      import.meta.url
    );
    if (bundled !== undefined) {
      return { command: bundled.command, args: ["--autoConnect"], prefixArgs: bundled.prefixArgs, bundled: true };
    }
  }
  return { command: "npx", args: DEFAULT_MCP_ARGS, prefixArgs: [], bundled: false };
}

interface StoredBrowserSnapshot {
  state: SnapshotState;
  nodes: A11yNode[];
  refMap: Map<string, string>;
  rawText?: string;
  options: Pick<SnapshotRequestOptions, "interactive" | "query" | "maxNodes" | "maxDepth">;
}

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

/**
 * Thin OmniDriver for the browser surface. It owns no CDP/AX engine: every
 * observation and action is delegated to an official upstream (`agent-browser`
 * CLI or Google `chrome-devtools-mcp`), then normalized into omni-use types.
 */
export class BrowserDriver implements OmniDriver {
  readonly surface = "browser" as const;
  readonly name = "browser";
  private readonly browser: "chrome" | "edge";
  private readonly agent: AgentBrowserUpstream;
  private readonly mcp: ChromeDevtoolsMcpUpstream;
  private readonly clock: WaitClock;
  private readonly opts: BrowserDriverOptions;
  private readonly snapshots = new Map<string, StoredBrowserSnapshot>();
  private detectionPromise?: Promise<BrowserUpstreamDetection>;

  constructor(options: BrowserDriverOptions = {}) {
    this.opts = options;
    this.browser = options.browser ?? "chrome";
    const exec = options.exec ?? defaultExecCommand;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const agentBin = resolveAgentBrowserBin(options);
    const mcpBin = resolveChromeDevtoolsMcpBin(options);
    this.agent = new AgentBrowserUpstream({
      exec,
      bin: agentBin.bin,
      prefixArgs: agentBin.prefixArgs,
      browser: this.browser,
      ...(options.cdpUrl !== undefined ? { cdpUrl: options.cdpUrl } : {}),
      autoConnect: options.autoConnect !== false,
      session: options.session ?? "omni-use",
      timeoutMs
    });
    this.mcp = new ChromeDevtoolsMcpUpstream({
      browser: this.browser,
      ...(options.mcpToolCaller !== undefined ? { caller: options.mcpToolCaller } : {}),
      ...(options.mcpCallerFactory !== undefined ? { callerFactory: options.mcpCallerFactory } : {}),
      command: mcpBin.command,
      args: mcpBin.args,
      prefixArgs: mcpBin.prefixArgs,
      exec,
      timeoutMs
    });
    this.clock = { now: options.now ?? (() => Date.now()), sleep: options.sleep ?? defaultSleep };
  }

  private async detect(): Promise<BrowserUpstreamDetection> {
    if (this.detectionPromise === undefined) {
      this.detectionPromise = (async (): Promise<BrowserUpstreamDetection> => {
        if (this.opts.detect !== undefined) return this.opts.detect();
        const [agentBrowser, chromeDevtoolsMcp] = await Promise.all([this.agent.available(), this.mcp.available()]);
        return { agentBrowser, chromeDevtoolsMcp };
      })();
    }
    return this.detectionPromise;
  }

  private selectUpstream(detection: BrowserUpstreamDetection): BrowserUpstreamKind {
    if (this.opts.upstream !== undefined) return this.opts.upstream;
    const envEngine = envOverride(this.opts.env, "OMNI_USE_BROWSER_ENGINE");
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
      throw new OmniError("unsupported_capability", `Browser upstream "${kind}" is not available on this machine.`, {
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
        ? `Thin official wrapper around ${label} (bundled inside omni-use); no self-built CDP/AX engine.`
        : `No official browser upstream installed. ${BROWSER_INSTALL_HINT}`
    };
  }

  async targets(): Promise<DriverTargetInfo[]> {
    return (await this.requireAdapter()).targets();
  }

  private requireTarget(target: ParsedTarget): BrowserTarget {
    if (target.surface !== "browser") {
      throw new OmniError("invalid_argument", `BrowserDriver only supports browser targets, got surface "${target.surface}".`);
    }
    return target;
  }

  private targetKey(target: BrowserTarget): string {
    return `browser:${target.browser}:${target.tabId ?? ""}`;
  }

  async snapshot(target: ParsedTarget, opts: SnapshotRequestOptions = {}): Promise<SnapshotBuildResult> {
    const browserTarget = this.requireTarget(target);
    const adapter = await this.requireAdapter();
    const { result, nodes, rawText } = await adapter.snapshot(browserTarget, opts);
    const key = this.targetKey(browserTarget);
    const refMap = refMapFor(result, nodes);
    this.snapshots.set(key, {
      state: result.state,
      nodes,
      refMap,
      ...(rawText !== undefined ? { rawText } : {}),
      options: snapshotBuildOptions(opts)
    });
    return result;
  }

  private resolveRef(target: BrowserTarget, ref: string): string {
    if (!ref.startsWith("@")) return ref;
    const found = this.snapshots.get(this.targetKey(target))?.refMap.get(ref);
    if (found === undefined) {
      throw new OmniError("stale_ref", `Ref ${ref} is not in the latest snapshot for ${this.targetKey(target)}.`, {
        hint: "Take a fresh snapshot and use a current @eN ref."
      });
    }
    return found;
  }

  async act(target: ParsedTarget, req: ActRequest): Promise<ActResult> {
    const browserTarget = this.requireTarget(target);
    const adapter = await this.requireAdapter();
    const key = this.targetKey(browserTarget);
    const stored = this.snapshots.get(key);
    const started = this.clock.now();
    const upstreamRef = req.ref !== undefined ? this.resolveRef(browserTarget, req.ref) : undefined;
    const rawResult = (await adapter.act(
      browserTarget,
      req,
      upstreamRef,
      stored?.rawText !== undefined ? { previousText: stored.rawText } : undefined,
    )) as ActResult & BrowserActInternal;
    const upstreamMs = Math.max(0, this.clock.now() - started);
    const {
      postSnapshotNodes,
      postSnapshotRawText,
      postSnapshotUnchanged: _postSnapshotUnchanged,
      ...publicResult
    } = rawResult;
    void _postSnapshotUnchanged;
    let out: ActResult = publicResult;
    // "No change" / unchanged replies carry no tree and must never clobber
    // the cached ref table. Only a usable post-action tree refreshes it.
    if (postSnapshotNodes !== undefined && postSnapshotNodes.length > 0) {
      const options = stored?.options ?? {};
      const built = buildSnapshot(postSnapshotNodes, {
        ...options,
        ...(stored !== undefined ? { previous: stored.state } : {})
      });
      const rawText = postSnapshotRawText ?? stored?.rawText;
      this.snapshots.set(key, {
        state: built.state,
        nodes: postSnapshotNodes,
        refMap: refMapFor(built, postSnapshotNodes),
        ...(rawText !== undefined ? { rawText } : {}),
        options
      });
      out = { ...publicResult, snapshot: built };
    }
    const totalMs = Math.max(0, this.clock.now() - started);
    return { ...out, timingsMs: { total: totalMs, upstream: upstreamMs } };
  }

  async wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult> {
    const browserTarget = this.requireTarget(target);
    const adapter = await this.requireAdapter();
    return adapter.wait(browserTarget, req, this.clock);
  }

  async screenshot(target: ParsedTarget, req: ScreenshotRequest = {}): Promise<ScreenshotResult> {
    const browserTarget = this.requireTarget(target);
    const adapter = await this.requireAdapter();
    return adapter.screenshot(browserTarget, req);
  }

  async close(): Promise<void> {
    this.snapshots.clear();
    await this.mcp.close();
  }
}

export function createBrowserDriver(options: BrowserDriverOptions = {}): BrowserDriver {
  return new BrowserDriver(options);
}
