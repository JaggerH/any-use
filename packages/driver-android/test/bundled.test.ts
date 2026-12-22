import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBundledNodeBin } from "@omni-use/core";
import { resolveMobileMcpBin } from "../src/index.js";

describe("bundled @mobilenext/mobile-mcp resolution", () => {
  it("resolves the real bundled mobile-mcp entrypoint on disk", () => {
    const bin = resolveBundledNodeBin("@mobilenext/mobile-mcp", "lib/index.js", import.meta.url);
    expect(bin).not.toBeUndefined();
    expect(bin?.command).toBe(process.execPath);
    expect(bin?.prefixArgs).toEqual([bin?.path]);
    expect(bin?.path.endsWith(join("lib", "index.js"))).toBe(true);
    expect(existsSync(bin?.path ?? "")).toBe(true);
  });

  it("prefers the bundled entrypoint and keeps explicit/env overrides", () => {
    const bundled = resolveMobileMcpBin({ env: {} });
    expect(bundled).toMatchObject({ bundled: true, command: process.execPath, args: [] });
    expect(bundled?.prefixArgs[0]?.endsWith(join("mobile-mcp", "lib", "index.js"))).toBe(true);

    expect(resolveMobileMcpBin({ command: "custom-mobile-mcp", env: {} })).toEqual({
      command: "custom-mobile-mcp",
      args: ["-y", "@mobilenext/mobile-mcp@latest"],
      prefixArgs: [],
      bundled: false
    });
    expect(resolveMobileMcpBin({ env: { OMNI_USE_MOBILE_MCP_BIN: "/opt/mobile/index.js" } })).toMatchObject({
      command: process.execPath,
      args: [],
      bundled: false
    });

    const customExec = async () => ({ stdout: "", stderr: "", exitCode: 1 });
    expect(resolveMobileMcpBin({ exec: customExec, env: {} })).toBeNull();
  });
});
