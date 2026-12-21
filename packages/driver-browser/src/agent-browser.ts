import { readFileSync } from "node:fs";
import {
  OmniError, assertNoChallengeDeep, buildSnapshot, cachedExecProbe, findField, imageDimensions, isRecord, mapUpstreamError, mimeForFormat, nodesFromAny, normalizeFormat,
  num, stripDataUrl, str, waitConditions, waitForSnapshot, type ActRequest, type ActResult, type A11yNode, type BrowserTarget, type DriverTargetInfo, type ExecCommandFn,
  type ScreenshotRequest, type ScreenshotResult, type SnapshotBuildResult, type SnapshotRequestOptions, type WaitClock, type WaitRequest, type WaitResult
} from "@omni-use/core";

export interface AgentBrowserOptions {
  exec: ExecCommandFn;
  bin: string;
  browser: "chrome" | "edge";
  cdpUrl?: string;
  autoConnect: boolean;
  session: string;
  timeoutMs: number;
}

/** Thin wrapper around the official Vercel `agent-browser` CLI (`--json` mode). */
export class AgentBrowserUpstream {
  private readonly selectedTabs = new Set<string>();

  constructor(private readonly opts: AgentBrowserOptions) {}

  async available(): Promise<boolean> {
    return cachedExecProbe(this.opts.exec, `agent-browser:${this.opts.bin}:--version`, async () =>
      (await this.opts.exec(this.opts.bin, ["--version"], { timeoutMs: 5000 })).exitCode === 0
    );
  }

  private commandArgs(args: string[]): string[] {
    const connection = this.opts.cdpUrl !== undefined
      ? ["--cdp", this.opts.cdpUrl]
      : this.opts.autoConnect ? ["--auto-connect"] : [];
    return ["--json", ...connection, "--session", this.opts.session, ...args];
  }

  private async invoke(args: string[], timeoutMs?: number): Promise<Record<string, unknown>> {
    const result = await this.opts.exec(this.opts.bin, this.commandArgs(args), {
      timeoutMs: timeoutMs ?? this.opts.timeoutMs
    }); const stdout = result.stdout.trim(); let parsed: unknown; try {
      parsed = stdout !== "" ? (JSON.parse(stdout) as unknown) : {};
    } catch { parsed = { text: stdout }; }
    if (result.exitCode !== 0) {
      throw mapUpstreamError(
        findField(parsed, ["error", "message"]) ??
          (result.stderr.trim() || `agent-browser exited with code ${result.exitCode}`)
      );
    }
    const env = isRecord(parsed) ? parsed : { data: parsed };
    if (env.error !== undefined && env.error !== null && env.error !== false) throw mapUpstreamError(env.error);
    if (env.success === false || env.ok === false) throw mapUpstreamError(findField(env, ["message", "error"]) ?? "agent-browser reported failure");
    assertNoChallengeDeep(env);
    return env;
  }

    private async ensureTab(target?: BrowserTarget): Promise<void> {
    const tabId = target?.tabId;
    if (tabId === undefined || this.selectedTabs.has(tabId)) return;
    await this.invoke(["tab", "select", tabId]);
    this.selectedTabs.add(tabId);
  }

    private async call(args: string[], target?: BrowserTarget, timeoutMs?: number): Promise<Record<string, unknown>> {
    await this.ensureTab(target);
    return this.invoke(args, timeoutMs);
  }

  async targets(): Promise<DriverTargetInfo[]> {
    const env = await this.call(["tab", "list"]);
    const raw = findField(env, ["tabs", "pages"]) ?? env.data ?? env;
    const tabs = Array.isArray(raw) ? raw : [];
    return tabs.filter(isRecord).map((tab, index) => {
      const id = str(tab.id) ?? str(tab.tabId) ?? str(tab.targetId) ?? str(tab.pageId) ?? String(index + 1);
      const info: DriverTargetInfo = {
        target: `browser:${this.opts.browser}:${id}`,
        surface: "browser", active: tab.active === true || tab.selected === true, meta: { tabId: id, upstream: "agent-browser" }
      }; const title = str(tab.title) ?? str(tab.name); if (title !== undefined) info.title = title; const url = str(tab.url); if (url !== undefined) info.url = url; return info;
    });
  }

  async snapshot(
    target: BrowserTarget, opts: SnapshotRequestOptions
  ): Promise<{ result: SnapshotBuildResult; nodes: A11yNode[] }> {
    const env = await this.call(["snapshot", "-i"], target);
    const raw = findField(env, ["nodes", "snapshot", "tree", "elements", "text", "content"]);
    assertNoChallengeDeep(findField(env, ["title"]), findField(env, ["url"]), raw);
    const nodes = nodesFromAny(raw);
    return { result: buildSnapshot(nodes, opts), nodes };
  }

  async act(target: BrowserTarget, req: ActRequest, upstreamRef: string | undefined): Promise<ActResult> {
    const ref = upstreamRef ?? (req.ref !== undefined ? req.ref.replace(/^@/, "") : undefined); const requireRef = (): string => {
      if (ref === undefined) {
        throw new OmniError("invalid_argument", `act "${req.kind}" requires --ref from the latest snapshot.`, {
          hint: "Run snapshot first and pass one of its @eN refs."
        });
      }
      return ref;
    }; let args: string[]; switch (req.kind) {
      case "click": args = ["click", requireRef()];
        break;
      case "right-click": args = ["click", requireRef(), "--button", "right"];
        break;
      case "fill": args = ["fill", requireRef(), req.text ?? ""];
        break;
      case "type": args = ["type", requireRef(), req.text ?? ""];
        break;
      case "press":
      case "key": {
        const key = req.key ?? req.text;
        if (key === undefined) throw new OmniError("invalid_argument", `act "${req.kind}" requires --key.`);
        args = ["press", key];
        break;
      }
      case "scroll": args = ["scroll", req.direction ?? "down", String(req.amount ?? 500)];
        break;
      case "navigate":
      case "goto":
      case "open": {
        const url = req.url ?? req.text;
        if (url === undefined) throw new OmniError("invalid_argument", `act "${req.kind}" requires --url.`);
        args = ["open", url];
        break;
      }
      case "focus": args = ["focus", requireRef()];
        break;
      case "hover": args = ["hover", requireRef()];
        break;
      default:
        throw new OmniError("unsupported_capability", `Action kind "${req.kind}" is not mapped to agent-browser.`, {
          hint: "Use click, right-click, type, fill, press, key, scroll, navigate, goto, open, focus or hover."
        });
    }
    await this.call(args, target); return {
      kind: req.kind, sideEffectDelivered: "yes",
      message: `agent-browser ${args[0]} completed`,
      data: { upstream: "agent-browser", tool: args[0] }, ...(req.ref !== undefined ? { ref: req.ref } : {})
    };
  }

  async wait(target: BrowserTarget, req: WaitRequest, clock: WaitClock): Promise<WaitResult> {
    const conditions = waitConditions(req);
    if (conditions.length === 0) throw new OmniError("invalid_argument", "wait requires at least one of: text, gone, enabled");
    if (req.text !== undefined && req.gone === undefined && req.enabled === undefined) {
      const start = clock.now(); const timeout = req.timeoutMs !== undefined ? req.timeoutMs + 500 : undefined
      await this.call(["wait", "--text", req.text], target, timeout);
      return { satisfied: true, elapsedMs: clock.now() - start, conditions, matched: { text: req.text } };
    }
    return waitForSnapshot(() => this.snapshot(target, { fullTree: true }).then((out) => out.result), req, clock);
  }

  async screenshot(target: BrowserTarget, req: ScreenshotRequest): Promise<ScreenshotResult> {
    const format = normalizeFormat(req.format); const args = [
      "screenshot", ...(req.fullPage === true ? ["--full-page"] : []), ...(req.format !== undefined ? ["--format", req.format] : [])
    ]; const env = await this.call(args, target); const payload = isRecord(env.data) ? env.data : env;
    let base64 = str(findField(payload, ["data", "base64", "image", "screenshot"]));
        if (base64 === undefined) {
      const path = str(findField(payload, ["path", "file"]));
      if (path !== undefined) base64 = readFileSync(path).toString("base64");
    }
    if (base64 === undefined) throw new OmniError("internal_error", "agent-browser screenshot returned no image data.");
    base64 = stripDataUrl(base64);
    const detected = imageDimensions(base64); return {
      data: base64, mimeType: str(findField(payload, ["mimeType", "mime"])) ?? mimeForFormat(format), format, width: num(findField(payload, ["width"])) ?? detected.width, height: num(findField(payload, ["height"])) ?? detected.height
    };
  }
}
