import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  closeStdioClient,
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
  prefixArgs?: string[];
  /** Optional upstream notification sink (e.g. MCP notifications/resources/updated). */
  onNotification?: (method: string, params?: unknown) => void;
}

/** Default stdio MCP client for official Google `chrome-devtools-mcp`. */
export async function createChromeDevtoolsMcpCaller(
  options: ChromeDevtoolsMcpCallerOptions = {}
): Promise<McpToolCaller & { close(): Promise<void> }> {
  const transport = new StdioClientTransport({
    command: options.command ?? "npx",
    args: [
      ...(options.prefixArgs ?? []),
      ...(options.args ?? ["-y", "chrome-devtools-mcp@latest", "--autoConnect"])
    ],
    // Pipe child stderr so upstream startup logs never bleed onto omni-use
    // stdout/stderr; keep a small tail for startup failure diagnostics.
    stderr: "pipe"
  });
  let stderrTail = "";
  transport.stderr?.on("data", (chunk: unknown) => {
    stderrTail = `${stderrTail}${String(chunk)}`.slice(-4096);
  });
  const client = new Client({ name: "omni-use-driver-browser", version: "0.1.0" });
  if (options.onNotification !== undefined) {
    client.fallbackNotificationHandler = async (notification): Promise<void> => {
      try {
        options.onNotification?.(notification.method, notification.params);
      } catch {
        /* notification handlers must never break the client */
      }
    };
  }
  try {
    await client.connect(transport);
  } catch (error) {
    await closeStdioClient(client, transport);
    const detail = stderrTail.trim().split(/\r?\n/).slice(-5).join(" | ");
    const message = error instanceof Error ? error.message : String(error);
    throw detail !== "" ? new Error(`${message} (stderr: ${detail})`, { cause: error }) : error;
  }
  const caller = (async (
    name: string,
    args?: Record<string, unknown>
  ): Promise<McpToolResult> =>
    (await client.callTool({ name, arguments: args ?? {} })) as unknown as McpToolResult) as McpToolCaller & {
    close(): Promise<void>;
  };
  caller.close = async (): Promise<void> => {
    await closeStdioClient(client, transport);
  };
  return caller;
}

export interface ChromeDevtoolsMcpOptions {
  browser: "chrome" | "edge";
  caller?: McpToolCaller;
  /** Injectable factory for the owned stdio client (used to rebuild after an abnormal exit). */
  callerFactory?: () => Promise<McpToolCaller & { close(): Promise<void> }>;
  command: string;
  args: string[];
  prefixArgs?: string[];
  exec: ExecCommandFn;
  timeoutMs: number;
  /** Receives invalidation hints when upstream pushes resource updates or URL/title changes. */
  onTargetChange?: (target?: string) => void;
}

export interface ChromeDevtoolsActResult extends ActResult {
  /** Internal post-action snapshot nodes extracted from includeSnapshot responses. */
  postSnapshotNodes?: A11yNode[];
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

function parseEvaluateScriptResult(result: McpToolResult): unknown {
  const text = mcpText(result);
  const data = mcpData(result);
  if (isRecord(data)) {
    for (const key of ["result", "value"]) {
      if (Object.prototype.hasOwnProperty.call(data, key)) return data[key];
    }
  }
  const fence = /```json\s*\n?([\s\S]*?)\n?```/.exec(text);
  const raw = (fence?.[1] ?? "").trim();
  if (raw !== "") {
    if (raw === "null") return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  const trimmed = text.trim();
  if (trimmed !== "") {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return trimmed;
    }
  }
  return undefined;
}

function requireUploadPaths(req: ActRequest): string[] {
  if (!Array.isArray(req.paths) || req.paths.length === 0) {
    throw new OmniError("invalid_argument", 'act "upload" requires non-empty "paths"', {
      hint: "Pass one or more file paths (CLI: repeatable --file <path>)."
    });
  }
  const paths: string[] = [];
  for (const item of req.paths) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new OmniError("invalid_argument", 'act "upload" requires non-empty string "paths"');
    }
    paths.push(item);
  }
  return paths;
}

function extractCdtSnapshotNodes(result: McpToolResult): A11yNode[] | undefined {
  const data = mcpData(result);
  if (isRecord(data)) {
    if (data.snapshot !== undefined && data.snapshot !== null) {
      const nodes = nodesFromAny(data.snapshot);
      if (nodes.length > 0) return nodes;
    }
    if (typeof data.role === "string" || Array.isArray(data.children)) {
      const nodes = nodesFromAny(data);
      if (nodes.length > 0) return nodes;
    }
  }
  const text = mcpText(result);
  const marker = "## Latest page snapshot";
  const index = text.indexOf(marker);
  if (index >= 0) {
    const section = text.slice(index + marker.length).trim();
    if (section !== "") {
      const nodes = nodesFromAny(section);
      if (nodes.length > 0) return nodes;
    }
  }
  return undefined;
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
  private lastSelectedPageId?: number;
  private pageMeta = new Map<string, string>();

  constructor(private readonly opts: ChromeDevtoolsMcpOptions) {
    this.caller = opts.caller;
  }

  async available(): Promise<boolean> {
    if (this.opts.caller !== undefined) return true;
    if ((this.opts.prefixArgs ?? []).length > 0) {
      return (
        await this.opts.exec(this.opts.command, [...(this.opts.prefixArgs ?? []), "--version"], {
          timeoutMs: 5000
        })
      ).exitCode === 0;
    }
    return (
      await this.opts.exec("npx", ["--no-install", "chrome-devtools-mcp", "--version"], {
        timeoutMs: 5000
      })
    ).exitCode === 0;
  }

  async close(): Promise<void> {
    await this.dropOwnedCaller();
  }

  private async ensureCaller(): Promise<McpToolCaller> {
    if (this.caller !== undefined) return this.caller;
    const factory = this.opts.callerFactory ?? (() => createChromeDevtoolsMcpCaller({
      command: this.opts.command,
      args: this.opts.args,
      ...(this.opts.prefixArgs !== undefined ? { prefixArgs: this.opts.prefixArgs } : {}),
      onNotification: (method, params) => this.handleNotification(method, params)
    }));
    this.ownedCaller = await factory();
    this.caller = this.ownedCaller;
    return this.caller;
  }

  private async dropOwnedCaller(): Promise<void> {
    const owned = this.ownedCaller;
    this.ownedCaller = undefined;
    if (this.caller === owned) this.caller = undefined;
    this.lastSelectedPageId = undefined
    this.pageMeta.clear();
    if (owned !== undefined) {
      try { await owned.close(); } catch { /* already gone */ }
    }
  }

  private emitTargetChange(target?: string): void {
    try {
      this.opts.onTargetChange?.(target);
    } catch {
      /* listener errors must not break tool handling */
    }
  }

  private handleNotification(method: string, params?: unknown): void {
    if (!/resources\/updated|page|url|title|navigat/i.test(method)) return;
    let target: string | undefined;
    if (isRecord(params)) {
      const pageId = num(params.pageId) ?? num(params.page_id);
      if (pageId !== undefined) target = `browser:${this.opts.browser}:${String(pageId)}`;
      else if (typeof params.target === "string") target = params.target;
    }
    this.emitTargetChange(target);
  }

  private pageTarget(pageId: number): string {
    return `browser:${this.opts.browser}:${pageId}`;
  }

  private observePageResult(pageId: number, result: McpToolResult): void {
    const data = mcpData(result);
    if (!isRecord(data)) return;
    const url = str(data.url);
    const title = str(data.title);
    if (url === undefined && title === undefined) return;
    const key = String(pageId);
    const next = `${title ?? ""}|${url ?? ""}`;
    const previous = this.pageMeta.get(key);
    this.pageMeta.set(key, next);
    if (previous !== undefined && previous !== next) {
      this.emitTargetChange(this.pageTarget(pageId));
    }
  }

  private async invokeTool(caller: McpToolCaller, name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const result = await caller(name, args);
    if (result.isError === true) {
      throw mapUpstreamError(mcpText(result) || `chrome-devtools-mcp tool ${name} failed`);
    }
    return result;
  }

  private async tool(name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
    const caller = await this.ensureCaller();
    try {
      return await this.invokeTool(caller, name, args);
    } catch (error) {
      // A semantic MCP tool error is final; only a broken owned stdio
      // connection is rebuilt once lazily before retrying.
      const owned = this.ownedCaller !== undefined && caller === this.ownedCaller;
      if (!owned || error instanceof OmniError) throw mapUpstreamError(error);
      await this.dropOwnedCaller();
      const rebuilt = await this.ensureCaller();
      try {
        return await this.invokeTool(rebuilt, name, args);
      } catch (retryError) {
        throw mapUpstreamError(retryError);
      }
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
    const nextMeta = new Map<string, string>();
    for (const page of pages) {
      this.pageIdByTab.set(page.id, page.pageId);
      this.pageIdByTab.set(String(page.pageId), page.pageId);
      const key = String(page.id);
      const fingerprint = `${page.title ?? ""}|${page.url ?? ""}`;
      const previous = this.pageMeta.get(key);
      if (previous !== undefined && previous !== fingerprint) {
        this.emitTargetChange(this.pageTarget(page.pageId));
      }
      nextMeta.set(key, fingerprint);
    }
    for (const key of this.pageMeta.keys()) {
      if (!nextMeta.has(key)) {
        const pageId = Number.parseInt(key, 10);
        if (Number.isFinite(pageId)) this.emitTargetChange(this.pageTarget(pageId));
      }
    }
    this.pageMeta = nextMeta;
    if (
      this.lastSelectedPageId !== undefined &&
      !pages.some((page) => page.pageId === this.lastSelectedPageId)
    ) {
      this.lastSelectedPageId = undefined
    }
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
    // Consecutive operations on the same tab reuse the already-selected page:
    // only call select_page when the tab changed, the page closed, or after a
    // transport rebuild.
    if (this.lastSelectedPageId === pageId) return;
    await this.tool("select_page", { pageId });
    this.lastSelectedPageId = pageId;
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
  ): Promise<{ result: SnapshotBuildResult; nodes: A11yNode[]; rawText?: string }> {
    const pageId = await this.pageIdFor(target);
    await this.selectPage(target, pageId);
    const result = await this.tool("take_snapshot", { pageId });
    const data = mcpData(result);
    const text = mcpText(result);
    assertNoChallenge(text, typeof data === "string" ? data : undefined);
    const nodes = nodesFromAny(data ?? text);
    return { result: buildSnapshot(nodes, opts), nodes };
  }

  private async openTab(req: ActRequest): Promise<ActResult> {
    const url = typeof req.url === "string" && req.url.trim() !== "" ? req.url.trim() : "about:blank";
    const knownIds = new Set(this.pageIdByTab.values());
    const result = await this.tool("new_page", {
      url,
      background: req.foreground !== true
    });
    const pages = this.parsePagesResult(result);
    for (const page of pages) {
      this.pageIdByTab.set(page.id, page.pageId);
      this.pageIdByTab.set(String(page.pageId), page.pageId);
    }
    const urlMatches = pages.filter((page) => page.url === url);
    let created =
      (req.foreground !== false ? urlMatches.find((page) => page.selected) : undefined) ??
      urlMatches.find((page) => !knownIds.has(page.pageId)) ??
      urlMatches[urlMatches.length - 1];
    let pageId: number | undefined = created?.pageId;
    if (pageId === undefined) {
      const data = mcpData(result);
      if (isRecord(data)) {
        pageId = num(data.pageId) ?? num(data.newPageId) ?? num(data.id);
      }
    }
    if (pageId === undefined) {
      const listed = await this.listPages();
      const candidates = listed.filter((page) => page.url === url);
      const chosen =
        candidates.find((page) => !knownIds.has(page.pageId)) ??
        candidates[candidates.length - 1] ??
        listed.find((page) => page.selected) ??
        listed[listed.length - 1];
      pageId = chosen?.pageId;
      created = chosen;
    }
    if (pageId === undefined) {
      throw new OmniError("internal_error", "chrome-devtools-mcp new_page returned no pageId.");
    }
    assertNoChallenge(mcpText(result));
    const tabId = String(pageId);
    this.pageIdByTab.set(tabId, pageId);
    // new_page may change the active page; force the next select_page.
    this.lastSelectedPageId = undefined;
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `chrome-devtools-mcp new_page completed`,
      data: {
        upstream: "chrome-devtools-mcp",
        tool: "new_page",
        tabId,
        pageId,
        target: `browser:${this.opts.browser}:${pageId}`,
        url: created?.url ?? url
      }
    };
  }

  private async closeTab(target: BrowserTarget, req: ActRequest): Promise<ActResult> {
    const tabId = target.tabId;
    if (tabId === undefined || tabId.trim() === "") {
      throw new OmniError("invalid_argument", 'act "tab-close" requires a tab target such as browser:chrome:1', {
        hint: "Pass the tab id returned by tab-open or listed by targets."
      });
    }
    const pageId = await this.pageIdFor(target);
    const result = await this.tool("close_page", { pageId });
    this.pageIdByTab.delete(tabId);
    this.pageIdByTab.delete(String(pageId));
    this.pageMeta.delete(String(pageId));
    if (this.lastSelectedPageId === pageId) this.lastSelectedPageId = undefined;
    this.emitTargetChange(this.pageTarget(pageId));
    assertNoChallenge(mcpText(result));
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: "chrome-devtools-mcp close_page completed",
      data: {
        upstream: "chrome-devtools-mcp",
        tool: "close_page",
        closed: true,
        tabId,
        pageId
      }
    };
  }

  private async evalScript(
    target: BrowserTarget,
    req: ActRequest,
    pageId: number
  ): Promise<ActResult> {
    const expression = req.expression ?? req.text;
    if (typeof expression !== "string" || expression.trim() === "") {
      throw new OmniError("invalid_argument", 'act "eval" requires "expression"', {
        hint: 'Example: act browser:chrome:1 eval --expression "document.title"'
      });
    }
    await this.selectPage(target, pageId);
    const result = await this.tool("evaluate_script", {
      pageId,
      format: "script",
      function: expression
    });
    const value = parseEvaluateScriptResult(result);
    // The returned value is page data (untrusted): never scan it for challenge markers.
    return {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: "chrome-devtools-mcp evaluate_script completed",
      data: { upstream: "chrome-devtools-mcp", tool: "evaluate_script", value: value ?? null }
    };
  }

  private async uploadFiles(
    target: BrowserTarget,
    req: ActRequest,
    upstreamRef: string | undefined,
    paths: string[],
    pageId: number
  ): Promise<ActResult> {
    const uid = upstreamRef ?? (req.ref !== undefined ? req.ref.replace(/^@/, "") : undefined);
    if (uid === undefined) {
      throw new OmniError("invalid_argument", 'act "upload" requires --ref from the latest snapshot.', {
        hint:
          req.selector !== undefined
            ? "chrome-devtools-mcp upload targets snapshot uids; pass the @eN ref of the file input (CSS --selector is only supported by agent-browser)."
            : "Run snapshot first and pass the @eN ref of the file input."
      });
    }
    await this.selectPage(target, pageId);
    await this.tool("upload_file", { pageId, uid, filePaths: paths, includeSnapshot: true });
    return {
      kind: req.kind,
      ...(req.ref !== undefined ? { ref: req.ref } : {}),
      sideEffectDelivered: "yes",
      message: "chrome-devtools-mcp upload_file completed",
      data: { upstream: "chrome-devtools-mcp", tool: "upload_file", paths }
    };
  }

  async act(
    target: BrowserTarget,
    req: ActRequest,
    upstreamRef: string | undefined,
    _state?: { previousText?: string }
  ): Promise<ChromeDevtoolsActResult> {
    void _state;
    if (req.kind === "tab-open") return this.openTab(req);
    if (req.kind === "tab-close") return this.closeTab(target, req);
    const uploadPaths = req.kind === "upload" ? requireUploadPaths(req) : [];
    const expression = req.expression ?? req.text;
    if (req.kind === "eval" && (typeof expression !== "string" || expression.trim() === "")) {
      throw new OmniError("invalid_argument", 'act "eval" requires "expression"', {
        hint: 'Example: act browser:chrome:1 eval --expression "document.title"'
      });
    }
    const pageId = await this.pageIdFor(target);
    if (req.kind === "eval") return this.evalScript(target, req, pageId);
    if (req.kind === "upload") {
      return this.uploadFiles(target, req, upstreamRef, uploadPaths, pageId);
    }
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
        args = { pageId, uid: requireUid(), includeSnapshot: true };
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
        args = { pageId, uid: requireUid(), value: req.text ?? "", includeSnapshot: true };
        break;
      case "press":
      case "key": {
        const key = req.key ?? req.text;
        if (key === undefined) {
          throw new OmniError("invalid_argument", `act "${req.kind}" requires --key.`);
        }
        tool = "press_key";
        args = { pageId, key, includeSnapshot: true };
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
        args = { pageId, key: req.direction === "up" ? "PageUp" : "PageDown", includeSnapshot: true };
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
        args = { pageId, uid: requireUid(), includeSnapshot: true };
        break;
      default:
        throw new OmniError(
          "unsupported_capability",
          `Action kind "${req.kind}" is not mapped to chrome-devtools-mcp.`,
          {
            hint:
              "click, right-click (unsupported upstream), type, fill, press, key, scroll (up/down), navigate, goto, open, hover, tab-open, tab-close, eval and upload are mapped; use agent-browser for focus."
          }
        );
    }
    const result = await this.tool(tool, args);
    assertNoChallenge(mcpText(result));
    this.observePageResult(pageId, result);
    const out: ChromeDevtoolsActResult = {
      kind: req.kind,
      sideEffectDelivered: "yes",
      message: `chrome-devtools-mcp ${tool} completed`,
      data: { upstream: "chrome-devtools-mcp", tool },
      ...(req.ref !== undefined ? { ref: req.ref } : {})
    };
    const postNodes = extractCdtSnapshotNodes(result);
    if (postNodes !== undefined && postNodes.length > 0) out.postSnapshotNodes = postNodes;
    return out;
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
