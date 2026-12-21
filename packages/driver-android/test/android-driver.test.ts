import { describe, expect, it } from "vitest";
import { OmniError, parseTarget } from "@omni-use/core";
import {
  AndroidDriver,
  MOBILE_MCP_INSTALL_HINT,
  createAndroidDriver,
  type MobileMcpCaller,
  type MobileMcpToolResult
} from "../src/index.js";

const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const DEVICES = [
  { platform: "android", serial: "emulator-5554", name: "Pixel 7", state: "device" },
  { platform: "ios", udid: "SIM-1", name: "iPhone 15", kind: "sim", state: "Booted" },
  { platform: "android", serial: "emulator-5554", name: "Emulator", state: "device" }
];

const SNAPSHOT_TREE = {
  nodes: [
    {
      role: "WebArea",
      name: "Shop",
      bounds: { x: 0, y: 0, width: 1080, height: 2400 },
      children: [
        { role: "button", name: "Accept", clickable: true, bounds: "[10,20][110,60]" },
        { role: "textbox", name: "Email", clickable: true, bounds: { x: 10, y: 100, width: 300, height: 50 } },
        { role: "button", name: "Continue", clickable: true, enabled: false, bounds: { x: 10, y: 200, width: 200, height: 50 } }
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
    if (name === "mobile_get_accessibility_snapshot") return SNAPSHOT_TREE;
    if (name === "mobile_take_screenshot") {
      return { content: [{ type: "image", data: TINY_PNG, mimeType: "image/png" }] };
    }
    return { ok: true };
  });
}

const TARGET = parseTarget("android:emulator-5554");

describe("AndroidDriver: thin @mobilenext/mobile-mcp wrapper", () => {
  it("reports capabilities and lists only Android devices", async () => {
    const { caller } = standardCaller();
    const driver = createAndroidDriver({ caller });
    expect(driver).toBeInstanceOf(AndroidDriver);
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
    expect(caps.actions).toEqual(expect.arrayContaining(["click", "type", "fill", "press", "scroll", "navigate", "open"]));
    expect(caps.notes).toContain("@mobilenext/mobile-mcp");
    const targets = await driver.targets();
    expect(targets.map((item) => item.target)).toEqual(["android:emulator-5554", "android:emulator-5554"]);
    expect(targets[0]).toMatchObject({ surface: "android", title: "Pixel 7", meta: { deviceId: "emulator-5554", upstream: "@mobilenext/mobile-mcp" } });
  });

  it("snapshots via mobile_get_accessibility_snapshot with @eN refs, query, treeDiff and fallback", async () => {
    const { caller, calls } = standardCaller();
    const driver = new AndroidDriver({ caller });
    const first = await driver.snapshot(TARGET, {});
    expect(first.text).toContain('- WebArea "Shop"');
    expect(first.text).toContain('- button "Accept" [ref=@e1]');
    expect(first.text).toContain('[disabled]');
    expect(first.refs["@e1"]).toMatchObject({ role: "button", name: "Accept" });
    expect(first.nodeCount).toBe(4);
    expect(calls[0]).toEqual({ name: "mobile_get_accessibility_snapshot", args: { deviceId: "emulator-5554" } });

    const query = await driver.snapshot(TARGET, { query: "email", fullTree: true });
    expect(query.text).toContain('textbox "Email"');
    expect(query.text).not.toContain("Accept");

    const tree = {
      nodes: [
        {
          role: "WebArea",
          name: "Shop",
          children: [{ role: "button", name: "Accept all", clickable: true, bounds: "[10,20][110,60]" }]
        }
      ]
    };
    const secondCaller = makeCaller((name) => {
      if (name === "mobile_get_accessibility_snapshot") return tree;
      return {};
    });
    const secondDriver = new AndroidDriver({ caller: secondCaller.caller });
    const base = await secondDriver.snapshot(TARGET, {});
    const changedCaller = makeCaller((name) => {
      if (name === "mobile_get_accessibility_snapshot") {
        return {
          nodes: [
            {
              role: "WebArea",
              name: "Shop",
              children: [{ role: "button", name: "Accept all now", clickable: true, bounds: "[10,20][110,60]" }]
            }
          ]
        };
      }
      return {};
    });
    const deltaDriver = new AndroidDriver({ caller: changedCaller.caller });
    const delta = await deltaDriver.snapshot(TARGET, { previous: base.state });
    expect(delta.treeDiff).toBe(true);
    expect(delta.text).toContain("~");
    expect(delta.text).toContain("Accept all now");
    const unchanged = await deltaDriver.snapshot(TARGET, { previous: delta.state });
    expect(unchanged.treeDiff).toBe(true);
    expect(unchanged.text).toContain("No change");

    const fallbackCaller = makeCaller((name) => {
      if (name === "mobile_get_accessibility_snapshot") {
        return { content: [{ type: "text", text: "unsupported snapshot" }], isError: true };
      }
      if (name === "mobile_list_elements_on_screen") {
        return [{ role: "button", name: "Fallback", clickable: true, bounds: "[0,0][10,10]" }];
      }
      return {};
    });
    const fallbackDriver = new AndroidDriver({ caller: fallbackCaller.caller });
    const fallback = await fallbackDriver.snapshot(TARGET, {});
    expect(fallback.text).toContain('button "Fallback" [ref=@e1]');
    expect(fallbackCaller.calls.map((call) => call.name)).toEqual([
      "mobile_get_accessibility_snapshot",
      "mobile_list_elements_on_screen"
    ]);
  });

  it("maps every act kind to official mobile-mcp tools by ref bounds", async () => {
    const { caller, calls } = standardCaller();
    const driver = new AndroidDriver({ caller });
    await driver.snapshot(TARGET, {});

    const click = await driver.act(TARGET, { kind: "click", ref: "@e1" });
    expect(click).toMatchObject({ kind: "click", ref: "@e1", sideEffectDelivered: "yes" });
    const last = () => calls[calls.length - 1] as Call;
    expect(last()).toEqual({ name: "mobile_click", args: { deviceId: "emulator-5554", x: 60, y: 40 } });

    await driver.act(TARGET, { kind: "fill", ref: "@e2", text: "a@b.c" });
    expect(calls[calls.length - 2]).toEqual({ name: "mobile_click", args: { deviceId: "emulator-5554", x: 160, y: 125 } });
    expect(last()).toEqual({ name: "mobile_fill_text", args: { deviceId: "emulator-5554", text: "a@b.c" } });

    await driver.act(TARGET, { kind: "type", ref: "@e2", text: " more" });
    expect(last()).toEqual({ name: "mobile_type_keys", args: { deviceId: "emulator-5554", text: " more" } });
    await driver.act(TARGET, { kind: "type", text: "focused" });
    expect(last()).toEqual({ name: "mobile_type_keys", args: { deviceId: "emulator-5554", text: "focused" } });

    await driver.act(TARGET, { kind: "press", key: "Enter" });
    expect(last()).toEqual({ name: "mobile_press_button", args: { deviceId: "emulator-5554", button: "Enter" } });
    await driver.act(TARGET, { kind: "key", key: "Back" });
    expect(last()).toEqual({ name: "mobile_press_button", args: { deviceId: "emulator-5554", button: "Back" } });
    await driver.act(TARGET, { kind: "scroll", direction: "up", amount: 400 });
    expect(last()).toEqual({ name: "mobile_swipe", args: { deviceId: "emulator-5554", direction: "up", amount: 400 } });
    await driver.act(TARGET, { kind: "navigate", url: "https://example.com" });
    expect(last()).toEqual({ name: "mobile_open_url", args: { deviceId: "emulator-5554", url: "https://example.com" } });
    await driver.act(TARGET, { kind: "goto", url: "https://example.com/goto" });
    expect(last()).toEqual({ name: "mobile_open_url", args: { deviceId: "emulator-5554", url: "https://example.com/goto" } });
    await driver.act(TARGET, { kind: "open", url: "https://example.com/open" });
    expect(last()).toEqual({ name: "mobile_open_url", args: { deviceId: "emulator-5554", url: "https://example.com/open" } });
    await driver.act(TARGET, { kind: "open", text: "com.example.app" });
    expect(last()).toEqual({ name: "mobile_launch_app", args: { deviceId: "emulator-5554", appId: "com.example.app" } });
    await driver.act(TARGET, { kind: "focus", ref: "@e1" });
    expect(last()).toEqual({ name: "mobile_click", args: { deviceId: "emulator-5554", x: 60, y: 40 } });

    await expect(driver.act(TARGET, { kind: "click", ref: "@e99" })).rejects.toMatchObject({ code: "stale_ref" });
    await expect(driver.act(TARGET, { kind: "click", ref: "@e3" })).rejects.toMatchObject({ code: "disabled" });
    await expect(driver.act(TARGET, { kind: "click" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.act(TARGET, { kind: "hover", ref: "@e1" })).rejects.toMatchObject({ code: "unsupported_capability" });
    await expect(driver.act(TARGET, { kind: "open" })).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("captures screenshots through mobile_take_screenshot and parses dimensions", async () => {
    const { caller, calls } = standardCaller();
    const driver = new AndroidDriver({ caller });
    const shot = await driver.screenshot(TARGET, {});
    expect(shot).toMatchObject({ data: TINY_PNG, mimeType: "image/png", format: "png", width: 1, height: 1 });
    expect(calls[0]).toEqual({ name: "mobile_take_screenshot", args: { deviceId: "emulator-5554" } });
    await driver.screenshot(TARGET, { format: "jpeg" });
    expect(calls[1]).toEqual({ name: "mobile_take_screenshot", args: { deviceId: "emulator-5554", format: "jpeg" } });
  });

  it("implements wait by polling snapshots and times out cleanly", async () => {
    let screen: unknown = SNAPSHOT_TREE;
    let now = 0;
    const { caller } = makeCaller((name) => {
      if (name === "mobile_get_accessibility_snapshot") return screen;
      return {};
    });
    const driver = new AndroidDriver({
      caller,
      now: () => now,
      sleep: async (ms) => {
        now += Math.max(ms, 5);
      }
    });
    const textWait = await driver.wait(TARGET, { text: "Accept", timeoutMs: 100, pollIntervalMs: 5 });
    expect(textWait.matched).toEqual({ text: "Accept" });
    const gone = await driver.wait(TARGET, { gone: "Loading", timeoutMs: 100, pollIntervalMs: 5 });
    expect(gone.matched).toEqual({ gone: "Loading" });
    const enabledText = await driver.wait(TARGET, { enabled: "Accept", timeoutMs: 100, pollIntervalMs: 5 });
    expect(enabledText.matched).toEqual({ enabledKey: "Accept" });
    const enabledRef = await driver.wait(TARGET, { enabled: "@e1", timeoutMs: 100, pollIntervalMs: 5 });
    expect(enabledRef.matched).toEqual({ enabledRef: "@e1" });

    await expect(driver.wait(TARGET, { enabled: "@e3", timeoutMs: 15, pollIntervalMs: 5 })).rejects.toMatchObject({
      code: "wait_timeout",
      retryable: true
    });
    screen = { nodes: [{ role: "WebArea", name: "Changed" }] };
    await expect(driver.wait(TARGET, { text: "Never", timeoutMs: 15, pollIntervalMs: 5 })).rejects.toMatchObject({
      code: "wait_timeout"
    });
    await expect(driver.wait(TARGET, {})).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("maps tool errors, challenge pages and wrong surfaces", async () => {
    const errorCaller = makeCaller((name) => {
      if (name === "mobile_list_available_devices") {
        return { content: [{ type: "text", text: "Error: permission denied by adb" }], isError: true };
      }
      return {};
    });
    const errorDriver = new AndroidDriver({ caller: errorCaller.caller });
    await expect(errorDriver.targets()).rejects.toMatchObject({ code: "permission_denied" });

    const challengeCaller = makeCaller((name) => {
      if (name === "mobile_get_accessibility_snapshot") return { content: [{ type: "text", text: '- heading "Verify you are human"' }] };
      return {};
    });
    const challengeDriver = new AndroidDriver({ caller: challengeCaller.caller });
    await expect(challengeDriver.snapshot(TARGET, {})).rejects.toMatchObject({ code: "challenge_detected" });

    const unsupportedCaller = makeCaller((name) => {
      if (name === "mobile_get_accessibility_snapshot") return { content: [{ type: "text", text: "Error: unsupported capability" }], isError: true };
      if (name === "mobile_list_elements_on_screen") return { content: [{ type: "text", text: "Error: not found" }], isError: true };
      return {};
    });
    const unsupportedDriver = new AndroidDriver({ caller: unsupportedCaller.caller });
    await expect(unsupportedDriver.snapshot(TARGET, {})).rejects.toMatchObject({ code: "unsupported_capability" });

    const { caller } = standardCaller();
    const driver = new AndroidDriver({ caller });
    await expect(driver.snapshot(parseTarget("ios:sim/SIM-1"), {})).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.act(parseTarget("ios:sim/SIM-1"), { kind: "click", ref: "@e1" })).rejects.toMatchObject({
      code: "invalid_argument"
    });
  });

  it("reports installed:false with one-line config guidance when mobile-mcp is missing", async () => {
    const driver = createAndroidDriver({ detect: () => false });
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
    for (const call of [
      () => driver.targets(),
      () => driver.snapshot(TARGET, {}),
      () => driver.act(TARGET, { kind: "click", ref: "@e1" }),
      () => driver.wait(TARGET, { text: "x" }),
      () => driver.screenshot(TARGET)
    ]) {
      await expect(call()).rejects.toMatchObject({
        code: "unsupported_capability",
        hint: expect.stringContaining("@mobilenext/mobile-mcp")
      });
    }
    expect(MOBILE_MCP_INSTALL_HINT).toContain("npx -y @mobilenext/mobile-mcp@latest");
    await expect(Promise.reject(new OmniError("unsupported_capability", "x"))).rejects.toMatchObject({
      code: "unsupported_capability"
    });
  });

  it("probes npx via injectable exec when no caller is injected", async () => {
    const seen: string[][] = [];
    const driver = new AndroidDriver({
      exec: async (command, args) => {
        seen.push([command, ...args]);
        return { stdout: "", stderr: "", exitCode: 0 };
      }
    });
    const caps = await driver.capabilities();
    expect(caps.installed).toBe(true);
    expect(seen[0]).toEqual(["npx", "--no-install", "@mobilenext/mobile-mcp", "--help"]);
  });
});
