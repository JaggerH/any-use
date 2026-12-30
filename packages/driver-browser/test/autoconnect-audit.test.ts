import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  redactAuditArgs,
  runWithBrowserAuditContext,
  type BrowserMcpProcessAuditEvent
} from "@any-use/core";
import {
  ChromeDevtoolsMcpUpstream,
  type McpToolCaller,
  type McpToolResult,
  type OwnedChromeDevtoolsMcpCaller
} from "../src/index.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function textResult(text: string, structuredContent?: unknown): McpToolResult {
  return {
    content: [{ type: "text", text }],
    ...(structuredContent !== undefined ? { structuredContent } : {})
  };
}

function readJsonl<T>(filePath: string): T[] {
  const raw = readFileSync(filePath, "utf8").trim();
  if (raw === "") return [];
  return raw.split(/\r?\n/).map((line) => JSON.parse(line) as T);
}

describe("browser MCP spawn/exit audit logging and anti-respawn guardrails", () => {
  it("redacts tokens, auth headers, and URL credentials from audit args while preserving safe flags", () => {
    const redacted = redactAuditArgs([
      "/path/to/chrome-devtools-mcp.js",
      "--autoConnect",
      "--token",
      "super-secret-1",
      "--auth-token=super-secret-2",
      "--wsHeaders",
      '{"Authorization":"Bearer jwt-secret-3"}',
      "--wsEndpoint",
      "ws://alice:hunter2@127.0.0.1:9222/devtools/browser/abc?token=qs-secret-4&mode=ok",
      "--filesystem-root",
      "/tmp/uploads",
      "-H",
      "Authorization: Bearer header-secret-5"
    ]);

    const joined = redacted.join(" ");
    expect(joined).not.toContain("super-secret-1");
    expect(joined).not.toContain("super-secret-2");
    expect(joined).not.toContain("jwt-secret-3");
    expect(joined).not.toContain("hunter2");
    expect(joined).not.toContain("qs-secret-4");
    expect(joined).not.toContain("header-secret-5");
    expect(redacted).toContain("--autoConnect");
    expect(redacted).toContain("--filesystem-root");
    expect(redacted).toContain("/tmp/uploads");
    expect(redacted).toContain("[REDACTED]");
    expect(joined).toContain("mode=ok");
  });

  it("writes structured browser_mcp_spawn and browser_mcp_exit events to JSONL with caller, trigger, and redacted args", async () => {
    const dir = makeTempDir("any-use-browser-audit-");
    const auditLogPath = join(dir, "connect.jsonl");
    const events: BrowserMcpProcessAuditEvent[] = [];
    const stderrLines: string[] = [];

    let spawnSeq = 0;
    const upstream = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: "node",
      args: [
        "--autoConnect",
        "--wsHeaders",
        '{"Authorization":"Bearer top-secret-token"}',
        "--token=inline-secret"
      ],
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      timeoutMs: 5_000,
      auditLogPath,
      auditStderr: (line) => stderrLines.push(line),
      onAuditEvent: (event) => events.push(event),
      callerFactory: async (): Promise<OwnedChromeDevtoolsMcpCaller> => {
        spawnSeq += 1;
        const pid = 40_000 + spawnSeq;
        const call: McpToolCaller = async (name) => {
          if (name === "list_pages") {
            if (spawnSeq === 1) {
              throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
            }
            return textResult("7: Inbox (https://example.com) [selected]", {
              pages: [{ id: 7, title: "Inbox", url: "https://example.com", selected: true }]
            });
          }
          return textResult("{}");
        };
        return Object.assign(call, {
          pid,
          isClosed: () => false,
          close: async () => {}
        });
      }
    });

    await runWithBrowserAuditContext(
      { caller: "orca-worker@relayB (pid=9001)", triggerOp: "targets", triggerTarget: "browser:*" },
      () => upstream.targets()
    );
    await upstream.close();

    const diskEvents = readJsonl<BrowserMcpProcessAuditEvent>(auditLogPath);
    expect(diskEvents).toHaveLength(4);
    expect(events).toHaveLength(4);

    expect(diskEvents[0]).toMatchObject({
      event: "browser_mcp_spawn",
      pid: 40_001,
      spawnCount: 1,
      reason: "initial",
      triggerOp: "targets",
      triggerTarget: "browser:*",
      caller: "orca-worker@relayB (pid=9001)"
    });
    expect(diskEvents[0]?.args).toContain("--autoConnect");
    expect(JSON.stringify(diskEvents)).not.toContain("top-secret-token");
    expect(JSON.stringify(diskEvents)).not.toContain("inline-secret");

    expect(diskEvents[1]).toMatchObject({
      event: "browser_mcp_exit",
      pid: 40_001,
      spawnCount: 1,
      reason: "transport_death_rebuild"
    });
    expect(diskEvents[2]).toMatchObject({
      event: "browser_mcp_spawn",
      pid: 40_002,
      spawnCount: 2,
      reason: "respawn_after_transport_death",
      triggerOp: "targets",
      triggerTarget: "browser:*",
      caller: "orca-worker@relayB (pid=9001)"
    });
    expect(diskEvents[3]).toMatchObject({
      event: "browser_mcp_exit",
      pid: 40_002,
      spawnCount: 2,
      reason: "explicit_close"
    });
    expect(stderrLines.length).toBe(4);
    expect(stderrLines[0]).toContain("[any-use-audit] browser_mcp_spawn");
  });

  it("rotates the JSONL audit log when it exceeds auditMaxBytes", async () => {
    const dir = makeTempDir("any-use-audit-rotate-");
    const auditLogPath = join(dir, "connect.jsonl");
    let pidSeq = 50_000;

    const upstream = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: "node",
      args: ["--autoConnect"],
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      timeoutMs: 5_000,
      auditLogPath,
      auditMaxBytes: 350,
      callerFactory: async (): Promise<OwnedChromeDevtoolsMcpCaller> => {
        pidSeq += 1;
        const call: McpToolCaller = async () =>
          textResult("1: Home (https://example.com) [selected]", {
            pages: [{ id: 1, title: "Home", url: "https://example.com", selected: true }]
          });
        return Object.assign(call, {
          pid: pidSeq,
          isClosed: () => false,
          close: async () => {}
        });
      }
    });

    await upstream.targets();
    await upstream.close();
    await upstream.targets();
    await upstream.close();

    expect(existsSync(auditLogPath)).toBe(true);
    expect(existsSync(`${auditLogPath}.1`)).toBe(true);
    const activeEntries = readJsonl<BrowserMcpProcessAuditEvent>(auditLogPath);
    const backupEntries = readJsonl<BrowserMcpProcessAuditEvent>(`${auditLogPath}.1`);
    expect(activeEntries.length).toBeGreaterThanOrEqual(1);
    expect(backupEntries.length).toBeGreaterThanOrEqual(1);
  });

  it("never kills or respawns --autoConnect on MCP -32000 'Request was cancelled' or live-transport generic -32000 errors", async () => {
    let factoryCalls = 0;
    let closeCalls = 0;
    let mode: "cancelled" | "live_generic" | "ok" = "cancelled";

    const upstream = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: "node",
      args: ["--autoConnect"],
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      timeoutMs: 5_000,
      auditLogPath: false,
      callerFactory: async (): Promise<OwnedChromeDevtoolsMcpCaller> => {
        factoryCalls += 1;
        const call: McpToolCaller = async (name) => {
          if (name === "list_pages") {
            if (mode === "cancelled") {
              throw Object.assign(new Error("MCP error -32000: Request was cancelled"), { code: -32000 });
            }
            if (mode === "live_generic") {
              throw Object.assign(new Error("MCP error -32000: Server overloaded"), { code: -32000 });
            }
            return textResult("1: Alive (https://example.com) [selected]", {
              pages: [{ id: 1, title: "Alive", url: "https://example.com", selected: true }]
            });
          }
          return textResult("{}");
        };
        return Object.assign(call, {
          pid: 60_001,
          isClosed: () => false,
          close: async () => {
            closeCalls += 1;
          }
        });
      }
    });

    await expect(upstream.targets()).rejects.toBeDefined();
    expect(factoryCalls).toBe(1);
    expect(closeCalls).toBe(0);

    mode = "live_generic";
    await expect(upstream.targets()).rejects.toBeDefined();
    expect(factoryCalls).toBe(1);
    expect(closeCalls).toBe(0);

    mode = "ok";
    const pages = await upstream.targets();
    expect(pages).toHaveLength(1);
    expect(factoryCalls).toBe(1);
    expect(closeCalls).toBe(0);

    await upstream.close();
    expect(closeCalls).toBe(1);
  });

  it("serializes teardown before respawning so two chrome-devtools-mcp processes never overlap", async () => {
    const timeline: string[] = [];
    let factoryCalls = 0;
    let releaseClose!: () => void;

    const upstream = new ChromeDevtoolsMcpUpstream({
      browser: "chrome",
      command: "node",
      args: ["--autoConnect"],
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      timeoutMs: 5_000,
      auditLogPath: false,
      callerFactory: async (): Promise<OwnedChromeDevtoolsMcpCaller> => {
        const id = ++factoryCalls;
        timeline.push(`spawn:${id}`);
        const call: McpToolCaller = async () =>
          textResult("1: Home (https://example.com) [selected]", {
            pages: [{ id: 1, title: "Home", url: "https://example.com", selected: true }]
          });
        return Object.assign(call, {
          pid: 70_000 + id,
          isClosed: () => false,
          close: async () => {
            timeline.push(`close_start:${id}`);
            if (id === 1) {
              await new Promise<void>((resolve) => {
                releaseClose = resolve;
              });
            }
            timeline.push(`close_end:${id}`);
          }
        });
      }
    });

    await upstream.targets();
    const closing = upstream.close();
    // Kick off a new targets() while caller 1 is still shutting down.
    const nextTargets = upstream.targets();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(timeline).toEqual(["spawn:1", "close_start:1"]);

    releaseClose();
    await Promise.all([closing, nextTargets]);
    expect(timeline).toEqual(["spawn:1", "close_start:1", "close_end:1", "spawn:2"]);
    await upstream.close();
  });
});
