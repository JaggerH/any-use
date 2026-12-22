import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTarget, resolveBundledNodeBin } from "@omni-use/core";
import { BrowserDriver, type ExecCommandFn, type ExecCommandResult } from "../src/index.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3V3wAAAABJRU5ErkJggg==";

function ok(stdout: unknown): ExecCommandResult {
  return { stdout: JSON.stringify(stdout), stderr: "", exitCode: 0 };
}

function commandTail(args: string[]): string[] {
  const session = args.indexOf("--session");
  return session >= 0 ? args.slice(session + 2) : args;
}

const bundled = resolveBundledNodeBin("agent-browser", "bin/agent-browser.js", import.meta.url);
const bundledAvailable = bundled !== undefined && existsSync(bundled.path);

describe.skipIf(!bundledAvailable)("bundled agent-browser CLI contract", () => {
  function runHelp(command?: string): { status: ReturnType<typeof spawnSync>["status"]; text: string } {
    if (bundled === undefined) throw new Error("bundled agent-browser binary is missing");
    const args = [...bundled.prefixArgs, ...(command === undefined ? [] : [command]), "--help"];
    const result = spawnSync(bundled.command, args, { encoding: "utf8", timeout: 15_000 });
    return {
      status: result.status,
      text: `${result.stdout ?? ""}${result.stderr ?? ""}`
    };
  }

  it("documents every subcommand and flag emitted by BrowserDriver's agent-browser upstream", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omni-ab-contract-"));
    const shotPath = join(dir, "shot.png");
    writeFileSync(shotPath, Buffer.from(TINY_PNG_BASE64, "base64"));

    const rawCalls: string[][] = [];
    const tails: string[][] = [];
    const exec: ExecCommandFn = async (command, args) => {
      rawCalls.push([command, ...args]);
      const tail = commandTail(args);
      tails.push(tail);
      if (tail[0] === "tab") {
        if (tail[1] === "list") {
          return ok({
            success: true,
            data: {
              tabs: [
                {
                  tabId: "t1",
                  targetId: "CDP1",
                  title: "Shop",
                  url: "https://example.com",
                  active: true
                }
              ]
            }
          });
        }
        if (tail[1] === "new") {
          return ok({
            success: true,
            data: { tabId: "t2", targetId: "CDP2", url: tail[2] ?? "about:blank" }
          });
        }
        if (tail[1] === "close") {
          return ok({ success: true, data: { closed: true, tabId: tail[2] } });
        }
        return ok({ success: true, data: { tabId: tail[1] } });
      }
      if (tail[0] === "snapshot") {
        return ok({ success: true, data: { snapshot: '- button "Go" [ref=e1]' } });
      }
      if (tail[0] === "screenshot") {
        return ok({ success: true, data: { path: shotPath } });
      }
      if (tail[0] === "eval") {
        return ok({ success: true, data: { result: "ok" } });
      }
      return ok({ success: true, data: {} });
    };

    const driver = new BrowserDriver({
      exec,
      env: {},
      browser: "chrome",
      upstream: "agent-browser",
      detect: () => ({ agentBrowser: true, chromeDevtoolsMcp: false })
    });
    const t1 = parseTarget("browser:chrome:t1");
    const t2 = parseTarget("browser:chrome:t2");

    try {
      await driver.targets();
      await driver.snapshot(t1, {});
      await driver.act(t1, { kind: "click", ref: "@e1" });
      await driver.act(t1, { kind: "right-click", ref: "@e1" });
      await driver.act(t1, { kind: "fill", ref: "@e1", text: "hello" });
      await driver.act(t1, { kind: "type", ref: "@e1", text: " world" });
      await driver.act(t1, { kind: "press", key: "Enter" });
      await driver.act(t1, { kind: "key", key: "Tab" });
      await driver.act(t1, { kind: "scroll", direction: "down", amount: 420 });
      await driver.act(t1, { kind: "open", url: "https://example.com/next" });
      await driver.act(t1, { kind: "goto", url: "https://example.com/goto" });
      await driver.act(t1, { kind: "navigate", url: "https://example.com/nav" });
      await driver.act(t1, { kind: "focus", ref: "@e1" });
      await driver.act(t1, { kind: "hover", ref: "@e1" });
      await driver.act(t1, { kind: "eval", expression: "document.title" });
      await driver.act(t1, { kind: "upload", ref: "@e1", paths: ["/tmp/a.txt"] });
      await driver.act(t1, { kind: "tab-open", url: "https://example.com/new" });
      await driver.act(t2, { kind: "tab-close" });
      await driver.wait(t1, { text: "Done", timeoutMs: 1000 });
      await driver.screenshot(t1, { fullPage: true, format: "jpeg" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const topHelp = runHelp();
    expect(topHelp.status).toBe(0);
    for (const flag of ["--json", "--auto-connect", "--cdp", "--session"]) {
      expect(topHelp.text).toContain(flag);
    }

    // Every call emitted by the driver carries the global JSON/connection/session flags.
    for (const call of rawCalls) {
      const args = call.slice(1);
      expect(args).toContain("--json");
      expect(args).toContain("--session");
      expect(args.includes("--auto-connect") || args.includes("--cdp")).toBe(true);
    }

    const helpCache = new Map<string, string>();
    const helpFor = (command: string): string => {
      const cached = helpCache.get(command);
      if (cached !== undefined) return cached;
      const result = runHelp(command);
      expect(result.status, `agent-browser ${command} --help`).toBe(0);
      helpCache.set(command, result.text);
      return result.text;
    };

    const emittedCommands = new Set(tails.map((tail) => tail[0] as string));
    for (const command of [
      "tab",
      "snapshot",
      "click",
      "fill",
      "type",
      "press",
      "scroll",
      "open",
      "focus",
      "hover",
      "eval",
      "wait",
      "screenshot",
      "upload"
    ]) {
      const help = helpFor(command);
      expect(help.length, `agent-browser ${command} --help output`).toBeGreaterThan(0);
      expect(emittedCommands.has(command), `expected BrowserDriver to emit ${command}`).toBe(true);
    }

    // Every subcommand-scoped flag emitted must be documented by that subcommand's help.
    for (const tail of tails) {
      const command = tail[0] as string;
      const help = helpFor(command);
      for (const token of tail.slice(1)) {
        if (!token.startsWith("-") || token === "--") continue;
        expect(help.includes(token), `agent-browser ${command} --help should document ${token} (emitted ${tail.join(" ")})`).toBe(
          true
        );
      }
    }

    const tabHelp = helpFor("tab");
    expect(tabHelp).toContain("<t<N>|label|target>");
    expect(/\bselect\b/i.test(tabHelp)).toBe(false);
    const tabTails = tails.filter((tail) => tail[0] === "tab");
    expect(tabTails.some((tail) => tail[1] === "select")).toBe(false);
    expect(tabTails.some((tail) => /^t\d+$/.test(tail[1] ?? ""))).toBe(true);

    const snapshotHelp = helpFor("snapshot");
    expect(snapshotHelp).toContain("-i, --interactive");

    const clickHelp = helpFor("click");
    expect(clickHelp).toContain("--button");
    expect(clickHelp).toContain("right");

    const fillHelp = helpFor("fill");
    expect(fillHelp).toContain("[--]");
    const typeHelp = helpFor("type");
    expect(typeHelp).toContain("[--]");

    const evalHelp = helpFor("eval");
    expect(evalHelp).toContain("eval [options] <script>");
    expect(evalHelp).toContain("-b, --base64");

    const waitHelp = helpFor("wait");
    expect(waitHelp).toContain("--text");
    expect(waitHelp).toContain("--timeout");

    const uploadHelp = helpFor("upload");
    expect(uploadHelp).toContain("upload <selector> <files...>");

    const screenshotHelp = helpFor("screenshot");
    expect(screenshotHelp).toContain("--full");
    expect(screenshotHelp).toContain("--screenshot-format");
    expect(screenshotHelp).not.toMatch(/--full-page\b/);
    expect(screenshotHelp).not.toMatch(/--format\b/);
  });
});
