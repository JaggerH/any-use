import { describe, expect, it } from "vitest";
import {
  OmniRouter,
  type DriverCapabilities,
  type OmniDriver,
  type Surface
} from "../src/index.js";

function stubDriver(surface: Surface, onClose?: () => Promise<void>): OmniDriver {
  const capabilities: DriverCapabilities = {
    snapshot: true,
    act: true,
    wait: true,
    screenshot: true,
    targets: true
  };
  return {
    surface,
    capabilities: () => capabilities,
    targets: () => [],
    snapshot: async () => {
      throw new Error("unused");
    },
    act: async () => ({ kind: "click", sideEffectDelivered: "no" }),
    wait: async () => ({ satisfied: true, elapsedMs: 0, conditions: [] }),
    screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 0, height: 0 }),
    ...(onClose ? { close: onClose } : {})
  };
}

describe("OmniRouter.close()", () => {
  it("closes every registered driver, including ones that fail", async () => {
    const closed: string[] = [];
    const router = new OmniRouter();
    router.registerDriver(stubDriver("browser", async () => {
      closed.push("browser");
    }));
    router.registerDriver(stubDriver("desktop", async () => {
      closed.push("desktop");
      throw new Error("desktop close failed");
    }));
    router.registerDriver(stubDriver("android", async () => {
      closed.push("android");
    }));
    router.registerDriver(stubDriver("ios"));

    await expect(router.close()).resolves.toBeUndefined();
    expect(closed.sort()).toEqual(["android", "browser", "desktop"]);
  });
});
