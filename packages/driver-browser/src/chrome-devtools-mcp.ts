import { Client } from "@modelcontextprotocol/sdk/client/index.js"; import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildSnapshot, OmniError, type ActRequest, type ActResult, type A11yNode, type BrowserTarget, type DriverTargetInfo, type ScreenshotRequest, type ScreenshotResult, type SnapshotBuildResult, type SnapshotRequestOptions, type WaitRequest, type WaitResult } from "@omni-use/core";
import { assertNoChallenge, findField, imageDimensions, isRecord, mapUpstreamError, mcpData, mcpText, mimeForFormat, nodesFromAny, normalizeFormat, num, stripDataUrl, str, waitConditions, waitForSnapshot, type ExecCommandFn, type McpToolCaller, type McpToolResult, type WaitClock } from "./common.js";
export interface ChromeDevtoolsMcpCallerOptions { command?: string; args?: string[] }
/** Default stdio MCP client for official Google `chrome-devtools-mcp`. */
export async function createChromeDevtoolsMcpCaller(options: ChromeDevtoolsMcpCallerOptions = {}): Promise<McpToolCaller & { close(): Promise<void> }> {
  const transport = new StdioClientTransport({ command: options.command ?? "npx", args: options.args ?? ["-y", "chrome-devtools-mcp@latest", "--autoConnect"] });
  const client = new Client({ name: "omni-use-driver-browser", version: "0.1.0" }); await client.connect(transport); const caller = (async (name: string, args?: Record<string, unknown>): Promise<McpToolResult> =>
    (await client.callTool({ name, arguments: args ?? {} })) as unknown as McpToolResult) as McpToolCaller & { close(): Promise<void> };
  caller.close = async (): Promise<void> => { await client.close(); }; return caller;
}
export interface ChromeDevtoolsMcpOptions { browser: "chrome" | "edge"; caller?: McpToolCaller; command: string; args: string[]; exec: ExecCommandFn; timeoutMs: number }
function parsePagesText(text: string): Array<Record<string, unknown>> {
  const pages: Array<Record<string, unknown>> = []; for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim(); if (trimmed === "" || trimmed.startsWith("#")) continue; const match = trimmed.match(/^(\d+)[:.)]?\s+(.*)$/); if (match === null) continue; const idx = Number(match[1]); let rest = match[2] as string;
    const selected = /\[selected\]|\(selected\)|\bselected\b/i.test(rest); rest = rest.replace(/\[selected\]|\(selected\)/gi, "").trim();
    pages.push({ idx, url: rest.match(/(https?:\/\/\S+)/)?.[1], title: rest.match(/\(([^)]+)\)/)?.[1], selected });
  }
  return pages;
}
/** Thin wrapper around official Google `chrome-devtools-mcp` (via MCP tool calls). */
export class ChromeDevtoolsMcpUpstream {
  private caller: McpToolCaller | undefined; private ownedCaller: (McpToolCaller & { close(): Promise<void> }) | undefined; private readonly pageIdxByTab = new Map<string, number>();
  constructor(private readonly opts: ChromeDevtoolsMcpOptions) { this.caller = opts.caller; }
  async available(): Promise<boolean> {
    if (this.opts.caller !== undefined) return true; return (await this.opts.exec("npx", ["--no-install", "chrome-devtools-mcp", "--version"], { timeoutMs: 5000 })).exitCode === 0;
  }
  async close(): Promise<void> {
    if (this.ownedCaller !== undefined) { await this.ownedCaller.close(); this.ownedCaller = undefined; this.caller = undefined }
  }
  private async tool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
    if (this.caller === undefined) { this.ownedCaller = await createChromeDevtoolsMcpCaller({ command: this.opts.command, args: this.opts.args }); this.caller = this.ownedCaller; }
    try {
      const result = await this.caller(name, args); if (result.isError === true) throw mapUpstreamError(mcpText(result) || `chrome-devtools-mcp tool ${name} failed`); return result;
    } catch (error) { throw mapUpstreamError(error); }
  }
  private async listPages(): Promise<Array<Record<string, unknown>>> {
    const data = mcpData(await this.tool("list_pages")); let raw: unknown = data; if (isRecord(data)) for (const key of ["pages", "result", "items"]) if (Array.isArray(data[key])) { raw = data[key]; break; }
    if (typeof raw === "string") return parsePagesText(raw); if (!Array.isArray(raw)) return []; return raw.filter(isRecord).map((page, index) => ({ ...page, __idx: page.__idx ?? index }));
  }
  private async selectPage(target: BrowserTarget): Promise<void> {
    if (target.tabId === undefined) return; let pageIdx = this.pageIdxByTab.get(target.tabId); if (pageIdx === undefined) { await this.targets(); pageIdx = this.pageIdxByTab.get(target.tabId); }
    if (pageIdx === undefined) {
      if (/^\d+$/.test(target.tabId)) pageIdx = Number(target.tabId);
      else throw new OmniError("not_found", `Unknown browser page "${target.tabId}".`, { hint: "Call targets to list pages from chrome-devtools-mcp." });
    }
    await this.tool("select_page", { pageIdx });
  }
  async targets(): Promise<DriverTargetInfo[]> {
    const pages = await this.listPages(); this.pageIdxByTab.clear(); return pages.map((page, index) => {
      const id = str(page.id) ?? str(page.pageId) ?? str(page.guid) ?? String(page.idx ?? page.__idx ?? index + 1); const pageIdx = num(page.idx) ?? num(page.__idx) ?? index + 1; this.pageIdxByTab.set(id, pageIdx);
      const info: DriverTargetInfo = { target: `browser:${this.opts.browser}:${id}`, surface: "browser", active: page.selected === true || page.active === true, meta: { pageIdx, upstream: "chrome-devtools-mcp" } };
      const title = str(page.title); if (title !== undefined) info.title = title; const url = str(page.url); if (url !== undefined) info.url = url; return info;
    });
  }
  async snapshot(target: BrowserTarget, opts: SnapshotRequestOptions): Promise<{ result: SnapshotBuildResult; nodes: A11yNode[] }> {
    await this.selectPage(target); const result = await this.tool("take_snapshot"), data = mcpData(result), text = mcpText(result); assertNoChallenge(text, typeof data === "string" ? data : undefined);
    const nodes = nodesFromAny(data ?? text); return { result: buildSnapshot(nodes, opts), nodes };
  }
  async act(target: BrowserTarget, req: ActRequest, upstreamRef: string | undefined): Promise<ActResult> {
    await this.selectPage(target); const uid = upstreamRef ?? (req.ref !== undefined ? req.ref.replace(/^@/, "") : undefined); const requireUid = (): string => {
      if (uid === undefined) throw new OmniError("invalid_argument", `act "${req.kind}" requires --ref from the latest snapshot.`, { hint: "Run snapshot first and pass one of its @eN refs." }); return uid;
    }; let tool: string, args: Record<string, unknown>; switch (req.kind) {
      case "click": tool = "click"; args = { uid: requireUid() }; break;
      case "right-click": tool = "click"; args = { uid: requireUid(), button: "right" }; break;
      case "fill": case "type": tool = "fill"; args = { uid: requireUid(), value: req.text ?? "" }; break;
      case "press": case "key": {
        const key = req.key ?? req.text; if (key === undefined) throw new OmniError("invalid_argument", `act "${req.kind}" requires --key.`); tool = "press_key"; args = { key }; break;
      }
      case "scroll":
        if (req.direction === "left" || req.direction === "right") throw new OmniError("unsupported_capability", "chrome-devtools-mcp has no horizontal scroll tool.", { hint: "Use vertical scroll (PageDown/PageUp) or switch to the agent-browser upstream." });
        tool = "press_key"; args = { key: req.direction === "up" ? "PageUp" : "PageDown" }; break;
      case "navigate": case "goto": {
        const url = req.url ?? req.text; if (url === undefined) throw new OmniError("invalid_argument", `act "${req.kind}" requires --url.`); tool = "navigate_page"; args = { url }; break;
      }
      case "open": {
        const url = req.url ?? req.text; if (url === undefined) throw new OmniError("invalid_argument", 'act "open" requires --url.'); tool = "new_page"; args = { url }; break;
      }
      default: throw new OmniError("unsupported_capability", `Action kind "${req.kind}" is not mapped to chrome-devtools-mcp.`, { hint: "click, right-click, type, fill, press, key, scroll (up/down), navigate, goto and open are mapped; use agent-browser for focus/hover." });
    }
    const result = await this.tool(tool, args); assertNoChallenge(mcpText(result));
    return { kind: req.kind, sideEffectDelivered: "yes", message: `chrome-devtools-mcp ${tool} completed`, data: { upstream: "chrome-devtools-mcp", tool }, ...(req.ref !== undefined ? { ref: req.ref } : {}) };
  }
  async wait(target: BrowserTarget, req: WaitRequest, clock: WaitClock): Promise<WaitResult> {
    const conditions = waitConditions(req); if (conditions.length === 0) throw new OmniError("invalid_argument", "wait requires at least one of: text, gone, enabled");
    if (req.text !== undefined && req.gone === undefined && req.enabled === undefined) {
      await this.selectPage(target); const start = clock.now(); await this.tool("wait_for", { text: req.text, timeout: req.timeoutMs ?? 5000 });
      return { satisfied: true, elapsedMs: clock.now() - start, conditions, matched: { text: req.text } };
    }
    return waitForSnapshot(() => this.snapshot(target, { fullTree: true }).then((out) => out.result), req, clock);
  }
  async screenshot(target: BrowserTarget, req: ScreenshotRequest): Promise<ScreenshotResult> {
    await this.selectPage(target); const format = normalizeFormat(req.format); const result = await this.tool("take_screenshot", { format, ...(req.fullPage === true ? { fullPage: true } : {}) });
    const image = (result.content ?? []).find((item) => item.type === "image" && typeof item.data === "string"); let base64 = image?.data, mimeType = image?.mimeType; if (base64 === undefined) {
      const data = mcpData(result); if (isRecord(data)) { base64 = str(findField(data, ["data", "base64", "image"])); mimeType = str(findField(data, ["mimeType", "mime"])) ?? mimeType; }
      else if (typeof data === "string") base64 = data;
    }
    if (base64 === undefined) throw new OmniError("internal_error", "chrome-devtools-mcp take_screenshot returned no image data."); base64 = stripDataUrl(base64);
    const detectedFormat = mimeType?.includes("jpeg") ? "jpeg" : mimeType?.includes("webp") ? "webp" : format; const data = mcpData(result), dims = imageDimensions(base64);
    return { data: base64, mimeType: mimeType ?? mimeForFormat(detectedFormat), format: detectedFormat, width: (isRecord(data) ? num(findField(data, ["width"])) : undefined) ?? dims.width, height: (isRecord(data) ? num(findField(data, ["height"])) : undefined) ?? dims.height };
  }
}
