import * as C from "@omni-use/core";
import { badArg, compact, omniErr, unsupErr } from "@omni-use/core";
import { AgentBrowserUpstream } from "./agent-browser.js";
import { ChromeDevtoolsMcpUpstream } from "./chrome-devtools-mcp.js";

export type BrowserUpstreamKind = "agent-browser" | "chrome-devtools-mcp";
export interface BrowserUpstreamDetection {
  agentBrowser: boolean;
  chromeDevtoolsMcp: boolean;
}
export interface BrowserDriverCapabilities extends C.DriverCapabilities {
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
  exec?: C.ExecCommandFn;
  mcpToolCaller?: C.McpToolCaller;
  mcpCommand?: string;
  mcpArgs?: string[];
  detect?: () => BrowserUpstreamDetection | Promise<BrowserUpstreamDetection>;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const BROWSER_INSTALL_HINT =
  "Install `npm i -g agent-browser` (default) or `npx -y chrome-devtools-mcp@latest --autoConnect`, then enable chrome://inspect/#remote-debugging.";

export class BrowserDriver implements C.OmniDriver {
  readonly surface = "browser" as const;
  readonly name = "browser";
  private readonly agent: AgentBrowserUpstream;
  private readonly mcp: ChromeDevtoolsMcpUpstream;
  private readonly clock: C.WaitClock;
  private readonly refMaps = new Map<string, Map<string, string>>();
  private det?: Promise<BrowserUpstreamDetection>;

  constructor(private readonly opts: BrowserDriverOptions = {}) {
    const browser = opts.browser ?? "chrome";
    const exec = opts.exec ?? C.defaultExecCommand;
    const timeoutMs = opts.timeoutMs ?? 30_000;
    this.agent = new AgentBrowserUpstream(
      compact({
        exec,
        bin: opts.agentBrowserBin ?? "agent-browser",
        browser,
        cdpUrl: opts.cdpUrl,
        autoConnect: opts.autoConnect !== false,
        session: opts.session ?? "omni-use",
        timeoutMs,
      }),
    );
    this.mcp = new ChromeDevtoolsMcpUpstream(
      compact({
        browser,
        caller: opts.mcpToolCaller,
        command: opts.mcpCommand ?? "npx",
        args: opts.mcpArgs ?? ["-y", "chrome-devtools-mcp@latest", "--autoConnect"],
        exec,
        timeoutMs,
      }),
    );
    this.clock = { now: opts.now ?? (() => Date.now()), sleep: opts.sleep ?? C.defaultSleep };
  }

  private detect = () =>
    (this.det ??= this.opts.detect
      ? Promise.resolve(this.opts.detect())
      : Promise.all([this.agent.available(), this.mcp.available()]).then(
          ([agentBrowser, chromeDevtoolsMcp]) => ({ agentBrowser, chromeDevtoolsMcp }),
        ));

  private pick = (d: BrowserUpstreamDetection): BrowserUpstreamKind =>
    this.opts.upstream ??
    (this.opts.mcpToolCaller || (!d.agentBrowser && d.chromeDevtoolsMcp)
      ? "chrome-devtools-mcp"
      : "agent-browser");

  private async adapter() {
    const d = await this.detect();
    const kind = this.pick(d);
    if (!(kind === "agent-browser" ? d.agentBrowser : d.chromeDevtoolsMcp))
      throw unsupErr(`Browser upstream "${kind}" unavailable.`, BROWSER_INSTALL_HINT);
    return kind === "agent-browser" ? this.agent : this.mcp;
  }

  async capabilities(): Promise<BrowserDriverCapabilities> {
    const d = await this.detect();
    const upstream = this.pick(d);
    const installed = upstream === "agent-browser" ? d.agentBrowser : d.chromeDevtoolsMcp;
    return {
      ...C.makeCaps(installed, C.ACT_KINDS, {
        permissions: {
          installed,
          agentBrowser: d.agentBrowser,
          chromeDevtoolsMcp: d.chromeDevtoolsMcp,
        },
        notes: installed
          ? `Wrapper around ${upstream}.`
          : `No browser upstream. ${BROWSER_INSTALL_HINT}`,
      }),
      installed,
      upstream,
    };
  }

  targets = async () => (await this.adapter()).targets();
  private asBrowser(t: C.ParsedTarget): C.BrowserTarget {
    if (t.surface !== "browser") throw badArg("Browser targets only.");
    return t;
  }
  private key = (t: C.BrowserTarget) => `browser:${t.browser}:${t.tabId ?? ""}`;

  async snapshot(target: C.ParsedTarget, opts: C.SnapshotRequestOptions = {}) {
    const bt = this.asBrowser(target);
    const { result, nodes } = await (await this.adapter()).snapshot(bt, opts);
    const map = new Map<string, string>();
    const refNodes = C.indexInteractiveRefs(nodes);
    for (const [ref, info] of Object.entries(result.refs))
      map.set(ref, info.key ?? refNodes.get(ref)?.key ?? ref.replace(/^@/, ""));
    this.refMaps.set(this.key(bt), map);
    return result;
  }

  async act(target: C.ParsedTarget, req: C.ActRequest) {
    const bt = this.asBrowser(target);
    const up = await this.adapter();
    let upRef: string | undefined;
    if (req.ref != null) {
      if (!req.ref.startsWith("@")) upRef = req.ref;
      else {
        const found = this.refMaps.get(this.key(bt))?.get(req.ref);
        if (!found)
          throw omniErr("stale_ref", `Ref ${req.ref} is stale.`, "Take a fresh snapshot.");
        upRef = found.replace(/^@/, "");
      }
    }
    const res = await up.act(bt, req, upRef);
    C.assertNoChallengeDeep(res.message, res.data);
    return res;
  }

  wait = async (t: C.ParsedTarget, req: C.WaitRequest) =>
    (await this.adapter()).wait(this.asBrowser(t), req, this.clock);
  screenshot = async (t: C.ParsedTarget, req: C.ScreenshotRequest = {}) =>
    (await this.adapter()).screenshot(this.asBrowser(t), req);
  close = () => this.mcp.close();
}

export const createBrowserDriver = (options: BrowserDriverOptions = {}) =>
  new BrowserDriver(options);
