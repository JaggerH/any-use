import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBundledNodeBin } from "@omni-use/core";
import { resolveAgentDesktopBin } from "../src/index.js";

describe("bundled agent-desktop resolution", () => {
  it("resolves the real bundled agent-desktop entrypoint on disk", () => {
    const bin = resolveBundledNodeBin("agent-desktop", "bin/agent-desktop", import.meta.url);
    expect(bin).not.toBeUndefined();
    expect(bin?.command).toBe(process.execPath);
    expect(bin?.prefixArgs).toEqual([bin?.path]);
    expect(bin?.path.endsWith(join("bin", "agent-desktop"))).toBe(true);
    expect(existsSync(bin?.path ?? "")).toBe(true);
  });

  it("prefers the bundled entrypoint by default and honors env overrides", () => {
    expect(resolveAgentDesktopBin({ env: {} })).toMatchObject({
      bundled: true,
      command: process.execPath
    });
    expect(resolveAgentDesktopBin({ env: { OMNI_USE_AGENT_DESKTOP_BIN: "custom-desktop" } })).toEqual({
      command: "custom-desktop",
      prefixArgs: [],
      bundled: false
    });
    const customExec = async () => ({ stdout: "", stderr: "", exitCode: 1 });
    expect(resolveAgentDesktopBin({ exec: customExec, env: {} })).toBeUndefined();
  });
});
