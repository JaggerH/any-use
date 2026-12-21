import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  buildSnapshot,
  OmniError,
  type A11yNode,
  type ActRequest,
  type ActResult,
  type BrowserTarget,
  type DriverTargetInfo,
  type ScreenshotRequest,
  type ScreenshotResult,
  type SnapshotBuildResult,
  type SnapshotRequestOptions,
  type WaitRequest,
  type WaitResult
} from "@omni-use/core";
import {
  assertNoChallenge,
  findField,
  imageDimensions,
  isRecord,
  mapUpstreamError,
  mcpData,
  mcpText,
  mimeForFormat,
  nodesFromAny,
  normalizeFormat,
  num,
  stripDataUrl,
  str,
  waitConditions,
  waitForSnapshot,
  type ExecCommandFn,
  type McpToolCaller,
  type McpToolResult,
  type WaitClock
} from "./common.js";

export interface ChromeDevtoolsMcpCallerOptions {
  command?: string;
  args?: string[];
}

/** Default stdio MCP client for official Google `chrome-devtools-mcp`. */
export async function createChromeDevtoolsMcpCaller(
  options: ChromeDevtoolsMcpCallerOptions = {}
): Promise<McpToolCaller & { close(): Promise<void> }> {
  const transport = new StdioClientTransport({
    command: options.command ?? "npx",
    args: options.args ?? ["-y", "chrome-devtools-mcp@latest", "--autoConnect"]
  });
  const client = new Client({ name: "omni-use-driver-browser", version: "0.1.0" });
  await client.connect(transport);
  const caller = (async (
    name: string,
    args?: Record<string, unknown>
  ): Promise<McpToolResult> =>
    (await client.callTool({ name, arguments: args ?? {} })) as unknown as McpToolResult) as McpToolCaller & {
    close(): Promise<void>;
  };
  caller.close = async (): Promise<void> => {
    await client.close();
  };
  return caller;
}

export interface ChromeDevtoolsMcpOptions {
  browser: "chrome" | "edge";
  caller?: McpToolCaller;
  command: string;
  args: string[];
  exec: ExecCommandFn;
  timeoutMs: number;
}

interface ParsedPage {
  pageId: number;
  id: string;
  title?: string;
  url?: string;
  selected: boolean;
}

function parsePagesText(text: string): Array<Record<string, unknown>> {
  const pages: Array<Record<string, unknown>> = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^(\d+)[:.)]?\s+(.*)$/);
    if (match === null) continue;
    const pageId = Number.parseInt(match[1] as string, 10);
    let rest = (match[2] as string).trim();
    const selected = /\[selected\]|\(selected\)|\bselected\b/i.test(rest);
    rest = rest
      .replace(/\[selected\]|\(selected\)/gi, "")
      .replace(/\s*isolatedContext=\S+/g, "")
      .trim();
    let title: string | undefined;
    let url: string | undefined;
    const titledWithUrl = /^(.*?)\s*\((https?:\/\/[^)]*)\)/.exec(rest);
    if (titledWithUrl !== null) {
      title = (titledWithUrl[1] as string).trim() || undefined;
      url = (titledWithUrl[2] as string).trim();
    } else {
      const urlMatch = rest.match(/(https?:\/\/\S+)/);
      url = urlMatch?.[1];
      const withoutUrl = urlMatch !== null ? rest.replace(urlMatch[0], "").trim() : rest;
      title = withoutUrl !== "" ? withoutUrl : undefined;
    }
    const page: Record<string, unknown> = { id: pageId, pageId, selected };
    if (title !== undefined) page.title = title;
    if (url !== undefined) page.url = url;
    pages.push(page);
  }
  return pages;
}

/**
 * Thin wrapper around official Google `chrome-devtools-mcp` (v1.17.0).
 *
 * v1.17.0 enables `pageIdRouting` by default: page-scoped tools require a
 * numeric `pageId` argument and use `pageId` (not `pageIdx`). `list_pages`
 * returns numeric IDs, `select_page` takes `{ pageId, bringToFront? }`,
 * `wait_for` takes `text: string[]`, and `click` has no `button` property.
 */
export class ChromeDevtoolsMcpUpstream {
  private caller: McpToolCaller | undefined;
  private ownedCaller: (McpToolCaller & { close(): Promise<void> }) | undefined;
  private readonly pageIdByTab = new Map<string, number>();

  constructor(private readonly opts: ChromeDevtoolsMcpOptions) {
    this.caller = opts.caller;
  }

  async available(): Promise<boolean> {
    if (this.opts.caller !== undefined) return true;
    return (
      await this.opts.exec("npx", ["--no-install", "chrome-devtools-mcp", "--version"], {
        timeoutMs: 5000
      })
    ).exitCode === 0;
  }

  async close(): Promise<void> {
    if (this.ownedCaller !== undefined) {
      await this.ownedCaller.close();
      this.ownedCaller = undefined;
      this.caller = undefined;
    }
  }

  private async tool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
    if (this.caller === undefined) {
      this.ownedCaller = await createChromeDevtoolsMcpCaller({
        command: this.opts.command,
        args: this.opts.args
      });
      this.caller = this.ownedCaller;
    }
    try {
      const result = await this.caller(name, args);
      if (result.isError === true) {
        throw mapUpstreamError(mcpText(result) || `chrome-devtools-mcp tool ${name} failed`);
      }
      return result;
    } catch (error) {
      throw mapUpstreamError(error);
    }
  }

  private parsePagesResult(result: McpToolResult): ParsedPage[] {
    const data = mcpData(result);
    let raw: unknown = data;
    if (isRecord(data)) {
      for (const key of ["pages", "result", "items"]) {
        if (Array.isArray(data[key])) {
          raw = data[key];
          break;
        }
      }
    }
    if (typeof raw === "string") raw = parsePagesText(raw);
    if (!Array.isArray(raw)) {
      const text = mcpText(result);
      raw = text.trim() !== "" ? parsePagesText(text) : [];
    }
    if (!Array.isArray(raw)) return [];
    const pages: ParsedPage[] = [];
    raw.forEach((entry, index) => {
      if (!isRecord(entry)) return;
      const numericId = num(entry.id) ?? num(entry.pageId) ?? num(entry.__pageId);
      const pageId = numericId ?? index + 1;
      const id = str(entry.id) ?? str(entry.pageId) ?? String(pageId);
      const title = str(entry.title) ?? str(entry.name);
      const url = str(entry.url);
      pages.push({
        pageId,
        id,
        ...(title !== undefined ? { title } : {}),
        ...(url !== undefined ? { url } : {}),
        selected: entry.selected === true || entry.active === true
      });
    });
    return pages;
  }

  private async listPages(): Promise<ParsedPage[]> {
    const result = await this.tool("list_pages", {});
    const pages = this.parsePagesResult(result);
    this.pageIdByTab.clear();
    for (const page of pages) this.pageIdByTab.set(page.id, page.pageId);
    return pages;
  }

  private async pageIdFor(target: BrowserTarget): Promise<number> {
    if (target.tabId !== undefined) {
      let pageId = this.pageIdByTab.get(target.tabId);
      if (pageId === undefined) {
        await this.listPages();
        pageId = this.pageIdByTab.get(target.tabId);
      }
      if (pageId === undefined) {
        throw new OmniError("not_found", `Unknown browser page "${target.tabId}".`, {
          hint: "Call targets to list pages from chrome-devtools-mcp."
        });
      }
      return pageId;
    }
    const pages = this.pageIdByTab.size > 0 ? undefined : await this.listPages();
    if (pages !== undefined) {
      const selected = pages.find((page) => page.selected) ?? pages[0];
      if (selected === undefined) {
        throw new OmniError("not_found", "chrome-devtools-mcp reported no open pages.", {
          hint: "Open a page in Chrome, then call targets."
        });
      }
      return selected.pageId;
    }
    // Refresh when the cache is populated but no selected target was requested.
    const refreshed = await this.listPages();
    const selected = refreshed.find((page) => page.selected) ?? refreshed[0];
    if (selected === undefined) {
      throw new OmniError("not_found", "chrome-devtools-mcp reported no open pages.", {
        hint: "Open a page in Chrome, then call targets."
      });
    }
    return selected.pageId;
  }

  private async selectPage(target: BrowserTarget, pageId: number): Promise<void> {
    if (target.tabId === undefined) return;
    await this.tool("select_page", { pageId });
  }

  async targets(): Promise<DriverTargetInfo[]> {
    const pages = await this.listPages();
    return pages.map((page) => {
      const info: DriverTargetInfo = {
        target: `browser:${this.opts.browser}:${page.id}`,
        surface: "browser",
        active: page.selected,
        meta: { pageId: page.pageId, upstream: "chrome-devtools-mcp" }
      };
      if (page.title !== undefined) info.title = page.title;
      if (page.url !== undefined) info.url = page.url;
      return info;
    });
  }

  async snapshot(
    target: BrowserTarget,
    opts: SnapshotRequestOptions
  ): Promise<{ result: SnapshotBuildResult; nodes: A11yNode[] }> {
    const pageId = await this.pageIdFor(target);
    await this.selectPage(target, pageId);
    const result = await this.tool("take_snapshot", { pageId });
    const data = mcpData(result);
    const text = mcpText(result);
    assertNoChallenge(text, typeof data === "string" ? data : undefined);
    const nodes = nodesFromAny(data ?? text);
    return { result: buildSnapshot(nodes, opts), nodes };
  }

  async act(
    target: BrowserTarget,
    req: ActRequest,
    upstreamRef: string | undefined
  ): Promise<ActResult> {
    const pageId = await this.pageIdFor(target);
    await this.selectPage(target, pageId);
    const uid =
      upstreamRef ?? (req.ref !== undefined ? req.ref.replace(/^@/, "") : undefined);
    const requireUid = (): string => {
      if (uid === undefined) {
        throw new OmniError(
          "invalid_argument",
          `act "${req.kind}" requires --ref from the latest snapshot.`,
          { hint: "Run snapshot first and pass one of its @eN refs." }
        );
      }
      return uid;
    };
    let tool: string;
    let args: Record<string, unknown>;
    switch (req.kind) {
      case "click":
        tool = "click";
        args = { pageId, uid: requireUid() };
        break;
      case "right-click":
        // chrome-devtools-mcp v1.17.0 `click` only accepts uid/dblClick/
        // includeSnapshot — there is no `button` argument. Fail clearly
        // instead of sending invalid arguments or a brittle JS workaround.
        throw new OmniError(
          "unsupported_capability",
          "chrome-devtools-mcp click has no right-click/button argument.",
          {
            retryable: false,
            sideEffectDelivered: "no",
            hint:
              "Set OMNI_USE_BROWSER_ENGINE=agent-browser to use `agent-browser click <ref> --button right`."
          }
        );
      case "fill":
      case "type":
        tool = "fill";
        args = { pageId, uid: requireUid(), value: req.text ?? "" };
        break;
      case "press":
      case "key": {
        const key = req.key ?? req.text;
        if (key === undefined) {
          throw new OmniError("invalid_argument", `act "${req.kind}" requires --key.`);
        }
        tool = "press_key";
        args = { pageId, key };
        break;
      }
      case "scroll":
        if (req.direction === "left" || req.direction === "right") {
          throw new OmniError(
            "unsupported_capability",
            "chrome-devtools-mcp has no horizontal scroll tool.",
            {
              hint:
                "Use vertical scroll (PageDown/PageUp) or switch to the agent-browser upstream."
            }
          );
        }
        tool = "press_key";
        args = { pageId, key: req.direction === "up" ? "PageUp" : "PageDown" };
        break;
      case "navigate":
      case "goto": {
        const url = req.url ?? req.text;
        if (url === undefined) {
          throw new OmniError("invalid_argument", `act "${req.kind}" requires --url.`);
        }
        tool = "navigate_page";
        args = { pageId, type: "url", url };
        break;
      }
      case "open": {
        const url = req.url ?? req.text;
        if (url === undefined) {
          throw new OmniError("invalid_argument", 'act "open" requires --url.');
        }
        tool = "new_page";
        // `new_page` is not a page-scoped tool in v1.17.0; it takes only url
        // (plus optional background/isolatedContext/timeout).
        args = { url };
        break;
      }
      case "hover":
        tool = "hover";
        args = { pageId, uid: requireUid() };
        break;
      default:
        throw new OmniError(
          "unsupported_capability",
          `Action kind "${req.kind}" is not mapped to chrome-devtools-mcp.`,
          {
            hint:
              "click, right-click (unsupported upstream), type, fill, press, key, scroll (up/down), navigate, goto, open and hover are mapped; use agent-browser for focus."
          }
        );
    }
    const result = await this.tool(tool, args);
    assertNoChallenge(mcpText(result));
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `chrome-devtools-mcp ${tool} completed`,
      data: { upstream: "chrome-devtools-mcp", tool },
      ...(req.ref !== undefined ? { ref: req.ref } : {})
    };
  }

  async wait(target: BrowserTarget, req: WaitRequest, clock: WaitClock): Promise<WaitResult> {
    const conditions = waitConditions(req);
    if (conditions.length === 0) {
      throw new OmniError("invalid_argument", "wait requires at least one of: text, gone, enabled");
    }
    if (req.text !== undefined && req.gone === undefined && req.enabled === undefined) {
      const pageId = await this.pageIdFor(target);
      await this.selectPage(target, pageId);
      const start = clock.now();
      await this.tool("wait_for", {
        pageId,
        text: [req.text],
        ...(req.timeoutMs !== undefined ? { timeout: req.timeoutMs } : {})
      });
      return {
        satisfied: true,
        elapsedMs: clock.now() - start,
        conditions,
        matched: { text: req.text }
      };
    }
    return waitForSnapshot(
      () => this.snapshot(target, { fullTree: true }).then((out) => out.result),
      req,
      clock
    );
  }

  async screenshot(target: BrowserTarget, req: ScreenshotRequest): Promise<ScreenshotResult> {
    const pageId = await this.pageIdFor(target);
    await this.selectPage(target, pageId);
    const format = normalizeFormat(req.format);
    const result = await this.tool("take_screenshot", {
      pageId,
      format,
      ...(req.fullPage === true ? { fullPage: true } : {})
    });
    const image = (result.content ?? []).find(
      (item) => item.type === "image" && typeof item.data === "string"
    );
    let base64 = image?.data;
    let mimeType = image?.mimeType;
    if (base64 === undefined) {
      const data = mcpData(result);
      if (isRecord(data)) {
        base64 = str(findField(data, ["data", "base64", "image"]));
        mimeType = str(findField(data, ["mimeType", "mime"])) ?? mimeType;
      } else if (typeof data === "string") {
        base64 = data;
      }
    }
    if (base64 === undefined) {
      throw new OmniError(
        "internal_error",
        "chrome-devtools-mcp take_screenshot returned no image data."
      );
    }
    base64 = stripDataUrl(base64);
    const detectedFormat = mimeType?.includes("jpeg")
      ? "jpeg"
      : mimeType?.includes("webp")
        ? "webp"
        : format;
    const data = mcpData(result);
    const dims = imageDimensions(base64);
    return {
      data: base64,
      mimeType: mimeType ?? mimeForFormat(detectedFormat),
      format: detectedFormat,
      width: (isRecord(data) ? num(findField(data, ["width"])) : undefined) ?? dims.width,
      height: (isRecord(data) ? num(findField(data, ["height"])) : undefined) ?? dims.height
    };
  }
}
