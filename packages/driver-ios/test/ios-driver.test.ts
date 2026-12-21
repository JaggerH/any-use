import { describe, expect, it } from "vitest";
import { parseTarget } from "@omni-use/core";
import {
  IosDriver,
  MOBILE_MCP_INSTALL_HINT,
  createIosDriver,
  type MobileMcpCaller,
  type MobileMcpToolResult
} from "../src/index.js";

const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const DEVICES = [
  { platform: "ios", udid: "SIM-1", name: "iPhone 15", kind: "sim", state: "Booted" },
  { platform: "ios", udid: "DEV-1", name: "My iPhone", kind: "device", state: "device" },
  { platform: "android", serial: "emulator-5554", name: "Pixel", state: "device" },
  { platform: "ios", udid: "SIM-2", type: "iOS Simulator", state: "Booted" }
];

const SCREEN = {
  nodes: [
    {
      role: "Application",
      name: "Shop",
      children: [
        { role: "button", name: "Login", clickable: true, bounds: { x: 20, y: 40, width: 100, height: 40 } },
        { role: "textbox", name: "Email", clickable: true, bounds: "[10,100][310,150]" },
        { role: "button", name: "Submit", clickable: true, enabled: false, bounds: "[0,200][100,240]" }
      ]
    }
  ]
};

interface Call {
  name: string;
  args: Record<string, unknown>;
}

function makeCaller(handler: (name: string, args: Record<string, unknown>) => unknown): {
  caller: MobileMcpCaller;
  calls: Call[];
} {
  const calls: Call[] = [];
  const caller: MobileMcpCaller = async (name, args = {}) => {
    calls.push({ name, args });
    const out = handler(name, args);
    if (typeof out === "object" && out !== null && ("content" in out || "isError" in out)) {
      return out as MobileMcpToolResult;
    }
    return { content: [{ type: "text", text: JSON.stringify(out ?? {}) }] };
  };
  return { caller, calls };
}

function standardCaller(extra?: (name: string, args: Record<string, unknown>) => unknown) {
  return makeCaller((name, args) => {
    const custom = extra?.(name, args);
    if (custom !== undefined) return custom;
    if (name === "mobile_list_available_devices") return DEVICES;
    if (name === "mobile_get_accessibility_snapshot") return SCREEN;
    if (name === "mobile_take_screenshot") {
      return { content: [{ type: "image", data: TINY_PNG, mimeType: "image/png" }] };
    }
    return { ok: true };
  });
}

const SIM_TARGET = parseTarget("ios:sim/SIM-1");
const DEVICE_TARGET = parseTarget("ios:device/DEV-1");

describe("IosDriver: thin @mobilenext/mobile-mcp wrapper", () => {
  it("reports capabilities and lists iOS simulators and physical devices only", async () => {
    const { caller } = standardCaller();
    const driver = createIosDriver({ caller });
    expect(driver).toBeInstanceOf(IosDriver);
    const caps = await driver.capabilities();
    expect(caps).toMatchObject({
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true,
      installed: true,
      upstream: "@mobilenext/mobile-mcp",
      permissions: { installed: true }
    });
    expect(caps.notes).toContain("@mobilenext/mobile-mcp");
    const targets = await driver.targets();
    expect(targets.map((item) => item.target)).toEqual(["ios:sim/SIM-1", "ios:device/DEV-1", "ios:sim/SIM-2"]);
    expect(targets[0]).toMatchObject({ surface: "ios", title: "iPhone 15", active: true });
    expect(targets[1]).toMatchObject({ surface: "ios", title: "My iPhone", active: false });
    expect(targets[0]?.meta).toMatchObject({ deviceId: "SIM-1", upstream: "@mobilenext/mobile-mcp" });
  });

  it("snapshots iOS devices with @eN refs, incremental treeDiff, query and line-format support", async () => {
    const { caller, calls } = standardCaller();
    const driver = new IosDriver({ caller });
    const first = await driver.snapshot(SIM_TARGET, {});
    expect(first.text).toContain('- Application "Shop"');
    expect(first.text).toContain('- button "Login" [ref=@e1]');
    expect(first.refs["@e1"]).toMatchObject({ role: "button", name: "Login" });
    expect(first.nodeCount).toBe(4);
    expect(calls[0]).toEqual({ name: "mobile_get_accessibility_snapshot", args: { deviceId: "SIM-1" } });

    const query = await driver.snapshot(SIM_TARGET, { query: "email", fullTree: true });
    expect(query.text).toContain('textbox "Email"');
    expect(query.text).not.toContain("Login");

    const changedCaller = makeCaller((name) => {
      if (name === "mobile_get_accessibility_snapshot") {
        return {
          nodes: [
            {
              role: "Application",
              name: "Shop",
              children: [{ role: "button", name: "Login now", clickable: true, bounds: "[20,40][120,80]" }]
            }
          ]
        };
      }
      return {};
    });
    const changedDriver = new IosDriver({ caller: changedCaller.caller });
    const baseline = await changedDriver.snapshot(SIM_TARGET, {});
    const deltaCaller = makeCaller((name) => {
      if (name === "mobile_get_accessibility_snapshot") {
        return {
          nodes: [
            {
              role: "Application",
              name: "Shop",
              children: [{ role: "button", name: "Login later", clickable: true, bounds: "[20,40][120,80]" }]
            }
          ]
        };
      }
      return {};
    });
    const deltaDriver = new IosDriver({ caller: deltaCaller.caller });
    const delta = await deltaDriver.snapshot(SIM_TARGET, { previous: baseline.state });
    expect(delta.treeDiff).toBe(true);
    expect(delta.text).toContain("~");
    expect(delta.text).toContain("Login later");

    const lineCaller = makeCaller((name) => {
      if (name === "mobile_get_accessibility_snapshot") return '- Button "Sign in" [clickable]\n- TextField "Email"';
      return {};
    });
    const lineDriver = new IosDriver({ caller: lineCaller.caller });
    const lineSnap = await lineDriver.snapshot(SIM_TARGET, {});
    expect(lineSnap.text).toContain('- Button "Sign in" [ref=@e1]');
    expect(lineSnap.refs["@e1"]).toMatchObject({ role: "Button", name: "Sign in" });
  });

  it("maps act kinds to mobile-mcp tools for simulator and device targets", async () => {
    const { caller, calls } = standardCaller();
    const driver = new IosDriver({ caller });
    await driver.snapshot(SIM_TARGET, {});
    const last = () => calls[calls.length - 1] as Call;

    const click = await driver.act(SIM_TARGET, { kind: "click", ref: "@e1" });
    expect(click).toMatchObject({ kind: "click", ref: "@e1", sideEffectDelivered: "yes" });
    expect(last()).toEqual({ name: "mobile_click", args: { deviceId: "SIM-1", x: 70, y: 60 } });

    await driver.act(SIM_TARGET, { kind: "fill", ref: "@e2", text: "user@example.com" });
    expect(calls[calls.length - 2]).toEqual({ name: "mobile_click", args: { deviceId: "SIM-1", x: 160, y: 125 } });
    expect(last()).toEqual({ name: "mobile_fill_text", args: { deviceId: "SIM-1", text: "user@example.com" } });

    await driver.act(DEVICE_TARGET, { kind: "type", text: "hello" });
    expect(last()).toEqual({ name: "mobile_type_keys", args: { deviceId: "DEV-1", text: "hello" } });
    await driver.act(DEVICE_TARGET, { kind: "press", key: "Home" });
    expect(last()).toEqual({ name: "mobile_press_button", args: { deviceId: "DEV-1", button: "Home" } });
    await driver.act(DEVICE_TARGET, { kind: "scroll", direction: "down" });
    expect(last()).toEqual({ name: "mobile_swipe", args: { deviceId: "DEV-1", direction: "down", amount: 300 } });
    await driver.act(DEVICE_TARGET, { kind: "navigate", url: "https://example.com" });
    expect(last()).toEqual({ name: "mobile_open_url", args: { deviceId: "DEV-1", url: "https://example.com" } });
    await driver.act(DEVICE_TARGET, { kind: "open", text: "com.apple.mobilesafari" });
    expect(last()).toEqual({ name: "mobile_launch_app", args: { deviceId: "DEV-1", appId: "com.apple.mobilesafari" } });

    await expect(driver.act(SIM_TARGET, { kind: "click", ref: "@e9" })).rejects.toMatchObject({ code: "stale_ref" });
    await expect(driver.act(SIM_TARGET, { kind: "click", ref: "@e3" })).rejects.toMatchObject({ code: "disabled" });
    await expect(driver.act(SIM_TARGET, { kind: "hover", ref: "@e1" })).rejects.toMatchObject({
      code: "unsupported_capability"
    });
  });

  it("captures screenshots, waits on snapshots and reports wait_timeout", async () => {
    let now = 0;
    let screen: unknown = SCREEN;
    const { caller, calls } = makeCaller((name) => {
      if (name === "mobile_get_accessibility_snapshot") return screen;
      if (name === "mobile_take_screenshot") {
        return { content: [{ type: "image", data: TINY_PNG, mimeType: "image/png" }] };
      }
      return {};
    });
    const driver = new IosDriver({
      caller,
      now: () => now,
      sleep: async (ms) => {
        now += Math.max(ms, 5);
      }
    });
    const shot = await driver.screenshot(DEVICE_TARGET, { fullPage: true });
    expect(shot).toMatchObject({ data: TINY_PNG, mimeType: "image/png", format: "png", width: 1, height: 1 });
    expect(calls[0]).toEqual({ name: "mobile_take_screenshot", args: { deviceId: "DEV-1" } });

    const textWait = await driver.wait(SIM_TARGET, { text: "Login", timeoutMs: 100, pollIntervalMs: 5 });
    expect(textWait.matched).toEqual({ text: "Login" });
    const goneWait = await driver.wait(SIM_TARGET, { gone: "Loading", timeoutMs: 100, pollIntervalMs: 5 });
    expect(goneWait.matched).toEqual({ gone: "Loading" });
    const enabledWait = await driver.wait(SIM_TARGET, { enabled: "Login", timeoutMs: 100, pollIntervalMs: 5 });
    expect(enabledWait.matched).toEqual({ enabledKey: "Login" });

    await expect(driver.wait(SIM_TARGET, { enabled: "@e3", timeoutMs: 15, pollIntervalMs: 5 })).rejects.toMatchObject({
      code: "wait_timeout",
      retryable: true
    });
    screen = { nodes: [{ role: "Application", name: "Other" }] };
    await expect(driver.wait(SIM_TARGET, { text: "Never", timeoutMs: 15, pollIntervalMs: 5 })).rejects.toMatchObject({
      code: "wait_timeout"
    });
    await expect(driver.wait(SIM_TARGET, {})).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("maps tool errors, challenge pages and wrong surfaces", async () => {
    const errorCaller = makeCaller((name) => {
      if (name === "mobile_list_available_devices") {
        return { content: [{ type: "text", text: "Error: xcrun not found" }], isError: true };
      }
      return {};
    });
    await expect(new IosDriver({ caller: errorCaller.caller }).targets()).rejects.toMatchObject({ code: "not_found" });

    const challengeCaller = makeCaller((name) => {
      if (name === "mobile_get_accessibility_snapshot") {
        return { content: [{ type: "text", text: "Error: challenge_detected by upstream" }], isError: true };
      }
      return {};
    });
    await expect(new IosDriver({ caller: challengeCaller.caller }).snapshot(SIM_TARGET, {})).rejects.toMatchObject({
      code: "challenge_detected",
      hint: expect.stringContaining("never bypasses")
    });

    const { caller } = standardCaller();
    const driver = new IosDriver({ caller });
    await expect(driver.snapshot(parseTarget("android:emulator-5554"), {})).rejects.toMatchObject({
      code: "invalid_argument"
    });
  });

  it("reports installed:false with one-line config guidance when mobile-mcp is missing", async () => {
    const driver = createIosDriver({ detect: () => false });
    const caps = await driver.capabilities();
    expect(caps).toMatchObject({
      installed: false,
      snapshot: false,
      act: false,
      wait: false,
      screenshot: false,
      targets: false,
      upstream: "@mobilenext/mobile-mcp",
      permissions: { installed: false }
    });
    expect(caps.notes).toContain("npx -y @mobilenext/mobile-mcp@latest");
    expect(caps.notes).toContain("Xcode");
    for (const call of [
      () => driver.targets(),
      () => driver.snapshot(SIM_TARGET, {}),
      () => driver.act(SIM_TARGET, { kind: "click", ref: "@e1" }),
      () => driver.wait(SIM_TARGET, { text: "x" }),
      () => driver.screenshot(SIM_TARGET)
    ]) {
      await expect(call()).rejects.toMatchObject({
        code: "unsupported_capability",
        hint: expect.stringContaining("@mobilenext/mobile-mcp")
      });
    }
    expect(MOBILE_MCP_INSTALL_HINT).toContain("Xcode");
  });
});
