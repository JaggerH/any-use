import { describe, expect, it } from "vitest";
import { OmniError, formatTarget, parseTarget, type A11yNode } from "@omni-use/core";
import {
  DesktopA11yDriver,
  detectDesktopBackend,
  parseOrcaTreeText,
  type ExecCommandFn,
  type ExecCommandOptions,
  type ExecCommandResult
} from "../src/index.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

interface RecordedCall {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

type Handler = (
  command: string,
  args: string[],
  options?: ExecCommandOptions
) => ExecCommandResult | undefined;

function makeExec(handler: Handler): { exec: ExecCommandFn; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const exec: ExecCommandFn = async (command, args, options) => {
    calls.push({ command, args: [...args], ...(options?.env !== undefined ? { env: { ...options.env } } : {}) });
    const result = handler(command, args, options);
    if (result === undefined) {
      return { stdout: "", stderr: `${command}: command not found`, exitCode: 127 };
    }
    return result;
  };
  return { exec, calls };
}

function jsonOk(value: unknown): ExecCommandResult {
  return { stdout: JSON.stringify(value), stderr: "", exitCode: 0 };
}


function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}


async function expectOmniError(promise: Promise<unknown>, code: string): Promise<OmniError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(OmniError);
    expect((error as OmniError).code).toBe(code);
    return error as OmniError;
  }
  throw new Error(`expected OmniError(${code}) but promise resolved`);
}

function createAgentDesktopSimulator() {
  const state = { noteBody: "", saved: false };

  const tree = () => ({
    elements: [
      {
        role: "AXApplication",
        name: "Notes",
        index: 0,
        children: [
          {
            role: "AXWindow",
            name: "Notes — Untitled",
            index: 1,
            children: [
              {
                role: "AXTextArea",
                name: "Note body",
                value: state.noteBody,
                index: 2,
                rect: { x: 10, y: 20, width: 300, height: 120 }
              },
              { role: "AXButton", name: "Save", index: 3 },
              { role: "AXButton", name: "Continue", index: 4, disabled: state.noteBody.trim() === "" },
              { role: "AXStaticText", name: state.saved ? "Saved" : "Unsaved", index: 5 }
            ]
          }
        ]
      }
    ]
  });

  const handler: Handler = (command, args) => {
    if (command === "agent-desktop" && args[0] === "--version") return { stdout: "1.2.3\n", stderr: "", exitCode: 0 };
    if (command !== "agent-desktop") return undefined;
    if (args[0] === "capabilities") {
      return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
    }
    if (args[0] === "list-apps") {
      return jsonOk([
        {
          name: "Notes",
          pid: 42,
          active: true,
          windows: [{ id: "101", title: "Notes — Untitled", active: true }]
        }
      ]);
    }
    if (args[0] === "get-app-state") return jsonOk(tree());
    if (args[0] === "click") {
      if (flag(args, "--element-index") === "3") state.saved = true;
      return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "Clicked element." });
    }
    if (args[0] === "right-click") {
      return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "Right-clicked element." });
    }
    if (args[0] === "set-value") {
      if (flag(args, "--element-index") === "2") state.noteBody = flag(args, "--value") ?? "";
      return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "Filled text." });
    }
    if (args[0] === "type-text") {
      return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "Typed text." });
    }
    if (args[0] === "press-key") {
      return jsonOk({ ok: true, sideEffectDelivered: "yes", message: `Pressed ${flag(args, "--key") ?? ""}.` });
    }
    if (args[0] === "scroll") {
      return jsonOk({ ok: true, sideEffectDelivered: "no", message: "Scrolled." });
    }
    if (args[0] === "launch-app") {
      return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "Launched app." });
    }
    if (args[0] === "screenshot") {
      return jsonOk({
        ok: true,
        screenshot: { data: TINY_PNG_BASE64, width: 800, height: 600, mimeType: "image/png" }
      });
    }
    return undefined;
  };

  return { handler, state };
}


describe("desktop backend auto-detection", () => {
  it("prefers agent-desktop when installed", async () => {
    const { exec, calls } = makeExec((command, args) => {
      if (command === "agent-desktop" && args[0] === "--version") return { stdout: "1.0.0", stderr: "", exitCode: 0 };
      return undefined;
    });
    const backend = await detectDesktopBackend({ exec, platform: "linux" });
    expect(backend?.kind).toBe("agent-desktop");
    expect(backend?.platform).toBe("linux");
    expect(calls.map((call) => call.command)).toEqual(["agent-desktop"]);
    expect(calls[0]?.args).toEqual(["--version"]);
  });

  it("falls back to orca computer when agent-desktop is missing", async () => {
    const { exec, calls } = makeExec((command, args) => {
      if (command === "orca" && args[0] === "computer" && args[1] === "--help") {
        return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      }
      return undefined;
    });
    const backend = await detectDesktopBackend({ exec, platform: "linux" });
    expect(backend?.kind).toBe("orca-computer");
    expect(calls.map((call) => call.command)).toEqual(["agent-desktop", "orca"]);
    expect(calls[1]?.args).toEqual(["computer", "--help"]);
  });

  it("falls back to open-computer-use (ocu) when agent-desktop and orca are missing", async () => {
    const { exec, calls } = makeExec((command, args) => {
      if (command === "ocu" && args[0] === "--version") {
        return { stdout: "open-computer-use 0.4.0", stderr: "", exitCode: 0 };
      }
      return undefined;
    });
    const backend = await detectDesktopBackend({ exec, platform: "darwin" });
    expect(backend?.kind).toBe("open-computer-use");
    expect(backend?.platform).toBe("darwin");
    expect(calls.map((call) => call.command)).toEqual(["agent-desktop", "orca", "ocu"]);
    expect(calls[2]?.args).toEqual(["--version"]);
  });

  it("returns null when no official desktop engine is installed", async () => {
    const { exec } = makeExec(() => undefined);
    const backend = await detectDesktopBackend({ exec, platform: "darwin" });
    expect(backend).toBeNull();
  });
});

describe("ExternalDesktopCliBackend via DesktopA11yDriver", () => {
  it("reports platform, backend kind and permissions in capabilities()", async () => {
    const sim = createAgentDesktopSimulator();
    const { exec } = makeExec(sim.handler);
    const driver = new DesktopA11yDriver({ exec, platform: "linux" });
    const caps = await driver.capabilities();
    expect(caps.backend).toBe("agent-desktop");
    expect(caps.installed).toBe(true);
    expect(caps.platform).toBe("linux");
    expect(caps.permissions).toEqual({ accessibility: true, screenRecording: true });
    expect(caps.snapshot).toBe(true);
    expect(caps.act).toBe(true);
    expect(caps.targets).toBe(true);
    expect(caps.actions).toEqual(["click", "right-click", "type", "fill", "press", "key", "scroll", "focus", "open"]);
  });

  it("lists apps/windows with pid, title and active metadata", async () => {
    const sim = createAgentDesktopSimulator();
    const { exec, calls } = makeExec(sim.handler);
    const driver = new DesktopA11yDriver({ exec, platform: "linux" });
    const targets = await driver.targets();
    expect(targets).toEqual([
      {
        target: "desktop:app/Notes",
        surface: "desktop",
        title: "Notes",
        pid: 42,
        active: true,
        meta: { kind: "app", backend: "agent-desktop" }
      },
      {
        target: "desktop:window/101",
        surface: "desktop",
        title: "Notes — Untitled",
        pid: 42,
        active: true,
        meta: { kind: "window", app: "Notes", backend: "agent-desktop" }
      }
    ]);
    expect(calls.some((call) => call.command === "agent-desktop" && call.args[0] === "list-apps")).toBe(true);
  });

  it("wraps `orca computer ... --json` when orca is the detected backend", async () => {
    const { exec, calls } = makeExec((command, args) => {
      if (command === "orca" && args[0] === "computer" && args[1] === "--help") {
        return { stdout: "Usage", stderr: "", exitCode: 0 };
      }
      if (command === "orca" && args[0] === "computer" && args[1] === "capabilities") {
        return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      }
      if (command === "orca" && args[0] === "computer" && args[1] === "list-apps") {
        return jsonOk([{ name: "Safari", pid: 7, active: true, windows: [{ id: "55", title: "Start Page" }] }]);
      }
      if (command === "orca" && args[0] === "computer" && args[1] === "get-app-state") {
        return jsonOk([{ role: "AXButton", name: "Back", index: 1 }]);
      }
      if (command === "orca" && args[0] === "computer" && args[1] === "click") {
        return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "Right-clicked via orca." });
      }
      return undefined;
    });
    const driver = new DesktopA11yDriver({ exec, platform: "darwin" });
    const caps = await driver.capabilities();
    expect(caps.backend).toBe("orca-computer");
    expect(caps.platform).toBe("darwin");
    const targets = await driver.targets();
    expect(targets.map((target) => target.target)).toEqual(["desktop:app/Safari", "desktop:window/55"]);
    const listCall = calls.find((call) => call.command === "orca" && call.args[1] === "list-apps");
    expect(listCall?.args).toEqual(["computer", "list-apps", "--json"]);

    const target = parseTarget("desktop:app/Safari");
    await driver.snapshot(target);
    const rightClicked = await driver.act(target, { kind: "right-click", ref: "@e1" });
    expect(rightClicked).toMatchObject({ kind: "right-click", ref: "@e1", sideEffectDelivered: "yes" });
    expect(calls.at(-1)?.args).toEqual([
      "computer",
      "click",
      "--app",
      "Safari",
      "--element-index",
      "1",
      "--mouse-button",
      "right",
      "--no-screenshot",
      "--json"
    ]);
  });

  it("produces @eN snapshots, filters and incremental treeDiff", async () => {
    const sim = createAgentDesktopSimulator();
    const { exec } = makeExec(sim.handler);
    const driver = new DesktopA11yDriver({ exec, platform: "linux" });
    const target = parseTarget("desktop:app/Notes");

    const first = await driver.snapshot(target);
    expect(first.treeDiff).toBe(false);
    expect(first.text).toBe(
      [
        '- Application "Notes"',
        '  - Window "Notes — Untitled"',
        '    - TextArea "Note body" [ref=@e1]',
        '    - Button "Save" [ref=@e2]',
        '    - Button "Continue" [disabled] [ref=@e3]',
        '    - StaticText "Unsaved"'
      ].join("\n")
    );
    expect(first.refs["@e1"]).toEqual({ role: "TextArea", name: "Note body", key: "cli-index-2" });
    expect(first.refs["@e2"]).toEqual({ role: "Button", name: "Save", key: "cli-index-3" });
    expect(first.refs["@e3"]).toEqual({ role: "Button", name: "Continue", key: "cli-index-4" });
    expect(first.nodeCount).toBe(6);
    expect(first.truncated).toBe(false);

    const diff = await driver.snapshot(target, { previous: first.state });
    expect(diff.treeDiff).toBe(true);
    expect(diff.text).toBe("No change in accessibility tree");

    const fullAgain = await driver.snapshot(target, { fullTree: true, previous: first.state });
    expect(fullAgain.treeDiff).toBe(false);
    expect(fullAgain.text).toContain('- Application "Notes"');

    const interactive = await driver.snapshot(target, { interactive: true });
    expect(interactive.text).toContain('Button "Continue"');
    expect(interactive.text).toContain('- Application "Notes"');
    expect(interactive.nodeCount).toBeLessThan(first.nodeCount);

    const queried = await driver.snapshot(target, { query: "continue" });
    expect(queried.text).toContain('Button "Continue"');
    expect(queried.text).not.toContain('"Save"');
    expect(Object.keys(queried.refs)).toEqual(["@e3"]);

    const limited = await driver.snapshot(target, { maxNodes: 2 });
    expect(limited.truncated).toBe(true);
    expect(limited.text).toContain("more not shown (snapshot limit)");
  });

  it("runs click/type/fill/press/scroll/focus/open via --json and resolves refs to CLI indices", async () => {
    const sim = createAgentDesktopSimulator();
    const { exec, calls } = makeExec(sim.handler);
    const driver = new DesktopA11yDriver({ exec, platform: "linux" });
    const target = parseTarget("desktop:app/Notes");
    await driver.snapshot(target);

    const clicked = await driver.act(target, { kind: "click", ref: "@e2" });
    expect(clicked).toMatchObject({ kind: "click", ref: "@e2", sideEffectDelivered: "yes" });
    expect(calls.at(-1)).toMatchObject({
      command: "agent-desktop",
      args: ["click", "--app", "Notes", "--element-index", "3", "--json"]
    });

    const rightClicked = await driver.act(target, { kind: "right-click", ref: "@e2" });
    expect(rightClicked).toMatchObject({ kind: "right-click", ref: "@e2", sideEffectDelivered: "yes" });
    expect(calls.at(-1)).toMatchObject({
      command: "agent-desktop",
      args: ["right-click", "--app", "Notes", "--element-index", "3", "--json"]
    });

    const filled = await driver.act(target, { kind: "fill", ref: "e1", text: "hello world" });
    expect(filled.ref).toBe("@e1");
    expect(calls.at(-1)?.args).toEqual([
      "set-value",
      "--app",
      "Notes",
      "--element-index",
      "2",
      "--value",
      "hello world",
      "--json"
    ]);

    const typed = await driver.act(target, { kind: "type", ref: "@e1", text: "!" });
    expect(typed.sideEffectDelivered).toBe("yes");
    expect(calls.at(-1)?.args).toEqual([
      "type-text",
      "--app",
      "Notes",
      "--element-index",
      "2",
      "--text",
      "!",
      "--json"
    ]);

    const pressed = await driver.act(target, { kind: "press", key: "Enter" });
    expect(pressed.message).toContain("Return");
    expect(calls.at(-1)?.args).toContain("Return");

    const scrolled = await driver.act(target, { kind: "scroll", direction: "down", amount: 600, foreground: true });
    expect(scrolled.kind).toBe("scroll");
    const scrollArgs = calls.at(-1)?.args ?? [];
    expect(scrollArgs).toContain("--pages");
    expect(scrollArgs[scrollArgs.indexOf("--pages") + 1]).toBe("2");
    expect(scrollArgs).toContain("--restore-window");

    const focused = await driver.act(target, { kind: "focus", ref: "@e3" });
    expect(focused.kind).toBe("focus");

    const opened = await driver.act(target, { kind: "open" });
    expect(opened.sideEffectDelivered).toBe("yes");
    expect(calls.at(-1)?.args).toEqual(["launch-app", "--app", "Notes", "--json"]);
  });

  it("never passes --restore-window unless foreground:true is explicit", async () => {
    const sim = createAgentDesktopSimulator();
    const { exec, calls } = makeExec(sim.handler);
    const driver = new DesktopA11yDriver({ exec, platform: "linux" });
    const target = parseTarget("desktop:app/Notes");
    await driver.snapshot(target);
    await driver.act(target, { kind: "click", ref: "@e2" });
    expect(calls.at(-1)?.args).not.toContain("--restore-window");
    await driver.act(target, { kind: "click", ref: "@e2", foreground: true });
    expect(calls.at(-1)?.args).toContain("--restore-window");
  });

  it("waits for text/enabled conditions with polling and times out with wait_timeout", async () => {
    const sim = createAgentDesktopSimulator();
    const { exec } = makeExec(sim.handler);
    const driver = new DesktopA11yDriver({ exec, platform: "linux", now: () => Date.now() });
    const target = parseTarget("desktop:app/Notes");
    const snap = await driver.snapshot(target);

    const filled = await driver.act(target, { kind: "fill", ref: "@e1", text: "note text" });
    expect(filled.sideEffectDelivered).toBe("yes");

    const enabled = await driver.wait(target, { enabled: "@e3", timeoutMs: 500, pollIntervalMs: 5 });
    expect(enabled.satisfied).toBe(true);
    expect(enabled.conditions).toEqual(['enabled="@e3"']);
    expect(enabled.matched?.enabledRef).toBe("@e3");
    expect(enabled.matched?.enabledKey).toBe("cli-index-4");

    await driver.snapshot(target);
    await driver.act(target, { kind: "click", ref: "@e2" });
    const saved = await driver.wait(target, { text: "Saved", timeoutMs: 500, pollIntervalMs: 5 });
    expect(saved.satisfied).toBe(true);
    expect(saved.matched?.text).toBe("Saved");
    expect(saved.elapsedMs).toBeGreaterThanOrEqual(0);

    const gone = await driver.wait(target, { gone: "never-there", timeoutMs: 500, pollIntervalMs: 5 });
    expect(gone.matched?.gone).toBe("never-there");

    const timeout = await expectOmniError(
      driver.wait(target, { text: "never appears", timeoutMs: 30, pollIntervalMs: 5 }),
      "wait_timeout"
    );
    expect(timeout.retryable).toBe(true);
    expect(timeout.sideEffectDelivered).toBe("no");
    expect(snap.refs["@e1"]).toBeDefined();
  });

  it("returns screenshots and validates formats", async () => {
    const sim = createAgentDesktopSimulator();
    const { exec } = makeExec(sim.handler);
    const driver = new DesktopA11yDriver({ exec, platform: "linux" });
    const target = parseTarget("desktop:app/Notes");
    const shot = await driver.screenshot(target, { format: "png" });
    expect(shot).toEqual({
      data: TINY_PNG_BASE64,
      mimeType: "image/png",
      format: "png",
      width: 800,
      height: 600
    });
    await expectOmniError(driver.screenshot(target, { format: "gif" as never }), "invalid_argument");
  });

  it("reports stale_ref for unknown or missing snapshot refs", async () => {
    const sim = createAgentDesktopSimulator();
    const { exec } = makeExec(sim.handler);
    const driver = new DesktopA11yDriver({ exec, platform: "linux" });
    const target = parseTarget("desktop:app/Notes");
    const noSnapshot = await expectOmniError(driver.act(target, { kind: "click", ref: "@e1" }), "stale_ref");
    expect(noSnapshot.retryable).toBe(true);
    expect(noSnapshot.sideEffectDelivered).toBe("no");
    expect(noSnapshot.hint).toBeTruthy();

    await driver.snapshot(target);
    const stale = await expectOmniError(driver.act(target, { kind: "click", ref: "@e99" }), "stale_ref");
    expect(stale.sideEffectDelivered).toBe("no");
    expect(stale.retryable).toBe(true);
    expect(stale.hint).toContain("@eN");

    await expectOmniError(driver.act(target, { kind: "click" }), "invalid_argument");
    await expectOmniError(driver.act(target, { kind: "fill", ref: "@e1" }), "invalid_argument");
    await expectOmniError(driver.act(target, { kind: "navigate", url: "https://example.com" }), "unsupported_capability");
  });

  it("maps missing accessibility/screen-recording permissions to permission_denied with OS hints", async () => {
    const noAccess = makeExec((command, args, options) => {
      if (command === "agent-desktop" && args[0] === "--version") return { stdout: "1.0.0", stderr: "", exitCode: 0 };
      if (command === "agent-desktop" && args[0] === "capabilities") {
        return jsonOk({ permissions: { accessibility: false, screenRecording: true } });
      }
      return undefined;
    });
    const driver = new DesktopA11yDriver({ exec: noAccess.exec, platform: "darwin" });
    const target = parseTarget("desktop:app/Notes");
    const error = await expectOmniError(driver.snapshot(target), "permission_denied");
    expect(error.sideEffectDelivered).toBe("no");
    expect(error.retryable).toBe(false);
    expect(error.hint).toContain("System Settings");
    expect(error.hint).toContain("Accessibility");
    expect(noAccess.calls.some((call) => call.args.includes("get-app-state") && !call.args.includes("--json"))).toBe(
      false
    );
    expect(noAccess.calls.some((call) => call.args[0] === "get-app-state")).toBe(false);

    const noScreen = makeExec((command, args) => {
      if (command === "agent-desktop" && args[0] === "--version") return { stdout: "1.0.0", stderr: "", exitCode: 0 };
      if (command === "agent-desktop" && args[0] === "capabilities") {
        return jsonOk({ permissions: { accessibility: true, screenRecording: false } });
      }
      return undefined;
    });
    const driver2 = new DesktopA11yDriver({ exec: noScreen.exec, platform: "darwin" });
    const shotError = await expectOmniError(driver2.screenshot(target), "permission_denied");
    expect(shotError.sideEffectDelivered).toBe("no");
    expect(shotError.hint).toContain("Screen Recording");
  });
});


describe("official upstream engine availability", () => {
  it("wraps open-computer-use (ocu) when it is the detected upstream CLI", async () => {
    const { exec, calls } = makeExec((command, args) => {
      if (command === "ocu" && args[0] === "--version") {
        return { stdout: "open-computer-use 0.4.0", stderr: "", exitCode: 0 };
      }
      if (command !== "ocu") return undefined;
      if (args[0] === "capabilities") {
        return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      }
      if (args[0] === "list-apps") {
        return jsonOk([{ name: "Finder", pid: 5, active: true, windows: [{ id: "9", title: "Home" }] }]);
      }
      if (args[0] === "get-app-state") {
        return jsonOk([
          {
            role: "AXWindow",
            name: "Home",
            index: 0,
            children: [{ role: "AXButton", name: "Open", index: 1 }]
          }
        ]);
      }
      if (args[0] === "click") return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "Clicked via ocu." });
      if (args[0] === "right-click") return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "Right-clicked via ocu." });
      if (args[0] === "screenshot") {
        return jsonOk({
          ok: true,
          screenshot: { data: TINY_PNG_BASE64, width: 640, height: 480, mimeType: "image/png" }
        });
      }
      return undefined;
    });
    const driver = new DesktopA11yDriver({ exec, platform: "darwin" });
    const caps = await driver.capabilities();
    expect(caps.installed).toBe(true);
    expect(caps.backend).toBe("open-computer-use");
    expect(caps.platform).toBe("darwin");
    expect(caps.permissions).toEqual({ accessibility: true, screenRecording: true });

    const targets = await driver.targets();
    expect(targets.map((target) => target.target)).toEqual(["desktop:app/Finder", "desktop:window/9"]);

    const target = parseTarget("desktop:app/Finder");
    const snap = await driver.snapshot(target);
    expect(snap.text).toContain('Button "Open" [ref=@e1]');
    const clicked = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(clicked.sideEffectDelivered).toBe("yes");
    const rightClicked = await driver.act(target, { kind: "right-click", ref: "@e1" });
    expect(rightClicked).toMatchObject({ kind: "right-click", ref: "@e1", sideEffectDelivered: "yes" });
    expect(calls.at(-1)).toMatchObject({
      command: "ocu",
      args: ["right-click", "--app", "Finder", "--element-index", "1", "--json"]
    });
    const shot = await driver.screenshot(target);
    expect(shot.data).toBe(TINY_PNG_BASE64);
    expect(shot.width).toBe(640);
    expect(shot.height).toBe(480);

    const ocuCalls = calls.filter((call) => call.command === "ocu");
    expect(ocuCalls.some((call) => call.args[0] === "click" && call.args.at(-1) === "--json")).toBe(true);
    expect(ocuCalls.filter((call) => call.args[0] !== "--version").every((call) => call.args.at(-1) === "--json")).toBe(true);
  });

  it("reports installed:false with install guidance and rejects verbs when no engine is installed", async () => {
    const { exec } = makeExec(() => undefined);
    const driver = new DesktopA11yDriver({ exec, platform: "linux" });

    const caps = await driver.capabilities();
    expect(caps.installed).toBe(false);
    expect(caps.backend).toBe("none");
    expect(caps.platform).toBe("linux");
    expect(caps.snapshot).toBe(false);
    expect(caps.act).toBe(false);
    expect(caps.wait).toBe(false);
    expect(caps.screenshot).toBe(false);
    expect(caps.targets).toBe(false);
    expect(caps.permissions).toEqual({ accessibility: false, screenRecording: false });
    expect(caps.installHints).toHaveLength(3);
    const guidance = (caps.installHints ?? []).join(" ");
    expect(guidance).toContain("agent-desktop");
    expect(guidance).toContain("orca computer");
    expect(guidance).toContain("open-computer-use");
    expect(caps.notes).toContain("Install an official desktop engine");

    const info = await driver.backendInfo();
    expect(info).toEqual({ kind: "none", platform: "linux", installed: false });

    const target = parseTarget("desktop:app/Notes");
    const operations: Array<[string, () => Promise<unknown>]> = [
      ["targets", () => driver.targets()],
      ["snapshot", () => driver.snapshot(target)],
      ["act", () => driver.act(target, { kind: "click", ref: "@e1" })],
      ["wait", () => driver.wait(target, { text: "Saved", timeoutMs: 10 })],
      ["screenshot", () => driver.screenshot(target)]
    ];
    for (const [name, operation] of operations) {
      const error = await expectOmniError(operation(), "unsupported_capability");
      expect(name).toBeTruthy();
      expect(error.sideEffectDelivered).toBe("no");
      expect(error.retryable).toBe(false);
      expect(error.hint).toBe(
        "Install an official desktop engine (e.g. agent-desktop, open-computer-use, or orca computer)."
      );
    }
  });

  it("maps upstream background_unavailable and permission_denied responses to OmniError", async () => {
    let sawForeground = false;
    const tree = [
      {
        role: "AXApplication",
        name: "Notes",
        index: 0,
        children: [{ role: "AXButton", name: "Save", index: 1 }]
      }
    ];
    const { exec } = makeExec((command, args) => {
      if (command === "agent-desktop" && args[0] === "--version") {
        return { stdout: "1.0.0", stderr: "", exitCode: 0 };
      }
      if (command !== "agent-desktop") return undefined;
      if (args[0] === "capabilities") {
        return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      }
      if (args[0] === "get-app-state") return jsonOk({ elements: tree });
      if (args[0] === "click") {
        if (!args.includes("--restore-window")) {
          return jsonOk({
            ok: false,
            error: {
              code: "background_unavailable",
              message: "Cannot click in the background.",
              retryable: true,
              sideEffectDelivered: "no"
            }
          });
        }
        sawForeground = true;
        return jsonOk({ ok: true, sideEffectDelivered: "yes", message: "Clicked in foreground." });
      }
      return undefined;
    });
    const driver = new DesktopA11yDriver({ exec, platform: "darwin" });
    const target = parseTarget("desktop:app/Notes");
    await driver.snapshot(target);

    const backgroundError = await expectOmniError(
      driver.act(target, { kind: "click", ref: "@e1" }),
      "background_unavailable"
    );
    expect(backgroundError.sideEffectDelivered).toBe("no");
    expect(backgroundError.hint).toBe("Pass foreground:true only with explicit user approval.");

    const foreground = await driver.act(target, { kind: "click", ref: "@e1", foreground: true });
    expect(foreground.sideEffectDelivered).toBe("yes");
    expect(sawForeground).toBe(true);

    const denied = makeExec((command, args) => {
      if (command === "agent-desktop" && args[0] === "--version") {
        return { stdout: "1.0.0", stderr: "", exitCode: 0 };
      }
      if (command === "agent-desktop" && args[0] === "capabilities") {
        return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      }
      if (command === "agent-desktop" && args[0] === "get-app-state") {
        return { stdout: "", stderr: "permission denied: accessibility is not granted", exitCode: 1 };
      }
      return undefined;
    });
    const deniedDriver = new DesktopA11yDriver({ exec: denied.exec, platform: "darwin" });
    const permissionError = await expectOmniError(deniedDriver.snapshot(target), "permission_denied");
    expect(permissionError.sideEffectDelivered).toBe("no");
    expect(permissionError.hint).toContain("System Settings");
  });
});

describe("DesktopA11yDriver target validation", () => {
  it("rejects non-desktop targets and formats targets canonically", async () => {
    const sim = createAgentDesktopSimulator();
    const { exec } = makeExec(sim.handler);
    const driver = new DesktopA11yDriver({ exec, platform: "linux" });
    const browser = parseTarget("browser:chrome:1");
    await expectOmniError(driver.snapshot(browser), "invalid_argument");
    await expectOmniError(driver.act(browser, { kind: "click", ref: "@e1" }), "invalid_argument");
    expect(formatTarget(parseTarget("desktop:app/Notes"))).toBe("desktop:app/Notes");
    expect(formatTarget(parseTarget("desktop:window/101"))).toBe("desktop:window/101");
  });
});


describe("orca computer real CLI compatibility", () => {
  const ORCA_TREE_TEXT = [
    'Window "Google Chrome"',
    '  Group "Bookmarks"',
    '  [42] Button "Stream"',
    '    [43] MenuItem "Download"',
    '  [44] TextField "Search" value="hello" (focused)',
    '  [45] Button "Continue" (disabled)',
    '  ... 7 more not shown (snapshot limit)',
    '  3 inactive browser tabs omitted'
  ].join("\n");

  function createOrcaSimulator() {
    const handler: Handler = (command, args) => {
      if (command !== "orca" || args[0] !== "computer") return undefined;
      if (args[1] === "--help") return { stdout: "Usage: orca computer", stderr: "", exitCode: 0 };
      if (args[1] === "capabilities") {
        return jsonOk({ permissions: { accessibility: true, screenRecording: true } });
      }
      if (args[1] === "list-apps") {
        return jsonOk([
          {
            name: "chrome",
            pid: 123,
            active: true,
            windows: [{ id: "263568", title: "Google Chrome", active: true }]
          }
        ]);
      }
      if (args[1] === "get-app-state") {
        return jsonOk({ ok: true, result: { snapshot: { treeText: ORCA_TREE_TEXT, elementCount: 6 } } });
      }
      if (["click", "type-text", "set-value", "press-key", "scroll", "launch-app"].includes(args[1] ?? "")) {
        return jsonOk({ ok: true, sideEffectDelivered: "yes", message: `${args[1]} completed.` });
      }
      return undefined;
    };
    return makeExec(handler);
  }

  it("parses result.snapshot.treeText into A11yNode[] with cli-index keys and @eN refs", async () => {
    const { exec, calls } = createOrcaSimulator();
    const driver = new DesktopA11yDriver({ exec, platform: "windows" });
    const target = parseTarget("desktop:app/chrome");
    const snap = await driver.snapshot(target);

    expect(snap.text).toContain('Button "Stream"');
    expect(snap.text).toContain('MenuItem "Download"');
    expect(snap.text).toContain('TextField "Search"');
    expect(snap.refs["@e1"]).toMatchObject({ role: "Button", name: "Stream", key: "cli-index-42" });
    expect(snap.refs["@e2"]).toMatchObject({ role: "MenuItem", name: "Download", key: "cli-index-43" });
    expect(snap.refs["@e3"]).toMatchObject({ role: "TextField", name: "Search", key: "cli-index-44" });
    expect(snap.refs["@e4"]).toMatchObject({ role: "Button", name: "Continue", key: "cli-index-45" });

    const clicked = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(clicked).toMatchObject({ kind: "click", ref: "@e1", sideEffectDelivered: "yes" });
    expect(calls.at(-1)?.args).toEqual([
      "computer", "click", "--app", "chrome", "--element-index", "42", "--no-screenshot", "--json"
    ]);

    const rightClicked = await driver.act(target, { kind: "right-click", ref: "@e1" });
    expect(rightClicked).toMatchObject({ kind: "right-click", ref: "@e1", sideEffectDelivered: "yes" });
    expect(calls.at(-1)?.args).toEqual([
      "computer", "click", "--app", "chrome", "--element-index", "42",
      "--mouse-button", "right", "--no-screenshot", "--json"
    ]);
  });

  it("parses bracketed, colon, spaced, diff, container and status line formats", () => {
    const treeText = [
      'App=Google Chrome (pid 123)',
      'Window: "Google Chrome", App: Google Chrome.',
      '',
      'Window "Google Chrome"',
      '  Group "Bookmarks"',
      '  [42] Button "Stream"',
      '  ~ [43] TextField "Search" value="hello" (disabled, focused)',
      '  44: Button "Save"',
      '  45 Button "Cancel"',
      '  + [46] Link "More"',
      '  ... 3 more not shown (snapshot limit)',
      '  10 inactive browser tabs omitted',
      'No change in the accessibility tree since the previous snapshot.',
      '',
      'The focused UI element is TextField Search.'
    ].join("\n");
    const indexes = new Map<string, number>();
    const nodes = parseOrcaTreeText(treeText, (key, index) => indexes.set(key, index));
    expect(nodes).toHaveLength(1);
    const root = nodes[0]!;
    expect(root.role).toBe("Window");
    expect(root.interactive).toBe(false);
    expect(root.children?.map((child) => [child.role, child.key])).toEqual([
      ["Group", undefined],
      ["Button", "cli-index-42"],
      ["TextField", "cli-index-43"],
      ["Button", "cli-index-44"],
      ["Button", "cli-index-45"],
      ["Link", "cli-index-46"]
    ]);
    const group = root.children?.[0];
    expect(group?.interactive).toBe(false);
    const search = root.children?.[2];
    expect(search).toMatchObject({
      role: "TextField",
      name: "Search",
      value: "hello",
      disabled: true,
      focused: true,
      interactive: true,
      key: "cli-index-43"
    });
    expect(indexes.get("cli-index-42")).toBe(42);
    expect(indexes.get("cli-index-46")).toBe(46);
  });

  it("passes --app chrome --window-id 263568 for desktop:window targets", async () => {
    const { exec, calls } = createOrcaSimulator();
    const driver = new DesktopA11yDriver({ exec, platform: "windows" });
    const target = parseTarget("desktop:window/263568");
    const snap = await driver.snapshot(target);

    expect(snap.refs["@e1"]?.key).toBe("cli-index-42");
    const snapshotCall = calls.find((call) => call.args[1] === "get-app-state");
    expect(snapshotCall?.args).toEqual([
      "computer", "get-app-state", "--app", "chrome", "--window-id", "263568", "--no-screenshot", "--json"
    ]);

    await driver.act(target, { kind: "click", ref: "@e1" });
    expect(calls.at(-1)?.args).toEqual([
      "computer", "click", "--app", "chrome", "--window-id", "263568",
      "--element-index", "42", "--no-screenshot", "--json"
    ]);
  });

  it("forwards --query and --max-elements with --no-screenshot on snapshot", async () => {
    const { exec, calls } = createOrcaSimulator();
    const driver = new DesktopA11yDriver({ exec, platform: "windows" });
    const target = parseTarget("desktop:app/chrome");
    await driver.snapshot(target, { query: "Stream", maxNodes: 5 });
    const call = calls.filter((item) => item.args[1] === "get-app-state").at(-1);
    expect(call?.args).toEqual([
      "computer", "get-app-state", "--app", "chrome",
      "--query", "Stream", "--max-elements", "5", "--no-screenshot", "--json"
    ]);
  });

  it("uses positional app argument for launch-app on an open action", async () => {
    const { exec, calls } = createOrcaSimulator();
    const driver = new DesktopA11yDriver({ exec, platform: "windows" });
    const target = parseTarget("desktop:app/chrome");
    const opened = await driver.act(target, { kind: "open" });
    expect(opened.sideEffectDelivered).toBe("yes");
    expect(calls.at(-1)?.args).toEqual(["computer", "launch-app", "chrome", "--json"]);
  });
});
