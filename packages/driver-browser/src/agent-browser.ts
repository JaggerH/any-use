import * as C from "@omni-use/core";
import { findField, isRecord, pickStr, str, unsupErr } from "@omni-use/core";
import type { BrowserSnapshotOutput } from "./chrome-devtools-mcp.js";
import { browserActResult, browserTargetInfo, needBrowserArg } from "./common.js";

export interface AgentBrowserOptions {
  exec: C.ExecCommandFn;
  bin: string;
  browser: "chrome" | "edge";
  cdpUrl?: string;
  autoConnect: boolean;
  session: string;
  timeoutMs: number;
}

export class AgentBrowserUpstream {
  private readonly tabs = new Set<string>();
  constructor(private readonly opts: AgentBrowserOptions) {}

  available = () =>
    C.cachedExecProbe(
      this.opts.exec,
      `agent-browser:${this.opts.bin}:--version`,
      async () =>
        (await this.opts.exec(this.opts.bin, ["--version"], { timeoutMs: 5000 })).exitCode === 0,
    );

  private async invoke(args: string[], timeoutMs?: number): Promise<Record<string, unknown>> {
    const conn = this.opts.cdpUrl
      ? ["--cdp", this.opts.cdpUrl]
      : this.opts.autoConnect
        ? ["--auto-connect"]
        : [];
    const res = await this.opts.exec(
      this.opts.bin,
      ["--json", ...conn, "--session", this.opts.session, ...args],
      { timeoutMs: timeoutMs ?? this.opts.timeoutMs },
    );
    const out = res.stdout.trim();
    let parsed: unknown;
    try {
      parsed = out ? (JSON.parse(out) as unknown) : {};
    } catch {
      parsed = { text: out };
    }
    if (res.exitCode !== 0)
      throw C.mapUpstreamError(
        findField(parsed, ["error", "message"]) ??
          (res.stderr.trim() || `agent-browser exit ${res.exitCode}`),
      );
    const env = isRecord(parsed) ? parsed : { data: parsed };
    if (env.error != null && env.error !== false) throw C.mapUpstreamError(env.error);
    if (env.success === false || env.ok === false)
      throw C.mapUpstreamError(findField(env, ["message", "error"]) ?? "agent-browser failed");
    C.assertNoChallengeDeep(env);
    return env;
  }

  private async call(args: string[], target?: C.BrowserTarget, timeoutMs?: number) {
    if (target?.tabId && !this.tabs.has(target.tabId)) {
      await this.invoke(["tab", "select", target.tabId]);
      this.tabs.add(target.tabId);
    }
    return this.invoke(args, timeoutMs);
  }

  async targets() {
    const env = await this.call(["tab", "list"]);
    const raw = findField(env, ["tabs", "pages"]) ?? env.data ?? env;
    return (Array.isArray(raw) ? raw : []).filter(isRecord).map((tab, i) => {
      const id = pickStr(tab, "id tabId targetId pageId") ?? String(i + 1);
      return browserTargetInfo(
        this.opts.browser,
        id,
        tab.active === true || tab.selected === true,
        { tabId: id, upstream: "agent-browser" },
        pickStr(tab, "title name"),
        str(tab.url),
      );
    });
  }

  async snapshot(
    target: C.BrowserTarget,
    opts: C.SnapshotRequestOptions,
  ): Promise<BrowserSnapshotOutput> {
    const env = await this.call(["snapshot", "-i"], target);
    const raw = findField(env, ["nodes", "snapshot", "tree", "elements", "text", "content"]);
    C.assertNoChallengeDeep(findField(env, ["title"]), findField(env, ["url"]), raw);
    const nodes = C.nodesFromAny(raw);
    return { result: C.buildSnapshot(nodes, opts), nodes };
  }

  async act(target: C.BrowserTarget, req: C.ActRequest, upRef?: string) {
    const k = req.kind;
    const ref = () => needBrowserArg(upRef ?? req.ref?.replace(/^@/, ""), k, "ref");
    let args: string[];
    if (k === "click" || k === "focus" || k === "hover") args = [k, ref()];
    else if (k === "right-click") args = ["click", ref(), "--button", "right"];
    else if (k === "fill" || k === "type") args = [k, ref(), req.text ?? ""];
    else if (k === "press" || k === "key")
      args = ["press", needBrowserArg(req.key ?? req.text, k, "key")];
    else if (k === "scroll") args = ["scroll", req.direction ?? "down", String(req.amount ?? 500)];
    else if (k === "navigate" || k === "goto" || k === "open")
      args = ["open", needBrowserArg(req.url ?? req.text, k, "url")];
    else throw unsupErr(`Action "${k}" unsupported by agent-browser.`);
    await this.call(args, target);
    return browserActResult(req, "agent-browser", args[0]!);
  }

  wait = (target: C.BrowserTarget, req: C.WaitRequest, clock: C.WaitClock) =>
    C.waitFastOrPoll(
      req,
      clock,
      async (text) =>
        void (await this.call(
          ["wait", "--text", text],
          target,
          req.timeoutMs != null ? req.timeoutMs + 500 : undefined,
        )),
      () => this.snapshot(target, { fullTree: true }).then((o) => o.result),
    );

  async screenshot(target: C.BrowserTarget, req: C.ScreenshotRequest) {
    const args = [
      "screenshot",
      ...(req.fullPage === true ? ["--full-page"] : []),
      ...(req.format != null ? ["--format", req.format] : []),
    ];
    const env = await this.call(args, target);
    return C.normalizeScreenshotResult(
      isRecord(env.data) ? env.data : env,
      C.normalizeFormat(req.format),
      "agent-browser screenshot",
      true,
    );
  }
}
