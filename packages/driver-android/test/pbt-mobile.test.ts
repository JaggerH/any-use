import { describe, expect, it } from "vitest";
import { parseTarget } from "@omni-use/core";
import { AndroidDriver, type MobileMcpCaller } from "../src/index.js";

class Rng {
  private state: number;
  constructor(seed: number) { this.state = seed >>> 0 || 1; }
  next(): number { this.state = (this.state + 0x6d2b79f5) >>> 0; let t = this.state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) >>> 0; }
  int(max: number): number { return this.next() % max; }
  pick<T>(items: readonly T[]): T { return items[this.int(items.length)] as T; }
}

const TARGET = parseTarget("android:emu-1");

function makeCaller(handler: (name: string) => unknown): MobileMcpCaller {
  return async (name) => {
    const out = handler(name);
    if (typeof out === "object" && out !== null && ("content" in out || "isError" in out)) return out as never;
    return { content: [{ type: "text", text: JSON.stringify(out ?? {}) }] };
  };
}

describe("PBT mobile: element parsing and challenge zero-bypass", () => {
  it("parses 150 random element lines with native refs and coordinate fallbacks", async () => {
    const rng = new Rng(5);
    const lines = ["One element per line: @ref Type text= label= name= value= id= at=x,y size=WxH"];
    for (let i = 0; i < 150; i += 1) {
      const ref = rng.int(2) === 0 ? `@e${i + 5} ` : "";
      lines.push(`${ref}${rng.pick(["Button", "TextField", "CheckBox"])} label="L${i}" at=${i},${i * 2} size=10x20${rng.int(3) === 0 ? " disabled" : ""}`);
    }
    const driver = new AndroidDriver({
      caller: makeCaller((name) => name === "mobile_list_elements_on_screen" ? { content: [{ type: "text", text: lines.join("\n") }] } : { content: [{ type: "text", text: "ok" }] })
    });
    const snap = await driver.snapshot(TARGET, {});
    expect(snap.nodeCount).toBe(150);
    expect(snap.refs["@e1"]).toMatchObject({ name: "L0" });
  });

  it("rejects structuredContent act challenges and screenshot challenge text", async () => {
    let clickResult: unknown = { content: [{ type: "text", text: "ok" }] };
    let shotResult: unknown = { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] };
    const caller = makeCaller((name) => {
      if (name === "mobile_list_elements_on_screen") return { content: [{ type: "text", text: '@e1 Button label="Go" at=0,0 size=10x10' }] };
      if (name === "mobile_click_on_screen_at_coordinates") return clickResult;
      if (name === "mobile_take_screenshot") return shotResult;
      return { content: [{ type: "text", text: "ok" }] };
    });
    const driver = new AndroidDriver({ caller });
    await driver.snapshot(TARGET, {});
    clickResult = { content: [], structuredContent: { error: "captcha" } };
    await expect(driver.act(TARGET, { kind: "click", ref: "@e1" })).rejects.toMatchObject({ code: "challenge_detected" });
    shotResult = { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }, { type: "text", text: "Turnstile challenge" }] };
    await expect(driver.screenshot(TARGET)).rejects.toMatchObject({ code: "challenge_detected" });
  });
});
