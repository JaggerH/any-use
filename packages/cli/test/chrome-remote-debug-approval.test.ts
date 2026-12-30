import { describe, expect, it } from "vitest";
import type { AnyDriver, DriverTargetInfo, SnapshotBuildResult } from "@any-use/core";
import {
  approveChromeRemoteDebuggingOnce,
  createChromeRemoteDebuggingApprover
} from "../src/chrome-remote-debug-approval.js";

function fakeDesktop(options: {
  targets: DriverTargetInfo[];
  snapshotText: string;
  entries: Array<{ ref?: string; role: string; name?: string; disabled?: boolean }>;
}): { driver: AnyDriver; clicks: Array<{ ref?: string }> } {
  const clicks: Array<{ ref?: string }> = [];
  const snapshot: SnapshotBuildResult = {
    text: options.snapshotText,
    treeDiff: false,
    refs: {},
    nodeCount: options.entries.length,
    truncated: false,
    hiddenCount: 0,
    state: {
      version: 1,
      entries: options.entries.map((entry, index) => ({
        id: `e${index + 1}`,
        parentId: null,
        depth: 0,
        text: entry.name ?? entry.role,
        role: entry.role,
        ...(entry.name !== undefined ? { name: entry.name } : {}),
        ...(entry.ref !== undefined ? { ref: entry.ref } : {}),
        ...(entry.disabled !== undefined ? { disabled: entry.disabled } : {})
      }))
    }
  };
  const driver = {
    surface: "desktop",
    capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
    targets: async () => options.targets,
    snapshot: async () => snapshot,
    act: async (_target: unknown, request: { ref?: string }) => {
      clicks.push({ ref: request.ref });
      return { kind: "click", sideEffectDelivered: "yes", ...(request.ref ? { ref: request.ref } : {}) };
    },
    wait: async () => ({ satisfied: true, elapsedMs: 1, conditions: [] }),
    screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 1, height: 1 })
  } as unknown as AnyDriver;
  return { driver, clicks };
}

const PROMPT_TARGET: DriverTargetInfo = {
  target: "desktop:window/101",
  surface: "desktop",
  title: "要允许远程调试吗？",
  active: true,
  meta: { kind: "window", app: "Google Chrome" }
};

describe("Chrome remote-debugging approval", () => {
  it("clicks Allow on a native Chrome permission dialog", async () => {
    const { driver, clicks } = fakeDesktop({
      targets: [PROMPT_TARGET],
      snapshotText: [
        "- dialog \"要允许远程调试吗？\"",
        "  - text \"一款外部应用请求完全控制此 Chrome 会话\"",
        "  - button \"允许\" [ref=@e1]",
        "  - button \"拒绝\" [ref=@e2]"
      ].join("\n"),
      entries: [
        { ref: "@e1", role: "button", name: "允许" },
        { ref: "@e2", role: "button", name: "拒绝" }
      ]
    });
    const result = await approveChromeRemoteDebuggingOnce(driver);
    expect(result).toMatchObject({ approved: true, target: "desktop:window/101", button: "允许" });
    expect(clicks).toEqual([{ ref: "@e1" }]);
  });

  it("does not click normal Chrome windows without the remote-debugging prompt", async () => {
    const normalChrome: DriverTargetInfo = {
      target: "desktop:window/102",
      surface: "desktop",
      title: "Example page - Google Chrome",
      active: true,
      meta: { kind: "window", app: "Google Chrome" }
    };
    const { driver, clicks } = fakeDesktop({
      targets: [normalChrome],
      snapshotText: "- button \"允许\" [ref=@e1]",
      entries: [{ ref: "@e1", role: "button", name: "允许" }]
    });
    const result = await approveChromeRemoteDebuggingOnce(driver, { inspectActiveChrome: true });
    expect(result.approved).toBe(false);
    expect(clicks).toEqual([]);
  });

  it("handles English dialogs and refuses to click a disabled Allow button", async () => {
    const prompt: DriverTargetInfo = {
      ...PROMPT_TARGET,
      target: "desktop:window/103",
      title: "Allow remote debugging?"
    };
    const { driver, clicks } = fakeDesktop({
      targets: [prompt],
      snapshotText: "- dialog \"Allow remote debugging?\"\n- button \"Allow\" [ref=@e1]",
      entries: [{ ref: "@e1", role: "button", name: "Allow", disabled: true }]
    });
    const result = await approveChromeRemoteDebuggingOnce(driver);
    expect(result.approved).toBe(false);
    expect(clicks).toEqual([]);
  });

  it("does not scan until triggered and stops after approving", async () => {
    const { driver, clicks } = fakeDesktop({
      targets: [PROMPT_TARGET],
      snapshotText: "- dialog \"要允许远程调试吗？\"\n- button \"允许\" [ref=@e1]",
      entries: [{ ref: "@e1", role: "button", name: "允许" }]
    });
    const originalTargets = driver.targets.bind(driver);
    let targetCalls = 0;
    driver.targets = async () => {
      targetCalls += 1;
      return originalTargets();
    };
    const approver = createChromeRemoteDebuggingApprover(driver, {
      intervalMs: 5,
      windowMs: 200,
      inspectActiveChromeEvery: 1
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(targetCalls).toBe(0);
    approver.trigger("connect");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(clicks).toEqual([{ ref: "@e1" }]);
    const afterApproval = targetCalls;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(targetCalls).toBe(afterApproval);
    approver.stop();
  });
});
