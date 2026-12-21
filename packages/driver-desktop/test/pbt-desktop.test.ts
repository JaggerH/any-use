import { describe, expect, it } from "vitest";
import { OmniError, OmniRouter, parseTarget } from "@omni-use/core";
import {
  AgentDesktopCliBackend,
  DesktopA11yDriver,
  ExternalDesktopCliBackend,
  parseOrcaTreeText,
  type ExecCommandFn,
  type ExecCommandResult
} from "../src/index.js";

class Rng {
  private state: number;
  constructor(seed: number) { this.state = seed >>> 0 || 1; }
  next(): number { this.state = (this.state + 0x6d2b79f5) >>> 0; let t = this.state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) >>> 0; }
  int(max: number): number { return this.next() % max; }
  pick<T>(items: readonly T[]): T { return items[this.int(items.length)] as T; }
  bool(p = 0.5): boolean { return this.next() / 0x1_0000_0000 < p; }
  string(n: number, alphabet = "abcXYZ 019_.-:\"'()"): string { let out = ""; for (let i = 0; i < n; i += 1) out += alphabet[this.int(alphabet.length)]; return out; }
}

const ok = (stdout: unknown): ExecCommandResult => ({ stdout: JSON.stringify(stdout), stderr: "", exitCode: 0 });

describe("PBT desktop: orca treeText, challenge and headless safety", () => {
  it("parses 200 random structured treeText lines, 100 hierarchies and 200 garbage inputs", () => {
    const rng = new Rng(11);
    const roles = ["button", "text field", "static text", "check box", "AXButton", "heading"];
    for (let i = 0; i < 200; i += 1) {
      const role = rng.pick(roles);
      const name = `N ${rng.string(rng.int(8), "abcXYZ 019_.-")}`;
      const indexMode = rng.pick(["bracket", "colon", "space", "none"] as const);
      const prefix = indexMode === "bracket" ? `[${i}] ` : indexMode === "colon" ? `${i}: ` : indexMode === "space" ? `${i} ` : "";
      const flags = rng.pick(["", " (disabled)", " (focused)", " (disabled, focused)"]);
      const value = rng.bool() ? ` value="v${i}"` : "";
      const nodes = parseOrcaTreeText(`${prefix}${role} "${name}"${value}${flags}`);
      expect(nodes).toHaveLength(1);
      const node = nodes[0]!;
      expect(node.role).toBe(role.startsWith("AX") ? role.slice(2) : role);
      if (indexMode !== "none") expect(node.key).toBe(`cli-index-${i}`);
      expect(node.disabled === true).toBe(flags.includes("disabled"));
      expect(node.focused === true).toBe(flags.includes("focused"));
      if (value) expect(node.value).toBe(`v${i}`);
    }
    for (let c = 0; c < 100; c += 1) {
      const lines: string[] = [];
      const stack: Array<{ indent: number; name: string }> = [];
      const expected = new Map<string, string | undefined>();
      for (let i = 0; i < 15; i += 1) {
        const indent = rng.int(4) * 2;
        const name = `n${c}_${i}`;
        while (stack.length > 0 && indent <= stack[stack.length - 1]!.indent) stack.pop();
        expected.set(name, stack.length > 0 ? stack[stack.length - 1]!.name : undefined);
        lines.push(`${" ".repeat(indent)}[${i}] button "${name}"`);
        stack.push({ indent, name });
      }
      const actual = new Map<string, string | undefined>();
      const walk = (nodes: ReturnType<typeof parseOrcaTreeText>, parent: string | undefined): void => {
        for (const node of nodes) { actual.set(node.name as string, parent); if (node.children) walk(node.children, node.name as string); }
      };
      walk(parseOrcaTreeText(lines.join("\n")), undefined);
      expect(actual).toEqual(expected);
    }
    const alphabet = "abcXYZ019 \t\"'()[]{},:=.~+-\\/@#\n";
    for (let i = 0; i < 200; i += 1) {
      const lines = Array.from({ length: 6 }, () => Array.from({ length: rng.int(50) }, () => alphabet[rng.int(alphabet.length)]).join(""));
      const first = parseOrcaTreeText(lines.join("\n"));
      expect(JSON.stringify(parseOrcaTreeText(lines.join("\n")))).toBe(JSON.stringify(first));
    }
  });

  it("detects challenge markers in desktop snapshot, act and error paths", async () => {
    const challengeSnapshotExec: ExecCommandFn = async (command, args) => {
      if (command === "agent-desktop") return { stdout: "", stderr: "not found", exitCode: 127 };
      if (command === "orca" && args[1] === "--help") return { stdout: "Usage", stderr: "", exitCode: 0 };
      if (command === "orca" && args[1] === "capabilities") return ok({ permissions: { accessibility: true, screenRecording: true } });
      if (command === "orca" && args[1] === "get-app-state") return ok({ result: { snapshot: { treeText: '[1] heading "Turnstile challenge"' } } });
      return ok({ ok: true, sideEffectDelivered: "yes", message: "ok" });
    };
    const router = new OmniRouter();
    router.registerDriver(new DesktopA11yDriver({ exec: challengeSnapshotExec }));
    const snap = await router.snapshot("desktop:app/Notes");
    expect(snap.ok).toBe(false);
    if (!snap.ok) expect(snap.error.code).toBe("challenge_detected");

    const challengeActExec: ExecCommandFn = async (command, args) => {
      if (command === "agent-desktop") return { stdout: "", stderr: "not found", exitCode: 127 };
      if (command === "orca" && args[1] === "--help") return { stdout: "Usage", stderr: "", exitCode: 0 };
      if (command === "orca" && args[1] === "capabilities") return ok({ permissions: { accessibility: true, screenRecording: true } });
      if (command === "orca" && args[1] === "get-app-state") return ok({ result: { snapshot: { treeText: '[1] button "Save"' } } });
      if (command === "orca" && args[1] === "click") return ok({ ok: true, sideEffectDelivered: "yes", message: "CAPTCHA shown" });
      return ok({ ok: true, sideEffectDelivered: "yes", message: "ok" });
    };
    const actRouter = new OmniRouter();
    actRouter.registerDriver(new DesktopA11yDriver({ exec: challengeActExec }));
    expect((await actRouter.snapshot("desktop:app/Notes")).ok).toBe(true);
    const act = await actRouter.act("desktop:app/Notes", { kind: "click", ref: "@e1" });
    expect(act.ok).toBe(false);
    if (!act.ok) expect(act.error.code).toBe("challenge_detected");

    const errorExec: ExecCommandFn = async (command, args) => {
      if (command === "agent-desktop") return { stdout: "", stderr: "not found", exitCode: 127 };
      if (command === "orca" && args[1] === "--help") return { stdout: "Usage", stderr: "", exitCode: 0 };
      if (command === "orca" && args[1] === "capabilities") return ok({ permissions: { accessibility: true, screenRecording: true } });
      return { stdout: "", stderr: "Verify human required", exitCode: 1 };
    };
    const errRouter = new OmniRouter();
    errRouter.registerDriver(new DesktopA11yDriver({ exec: errorExec }));
    const failed = await errRouter.snapshot("desktop:app/Notes");
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.code).toBe("challenge_detected");
  });

  it("never sends foreground flags without opt-in across 120 action combos and forwards launch-app restore on opt-in", async () => {
    const rng = new Rng(3);
    for (let i = 0; i < 120; i += 1) {
      const kind = rng.pick(["agent-desktop", "orca-computer", "open-computer-use"] as const);
      const action = rng.pick(["click", "right-click", "type", "fill", "press", "scroll", "focus", "open"] as const);
      const foreground = rng.pick([undefined, false, true, "true"] as unknown[]);
      const calls: string[][] = [];
      const exec: ExecCommandFn = async (command, args) => {
        calls.push([command, ...args]);
        if (command === "orca" && args[1] === "capabilities") return ok({ permissions: { accessibility: true, screenRecording: true } });
        if (command === "orca" && args[1] === "list-apps") return ok({ apps: [{ name: "Notes", windows: [{ id: "101" }] }] });
        if (args.includes("--screenshot-format") || args[0] === "screenshot") return ok({ screenshot: { data: "AA==", width: 1, height: 1, mimeType: "image/png" } });
        if (args[0] === "get-app-state" || args[1] === "get-app-state") return ok({ result: { snapshot: { treeText: '[1] button "Save"' } } });
        return ok({ ok: true, sideEffectDelivered: "yes", message: "ok" });
      };
      const backend = new ExternalDesktopCliBackend({ kind, platform: "linux", exec });
      const target = { surface: "desktop" as const, kind: "app" as const, id: "Notes" };
      const req: Record<string, unknown> = { kind: action, ref: "@e1", text: "hello", key: "Enter", url: action === "open" ? undefined : "https://example.com", direction: "down", amount: 300 };
      if (foreground !== undefined) req.foreground = foreground;
      await backend.act(target, req as never, { index: 1 });
      const args = (calls[calls.length - 1] as string[]).slice(kind === "orca-computer" ? 2 : 1);
      if (foreground !== true) expect(args).not.toContain("--restore-window");
      if (kind === "orca-computer" && action === "open" && foreground === true) expect(args).toContain("--restore-window");
      expect(args).not.toContain("--foreground");
    }
  });

  it("preserves agent-desktop qualified refs and rejects bare @eN", async () => {
    const exec: ExecCommandFn = async (command, args) => {
      if (command !== "agent-desktop") return { stdout: "", stderr: "missing", exitCode: 127 };
      if (args[0] === "--version") return { stdout: "1.4.1", stderr: "", exitCode: 0 };
      if (args[0] === "status") return ok({ ok: true, data: { permissions: { accessibility: { state: "granted" }, screen_recording: { state: "granted" } } } });
      if (args[0] === "click") return ok({ ok: true, data: { disposition: { delivery: "delivered_verified", retry: "unsafe" } } });
      return ok({ ok: true, data: {} });
    };
    const backend = new AgentDesktopCliBackend({ exec, platform: "linux" });
    const target = parseTarget("desktop:app/Notes");
    if (target.surface !== "desktop") throw new Error("desktop");
    await expect(backend.act(target, { kind: "click", ref: "@e1" }, { key: "@e1" })).rejects.toBeInstanceOf(OmniError);
    const res = await backend.act(target, { kind: "click", ref: "@s8f3k2p9:e1" }, { key: "@s8f3k2p9:e1" });
    expect(res.sideEffectDelivered).toBe("yes");
  });
});
