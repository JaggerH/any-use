import { describe, expect, it } from "vitest";
import { OmniError, canonicalizeTarget, formatTarget, parseTarget } from "@omni-use/core";

describe("target URIs", () => {
  it("parses and formats every supported target form", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["browser:chrome", { surface: "browser", browser: "chrome" }],
      ["browser:chrome:123", { surface: "browser", browser: "chrome", tabId: "123" }],
      ["browser:edge", { surface: "browser", browser: "edge" }],
      ["browser:edge:7", { surface: "browser", browser: "edge", tabId: "7" }],
      ["desktop:app/Notes", { surface: "desktop", kind: "app", id: "Notes" }],
      ["desktop:app/Visual Studio Code", { surface: "desktop", kind: "app", id: "Visual Studio Code" }],
      ["desktop:window/101", { surface: "desktop", kind: "window", id: "101" }],
      ["android:emulator-5554", { surface: "android", serial: "emulator-5554" }],
      ["android:192.168.1.5:5555", { surface: "android", serial: "192.168.1.5:5555" }],
      ["ios:sim/ABC-123", { surface: "ios", kind: "sim", udid: "ABC-123" }],
      ["ios:device/00008110-001", { surface: "ios", kind: "device", udid: "00008110-001" }]
    ];
    for (const [raw, expected] of cases) {
      const parsed = parseTarget(raw);
      expect(parsed).toMatchObject(expected);
      expect(formatTarget(parsed)).toBe(raw);
      expect(canonicalizeTarget(raw)).toBe(raw);
    }
  });

  it("parses remote-prefixed targets", () => {
    const parsed = parseTarget("remote:cortana/browser:chrome:123");
    expect(parsed).toMatchObject({
      surface: "browser",
      browser: "chrome",
      tabId: "123",
      remote: "cortana"
    });
    expect(formatTarget(parsed)).toBe("remote:cortana/browser:chrome:123");

    const desktop = parseTarget("remote:edge-box-1.host/desktop:app/Notes");
    expect(desktop).toMatchObject({ surface: "desktop", kind: "app", id: "Notes", remote: "edge-box-1.host" });
    expect(formatTarget(desktop)).toBe("remote:edge-box-1.host/desktop:app/Notes");
  });

  it.each([
    "",
    " ",
    "browser:chrome ",
    " browser:chrome",
    "browser:",
    "browser:firefox",
    "browser:chrome:",
    "browser:chrome:1:2",
    "browser:chrome:tab/1",
    "desktop:",
    "desktop:app/",
    "desktop:app/A/B",
    "desktop:app/ Notepad",
    "desktop:window/",
    "desktop:other/1",
    "android:",
    "android:bad serial",
    "ios:sim",
    "ios:sim/",
    "ios:watch/abc",
    "ios:device/a/b",
    "remote:",
    "remote:/browser:chrome",
    "remote:host/",
    "remote:host/remote:other/browser:chrome",
    "foo:bar",
    "chrome"
  ])("rejects malformed target %j with invalid_argument", (raw) => {
    try {
      parseTarget(raw);
      expect.unreachable(`expected ${raw} to be rejected`);
    } catch (error) {
      expect(error).toBeInstanceOf(OmniError);
      const omni = error as OmniError;
      expect(omni.code).toBe("invalid_argument");
      expect(omni.retryable).toBe(false);
      expect(omni.hint).toContain("browser:chrome");
    }
  });
});
