import { describe, expect, it } from "vitest";
import { OmniError, parseTarget } from "@omni-use/core";
import {
  BrowserCdpDriver,
  type BrowserActRequest,
  type BrowserCdpDriverOptions
} from "../src/browser-driver.js";
import {
  FakeCdpServer,
  TINY_PNG_BASE64,
  type FakeCdpServerOptions,
  type FakeNodeSpec
} from "./fake-cdp-server.js";

interface Harness {
  server: FakeCdpServer;
  driver: BrowserCdpDriver;
}

async function withDriver(
  fn: (harness: Harness) => Promise<void>,
  options: { driver?: BrowserCdpDriverOptions; server?: FakeCdpServerOptions } = {}
): Promise<void> {
  const server = new FakeCdpServer(options.server);
  await server.start();
  const driver = new BrowserCdpDriver({
    cdpUrl: server.wsUrl,
    ...options.driver
  });
  try {
    await fn({ server, driver });
  } finally {
    await driver.close().catch(() => undefined);
    await server.stop();
  }
}

function root(name = "Page"): FakeNodeSpec {
  return { id: 1, role: "WebArea", name };
}

function chromeTab(tabId = "tab-1") {
  return parseTarget(`browser:chrome:${tabId}`);
}

function buttonNode(id: number, name: string, box?: { x: number; y: number; width: number; height: number }): FakeNodeSpec {
  return {
    id,
    role: "button",
    name,
    parentId: 1,
    ...(box !== undefined ? { box } : {})
  };
}

describe("BrowserCdpDriver: capabilities and targets", () => {
  it("reports native CDP capabilities and lists only page targets", async () => {
    const server = new FakeCdpServer();
    await server.start();
    const driver = new BrowserCdpDriver({ cdpUrl: server.wsUrl });
    try {
      server.addTarget({ targetId: "t1", type: "page", url: "https://example.com/a", title: "A", nodes: [root("A")] });
      server.addTarget({ targetId: "ext", type: "page", url: "chrome-extension://abc/background.html", title: "Extension", nodes: [root("Ext")] });
      server.addTarget({ targetId: "dt", type: "page", url: "devtools://devtools/bundled/inspector.html", title: "DevTools", nodes: [root("DT")] });
      server.addTarget({ targetId: "chr", type: "page", url: "chrome://settings", title: "Settings", nodes: [root("Settings")] });
      server.addTarget({ targetId: "sw", type: "service_worker", url: "https://example.com/sw.js", title: "SW", nodes: [root("SW")] });
      server.addTarget({ targetId: "t2", type: "page", url: "https://example.com/b", title: "B", nodes: [root("B")] });

      const caps = await driver.capabilities();
      expect(caps).toMatchObject({
        snapshot: true,
        act: true,
        wait: true,
        screenshot: true,
        targets: true,
        permissions: { remoteDebugging: true }
      });
      expect(caps.actions).toEqual(expect.arrayContaining(["open", "click", "type", "fill", "press", "key", "scroll", "navigate", "goto", "focus", "hover"]));
      expect(caps.notes).toContain("zero extension");

      const targets = await driver.targets();
      expect(targets.map((item) => item.target)).toEqual(["browser:chrome:t1", "browser:chrome:t2"]);
      expect(targets[0]).toMatchObject({
        surface: "browser",
        title: "A",
        url: "https://example.com/a",
        active: true,
        meta: { targetId: "t1", type: "page" }
      });
      expect(targets[1]?.active).toBe(false);
    } finally {
      await driver.close();
      await server.stop();
    }
  });

  it("labels targets with browser:edge when configured for Edge", async () => {
    const server = new FakeCdpServer();
    await server.start();
    const driver = new BrowserCdpDriver({ cdpUrl: server.wsUrl, browser: "edge" });
    try {
      server.addTarget({ targetId: "e1", url: "https://example.com", title: "Edge page", nodes: [root("Edge page")] });
      const targets = await driver.targets();
      expect(targets.map((item) => item.target)).toEqual(["browser:edge:e1"]);
    } finally {
      await driver.close();
      await server.stop();
    }
  });

  it("reports remoteDebugging false when the endpoint is unreachable", async () => {
    const server = new FakeCdpServer();
    await server.start();
    const driver = new BrowserCdpDriver({ cdpUrl: server.wsUrl, connectTimeoutMs: 200 });
    await server.stop();
    try {
      const caps = await driver.capabilities();
      expect(caps.permissions?.remoteDebugging).toBe(false);
      expect(caps.notes).toContain("chrome://inspect/#remote-debugging");
      expect(caps.notes).toContain("--cdp-url");
    } finally {
      await driver.close().catch(() => undefined);
    }
  });
});

describe("BrowserCdpDriver: open, tab reuse and cleanup", () => {
  it("reuses an existing same-URL tab without creating another", async () => {
    await withDriver(async ({ server, driver }) => {
      server.addTarget({
        targetId: "existing",
        url: "https://example.com/same",
        title: "Same",
        nodes: [root("Same")]
      });
      const result = await driver.act(chromeTab(), {
        kind: "open",
        url: "https://example.com/same"
      });
      expect(result.sideEffectDelivered).toBe("no");
      expect(result.data).toMatchObject({
        targetId: "existing",
        url: "https://example.com/same",
        reused: true,
        background: true
      });
      expect(server.createCalls).toHaveLength(0);
      // Tabs opened by the user are reused but not adopted for cleanup.
      expect(driver.managedTabs()).toEqual([]);
    });
  });

  it("opens new tabs in the background by default and honors foreground: true", async () => {
    await withDriver(async ({ server, driver }) => {
      const background = await driver.act(chromeTab(), {
        kind: "open",
        url: "https://example.com/bg"
      });
      expect(background.sideEffectDelivered).toBe("yes");
      expect(background.data).toMatchObject({ reused: false, background: true });
      expect(server.createCalls).toHaveLength(1);
      expect(server.createCalls[0]).toMatchObject({
        url: "https://example.com/bg",
        background: true
      });

      const foreground = await driver.act(chromeTab(), {
        kind: "open",
        url: "https://example.com/fg",
        foreground: true
      });
      expect(foreground.data).toMatchObject({ reused: false, background: false });
      expect(server.createCalls[1]).toMatchObject({
        url: "https://example.com/fg",
        background: false
      });

      const targets = await driver.targets();
      const fgId = (foreground.data as { targetId: string }).targetId;
      expect(targets.find((item) => item.target === `browser:chrome:${fgId}`)?.active).toBe(true);
    });
  });

  it("reuses same-URL managed tabs and activates them only when foreground is requested", async () => {
    await withDriver(async ({ server, driver }) => {
      const opened = await driver.act(chromeTab(), { kind: "open", url: "https://example.com/reuse" });
      const targetId = (opened.data as { targetId: string }).targetId;
      expect(driver.managedTabs()).toHaveLength(1);
      expect(server.createCalls).toHaveLength(1);

      const reused = await driver.act(chromeTab(), { kind: "open", url: "https://example.com/reuse" });
      expect(reused.data).toMatchObject({ targetId, reused: true });
      expect(server.createCalls).toHaveLength(1);
      expect(server.activatedTargetIds).toEqual([]);

      const foreground = await driver.act(chromeTab(), {
        kind: "open",
        url: "https://example.com/reuse",
        foreground: true
      });
      expect(foreground.data).toMatchObject({ targetId, reused: true, background: false });
      expect(server.activatedTargetIds).toEqual([targetId]);
    });
  });

  it("cleans up ephemeral and idle managed tabs via cleanupIdleTabs", async () => {
    let clock = 1_000;
    await withDriver(async ({ server, driver }) => {
      const first = await driver.act(chromeTab(), { kind: "open", url: "https://example.com/keep" });
      const firstId = (first.data as { targetId: string }).targetId;
      clock = 1_100;
      const ephemeral = await driver.act(chromeTab(), {
        kind: "open",
        url: "https://example.com/ephemeral",
        ephemeral: true
      } as BrowserActRequest);
      const ephemeralId = (ephemeral.data as { targetId: string }).targetId;
      expect(driver.managedTabs().map((tab) => tab.ephemeral).sort()).toEqual([false, true]);

      clock = 2_000;
      const closedEphemeral = await driver.cleanupIdleTabs(5_000);
      expect(closedEphemeral).toEqual([ephemeralId]);
      expect(server.closedTargetIds).toContain(ephemeralId);
      expect(driver.managedTabs().map((tab) => tab.targetId)).toEqual([firstId]);

      clock = 7_000;
      const closedIdle = await driver.cleanupIdleTabs(5_000);
      expect(closedIdle).toEqual([firstId]);
      expect(server.closedTargetIds).toEqual(expect.arrayContaining([ephemeralId, firstId]));
      expect(driver.managedTabs()).toEqual([]);
    }, { driver: { now: () => clock } });
  });

  it("closes only managed tabs on close() and is idempotent", async () => {
    await withDriver(async ({ server, driver }) => {
      server.addTarget({
        targetId: "user-tab",
        url: "https://example.com/user",
        title: "User",
        nodes: [root("User")]
      });
      await driver.act(chromeTab(), { kind: "open", url: "https://example.com/user" });
      const created = await driver.act(chromeTab(), { kind: "open", url: "https://example.com/created" });
      const createdId = (created.data as { targetId: string }).targetId;
      expect(driver.managedTabs().map((tab) => tab.targetId)).toEqual([createdId]);

      await driver.close();
      expect(server.closedTargetIds).toEqual([createdId]);
      expect(server.targets.has("user-tab")).toBe(true);
      expect(driver.managedTabs()).toEqual([]);
      await expect(driver.close()).resolves.toBeUndefined();
    });
  });
});

describe("BrowserCdpDriver: snapshot", () => {
  async function setupFixture() {
    const server = new FakeCdpServer();
    await server.start();
    const target = server.addTarget({
      targetId: "tab-1",
      url: "https://example.com/shop",
      title: "Shop",
      nodes: [
        root("Shop"),
        { id: 2, role: "heading", name: "Welcome", parentId: 1 },
        { id: 3, role: "textbox", name: "Search", parentId: 1 },
        { id: 4, role: "button", name: "Search", parentId: 1 },
        { id: 5, role: "button", name: "Buy", parentId: 1 }
      ]
    });
    const driver = new BrowserCdpDriver({ cdpUrl: server.wsUrl });
    return { server, driver, target };
  }

  it("assigns stable @eN refs, caches backendDOMNodeId and emits incremental treeDiff", async () => {
    const { server, driver, target } = await setupFixture();
    try {
      const first = await driver.snapshot(chromeTab());
      expect(first.treeDiff).toBe(false);
      expect(first.nodeCount).toBe(5);
      expect(first.text).toContain('- WebArea "Shop"');
      expect(first.text).toContain('- textbox "Search" [ref=@e1]');
      expect(first.text).toContain('- button "Search" [ref=@e2]');
      expect(first.text).toContain('- button "Buy" [ref=@e3]');
      expect(first.refs["@e1"]).toEqual({ role: "textbox", name: "Search", key: "dom-3" });
      expect(first.refs["@e3"]).toEqual({ role: "button", name: "Buy", key: "dom-5" });

      const second = await driver.snapshot(chromeTab());
      expect(second.treeDiff).toBe(true);
      expect(second.text).toBe("No change in accessibility tree");

      target.patchNode(5, { name: "Checkout" });
      const third = await driver.snapshot(chromeTab());
      expect(third.treeDiff).toBe(true);
      expect(third.text).toContain("~");
      expect(third.text).toContain('button "Checkout" [ref=@e3]');
      expect(third.text).not.toContain("WebArea");

      const full = await driver.snapshot(chromeTab(), { fullTree: true });
      expect(full.treeDiff).toBe(false);
      expect(full.text).toContain('WebArea "Shop"');
      expect(full.text).toContain('button "Checkout" [ref=@e3]');

      const filtered = await driver.snapshot(chromeTab(), { query: "Checkout" });
      expect(filtered.text).toContain('button "Checkout"');
      expect(filtered.text).not.toContain("Welcome");
      expect(Object.keys(filtered.refs)).toEqual(["@e3"]);

      const interactive = await driver.snapshot(chromeTab(), { interactive: true });
      expect(interactive.text).toContain("textbox");
      expect(interactive.text).not.toContain("Welcome");

      const limited = await driver.snapshot(chromeTab(), { maxNodes: 2, fullTree: true });
      expect(limited.truncated).toBe(true);
      expect(limited.text).toContain("more not shown (snapshot limit)");
    } finally {
      await driver.close();
      await server.stop();
    }
  });
});

describe("BrowserCdpDriver: act click, covered, disabled and stale refs", () => {
  it("clicks an uncovered element at its box center with real mouse events", async () => {
    await withDriver(async ({ server, driver }) => {
      server.addTarget({
        targetId: "tab-1",
        url: "https://example.com",
        title: "Click",
        nodes: [root("Click"), buttonNode(2, "Submit", { x: 100, y: 100, width: 100, height: 40 })]
      });
      const snap = await driver.snapshot(chromeTab());
      expect(snap.refs["@e1"]).toMatchObject({ role: "button", name: "Submit" });
      const result = await driver.act(chromeTab(), { kind: "click", ref: "@e1" });
      expect(result).toMatchObject({
        kind: "click",
        ref: "@e1",
        sideEffectDelivered: "yes",
        data: { x: 150, y: 120 }
      });
      const mouse = server.callsOf("Input.dispatchMouseEvent");
      expect(mouse.map((call) => call.params.type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
      expect(mouse[1]?.params).toMatchObject({ x: 150, y: 120, button: "left", clickCount: 1 });
      expect(server.callsOf("DOM.getBoxModel")).toHaveLength(1);
      expect(server.callsOf("DOM.getNodeForLocation")).toHaveLength(1);
    });
  });

  it("returns covered without dispatching a click when another element is at the hit point", async () => {
    await withDriver(async ({ server, driver }) => {
      server.addTarget({
        targetId: "tab-1",
        url: "https://example.com",
        title: "Covered",
        nodes: [
          root("Covered"),
          buttonNode(2, "Submit order", { x: 100, y: 100, width: 100, height: 40 }),
          { id: 3, role: "dialog", name: "Cookie banner", parentId: 1, box: { x: 50, y: 50, width: 300, height: 300 } }
        ]
      });
      const snap = await driver.snapshot(chromeTab());
      expect(snap.refs["@e1"]?.name).toBe("Submit order");
      server.resetCalls();
      let caught: unknown;
      try {
        await driver.act(chromeTab(), { kind: "click", ref: "@e1" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OmniError);
      const omni = caught as OmniError;
      expect(omni.code).toBe("covered");
      expect(omni.retryable).toBe(false);
      expect(omni.sideEffectDelivered).toBe("no");
      expect(omni.hint).toContain("overlay");
      expect(server.callsOf("Input.dispatchMouseEvent")).toHaveLength(0);
    });
  });

  it("does not treat a child element at the hit point as covering its ancestor", async () => {
    await withDriver(async ({ server, driver }) => {
      server.addTarget({
        targetId: "tab-1",
        url: "https://example.com",
        title: "Child",
        nodes: [
          root("Child"),
          buttonNode(2, "Button", { x: 10, y: 10, width: 100, height: 40 }),
          { id: 3, role: "text", name: "Label", parentId: 2, box: { x: 10, y: 10, width: 100, height: 40 } }
        ]
      });
      const snap = await driver.snapshot(chromeTab());
      expect(snap.refs["@e1"]?.name).toBe("Button");
      const result = await driver.act(chromeTab(), { kind: "click", ref: "@e1" });
      expect(result.sideEffectDelivered).toBe("yes");
      expect(server.callsOf("Input.dispatchMouseEvent")).toHaveLength(3);
    });
  });

  it("returns disabled for disabled elements and stale_ref when the node disappears", async () => {
    await withDriver(async ({ server, driver }) => {
      const target = server.addTarget({
        targetId: "tab-1",
        url: "https://example.com",
        title: "State",
        nodes: [
          root("State"),
          { ...buttonNode(2, "Continue", { x: 10, y: 10, width: 100, height: 40 }), disabled: true },
          buttonNode(3, "Remove me", { x: 10, y: 100, width: 100, height: 40 })
        ]
      });
      const snap = await driver.snapshot(chromeTab());
      expect(snap.refs["@e1"]?.name).toBe("Continue");
      expect(snap.refs["@e2"]?.name).toBe("Remove me");

      await expect(driver.act(chromeTab(), { kind: "click", ref: "@e1" })).rejects.toMatchObject({
        code: "disabled",
        retryable: false,
        sideEffectDelivered: "no"
      });
      expect(server.callsOf("Input.dispatchMouseEvent")).toHaveLength(0);

      target.removeNode(3);
      await expect(driver.act(chromeTab(), { kind: "click", ref: "@e2" })).rejects.toMatchObject({
        code: "stale_ref",
        retryable: true,
        sideEffectDelivered: "no"
      });
      await expect(driver.act(chromeTab(), { kind: "click", ref: "@e99" })).rejects.toMatchObject({
        code: "stale_ref",
        retryable: true,
        sideEffectDelivered: "no"
      });
    });
  });
});

describe("BrowserCdpDriver: type/fill read-back verification", () => {
  it("types, appends and fills with read-back verification", async () => {
    await withDriver(async ({ server, driver }) => {
      const target = server.addTarget({
        targetId: "tab-1",
        url: "https://example.com/form",
        title: "Form",
        nodes: [root("Form"), { id: 2, role: "textbox", name: "Email", parentId: 1 }]
      });
      const snap = await driver.snapshot(chromeTab());
      expect(snap.refs["@e1"]).toEqual({ role: "textbox", name: "Email", key: "dom-2" });

      const typed = await driver.act(chromeTab(), { kind: "type", ref: "@e1", text: "hello" });
      expect(typed).toMatchObject({ kind: "type", ref: "@e1", sideEffectDelivered: "yes", data: { value: "hello" } });

      const appended = await driver.act(chromeTab(), { kind: "type", ref: "@e1", text: " world" });
      expect(appended.data).toMatchObject({ value: "hello world" });
      expect(server.callsOf("Input.insertText").map((call) => call.params.text)).toEqual(["hello", " world"]);

      const filled = await driver.act(chromeTab(), { kind: "fill", ref: "@e1", text: "new@example.com" });
      expect(filled).toMatchObject({
        kind: "fill",
        ref: "@e1",
        sideEffectDelivered: "yes",
        data: { value: "new@example.com" }
      });
      expect(server.callsOf("Input.dispatchKeyEvent").some((call) => call.params.key === "a")).toBe(true);
    });
  });

  it("throws verification_failed with sideEffectDelivered maybe when read-back mismatches", async () => {
    await withDriver(async ({ server, driver }) => {
      const target = server.addTarget({
        targetId: "tab-1",
        url: "https://example.com/form",
        title: "Form",
        nodes: [root("Form"), { id: 2, role: "textbox", name: "Email", parentId: 1, value: "old" }]
      });
      await driver.snapshot(chromeTab());
      target.ignoreInput = true;
      let caught: unknown;
      try {
        await driver.act(chromeTab(), { kind: "fill", ref: "@e1", text: "ignored" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OmniError);
      const omni = caught as OmniError;
      expect(omni.code).toBe("verification_failed");
      expect(omni.retryable).toBe(false);
      expect(omni.sideEffectDelivered).toBe("maybe");
      expect(omni.message).toContain("read-back mismatch");
      expect(server.callsOf("Input.insertText")).toHaveLength(1);
    });
  });
});

describe("BrowserCdpDriver: challenge detection safety", () => {
  it("returns challenge_detected on snapshot of a human-verification page", async () => {
    await withDriver(async ({ server, driver }) => {
      server.addTarget({
        targetId: "tab-1",
        url: "https://example.com/verify",
        title: "Verification required",
        nodes: [
          root("Verification required"),
          { id: 2, role: "text", name: "Complete the human verification challenge to continue.", parentId: 1 },
          buttonNode(3, "Verify you are human", { x: 10, y: 10, width: 200, height: 40 })
        ]
      });
      let caught: unknown;
      try {
        await driver.snapshot(chromeTab());
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OmniError);
      const omni = caught as OmniError;
      expect(omni.code).toBe("challenge_detected");
      expect(omni.retryable).toBe(false);
      expect(omni.sideEffectDelivered).toBe("no");
      expect(omni.hint).toContain("Do not solve");
      expect(server.callsOf("Input.dispatchMouseEvent")).toHaveLength(0);
    });
  });

  it("blocks open/navigate to URL landmarks and acts on a page that becomes a challenge", async () => {
    await withDriver(async ({ server, driver }) => {
      const target = server.addTarget({
        targetId: "tab-1",
        url: "https://example.com/page",
        title: "Page",
        nodes: [root("Page"), buttonNode(2, "Go", { x: 10, y: 10, width: 100, height: 40 })]
      });
      await driver.snapshot(chromeTab());

      await expect(driver.act(chromeTab(), { kind: "open", url: "https://example.com/captcha" })).rejects.toMatchObject({
        code: "challenge_detected",
        retryable: false,
        sideEffectDelivered: "no"
      });
      await expect(driver.act(chromeTab(), { kind: "navigate", url: "https://example.com/account/access" })).rejects.toMatchObject({
        code: "challenge_detected"
      });
      expect(server.createCalls).toHaveLength(0);
      expect(server.navigateCalls).toHaveLength(0);

      target.setNodes([
        root("Security check"),
        { id: 2, role: "button", name: "Verify you are human", parentId: 1, box: { x: 10, y: 10, width: 100, height: 40 } }
      ]);
      server.resetCalls();
      await expect(driver.act(chromeTab(), { kind: "click", ref: "@e1" })).rejects.toMatchObject({
        code: "challenge_detected",
        retryable: false,
        sideEffectDelivered: "no"
      });
      expect(server.callsOf("Input.dispatchMouseEvent")).toHaveLength(0);
    });
  });
});

describe("BrowserCdpDriver: wait and screenshot", () => {
  it("polls until text appears, disappears, or an element becomes enabled", async () => {
    await withDriver(async ({ server, driver }) => {
      const target = server.addTarget({
        targetId: "tab-1",
        url: "https://example.com/async",
        title: "Async",
        nodes: [root("Async"), { ...buttonNode(2, "Continue"), disabled: true }]
      });
      const snap = await driver.snapshot(chromeTab());
      expect(snap.refs["@e1"]?.name).toBe("Continue");

      setTimeout(() => target.addNode({ id: 3, role: "status", name: "Order placed", parentId: 1 }), 30);
      const found = await driver.wait(chromeTab(), { text: "Order placed", timeoutMs: 500, pollIntervalMs: 10 });
      expect(found).toMatchObject({
        satisfied: true,
        conditions: ['text="Order placed"'],
        matched: { text: "Order placed" }
      });
      expect(found.elapsedMs).toBeGreaterThanOrEqual(0);

      setTimeout(() => target.removeNode(3), 30);
      const gone = await driver.wait(chromeTab(), { gone: "Order placed", timeoutMs: 500, pollIntervalMs: 10 });
      expect(gone).toMatchObject({ satisfied: true, matched: { gone: "Order placed" } });

      setTimeout(() => target.patchNode(2, { disabled: false }), 30);
      const enabled = await driver.wait(chromeTab(), { enabled: "@e1", timeoutMs: 500, pollIntervalMs: 10 });
      expect(enabled).toMatchObject({
        satisfied: true,
        conditions: ['enabled="@e1"'],
        matched: { enabledRef: "@e1", enabledKey: "dom-2" }
      });

      const enabledByText = await driver.wait(chromeTab(), { enabled: "Continue", timeoutMs: 100, pollIntervalMs: 10 });
      expect(enabledByText.matched?.enabledKey).toBe("dom-2");
    });
  });

  it("throws wait_timeout with retryable true when the condition never holds", async () => {
    await withDriver(async ({ server, driver }) => {
      server.addTarget({ targetId: "tab-1", url: "https://example.com", title: "Wait", nodes: [root("Wait")] });
      let caught: unknown;
      try {
        await driver.wait(chromeTab(), { text: "Never appears", timeoutMs: 60, pollIntervalMs: 10 });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OmniError);
      const omni = caught as OmniError;
      expect(omni.code).toBe("wait_timeout");
      expect(omni.retryable).toBe(true);
      expect(omni.sideEffectDelivered).toBe("no");
      expect(omni.message).toContain("Timed out after 60ms");
    });
  });

  it("captures screenshots with format, MIME type and viewport/content dimensions", async () => {
    await withDriver(async ({ server, driver }) => {
      server.addTarget({ targetId: "tab-1", url: "https://example.com", title: "Shot", nodes: [root("Shot")] });
      const viewport = await driver.screenshot(chromeTab());
      expect(viewport).toEqual({
        data: TINY_PNG_BASE64,
        mimeType: "image/png",
        format: "png",
        width: 1280,
        height: 720
      });
      const full = await driver.screenshot(chromeTab(), { fullPage: true, format: "jpeg" });
      expect(full).toMatchObject({
        mimeType: "image/jpeg",
        format: "jpeg",
        width: 1280,
        height: 2400
      });
      const shots = server.callsOf("Page.captureScreenshot");
      expect(shots[0]?.params).toMatchObject({ format: "png", fromSurface: true });
      expect(shots[1]?.params).toMatchObject({ format: "jpeg", captureBeyondViewport: true });

      await expect(driver.screenshot(chromeTab(), { format: "gif" as never })).rejects.toMatchObject({
        code: "invalid_argument"
      });
    });
  });
});

describe("BrowserCdpDriver: other actions", () => {
  it("supports navigate, focus, hover, press/key and scroll", async () => {
    await withDriver(async ({ server, driver }) => {
      const target = server.addTarget({
        targetId: "tab-1",
        url: "https://example.com/start",
        title: "Start",
        nodes: [root("Start"), buttonNode(2, "Go", { x: 10, y: 10, width: 100, height: 40 })]
      });
      target.onNavigate = (url) => {
        target.title = "Next";
        target.setNodes([root("Next"), buttonNode(2, "Go", { x: 10, y: 10, width: 100, height: 40 })]);
      };
      await driver.snapshot(chromeTab());

      const focused = await driver.act(chromeTab(), { kind: "focus", ref: "@e1" });
      expect(focused.sideEffectDelivered).toBe("no");
      expect(server.callsOf("DOM.focus")).toHaveLength(1);

      const hovered = await driver.act(chromeTab(), { kind: "hover", ref: "@e1" });
      expect(hovered.sideEffectDelivered).toBe("no");

      const pressed = await driver.act(chromeTab(), { kind: "press", ref: "@e1", key: "Enter" });
      expect(pressed.sideEffectDelivered).toBe("yes");
      const keys = server.callsOf("Input.dispatchKeyEvent");
      expect(keys.some((call) => call.params.type === "keyDown" && call.params.key === "Enter")).toBe(true);
      expect(keys.some((call) => call.params.type === "keyUp" && call.params.key === "Enter")).toBe(true);

      const scrolled = await driver.act(chromeTab(), { kind: "scroll", direction: "down", amount: 200 });
      expect(scrolled.sideEffectDelivered).toBe("yes");
      expect(server.callsOf("Input.dispatchMouseWheel")[0]?.params).toMatchObject({ deltaX: 0, deltaY: 200 });

      const navigated = await driver.act(chromeTab(), { kind: "navigate", url: "https://example.com/next" });
      expect(navigated).toMatchObject({ sideEffectDelivered: "yes", data: { url: "https://example.com/next" } });
      expect(server.navigateCalls).toEqual([{ url: "https://example.com/next", sessionId: expect.any(String) }]);
      // The snapshot cache still reflects the previous tree until re-observed.
      const snap = await driver.snapshot(chromeTab(), { fullTree: true });
      expect(snap.text).toContain('WebArea "Next"');
    });
  });
});
