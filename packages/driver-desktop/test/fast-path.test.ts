import { describe, expect, it } from "vitest";
import { parseTarget } from "@omni-use/core";
import {
  AgentDesktopCliBackend,
  DesktopA11yDriver,
  ExternalDesktopCliBackend,
  OpenComputerUseMcpBackend,
  type AgentDesktopMcpCaller,
  type ExecCommandFn,
  type ExecCommandOptions,
  type ExecCommandResult,
  type OpenComputerUseMcpCaller,
  type OpenComputerUseMcpToolResult
} from "../src/index.js";

type Handler = (
  command: string,
  args: string[],
  options?: ExecCommandOptions
) => ExecCommandResult | undefined;

function makeExec(handler: Handler): { exec: ExecCommandFn; calls: Array<{ command: string; args: string[] }> } {
  const calls: Array<{ command: string; args: string[] }> = [];
  const exec: ExecCommandFn = async (command, args, options) => {
    calls.push({ command, args: [...args] });
    const result = handler(command, args, options);
    return result ?? { stdout: "", stderr: `${command}: command not found`, exitCode: 127 };
  };
  return { exec, calls };
}

function jsonOk(value: unknown, exitCode = 0): ExecCommandResult {
  return { stdout: JSON.stringify(value), stderr: "", exitCode };
}

function agEnvelope(command: string, data: unknown): Record<string, unknown> {
  return { version: "2.7", ok: true, command, data };
}

const A11Y_TREE = [
  'Window "Chrome"',
  '    [42] Button "Stream"',
  '    [44] TextField "Search" value="hello" (focused)'
].join("\n");

describe("desktop fast path execution", () => {
  it("caches successful permission probes and honors TTL=0 / clock expiry", async () => {
    let statusCalls = 0;
    let snapshotCalls = 0;
    const { exec } = makeExec((command, args) => {
      if (command !== "agent-desktop") return undefined;
      if (args[0] === "status") {
        statusCalls += 1;
        return jsonOk(agEnvelope("status", {
          permissions: {
            accessibility: { state: "granted" },
            screen_recording: { state: "granted" }
          }
        }));
      }
      if (args[0] === "snapshot") {
        snapshotCalls += 1;
        return jsonOk(agEnvelope("snapshot", {
          tree: [{ role: "button", name: "Save", ref_id: "@s8f3:e1" }]
        }));
      }
      return undefined;
    });
    const target = { surface: "desktop" as const, kind: "app" as const, id: "Notes" };

    const cached = new AgentDesktopCliBackend({ exec, platform: "linux" });
    await cached.snapshot(target);
    await cached.snapshot(target);
    expect(statusCalls).toBe(1);
    expect(snapshotCalls).toBe(2);

    statusCalls = 0;
    const uncached = new AgentDesktopCliBackend({ exec, platform: "linux", permissionCacheTtlMs: 0 });
    await uncached.snapshot(target);
    await uncached.snapshot(target);
    expect(statusCalls).toBe(2);

    statusCalls = 0;
    let clock = 1_000;
    const expiring = new AgentDesktopCliBackend({
      exec,
      platform: "linux",
      now: () => clock,
      permissionCacheTtlMs: 1_000
    });
    await expiring.snapshot(target);
    await expiring.snapshot(target);
    expect(statusCalls).toBe(1);
    clock += 1_001;
    await expiring.snapshot(target);
    expect(statusCalls).toBe(2);
  });

  it("clears the permission cache immediately on permission_denied", async () => {
    let statusCalls = 0;
    let denyClick = false;
    const { exec } = makeExec((command, args) => {
      if (command !== "agent-desktop") return undefined;
      if (args[0] === "status") {
        statusCalls += 1;
        return jsonOk(agEnvelope("status", {
          permissions: {
            accessibility: { state: "granted" },
            screen_recording: { state: "granted" }
          }
        }));
      }
      if (args[0] === "snapshot") {
        return jsonOk(agEnvelope("snapshot", {
          tree: [{ role: "button", name: "Save", ref_id: "@s8f3:e1" }]
        }));
      }
      if (args[0] === "click") {
        if (denyClick) {
          return jsonOk({
            version: "2.7",
            ok: false,
            command: "click",
            error: {
              code: "PERM_DENIED",
              message: "permission denied",
              disposition: { delivery: "not_delivered", retry: "safe" }
            }
          }, 1);
        }
        return jsonOk(agEnvelope("click", {
          action: "click",
          disposition: { delivery: "delivered_verified", retry: "unsafe" }
        }));
      }
      return undefined;
    });
    const backend = new AgentDesktopCliBackend({ exec, platform: "linux" });
    const target = { surface: "desktop" as const, kind: "app" as const, id: "Notes" };
    await backend.snapshot(target);
    expect(statusCalls).toBe(1);

    denyClick = true;
    await expect(backend.act(target, { kind: "click", ref: "@s8f3:e1" })).rejects.toMatchObject({
      code: "permission_denied"
    });
    denyClick = false;
    await backend.snapshot(target);
    expect(statusCalls).toBe(2);
  });

  it("hits the windowAppMap cache and invalidates it on not_found", async () => {
    let listAppsCalls = 0;
    let clickNotFound = false;
    const { exec } = makeExec((command, args) => {
      if (command !== "orca" || args[0] !== "computer") return undefined;
      const sub = args[1];
      if (sub === "capabilities") {
        return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      }
      if (sub === "list-apps") {
        listAppsCalls += 1;
        return jsonOk([{
          name: "chrome",
          pid: 123,
          active: true,
          windows: [{ id: "263568", title: "Google Chrome", active: true }]
        }]);
      }
      if (sub === "get-app-state") {
        return jsonOk({ ok: true, result: { snapshot: { treeText: A11Y_TREE } } });
      }
      if (sub === "click") {
        if (clickNotFound) {
          return jsonOk({ ok: false, error: { code: "not_found", message: "window not found" } });
        }
        return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "clicked" });
      }
      return undefined;
    });
    const backend = new ExternalDesktopCliBackend({ kind: "orca-computer", exec, platform: "win32" });
    const target = { surface: "desktop" as const, kind: "window" as const, id: "263568" };

    await backend.snapshot(target);
    await backend.snapshot(target);
    expect(listAppsCalls).toBe(1);

    clickNotFound = true;
    await expect(
      backend.act(target, { kind: "click", x: 5, y: 5, foreground: true })
    ).rejects.toMatchObject({ code: "not_found" });
    clickNotFound = false;
    await backend.snapshot(target);
    expect(listAppsCalls).toBe(2);
  });

  it("reuses an upstream post-action treeText, updates index/ref caches, and ignores No change", async () => {
    const updatedTree = [
      'Window "Chrome"',
      '    [50] Button "Save"'
    ].join("\n");
    let clickTree = updatedTree;
    const { exec, calls } = makeExec((command, args) => {
      if (command !== "orca" || args[0] !== "computer") return undefined;
      const sub = args[1];
      if (sub === "capabilities") {
        return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      }
      if (sub === "get-app-state") {
        return jsonOk({ ok: true, result: { snapshot: { treeText: A11Y_TREE } } });
      }
      if (sub === "click") {
        return jsonOk({
          ok: true,
          sideEffectDelivered: "yes",
          message: "clicked",
          result: { snapshot: { treeText: clickTree } }
        });
      }
      return undefined;
    });
    const driver = new DesktopA11yDriver({
      backend: new ExternalDesktopCliBackend({ kind: "orca-computer", exec, platform: "win32" })
    });
    const target = parseTarget("desktop:app/chrome");
    const initial = await driver.snapshot(target);
    expect(initial.refs["@e1"]?.key).toBe("cli-index-42");

    const clicked = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(clicked.snapshot?.text).toContain('Button "Save"');
    expect(clicked.snapshot?.refs["@e1"]).toMatchObject({
      role: "Button",
      name: "Save",
      key: "cli-index-50"
    });
    expect(typeof clicked.timingsMs?.total).toBe("number");
    expect(typeof clicked.timingsMs?.upstream).toBe("number");

    await driver.act(target, { kind: "click", ref: "@e1" });
    const clickCalls = calls.filter((call) => call.command === "orca" && call.args[1] === "click");
    expect(clickCalls).toHaveLength(2);
    expect(clickCalls[0]?.args).toContain("42");
    expect(clickCalls[1]?.args).toContain("50");

    clickTree = "No change in the accessibility tree since the previous snapshot.";
    const unchanged = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(unchanged.snapshot).toBeUndefined();
    await driver.act(target, { kind: "click", ref: "@e1" });
    const allClicks = calls.filter((call) => call.command === "orca" && call.args[1] === "click");
    expect(allClicks[3]?.args).toContain("50");
  });

  it("uses the persistent agent-desktop MCP channel and falls back to CLI on transport failure", async () => {
    const mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const mcpCaller: AgentDesktopMcpCaller = async (name, args = {}) => {
      mcpCalls.push({ name, args });
      if (name === "desktop_status") {
        const envelope = agEnvelope("status", {
          permissions: {
            accessibility: { state: "granted" },
            screen_recording: { state: "granted" }
          }
        });
        return { content: [{ type: "text", text: JSON.stringify(envelope) }], isError: false };
      }
      if (name === "desktop_snapshot") {
        return {
          content: [],
          structuredContent: agEnvelope("snapshot", {
            tree: [{ role: "button", name: "Save", ref_id: "@s8f3:e1" }]
          }),
          isError: false
        };
      }
      if (name === "desktop_click") {
        const envelope = {
          version: "2.7",
          ok: false,
          command: "click",
          error: {
            code: "STALE_REF",
            message: "stale ref",
            disposition: { delivery: "not_delivered", retry: "safe" }
          }
        };
        return { content: [{ type: "text", text: JSON.stringify(envelope) }], isError: true };
      }
      return { content: [], structuredContent: agEnvelope(name, {}), isError: false };
    };
    let execCalls = 0;
    const { exec } = makeExec(() => {
      execCalls += 1;
      return undefined;
    });
    const backend = new AgentDesktopCliBackend({ exec, platform: "linux", mcpCaller });
    const target = { surface: "desktop" as const, kind: "app" as const, id: "Notes" };
    const nodes = await backend.snapshot(target);
    expect(nodes[0]?.name).toBe("Save");
    await backend.snapshot(target, { interactive: true, maxDepth: 3, compact: true });
    expect(execCalls).toBe(0);
    expect(mcpCalls.map((call) => call.name)).toEqual([
      "desktop_status",
      "desktop_snapshot",
      "desktop_snapshot"
    ]);
    expect(mcpCalls[2]?.args).toMatchObject({
      app: "Notes",
      interactive_only: true,
      compact: true,
      max_depth: 3,
      include_bounds: true
    });
    await expect(backend.act(target, { kind: "click", ref: "@s8f3:e1" })).rejects.toMatchObject({
      code: "stale_ref"
    });
    expect(execCalls).toBe(0);

    let mcpAttempts = 0;
    const failingMcp: AgentDesktopMcpCaller = async () => {
      mcpAttempts += 1;
      throw new Error("mcp child exited");
    };
    const fallbackExecs: string[][] = [];
    const fallbackExec: ExecCommandFn = async (command, args) => {
      fallbackExecs.push([...args]);
      if (command !== "agent-desktop") return { stdout: "", stderr: "missing", exitCode: 127 };
      if (args[0] === "status") {
        return jsonOk(agEnvelope("status", {
          permissions: {
            accessibility: { state: "granted" },
            screen_recording: { state: "granted" }
          }
        }));
      }
      if (args[0] === "snapshot") {
        return jsonOk(agEnvelope("snapshot", {
          tree: [{ role: "button", name: "Save", ref_id: "@s8f3:e1" }]
        }));
      }
      return { stdout: "", stderr: "unexpected", exitCode: 1 };
    };
    const fallback = new AgentDesktopCliBackend({
      exec: fallbackExec,
      platform: "linux",
      mcpCaller: failingMcp
    });
    const fallbackNodes = await fallback.snapshot(target);
    expect(fallbackNodes[0]?.name).toBe("Save");
    expect(mcpAttempts).toBe(1);
    expect(fallbackExecs.map((args) => args[0])).toEqual(["status", "snapshot"]);
    await fallback.snapshot(target);
    expect(mcpAttempts).toBe(1);
    expect(fallbackExecs.filter((args) => args[0] === "status")).toHaveLength(1);
  });

  it("rebuilds the owned open-computer-use MCP client once after an abnormal exit", async () => {
    let factoryCalls = 0;
    const callers: Array<OpenComputerUseMcpCaller & { closed: boolean; close(): Promise<void> }> = [];
    const makeCaller = (failGetState: boolean) => {
      const state = { closed: false };
      const caller = (async (name: string): Promise<OpenComputerUseMcpToolResult> => {
        if (name === "list_apps") {
          return { structuredContent: { apps: [{ name: "Notes", pid: 42, frontmost: true }] } };
        }
        if (name === "list_windows") {
          return { structuredContent: { windows: [{ window_id: 7, title: "Notes", focused: true }] } };
        }
        if (name === "get_app_state") {
          if (failGetState) throw new Error("EPIPE: mcp child exited");
          return { content: [{ type: "text", text: "1 button Save\n" }] };
        }
        return { content: [{ type: "text", text: "ok" }] };
      }) as OpenComputerUseMcpCaller & { closed: boolean; close(): Promise<void> };
      caller.closed = state.closed;
      caller.close = async () => {
        caller.closed = true;
      };
      callers.push(caller);
      return caller;
    };
    const backend = new OpenComputerUseMcpBackend({
      platform: "darwin",
      exec: async () => ({ stdout: "1.1.7", stderr: "", exitCode: 0 }),
      callerFactory: async () => {
        factoryCalls += 1;
        return makeCaller(factoryCalls === 1);
      }
    });
    const target = { surface: "desktop" as const, kind: "app" as const, id: "Notes" };
    const nodes = await backend.snapshot(target);
    expect(factoryCalls).toBe(2);
    expect(callers[0]?.closed).toBe(true);
    expect(nodes[0]?.name).toBe("Save");
    await backend.snapshot(target);
    expect(factoryCalls).toBe(2);
  });
});
