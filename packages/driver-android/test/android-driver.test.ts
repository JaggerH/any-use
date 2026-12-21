import { describe, expect, it } from "vitest";
import { OmniError, type ActRequest, type SnapshotState } from "@omni-use/core";
import {
  AndroidAdbDriver,
  boundsCenter,
  escapeAdbInputText,
  parseAdbDevices,
  parseBounds,
  resolveKeycode,
  type CommandExecutor,
  type CommandOptions,
  type CommandResult
} from "../src/index.js";
import { parseUiAutomatorXml } from "../src/uiautomator-xml.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const XML_FIXTURE = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" bounds="[0,0][1080,1920]">
    <node index="0" text="Sign in" resource-id="com.example.app:id/login" class="android.widget.Button" package="com.example.app" content-desc="Sign in button" checkable="false" checked="false" clickable="true" enabled="true" focused="false" bounds="[100,200][500,300]" />
    <node index="1" text="hello &amp; world" resource-id="com.example.app:id/email" class="android.widget.EditText" content-desc="" clickable="true" enabled="true" focused="true" bounds="[100,350][900,450]" />
    <node index="2" text="Disabled" resource-id="com.example.app:id/disabled" class="android.widget.Button" clickable="true" enabled="false" focused="false" bounds="[100,500][500,600]" />
    <node index="3" text="Label" resource-id="" class="android.widget.TextView" content-desc="Description" clickable="false" enabled="true" bounds="[100,650][500,700]" />
    <node index="4" text="" resource-id="" class="android.widget.ScrollView" scrollable="true" bounds="[0,700][1080,1900]" />
  </node>
</hierarchy>`;

const DEVICES_FIXTURE = `* daemon started successfully
List of devices attached
emulator-5554 device product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:1
R58M123 unauthorized usb:1-1 transport_id:2
offline123 offline transport_id:3
`;

interface Call {
  command: string;
  args: string[];
  options?: CommandOptions;
}

class FakeExecutor implements CommandExecutor {
  readonly calls: Call[] = [];
  constructor(private readonly handler: (args: string[], options?: CommandOptions) => CommandResult | Promise<CommandResult>) {}

  async run(command: string, args: string[], options?: CommandOptions): Promise<CommandResult> {
    this.calls.push({ command, args: [...args], options });
    return this.handler(args, options);
  }

  adbCalls(): string[][] {
    return this.calls.map((call) => call.args);
  }
}

function makeExecutor(overrides: {
  devices?: string;
  xml?: string;
  dumpPrimary?: (args: string[]) => CommandResult | undefined;
  adbVersionFail?: boolean;
  screenshotBytes?: Uint8Array;
} = {}): FakeExecutor {
  const xml = overrides.xml ?? XML_FIXTURE;
  const devices = overrides.devices ?? DEVICES_FIXTURE;
  const screenshotBytes = overrides.screenshotBytes ?? new Uint8Array(Buffer.from(TINY_PNG_BASE64, "base64"));
  return new FakeExecutor((args, options) => {
    const offset = args[0] === "-s" ? 2 : 0;
    const first = args[offset];
    const second = args[offset + 1];
    if (first === "version") {
      if (overrides.adbVersionFail) {
        return { stdout: "", stderr: "spawn adb ENOENT", code: 127 };
      }
      return { stdout: "Android Debug Bridge version 1.0.41\nVersion 35.0.0", code: 0 };
    }
    if (first === "devices") {
      return { stdout: devices, code: 0 };
    }
    if (first === "exec-out" && second === "uiautomator") {
      const custom = overrides.dumpPrimary?.(args);
      if (custom !== undefined) return custom;
      return { stdout: xml, code: 0 };
    }
    if (first === "shell" && second === "uiautomator") {
      return { stdout: "UI hierchary dumped to: /sdcard/window_dump.xml", code: 0 };
    }
    if (first === "exec-out" && second === "cat") {
      return { stdout: xml, code: 0 };
    }
    if (first === "exec-out" && second === "screencap") {
      return { stdout: "", stdoutBytes: options?.binary ? screenshotBytes : undefined, code: 0 };
    }
    if (first === "shell") {
      return { stdout: "ok", code: 0 };
    }
    return { stdout: "", code: 0 };
  });
}

describe("uiautomator XML parsing", () => {
  it("parses bounds into rect plus center", () => {
    expect(parseBounds("[100,200][500,300]")).toEqual({
      x: 100,
      y: 200,
      width: 400,
      height: 100,
      center: { x: 300, y: 250 }
    });
    expect(parseBounds("not-bounds")).toBeUndefined();
    expect(boundsCenter({ x: 10, y: 20, width: 100, height: 40 })).toEqual({ x: 60, y: 40 });
  });

  it("maps hierarchy XML to A11yNode trees with roles, keys and interactive flags", () => {
    const roots = parseUiAutomatorXml(XML_FIXTURE);
    expect(roots).toHaveLength(1);
    const root = roots[0]!;
    expect(root.role).toBe("container");
    expect(root.rect).toEqual({ x: 0, y: 0, width: 1080, height: 1920 });
    expect(root.interactive).toBe(false);

    const children = root.children ?? [];
    expect(children).toHaveLength(5);

    const login = children[0]!;
    expect(login.role).toBe("button");
    expect(login.name).toBe("Sign in button");
    expect(login.key).toBe("com.example.app:id/login");
    expect(login.interactive).toBe(true);
    expect(login.disabled).toBe(false);
    expect(login.rect).toEqual({ x: 100, y: 200, width: 400, height: 100 });

    const email = children[1]!;
    expect(email.role).toBe("textbox");
    expect(email.name).toBe("hello & world");
    expect(email.value).toBe("hello & world");
    expect(email.focused).toBe(true);
    expect(email.interactive).toBe(true);
    expect(email.key).toBe("com.example.app:id/email");

    const disabled = children[2]!;
    expect(disabled.role).toBe("button");
    expect(disabled.name).toBe("Disabled");
    expect(disabled.disabled).toBe(true);
    expect(disabled.interactive).toBe(true);

    const label = children[3]!;
    expect(label.role).toBe("text");
    expect(label.name).toBe("Description");
    expect(label.value).toBe("Label");
    expect(label.interactive).toBe(false);

    const scroll = children[4]!;
    expect(scroll.role).toBe("scroll");
    expect(scroll.interactive).toBe(false);
  });

  it("parses CheckBox and Switch classes as interactive and disambiguates duplicate resource ids", () => {
    const xml = `<hierarchy>
      <node class="android.widget.CheckBox" text="Agree" resource-id="com.app:id/check" enabled="true" bounds="[0,0][50,50]" />
      <node class="android.widget.Switch" text="Notifications" resource-id="com.app:id/check" enabled="true" bounds="[0,60][50,110]" />
      <node class="android.view.View" content-desc="" clickable="true" enabled="true" bounds="[0,120][50,170]" />
    </hierarchy>`;
    const roots = parseUiAutomatorXml(xml);
    expect(roots.map((n) => n.role)).toEqual(["checkbox", "switch", "view"]);
    expect(roots.every((n) => n.interactive === true)).toBe(true);
    expect(roots[0]?.key).toBe("com.app:id/check");
    expect(roots[1]?.key).toBe("com.app:id/check#1");
  });

  it("throws a structured error on malformed or empty dumps", () => {
    expect(() => parseUiAutomatorXml("")).toThrowError(OmniError);
    expect(() => parseUiAutomatorXml("<hierarchy></hierarchy>")).toThrowError(OmniError);
    try {
      parseUiAutomatorXml("<hierarchy></hierarchy>");
    } catch (error) {
      expect(error).toBeInstanceOf(OmniError);
      expect((error as OmniError).code).toBe("invalid_argument");
    }
  });
});

describe("adb output parsing and helpers", () => {
  it("parses adb devices -l including unauthorized and offline entries", () => {
    const devices = parseAdbDevices(DEVICES_FIXTURE);
    expect(devices).toEqual([
      {
        serial: "emulator-5554",
        state: "device",
        product: "sdk_gphone64_x86_64",
        model: "sdk_gphone64_x86_64",
        device: "emu64xa",
        transportId: "1"
      },
      {
        serial: "R58M123",
        state: "unauthorized",
        transportId: "2"
      },
      {
        serial: "offline123",
        state: "offline",
        transportId: "3"
      }
    ]);
    expect(parseAdbDevices("List of devices attached\n\n")).toEqual([]);
  });

  it("resolves key names to Android keycodes", () => {
    expect(resolveKeycode("Enter")).toBe(66);
    expect(resolveKeycode("KEYCODE_ENTER")).toBe(66);
    expect(resolveKeycode("Back")).toBe(4);
    expect(resolveKeycode("Home")).toBe(3);
    expect(resolveKeycode("Tab")).toBe(61);
    expect(resolveKeycode("Backspace")).toBe(67);
    expect(resolveKeycode("Escape")).toBe(111);
    expect(resolveKeycode("KEYCODE_BACK")).toBe(4);
    expect(resolveKeycode("66")).toBe(66);
    expect(resolveKeycode("UnknownKey")).toBeUndefined();
  });

  it("escapes text for adb shell input text", () => {
    expect(escapeAdbInputText("hello world")).toBe("hello%sworld");
    expect(escapeAdbInputText("a$b!c&d")).toBe("a\\$b\\!c\\&d");
    expect(escapeAdbInputText("it's")).toBe("it\\'s");
    expect(escapeAdbInputText("line\nbreak")).toBe("line%sbreak");
  });
});

describe("AndroidAdbDriver", () => {
  it("reports capabilities from adb version and connected device authorization", async () => {
    const good = new AndroidAdbDriver({ executor: makeExecutor() });
    const caps = await good.capabilities();
    expect(caps).toMatchObject({
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true,
      permissions: { adbAvailable: true, deviceAuthorized: true }
    });

    const unauthorized = new AndroidAdbDriver({
      executor: makeExecutor({ devices: "List of devices attached\nR58M unauthorized transport_id:9\n" })
    });
    const unauthCaps = await unauthorized.capabilities();
    expect(unauthCaps.snapshot).toBe(true);
    expect(unauthCaps.permissions?.deviceAuthorized).toBe(false);
    expect(unauthCaps.notes).toContain("unauthorized");

    const missing = new AndroidAdbDriver({ executor: makeExecutor({ adbVersionFail: true }) });
    const missingCaps = await missing.capabilities();
    expect(missingCaps.snapshot).toBe(false);
    expect(missingCaps.targets).toBe(false);
    expect(missingCaps.notes).toContain("adb is not available");
  });

  it("lists targets with device metadata and unauthorized state", async () => {
    const executor = makeExecutor();
    const driver = new AndroidAdbDriver({ executor });
    const targets = await driver.targets();
    expect(targets.map((t) => t.target)).toEqual([
      "android:emulator-5554",
      "android:R58M123",
      "android:offline123"
    ]);
    expect(targets[0]).toMatchObject({
      surface: "android",
      title: "sdk_gphone64_x86_64",
      active: true,
      meta: {
        state: "device",
        model: "sdk_gphone64_x86_64",
        product: "sdk_gphone64_x86_64",
        transportId: "1"
      }
    });
    expect(targets[1]?.meta?.state).toBe("unauthorized");
    expect(targets[1]?.active).toBe(false);
    expect(executor.adbCalls()[0]).toEqual(["devices", "-l"]);
  });

  it("throws permission_denied with a USB debugging hint for unauthorized devices", async () => {
    const executor = makeExecutor({ devices: "List of devices attached\nR58M unauthorized transport_id:2\n" });
    const driver = new AndroidAdbDriver({ executor });
    const target = { surface: "android" as const, serial: "R58M" };
    await expect(driver.snapshot(target)).rejects.toMatchObject({
      code: "permission_denied",
      sideEffectDelivered: "no"
    });
    try {
      await driver.snapshot(target);
    } catch (error) {
      expect((error as OmniError).hint).toContain("USB debugging");
    }
    await expect(
      driver.act(target, { kind: "click", ref: "@e1" })
    ).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("takes snapshots with @eN refs, query filtering and incremental treeDiff", async () => {
    const executor = makeExecutor();
    const driver = new AndroidAdbDriver({ executor });
    const target = { surface: "android" as const, serial: "emulator-5554" };

    const first = await driver.snapshot(target);
    expect(first.treeDiff).toBe(false);
    expect(first.text).toContain('- button "Sign in button" [ref=@e1]');
    expect(first.text).toContain('- textbox "hello & world" value="hello & world" [focused] [ref=@e2]');
    expect(first.text).toContain('- button "Disabled" [disabled] [ref=@e3]');
    expect(first.refs["@e1"]).toEqual({ role: "button", name: "Sign in button", key: "com.example.app:id/login" });
    expect(first.refs["@e4"]).toBeUndefined();

    const dumpCall = executor.adbCalls().find((args) => args.includes("uiautomator") && args.includes("exec-out"));
    expect(dumpCall).toEqual([
      "-s",
      "emulator-5554",
      "exec-out",
      "uiautomator",
      "dump",
      "/dev/tty"
    ]);

    const second = await driver.snapshot(target, { previous: first.state });
    expect(second.treeDiff).toBe(true);
    expect(second.text).toBe("No change in accessibility tree");

    const filtered = await driver.snapshot(target, { query: "sign in" });
    expect(filtered.text).toContain("Sign in button");
    expect(filtered.text).not.toContain("hello & world");
  });

  it("falls back to /sdcard/window_dump.xml when exec-out dump fails", async () => {
    const executor = makeExecutor({
      dumpPrimary: () => ({ stdout: "", stderr: "uiautomator: not found", code: 1 })
    });
    const driver = new AndroidAdbDriver({ executor });
    const result = await driver.snapshot({ surface: "android", serial: "emu-1" });
    expect(result.nodeCount).toBe(6);
    const calls = executor.adbCalls();
    expect(calls).toContainEqual(["-s", "emu-1", "shell", "uiautomator", "dump", "/sdcard/window_dump.xml"]);
    expect(calls).toContainEqual(["-s", "emu-1", "exec-out", "cat", "/sdcard/window_dump.xml"]);
  });

  it("clicks cached @eN refs via input tap and rejects stale or disabled refs", async () => {
    const executor = makeExecutor();
    const driver = new AndroidAdbDriver({ executor });
    const target = { surface: "android" as const, serial: "emulator-5554" };

    await expect(driver.act(target, { kind: "click", ref: "@e1" })).rejects.toMatchObject({
      code: "stale_ref",
      retryable: true
    });

    await driver.snapshot(target);
    const clicked = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(clicked).toMatchObject({
      kind: "click",
      ref: "@e1",
      sideEffectDelivered: "yes"
    });
    expect(executor.adbCalls().at(-1)).toEqual([
      "-s",
      "emulator-5554",
      "shell",
      "input",
      "tap",
      "300",
      "250"
    ]);

    await expect(driver.act(target, { kind: "click", ref: "@e9" })).rejects.toMatchObject({ code: "stale_ref" });
    await expect(driver.act(target, { kind: "click", ref: "@e3" })).rejects.toMatchObject({ code: "disabled" });
    await expect(driver.act(target, { kind: "click", ref: "nope" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.act(target, { kind: "click" })).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("types and fills text after focusing the referenced element", async () => {
    const executor = makeExecutor();
    const driver = new AndroidAdbDriver({ executor });
    const target = { surface: "android" as const, serial: "emu-type" };
    await driver.snapshot(target);

    const callCountBefore = executor.calls.length;
    const typed = await driver.act(target, { kind: "type", ref: "@e2", text: "hello world! $x" });
    expect(typed).toMatchObject({ kind: "type", ref: "@e2", sideEffectDelivered: "yes" });
    const calls = executor.adbCalls().slice(callCountBefore);
    expect(calls).toContainEqual(["-s", "emu-type", "shell", "input", "tap", "500", "400"]);
    expect(calls).toContainEqual(["-s", "emu-type", "shell", "input", "text", "hello%sworld\\!%s\\$x"]);

    const filled = await driver.act(target, { kind: "fill", text: "plain" });
    expect(filled.sideEffectDelivered).toBe("yes");
    expect(executor.adbCalls().at(-1)).toEqual(["-s", "emu-type", "shell", "input", "text", "plain"]);

    await expect(driver.act(target, { kind: "type", text: "" })).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("presses keys through input keyevent with standard mappings", async () => {
    const executor = makeExecutor();
    const driver = new AndroidAdbDriver({ executor });
    const target = { surface: "android" as const, serial: "emu-keys" };
    const expected: Record<string, number> = {
      Enter: 66,
      Back: 4,
      Home: 3,
      Tab: 61,
      Backspace: 67,
      Escape: 111
    };
    for (const [key, code] of Object.entries(expected)) {
      const result = await driver.act(target, { kind: "press", key });
      expect(result.sideEffectDelivered).toBe("yes");
      expect(executor.adbCalls().at(-1)).toEqual(["-s", "emu-keys", "shell", "input", "keyevent", String(code)]);
    }
    await driver.act(target, { kind: "key", key: "KEYCODE_BACK" });
    expect(executor.adbCalls().at(-1)).toEqual(["-s", "emu-keys", "shell", "input", "keyevent", "4"]);
    await expect(driver.act(target, { kind: "press", key: "Nope" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.act(target, { kind: "press" })).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("scrolls and swipes using input swipe gestures derived from direction and amount", async () => {
    const executor = makeExecutor();
    const driver = new AndroidAdbDriver({ executor });
    const target = { surface: "android" as const, serial: "emu-scroll" };

    const down = await driver.act(target, { kind: "scroll", direction: "down", amount: 300 });
    expect(down.sideEffectDelivered).toBe("yes");
    expect(executor.adbCalls().at(-1)).toEqual([
      "-s",
      "emu-scroll",
      "shell",
      "input",
      "swipe",
      "540",
      "1110",
      "540",
      "810",
      "300"
    ]);

    await driver.act(target, { kind: "scroll", direction: "left", amount: 200 });
    expect(executor.adbCalls().at(-1)).toEqual([
      "-s",
      "emu-scroll",
      "shell",
      "input",
      "swipe",
      "640",
      "960",
      "440",
      "960",
      "300"
    ]);

    await driver.act(target, { kind: "swipe", direction: "up", amount: 100 });
    expect(executor.adbCalls().at(-1)).toEqual([
      "-s",
      "emu-scroll",
      "shell",
      "input",
      "swipe",
      "540",
      "910",
      "540",
      "1010",
      "300"
    ]);

    await expect(driver.act(target, { kind: "scroll", direction: "sideways" as never })).rejects.toMatchObject({
      code: "invalid_argument"
    });
    await expect(driver.act(target, { kind: "scroll", amount: -1 })).rejects.toMatchObject({
      code: "invalid_argument"
    });
  });

  it("opens URLs/deep links with am start and launches package names with monkey", async () => {
    const executor = makeExecutor();
    const driver = new AndroidAdbDriver({ executor });
    const target = { surface: "android" as const, serial: "emu-open" };

    const opened = await driver.act(target, { kind: "open", url: "https://example.com/path" });
    expect(opened.sideEffectDelivered).toBe("yes");
    expect(executor.adbCalls().at(-1)).toEqual([
      "-s",
      "emu-open",
      "shell",
      "am",
      "start",
      "-a",
      "android.intent.action.VIEW",
      "-d",
      "https://example.com/path"
    ]);

    await driver.act(target, { kind: "navigate", url: "myapp://profile/42" });
    expect(executor.adbCalls().at(-1)).toEqual([
      "-s",
      "emu-open",
      "shell",
      "am",
      "start",
      "-a",
      "android.intent.action.VIEW",
      "-d",
      "myapp://profile/42"
    ]);

    const launched = await driver.act(target, { kind: "goto", url: "com.android.settings" });
    expect(launched.data).toEqual({ url: "com.android.settings", mode: "package" });
    expect(executor.adbCalls().at(-1)).toEqual([
      "-s",
      "emu-open",
      "shell",
      "monkey",
      "-p",
      "com.android.settings",
      "-c",
      "android.intent.category.LAUNCHER",
      "1"
    ]);

    await expect(driver.act(target, { kind: "open" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.act(target, { kind: "open", url: "not a url" })).rejects.toMatchObject({
      code: "invalid_argument"
    });
  });

  it("waits for text, gone, and enabled conditions and times out cleanly", async () => {
    let dumpCount = 0;
    const executor = makeExecutor({
      dumpPrimary: () => {
        dumpCount += 1;
        const xml = dumpCount < 3
          ? XML_FIXTURE.replace("Sign in", "Loading")
          : XML_FIXTURE;
        return { stdout: xml, code: 0 };
      }
    });
    const driver = new AndroidAdbDriver({
      executor,
      now: () => Date.now(),
      sleep: async () => {
        await Promise.resolve();
      }
    });
    const target = { surface: "android" as const, serial: "emu-wait" };
    const waited = await driver.wait(target, { text: "Sign in", timeoutMs: 1000, pollIntervalMs: 1 });
    expect(waited.satisfied).toBe(true);
    expect(waited.matched?.text).toBe("Sign in");
    expect(waited.conditions).toEqual(['text="Sign in"']);

    const gone = await driver.wait(target, { gone: "Loading", timeoutMs: 1000, pollIntervalMs: 1 });
    expect(gone.matched?.gone).toBe("Loading");

    const enabledByText = await driver.wait(target, { enabled: "Sign in", timeoutMs: 1000, pollIntervalMs: 1 });
    expect(enabledByText.satisfied).toBe(true);
    expect(enabledByText.matched?.enabledRef).toMatch(/^@e\d+$/);
  });

  it("supports wait --enabled @eN from cached snapshots and raises wait_timeout", async () => {
    let dumpCount = 0;
    const executor = makeExecutor({
      dumpPrimary: () => {
        dumpCount += 1;
        const xml = dumpCount <= 1
          ? XML_FIXTURE
          : XML_FIXTURE.replace('text="Disabled" resource-id="com.example.app:id/disabled" class="android.widget.Button" clickable="true" enabled="false"', 'text="Disabled" resource-id="com.example.app:id/disabled" class="android.widget.Button" clickable="true" enabled="true"');
        return { stdout: xml, code: 0 };
      }
    });
    const driver = new AndroidAdbDriver({
      executor,
      sleep: async () => {
        await Promise.resolve();
      }
    });
    const target = { surface: "android" as const, serial: "emu-wait-ref" };
    const snapshot = await driver.snapshot(target);
    expect(snapshot.refs["@e3"]?.name).toBe("Disabled");

    const waited = await driver.wait(target, { enabled: "@e3", timeoutMs: 500, pollIntervalMs: 1 });
    expect(waited.matched?.enabledRef).toBe("@e3");
    expect(waited.matched?.enabledKey).toBe("com.example.app:id/disabled");

    const alwaysDisabled = makeExecutor();
    const timeoutDriver = new AndroidAdbDriver({
      executor: alwaysDisabled,
      sleep: async () => {
        await Promise.resolve();
      }
    });
    await timeoutDriver.snapshot(target);
    await expect(
      timeoutDriver.wait(target, { enabled: "@e3", timeoutMs: 5, pollIntervalMs: 1 })
    ).rejects.toMatchObject({ code: "wait_timeout", retryable: true, sideEffectDelivered: "no" });

    await expect(driver.wait(target, {})).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("captures PNG screenshots as base64 with parsed dimensions", async () => {
    const executor = makeExecutor();
    const driver = new AndroidAdbDriver({ executor });
    const shot = await driver.screenshot({ surface: "android", serial: "emu-shot" });
    expect(shot).toEqual({
      data: TINY_PNG_BASE64,
      mimeType: "image/png",
      format: "png",
      width: 1,
      height: 1
    });
    const call = executor.calls.at(-1);
    expect(call?.args).toEqual(["-s", "emu-shot", "exec-out", "screencap", "-p"]);
    expect(call?.options?.binary).toBe(true);

    await expect(
      driver.screenshot({ surface: "android", serial: "emu-shot" }, { format: "jpeg" })
    ).rejects.toMatchObject({ code: "unsupported_capability" });
    await expect(
      driver.screenshot({ surface: "android", serial: "emu-shot" }, { format: "bmp" as never })
    ).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("keeps snapshot state usable for treeDiff and rejects non-android targets", async () => {
    const executor = makeExecutor();
    const driver = new AndroidAdbDriver({ executor });
    const target = { surface: "android" as const, serial: "emu-diff" };
    const first = await driver.snapshot(target);
    const previous: SnapshotState = first.state;
    const second = await driver.snapshot(target, { previous });
    expect(second.treeDiff).toBe(true);

    await expect(driver.snapshot({ surface: "ios", kind: "sim", udid: "x" })).rejects.toMatchObject({
      code: "invalid_argument"
    });
    const act: ActRequest = { kind: "hover", ref: "@e1" };
    await expect(driver.act(target, act)).rejects.toMatchObject({ code: "unsupported_capability" });
  });
});
