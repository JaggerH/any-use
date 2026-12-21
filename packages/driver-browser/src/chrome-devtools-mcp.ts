import * as C from "@omni-use/core";
import { compact, isRecord, num, omniErr, str, unsupErr } from "@omni-use/core";
import { browserActResult, browserTargetInfo, needBrowserArg } from "./common.js";

export interface ChromeDevtoolsMcpCallerOptions {
  command?: string;
  args?: string[];
}
export const createChromeDevtoolsMcpCaller = (opts: ChromeDevtoolsMcpCallerOptions = {}) =>
  C.createStdioMcpCaller({
    command: opts.command ?? "npx",
    args: opts.args ?? ["-y", "chrome-devtools-mcp@latest", "--autoConnect"],
    name: "omni-use-driver-browser",
  });

export interface ChromeDevtoolsMcpOptions {
  browser: "chrome" | "edge";
  caller?: C.McpToolCaller;
  command: string;
  args: string[];
  exec: C.ExecCommandFn;
  timeoutMs: number;
}
export interface BrowserSnapshotOutput {
  result: C.SnapshotBuildResult;
  nodes: C.A11yNode[];
}

function parsePagesText(text: string): Record<string, unknown>[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const m = /^(\d+)[:.)]?\s+(.*)$/.exec(line.trim());
    if (!m) return [];
    const pageId = +m[1]!;
    const selected = /\[selected\]|\(selected\)|\bselected\b/i.test(m[2]!);
    const rest = m[2]!
      .replace(/\[selected\]|\(selected\)/gi, "")
      .replace(/\s*isolatedContext=\S+/g, "")
      .trim();
    const titled = /^(.*?)\s*\((https?:\/\/[^)]*)\)/.exec(rest);
    const um = titled ? null : /(https?:\/\/\S+)/.exec(rest);
    const url = titled ? titled[2]!.trim() : um?.[1];
    const title = (titled ? titled[1]! : um ? rest.replace(um[0], "") : rest).trim() || undefined;
    return [compact({ id: pageId, pageId, selected, title, url })];
  });
}

export class ChromeDevtoolsMcpUpstream {
  private readonly mcp: C.LazyMcpClient;
  private readonly pageIds = new Map<string, number>();

  constructor(private readonly opts: ChromeDevtoolsMcpOptions) {
    this.mcp = new C.LazyMcpClient(opts.caller, () =>
      createChromeDevtoolsMcpCaller({ command: opts.command, args: opts.args }),
    );
  }

  available = () =>
    this.opts.caller
      ? Promise.resolve(true)
      : C.cachedExecProbe(
          this.opts.exec,
          "chrome-devtools-mcp:--version",
          async () =>
            (
              await this.opts.exec("npx", ["--no-install", "chrome-devtools-mcp", "--version"], {
                timeoutMs: 5000,
              })
            ).exitCode === 0,
        );
  close = () => this.mcp.close();

  private async listPages() {
    const res = await this.mcp.call("list_pages", {});
    const data = C.mcpData(res);
    let raw: unknown = isRecord(data) ? (data.pages ?? data.result ?? data.items ?? data) : data;
    if (typeof raw === "string") raw = parsePagesText(raw);
    if (!Array.isArray(raw)) raw = parsePagesText(C.mcpText(res));
    this.pageIds.clear();
    return (raw as unknown[]).filter(isRecord).map((e, i) => {
      const pageId = num(e.id) ?? num(e.pageId) ?? num(e.__pageId) ?? i + 1;
      const id = str(e.id) ?? str(e.pageId) ?? String(pageId);
      this.pageIds.set(id, pageId);
      return {
        pageId,
        id,
        title: str(e.title) ?? str(e.name),
        url: str(e.url),
        selected: e.selected === true || e.active === true,
      };
    });
  }

  private async pageId(t: C.BrowserTarget) {
    if (t.tabId != null) {
      let id = this.pageIds.get(t.tabId);
      if (id == null) (await this.listPages(), (id = this.pageIds.get(t.tabId)));
      if (id == null) throw omniErr("not_found", `Unknown page "${t.tabId}".`);
      await this.mcp.call("select_page", { pageId: id });
      return id;
    }
    const pages = await this.listPages();
    const sel = pages.find((p) => p.selected) ?? pages[0];
    if (!sel) throw omniErr("not_found", "No open pages.");
    return sel.pageId;
  }

  targets = async () =>
    (await this.listPages()).map((p) =>
      browserTargetInfo(
        this.opts.browser,
        p.id,
        p.selected,
        { pageId: p.pageId, upstream: "chrome-devtools-mcp" },
        p.title,
        p.url,
      ),
    );

  async snapshot(
    target: C.BrowserTarget,
    opts: C.SnapshotRequestOptions,
  ): Promise<BrowserSnapshotOutput> {
    const res = await this.mcp.call("take_snapshot", { pageId: await this.pageId(target) });
    const data = C.mcpData(res);
    const text = C.mcpText(res);
    C.assertNoChallengeDeep(text, data);
    const nodes = C.nodesFromAny(data ?? text);
    return { result: C.buildSnapshot(nodes, opts), nodes };
  }

  async act(target: C.BrowserTarget, req: C.ActRequest, upRef?: string) {
    const pageId = await this.pageId(target);
    const k = req.kind;
    const uid = () => needBrowserArg(upRef ?? req.ref?.replace(/^@/, ""), k, "ref");
    let tool: string;
    let args: Record<string, unknown>;
    if (k === "click" || k === "hover") [tool, args] = [k, { pageId, uid: uid() }];
    else if (k === "right-click")
      throw unsupErr(
        "chrome-devtools-mcp has no right-click.",
        "Set OMNI_USE_BROWSER_ENGINE=agent-browser for right-click.",
      );
    else if (k === "fill" || k === "type")
      [tool, args] = ["fill", { pageId, uid: uid(), value: req.text ?? "" }];
    else if (k === "press" || k === "key")
      [tool, args] = ["press_key", { pageId, key: needBrowserArg(req.key ?? req.text, k, "key") }];
    else if (k === "scroll") {
      if (req.direction === "left" || req.direction === "right")
        throw unsupErr("No horizontal scroll tool.");
      [tool, args] = ["press_key", { pageId, key: req.direction === "up" ? "PageUp" : "PageDown" }];
    } else if (k === "navigate" || k === "goto" || k === "open") {
      const url = needBrowserArg(req.url ?? req.text, k, "url");
      [tool, args] =
        k === "open" ? ["new_page", { url }] : ["navigate_page", { pageId, type: "url", url }];
    } else throw unsupErr(`Action "${k}" unsupported by chrome-devtools-mcp.`);
    C.assertNoChallengeDeep(await this.mcp.call(tool, args));
    return browserActResult(req, "chrome-devtools-mcp", tool);
  }

  wait = (target: C.BrowserTarget, req: C.WaitRequest, clock: C.WaitClock) =>
    C.waitFastOrPoll(
      req,
      clock,
      async (text) =>
        void (await this.mcp.call(
          "wait_for",
          compact({ pageId: await this.pageId(target), text: [text], timeout: req.timeoutMs }),
        )),
      () => this.snapshot(target, { fullTree: true }).then((o) => o.result),
    );

  async screenshot(target: C.BrowserTarget, req: C.ScreenshotRequest) {
    const fmt = C.normalizeFormat(req.format);
    const res = await this.mcp.call(
      "take_screenshot",
      compact({
        pageId: await this.pageId(target),
        format: fmt,
        fullPage: req.fullPage === true ? true : undefined,
      }),
    );
    C.assertNoChallengeDeep(res);
    const img = C.mcpImage(res);
    const data = C.mcpData(res);
    return C.normalizeScreenshotResult(
      img ? { ...(isRecord(data) ? data : {}), ...img } : data,
      fmt,
      "chrome-devtools-mcp screenshot",
    );
  }
}
