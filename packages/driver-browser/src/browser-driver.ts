import {
  ACT_KINDS, OmniError, assertNoChallengeDeep, defaultSleep, indexInteractiveRefs, type ActRequest, type ActResult, type BrowserTarget, type DriverCapabilities,
  type DriverTargetInfo, type OmniDriver, type ParsedTarget, type ScreenshotRequest, type ScreenshotResult, type SnapshotBuildResult, type SnapshotRequestOptions, type WaitRequest, type WaitResult
} from "@omni-use/core";
import { AgentBrowserUpstream } from "./agent-browser.js";
import { ChromeDevtoolsMcpUpstream } from "./chrome-devtools-mcp.js";
import { defaultExecCommand, type ExecCommandFn, type McpToolCaller, type WaitClock } from "./common.js";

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
  exec?: ExecCommandFn;
  mcpToolCaller?: McpToolCaller;
  mcpCommand?: string;
  mcpArgs?: string[];
  detect?: () => BrowserUpstreamDetection | Promise<BrowserUpstreamDetection>;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const BROWSER_INSTALL_HINT =
  "Install an official browser upstream: `npm i -g agent-browser` (default) or run `npx -y chrome-devtools-mcp@latest --autoConnect`. " +
  "Then enable remote debugging in Chrome/Edge at chrome://inspect/#remote-debugging (or pass cdpUrl / --cdp <url>).";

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
  private readonly refMaps = new Map<string, Map<string, string>>();
  private detectionPromise?: Promise<BrowserUpstreamDetection>;

  constructor(options: BrowserDriverOptions = {}) {
    this.opts = options; this.browser = options.browser ?? "chrome"; const exec = options.exec ?? defaultExecCommand;
    const timeoutMs = options.timeoutMs ?? 30_000; this.agent = new AgentBrowserUpstream({
      exec, bin: options.agentBrowserBin ?? "agent-browser", browser: this.browser, ...(options.cdpUrl !== undefined ? { cdpUrl: options.cdpUrl } : {}), autoConnect: options.autoConnect !== false, session: options.session ?? "omni-use", timeoutMs
    }); this.mcp = new ChromeDevtoolsMcpUpstream({
      browser: this.browser, ...(options.mcpToolCaller !== undefined ? { caller: options.mcpToolCaller } : {}), command: options.mcpCommand ?? "npx", args: options.mcpArgs ?? ["-y", "chrome-devtools-mcp@latest", "--autoConnect"], exec, timeoutMs
    }); this.clock = { now: options.now ?? (() => Date.now()), sleep: options.sleep ?? defaultSleep };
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
    if (this.opts.mcpToolCaller !== undefined) return "chrome-devtools-mcp";
    if (detection.agentBrowser) return "agent-browser";
    if (detection.chromeDevtoolsMcp) return "chrome-devtools-mcp";
    return "agent-browser";
  }

  private async requireAdapter(): Promise<AgentBrowserUpstream | ChromeDevtoolsMcpUpstream> {
    const detection = await this.detect(); const kind = this.selectUpstream(detection);
    const installed = kind === "agent-browser" ? detection.agentBrowser : detection.chromeDevtoolsMcp; if (!installed) {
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
    const label = upstream === "agent-browser" ? "Vercel agent-browser CLI" : "Google chrome-devtools-mcp"; return {
      snapshot: installed, act: installed, wait: installed, screenshot: installed, targets: installed, actions: [...ACT_KINDS], permissions: { installed, agentBrowser: detection.agentBrowser, chromeDevtoolsMcp: detection.chromeDevtoolsMcp }, installed, upstream, notes: installed
        ? `Thin official wrapper around ${label}; no self-built CDP/AX engine.`
        : `No official browser upstream installed. ${BROWSER_INSTALL_HINT}`
    };
  }

  async targets(): Promise<DriverTargetInfo[]> { return (await this.requireAdapter()).targets(); }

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
    const { result, nodes } = await adapter.snapshot(browserTarget, opts);
    const map = new Map<string, string>();
    const refNodes = indexInteractiveRefs(nodes);
    for (const [ref, info] of Object.entries(result.refs)) map.set(ref, info.key ?? refNodes.get(ref)?.key ?? ref.replace(/^@/, ""));
    this.refMaps.set(this.targetKey(browserTarget), map);
    return result;
  }

  private resolveRef(target: BrowserTarget, ref: string): string {
    if (!ref.startsWith("@")) return ref; const found = this.refMaps.get(this.targetKey(target))?.get(ref); if (found === undefined) {
      throw new OmniError("stale_ref", `Ref ${ref} is not in the latest snapshot for ${this.targetKey(target)}.`, {
        hint: "Take a fresh snapshot and use a current @eN ref."
      });
    }
    return found.replace(/^@/, "");
  }

  async act(target: ParsedTarget, req: ActRequest): Promise<ActResult> {
    const browserTarget = this.requireTarget(target);
    const adapter = await this.requireAdapter();
    const upstreamRef = req.ref !== undefined ? this.resolveRef(browserTarget, req.ref) : undefined
    const result = await adapter.act(browserTarget, req, upstreamRef); assertNoChallengeDeep(result.message, result.data); return result;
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

  async close(): Promise<void> { await this.mcp.close(); }
}

export function createBrowserDriver(options: BrowserDriverOptions = {}): BrowserDriver { return new BrowserDriver(options); }
