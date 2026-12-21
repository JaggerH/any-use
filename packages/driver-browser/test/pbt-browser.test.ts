import { describe, expect, it } from "vitest";
import { OmniError, parseTarget } from "@omni-use/core";
import {
  BrowserDriver,
  mapUpstreamError,
  parseSnapshotText,
  type ExecCommandFn,
  type McpToolCaller,
  type McpToolResult
} from "../src/index.js";

class Rng {
  private state: number;
  constructor(seed: number) { this.state = seed >>> 0 || 1; }
  next(): number { this.state = (this.state + 0x6d2b79f5) >>> 0; let t = this.state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) >>> 0; }
  int(max: number): number { return this.next() % max; }
  pick<T>(items: readonly T[]): T { return items[this.int(items.length)] as T; }
  bool(p = 0.5): boolean { return this.next() / 0x1_0000_0000 < p; }
}

describe("PBT browser: snapshot parsing, refs and challenge zero-bypass", () => {
  it("parses 200 random snapshot lines, unescapes strings and handles [index] prefixes", () => {
    const rng = new Rng(21);
    for (let i = 0; i < 200; i += 1) {
      const role = rng.pick(["button", "textbox", "link", "heading"]);
      const name = `Name ${i} ${rng.pick(["a", "b", "é", "x y"])}`;
      const value = rng.bool() ? ` value="v${i}"` : "";
      const flags = `${rng.bool() ? " [disabled]" : ""}${rng.bool() ? " [focused]" : ""}${rng.bool() ? " [interactive]" : ""}`;
      const ref = rng.bool() ? ` [ref=e${i}]` : "";
      const line = `${rng.pick(["", "  "])}- ${role} "${name}"${value}${flags}${ref}`;
      const nodes = parseSnapshotText(line);
      expect(nodes).toHaveLength(1);
      const node = nodes[0]!;
      expect(node.role).toBe(role);
      expect(node.name).toBe(name);
      if (value) expect(node.value).toBe(`v${i}`);
      expect(node.disabled === true).toBe(flags.includes("disabled"));
      expect(node.focused === true).toBe(flags.includes("focused"));
      expect(node.interactive === true).toBe(flags.includes("interactive"));
      if (ref) expect(node.key).toBe(`e${i}`);
    }
    const escaped = parseSnapshotText('- button "a' + "\\\\" + 'b' + "\\" + 'n' + 'c"')[0]!;
    expect(escaped.name).toBe("a\\b\nc");
    const indexed = parseSnapshotText('- [7] button "x"')[0]!;
    expect(indexed.key).toBe("index:7");
    expect(indexed.role).toBe("button");
  });

  it("strips leading @ from upstream refs before forwarding to chrome-devtools-mcp", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") return { content: [{ type: "text", text: JSON.stringify([{ id: 1, title: "Home", url: "https://example.com" }]) }] };
      if (name === "select_page") return { content: [{ type: "text", text: "{}" }] };
      if (name === "take_snapshot") return { content: [{ type: "text", text: '- button "Buy" [ref=@e1]' }] };
      return { content: [{ type: "text", text: "{}" }] };
    };
    const driver = new BrowserDriver({ mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:1");
    await driver.snapshot(target, {});
    await driver.act(target, { kind: "click", ref: "@e1" });
    expect(calls.find((c) => c.name === "click")?.args).toEqual({ pageId: 1, uid: "e1" });
  });

  it("rejects structuredContent and object-tree challenges for both browser upstreams", async () => {
    const structured: McpToolCaller = async (name) => {
      if (name === "list_pages") return { content: [{ type: "text", text: JSON.stringify([{ id: 1, title: "Home", url: "https://example.com" }]) }] };
      if (name === "select_page") return { content: [{ type: "text", text: "{}" }] };
      if (name === "take_snapshot") return { content: [], structuredContent: { nodes: [{ role: "heading", name: "Verify you are human" }, { role: "button", name: "Continue" }] } } as McpToolResult;
      if (name === "click") return { content: [], structuredContent: { message: "captcha required" } } as McpToolResult;
      return { content: [{ type: "text", text: "{}" }] };
    };
    const cdt = new BrowserDriver({ mcpToolCaller: structured });
    await expect(cdt.snapshot(parseTarget("browser:chrome:1"), {})).rejects.toMatchObject({ code: "challenge_detected" });

    let clickChallenge = false;
    const cdt2 = new BrowserDriver({
      mcpToolCaller: async (name, args = {}) => {
        if (name === "list_pages") return { content: [{ type: "text", text: JSON.stringify([{ id: 1, title: "Home", url: "https://example.com" }]) }] };
        if (name === "select_page") return { content: [{ type: "text", text: "{}" }] };
        if (name === "take_snapshot") return { content: [{ type: "text", text: 'uid=1_0 RootWebArea "Shop"\n  uid=1_1 button "Buy"' }] };
        if (name === "click" && clickChallenge) return { content: [], structuredContent: { message: "captcha required" } } as McpToolResult;
        void args;
        return { content: [{ type: "text", text: "{}" }] };
      }
    });
    const t2 = parseTarget("browser:chrome:1");
    await cdt2.snapshot(t2, {});
    clickChallenge = true;
    await expect(cdt2.act(t2, { kind: "click", ref: "@e1" })).rejects.toMatchObject({ code: "challenge_detected" });

    const exec: ExecCommandFn = async (command, args) => {
      if (args[0] === "--version") return { stdout: "agent-browser 1.0.0", stderr: "", exitCode: 0 };
      if (args.includes("snapshot")) return { stdout: JSON.stringify({ success: true, data: { snapshot: { nodes: [{ role: "heading", name: "Just a moment..." }] } } }), stderr: "", exitCode: 0 };
      return { stdout: JSON.stringify({ success: true, data: {} }), stderr: "", exitCode: 0 };
    };
    const agent = new BrowserDriver({ exec, detect: () => ({ agentBrowser: true, chromeDevtoolsMcp: false }) });
    await expect(agent.snapshot(parseTarget("browser:chrome:t1"), {})).rejects.toMatchObject({ code: "challenge_detected" });
  });

  it("expands challenge markers in mapUpstreamError (Turnstile/Verify human/Cloudflare/not a robot)", () => {
    for (const marker of ["Turnstile challenge", "Verify human", "Cloudflare challenge", "I'm not a robot", "cf-challenge"]) {
      const mapped = mapUpstreamError({ error: { code: "internal_error", message: marker } });
      expect(mapped.code).toBe("challenge_detected");
      expect(mapped.sideEffectDelivered).toBe("no");
    }
    expect(mapUpstreamError(new OmniError("not_found", "x")).code).toBe("not_found");
  });
});
