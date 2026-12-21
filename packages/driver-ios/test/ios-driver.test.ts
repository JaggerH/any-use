import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { OmniError, buildSnapshot } from "@omni-use/core";
import {
  IosDriver,
  SimctlClient,
  WDA_UNREACHABLE_HINT,
  parseWdaSource,
  type CommandExecutor,
  type CommandOptions,
  type CommandResult
} from "../src/index.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const SIM_JSON = JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-18-5": [
      {
        udid: "SIM-BOOTED-1",
        name: "iPhone 16",
        state: "Booted",
        isAvailable: true,
        deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-16"
      },
      {
        udid: "SIM-SHUTDOWN-1",
        name: "iPhone 16 Pro",
        state: "Shutdown",
        isAvailable: true
      },
      {
        udid: "SIM-UNAVAILABLE-1",
        name: "Old Device",
        state: "Shutdown",
        isAvailable: false
      }
    ]
  }
});

function appTree(options: { ready?: boolean; enabled?: boolean } = {}): Record<string, unknown> {
  const ready = options.ready === true;
  const enabled = options.enabled === true;
  return {
    type: "XCUIElementTypeApplication",
    label: "TestApp",
    rect: { x: 0, y: 0, width: 390, height: 844 },
    isEnabled: true,
    children: [
      {
        type: "XCUIElementTypeButton",
        label: "Log in",
        name: "login-btn",
        rect: { x: 20, y: 100, width: 120, height: 44 },
        isEnabled: true,
        hittable: true
      },
      {
        type: "XCUIElementTypeTextField",
        label: "Email",
        name: "email-field",
        value: "user@example.com",
        rect: { x: 20, y: 180, width: 350, height: 40 },
        isEnabled: true
      },
      {
        type: "XCUIElementTypeButton",
        label: "Disabled",
        name: "disabled-btn",
        rect: { x: 20, y: 240, width: 120, height: 44 },
        isEnabled: enabled
      },
      {
        type: "XCUIElementTypeStaticText",
        label: ready ? "Ready" : "Welcome",
        rect: { x: 20, y: 300, width: 100, height: 20 },
        isEnabled: true
      },
      {
        type: "XCUIElementTypeSwitch",
        label: "WiFi",
        rect: { x: 20, y: 340, width: 60, height: 30 },
        isEnabled: true
      }
    ]
  };
}

interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
}

interface MockWdaOptions {
  tree?: Record<string, unknown>;
  rejectTap?: boolean;
  screenshotBase64?: string;
}

class MockWdaServer {
  readonly requests: RecordedRequest[] = [];
  tree: Record<string, unknown>;
  rejectTap: boolean;;
  screenshotBase64: string;
  sourceCalls = 0;
  onSource?: (count: number) => void;
  private server: Server | undefined;
  private port = 0;

  constructor(options: MockWdaOptions = {}) {
    this.tree = options.tree ?? appTree();
    this.rejectTap = options.rejectTap ?? false;
    this.screenshotBase64 = options.screenshotBase64 ?? TINY_PNG_BASE64;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => {
      this.server?.listen(0, "127.0.0.1", () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    this.server = undefined;
  }

  private async readBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString("utf8");
    if (text.length === 0) return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }

  private respond(res: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const parsedUrl = new URL(req.url ?? "/", this.url);
    const path = parsedUrl.pathname;
    const body = await this.readBody(req);
    this.requests.push({ method, path, body });

    if (method === "GET" && path === "/status") {
      this.respond(res, 200, { value: { ready: true, state: "success" } });
      return;
    }
    if (method === "POST" && path === "/session") {
      this.respond(res, 200, { value: { sessionId: "session-abc", capabilities: {} } });
      return;
    }
    if (method === "DELETE" && path.startsWith("/session/")) {
      this.respond(res, 200, { value: null });
      return;
    }
    if (method === "GET" && /^\/session\/[^/]+\/source$/.test(path)) {
      this.sourceCalls += 1;
      this.onSource?.(this.sourceCalls);
      this.respond(res, 200, { value: this.tree });
      return;
    }
    if (method === "POST" && /^\/session\/[^/]+\/wda\/tap\/0$/.test(path)) {
      if (this.rejectTap) {
        this.respond(res, 404, { value: { error: "unknown command" } });
      } else {
        this.respond(res, 200, { value: null });
      }
      return;
    }
    if (method === "POST" && /^\/session\/[^/]+\/actions$/.test(path)) {
      this.respond(res, 200, { value: null });
      return;
    }
    if (method === "POST" && /^\/session\/[^/]+\/wda\/keys$/.test(path)) {
      this.respond(res, 200, { value: null });
      return;
    }
    if (method === "POST" && /^\/session\/[^/]+\/wda\/dragfromtoforduration$/.test(path)) {
      this.respond(res, 200, { value: null });
      return;
    }
    if (method === "POST" && /^\/session\/[^/]+\/wda\/pressButton$/.test(path)) {
      this.respond(res, 200, { value: null });
      return;
    }
    if (method === "POST" && path === "/wda/homescreen") {
      this.respond(res, 200, { value: null });
      return;
    }
    if (method === "GET" && path === "/screenshot") {
      this.respond(res, 200, { value: this.screenshotBase64 });
      return;
    }
    this.respond(res, 404, { value: { error: `unhandled ${method} ${path}` } });
  }
}

interface CallRecord {
  command: string;
  args: string[];
  options?: CommandOptions;
}

class FakeSimctlExecutor implements CommandExecutor {
  readonly calls: CallRecord[] = [];
  json = SIM_JSON;
  failWith: CommandResult | undefined;
  pngBytes = new Uint8Array(Buffer.from(TINY_PNG_BASE64, "base64"));

  async run(command: string, args: string[], options?: CommandOptions): Promise<CommandResult> {
    this.calls.push({ command, args: [...args], options });
    if (this.failWith) return this.failWith;
    const sub = args[1];
    if (sub === "list") {
      return { stdout: this.json, code: 0 };
    }
    if (sub === "io" && args[3] === "screenshot") {
      return { stdout: "", stdoutBytes: options?.binary ? this.pngBytes : undefined, code: 0 };
    }
    if (sub === "launch") {
      return { stdout: '"com.apple.mobilesafari: 4321"\n', code: 0 };
    }
    return { stdout: "", code: 0 };
  }

  simctlCalls(): string[][] {
    return this.calls.map((call) => call.args.slice(1));
  }
}

const servers: MockWdaServer[] = [];
const startedServers: Array<() => Promise<void>> = [];

async function startWda(options: MockWdaOptions = {}): Promise<MockWdaServer> {
  const server = new MockWdaServer(options);
  await server.start();
  servers.push(server);
  return server;
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.stop();
  }
  while (startedServers.length > 0) {
    const stop = startedServers.pop();
    if (stop) await stop();
  }
});

const UNREACHABLE_WDA_URL = "http://127.0.0.1:1";

describe("SimctlClient", () => {
  it("rejects with unsupported_capability on non-macOS hosts", async () => {
    const executor = new FakeSimctlExecutor();
    const client = new SimctlClient({ platform: "linux", executor });
    expect(client.isSupported()).toBe(false);
    await expect(client.listDevices()).rejects.toMatchObject({
      code: "unsupported_capability",
      sideEffectDelivered: "no"
    });
    expect(executor.calls).toHaveLength(0);
    try {
      await client.openurl("SIM-BOOTED-1", "https://example.com");
    } catch (error) {
      expect(error).toBeInstanceOf(OmniError);
      expect((error as OmniError).hint).toContain("macOS");
    }
  });

  it("lists available/booted simulators via xcrun simctl JSON", async () => {
    const executor = new FakeSimctlExecutor();
    const client = new SimctlClient({ platform: "darwin", executor });
    const all = await client.listDevices();
    expect(all.map((device) => device.udid)).toEqual(["SIM-BOOTED-1", "SIM-SHUTDOWN-1"]);
    expect(all[0]).toMatchObject({
      name: "iPhone 16",
      state: "Booted",
      runtime: "com.apple.CoreSimulator.SimRuntime.iOS-18-5",
      deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-16"
    });
    const booted = await client.listDevices({ bootedOnly: true });
    expect(booted.map((device) => device.udid)).toEqual(["SIM-BOOTED-1"]);
    expect(executor.calls[0]?.args).toEqual(["simctl", "list", "devices", "available", "-j"]);
  });

  it("boots, opens URLs, launches apps and captures PNG screenshots", async () => {
    const executor = new FakeSimctlExecutor();
    const client = new SimctlClient({ platform: "darwin", executor });
    await client.boot("SIM-BOOTED-1");
    await client.openurl("SIM-BOOTED-1", "https://example.com/path");
    const launched = await client.launch("SIM-BOOTED-1", "com.apple.mobilesafari");
    expect(launched).toBe("com.apple.mobilesafari: 4321");
    const bytes = await client.screenshot("SIM-BOOTED-1");
    expect(Buffer.from(bytes).toString("base64")).toBe(TINY_PNG_BASE64);
    expect(executor.simctlCalls()).toEqual([
      ["boot", "SIM-BOOTED-1"],
      ["openurl", "SIM-BOOTED-1", "https://example.com/path"],
      ["launch", "SIM-BOOTED-1", "com.apple.mobilesafari"],
      ["io", "SIM-BOOTED-1", "screenshot", "-"]
    ]);
    await expect(client.screenshot("SIM-BOOTED-1", "jpeg")).rejects.toMatchObject({
      code: "unsupported_capability"
    });
  });

  it("reports unsupported_capability when xcrun/Xcode is missing", async () => {
    const executor = new FakeSimctlExecutor();
    executor.failWith = { stdout: "", stderr: "xcrun: error: unable to find utility \"simctl\"", code: 1 };
    const client = new SimctlClient({ platform: "darwin", executor });
    try {
      await client.listDevices();
      throw new Error("expected listDevices to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(OmniError);
      expect((error as OmniError).code).toBe("unsupported_capability");
      expect((error as OmniError).hint).toContain("Xcode");
    }
  });
});

describe("parseWdaSource", () => {
  it("maps XCUIElementType JSON trees to A11yNodes with roles, rects and enabled state", () => {
    const nodes = parseWdaSource({ value: appTree() });
    expect(nodes).toHaveLength(1);
    const root = nodes[0]!;
    expect(root.role).toBe("application");
    expect(root.name).toBe("TestApp");
    expect(root.rect).toEqual({ x: 0, y: 0, width: 390, height: 844 });
    const children = root.children ?? [];
    expect(children.map((node) => node.role)).toEqual(["button", "textbox", "button", "text", "switch"]);
    expect(children[0]).toMatchObject({
      role: "button",
      name: "Log in",
      key: "login-btn",
      interactive: true,
      rect: { x: 20, y: 100, width: 120, height: 44 }
    });
    expect(children[1]).toMatchObject({
      role: "textbox",
      name: "Email",
      value: "user@example.com",
      disabled: false
    });
    expect(children[2]?.disabled).toBe(true);
    expect(children[3]?.interactive).toBeUndefined();
    expect(children[4]).toMatchObject({ role: "switch", interactive: true });

    const built = buildSnapshot(nodes);
    expect(built.text).toContain('- button "Log in" [ref=@e1]');
    expect(built.text).toContain('- textbox "Email" value="user@example.com" [ref=@e2]');
    expect(built.text).toContain('- button "Disabled" [disabled] [ref=@e3]');
    expect(built.text).toContain('- text "Welcome"');
  });

  it("parses a JSON string payload and legacy XML source", () => {
    const jsonString = parseWdaSource(JSON.stringify({ value: appTree() }));
    expect(jsonString[0]?.role).toBe("application");

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <XCUIElementTypeApplication type="XCUIElementTypeApplication" label="App" enabled="true" x="0" y="0" width="390" height="844">
        <XCUIElementTypeButton type="XCUIElementTypeButton" name="go" label="Go" enabled="true" x="10" y="20" width="80" height="40" />
        <XCUIElementTypeStaticText type="XCUIElementTypeStaticText" label="Hello" enabled="true" x="10" y="70" width="100" height="20" />
      </XCUIElementTypeApplication>`;
    const xmlNodes = parseWdaSource(xml);
    expect(xmlNodes).toHaveLength(1);
    expect(xmlNodes[0]?.role).toBe("application");
    expect(xmlNodes[0]?.children?.map((node) => node.role)).toEqual(["button", "text"]);
    expect(xmlNodes[0]?.children?.[0]).toMatchObject({
      name: "Go",
      key: "go",
      rect: { x: 10, y: 20, width: 80, height: 40 }
    });
  });
});

describe("IosDriver without WebDriverAgent", () => {
  it("lists booted simulator targets and reports capabilities honestly", async () => {
    const executor = new FakeSimctlExecutor();
    const driver = new IosDriver({ platform: "darwin", executor, wdaUrl: UNREACHABLE_WDA_URL });
    const targets = await driver.targets();
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      target: "ios:sim/SIM-BOOTED-1",
      surface: "ios",
      title: "iPhone 16",
      active: true,
      meta: {
        kind: "sim",
        state: "Booted",
        runtime: "com.apple.CoreSimulator.SimRuntime.iOS-18-5"
      }
    });

    const caps = await driver.capabilities();
    expect(caps).toMatchObject({
      snapshot: false,
      act: true,
      wait: false,
      screenshot: true,
      targets: true,
      permissions: { simctl: true, wda: false }
    });
    expect(caps.actions).toContain("open");
    expect(caps.actions).not.toContain("click");
  });

  it("rejects targets/snapshot/touch actions with a clear WDA unsupported_capability hint", async () => {
    const executor = new FakeSimctlExecutor();
    const driver = new IosDriver({ platform: "darwin", executor, wdaUrl: UNREACHABLE_WDA_URL });
    const target = { surface: "ios" as const, kind: "sim" as const, udid: "SIM-BOOTED-1" };

    await expect(driver.snapshot(target)).rejects.toMatchObject({
      code: "unsupported_capability",
      sideEffectDelivered: "no",
      hint: WDA_UNREACHABLE_HINT
    });
    await expect(driver.act(target, { kind: "click", ref: "@e1" })).rejects.toMatchObject({
      code: "unsupported_capability",
      hint: WDA_UNREACHABLE_HINT
    });
    await expect(driver.wait(target, { text: "Ready" })).rejects.toMatchObject({
      code: "unsupported_capability",
      hint: WDA_UNREACHABLE_HINT
    });

    const linuxDriver = new IosDriver({ platform: "linux", executor, wdaUrl: UNREACHABLE_WDA_URL });
    await expect(linuxDriver.targets()).rejects.toMatchObject({ code: "unsupported_capability" });
    const linuxCaps = await linuxDriver.capabilities();
    expect(linuxCaps.targets).toBe(false);
    expect(linuxCaps.screenshot).toBe(false);
  });

  it("opens URLs and captures screenshots via simctl without WDA", async () => {
    const executor = new FakeSimctlExecutor();
    const driver = new IosDriver({ platform: "darwin", executor, wdaUrl: UNREACHABLE_WDA_URL });
    const target = { surface: "ios" as const, kind: "sim" as const, udid: "SIM-BOOTED-1" };

    const opened = await driver.act(target, { kind: "open", url: "https://example.com" });
    expect(opened).toMatchObject({ kind: "open", sideEffectDelivered: "yes" });
    expect(executor.simctlCalls()).toContainEqual(["openurl", "SIM-BOOTED-1", "https://example.com"]);

    const navigated = await driver.act(target, { kind: "navigate", url: "myapp://home" });
    expect(navigated.sideEffectDelivered).toBe("yes");
    expect(executor.simctlCalls()).toContainEqual(["openurl", "SIM-BOOTED-1", "myapp://home"]);

    const shot = await driver.screenshot(target);
    expect(shot).toEqual({
      data: TINY_PNG_BASE64,
      mimeType: "image/png",
      format: "png",
      width: 1,
      height: 1
    });
    expect(executor.simctlCalls()).toContainEqual(["io", "SIM-BOOTED-1", "screenshot", "-"]);

    await expect(driver.act(target, { kind: "open" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.screenshot(target, { format: "jpeg" })).rejects.toMatchObject({
      code: "unsupported_capability"
    });
  });
});

describe("IosDriver with WebDriverAgent", () => {
  it("snapshots with @eN refs, reuses the WDA session and computes treeDiff", async () => {
    const server = await startWda();
    const executor = new FakeSimctlExecutor();
    const driver = new IosDriver({ platform: "darwin", executor, wdaUrl: server.url });
    const target = { surface: "ios" as const, kind: "sim" as const, udid: "SIM-BOOTED-1" };

    const first = await driver.snapshot(target);
    expect(first.treeDiff).toBe(false);
    expect(first.nodeCount).toBe(6);
    expect(first.text).toContain('- button "Log in" [ref=@e1]');
    expect(first.text).toContain('- textbox "Email" value="user@example.com" [ref=@e2]');
    expect(first.text).toContain('- button "Disabled" [disabled] [ref=@e3]');
    expect(first.text).toContain('- text "Welcome"');
    expect(first.text).toContain('- switch "WiFi" [ref=@e4]');
    expect(first.refs["@e1"]).toEqual({ role: "button", name: "Log in", key: "login-btn" });
    expect(first.refs["@e4"]).toEqual({ role: "switch", name: "WiFi" });

    const second = await driver.snapshot(target, { previous: first.state });
    expect(second.treeDiff).toBe(true);
    expect(second.text).toBe("No change in accessibility tree");

    const sourceRequests = server.requests.filter((req) => /\/source$/.test(req.path));
    expect(sourceRequests).toHaveLength(2);
    expect(sourceRequests[0]?.path).toBe("/session/session-abc/source");
    const sessionCreates = server.requests.filter((req) => req.method === "POST" && req.path === "/session");
    expect(sessionCreates).toHaveLength(1);

    const filtered = await driver.snapshot(target, { query: "wifi" });
    expect(filtered.text).toContain("WiFi");
    expect(filtered.text).not.toContain("Log in");
  });

  it("taps, types, scrolls, presses keys and rejects stale/disabled refs", async () => {
    const server = await startWda();
    const executor = new FakeSimctlExecutor();
    const driver = new IosDriver({ platform: "darwin", executor, wdaUrl: server.url });
    const target = { surface: "ios" as const, kind: "sim" as const, udid: "SIM-BOOTED-1" };

    await driver.snapshot(target);

    const clicked = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(clicked).toMatchObject({ kind: "click", ref: "@e1", sideEffectDelivered: "yes" });
    const tapRequest = server.requests.find((req) => req.path.endsWith("/wda/tap/0"));
    expect(tapRequest).toMatchObject({ method: "POST", body: { x: 80, y: 122 } });

    await expect(driver.act(target, { kind: "click", ref: "@e3" })).rejects.toMatchObject({ code: "disabled" });
    await expect(driver.act(target, { kind: "click", ref: "@e9" })).rejects.toMatchObject({ code: "stale_ref" });
    await expect(driver.act(target, { kind: "click", ref: "bad" })).rejects.toMatchObject({
      code: "invalid_argument"
    });
    await expect(driver.act(target, { kind: "click" })).rejects.toMatchObject({ code: "invalid_argument" });

    const typed = await driver.act(target, { kind: "type", ref: "@e2", text: "a b" });
    expect(typed).toMatchObject({ kind: "type", ref: "@e2", sideEffectDelivered: "yes" });
    const focusTap = server.requests.filter((req) => req.path.endsWith("/wda/tap/0")).at(-1);
    expect(focusTap?.body).toEqual({ x: 195, y: 200 });
    const keysRequest = server.requests.find((req) => req.path.endsWith("/wda/keys"));
    expect(keysRequest?.body).toEqual({ value: ["a", " ", "b"] });

    const filled = await driver.act(target, { kind: "fill", text: "xy" });
    expect(filled.sideEffectDelivered).toBe("yes");
    expect(server.requests.filter((req) => req.path.endsWith("/wda/keys")).at(-1)?.body).toEqual({
      value: ["x", "y"]
    });

    const scroll = await driver.act(target, { kind: "scroll", direction: "down", amount: 300 });
    expect(scroll.sideEffectDelivered).toBe("yes");
    const dragRequest = server.requests.find((req) => req.path.endsWith("/wda/dragfromtoforduration"));
    expect(dragRequest?.body).toEqual({
      fromX: 195,
      fromY: 572,
      toX: 195,
      toY: 272,
      duration: 0.3
    });

    await driver.act(target, { kind: "press", key: "Home" });
    expect(server.requests.some((req) => req.method === "POST" && req.path === "/wda/homescreen")).toBe(true);
    await driver.act(target, { kind: "key", key: "Enter" });
    expect(server.requests.filter((req) => req.path.endsWith("/wda/keys")).at(-1)?.body).toEqual({
      value: ["\n"]
    });
    await expect(driver.act(target, { kind: "press", key: "Unknown" })).rejects.toMatchObject({
      code: "unsupported_capability"
    });
    await expect(driver.act(target, { kind: "press" })).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(driver.act(target, { kind: "hover", ref: "@e1" })).rejects.toMatchObject({
      code: "unsupported_capability"
    });
    await expect(driver.act(target, { kind: "scroll", direction: "diagonal" as never })).rejects.toMatchObject({
      code: "invalid_argument"
    });
  });

  it("falls back to W3C actions when WDA /wda/tap/0 is unavailable", async () => {
    const server = await startWda({ rejectTap: true });
    const driver = new IosDriver({ platform: "linux", wdaUrl: server.url });
    const target = { surface: "ios" as const, kind: "device" as const, udid: "DEVICE-1" };
    await driver.snapshot(target);
    const clicked = await driver.act(target, { kind: "click", ref: "@e1" });
    expect(clicked.sideEffectDelivered).toBe("yes");
    const actions = server.requests.find((req) => req.path === "/session/session-abc/actions");
    expect(actions).toBeDefined();
    expect(actions?.body).toMatchObject({
      actions: [
        {
          type: "pointer",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", x: 80, y: 122 },
            { type: "pointerDown" },
            { type: "pause" },
            { type: "pointerUp" }
          ]
        }
      ]
    });
  });

  it("waits for text, gone, and enabled refs using fresh WDA source polls", async () => {
    const server = await startWda();
    let fakeNow = 0;
    const driver = new IosDriver({
      platform: "linux",
      wdaUrl: server.url,
      now: () => fakeNow,
      sleep: async (ms: number) => {
        fakeNow += ms;
      }
    });
    const target = { surface: "ios" as const, kind: "device" as const, udid: "DEVICE-1" };

    server.sourceCalls = 0;
    server.tree = appTree();
    server.onSource = (count) => {
      if (count >= 2) server.tree = appTree({ ready: true, enabled: true });
    };
    const waited = await driver.wait(target, {
      text: "Ready",
      timeoutMs: 2000,
      pollIntervalMs: 10
    });
    expect(waited.satisfied).toBe(true);
    expect(waited.matched?.text).toBe("Ready");
    expect(waited.conditions).toEqual(['text="Ready"']);
    expect(server.sourceCalls).toBeGreaterThanOrEqual(2);
    server.onSource = undefined;
    server.tree = appTree({ ready: true, enabled: true });

    const gone = await driver.wait(target, { gone: "Welcome", timeoutMs: 1000, pollIntervalMs: 10 });
    expect(gone.matched?.gone).toBe("Welcome");

    const enabled = await driver.wait(target, { enabled: "Log in", timeoutMs: 1000, pollIntervalMs: 10 });
    expect(enabled.matched?.enabledRef).toBe("@e1");
    expect(enabled.matched?.enabledKey).toBe("login-btn");

    const snapshot = await driver.snapshot(target, { previous: undefined });
    expect(snapshot.refs["@e3"]?.name).toBe("Disabled");
    server.tree = appTree({ enabled: true });
    const refWait = await driver.wait(target, { enabled: "@e3", timeoutMs: 1000, pollIntervalMs: 10 });
    expect(refWait.matched?.enabledRef).toBe("@e3");
    expect(refWait.matched?.enabledKey).toBe("disabled-btn");

    server.tree = appTree();
    await expect(
      driver.wait(target, { text: "NeverThere", timeoutMs: 30, pollIntervalMs: 10 })
    ).rejects.toMatchObject({ code: "wait_timeout", retryable: true, sideEffectDelivered: "no" });
    await expect(driver.wait(target, {})).rejects.toMatchObject({ code: "invalid_argument" });
  });

  it("captures device screenshots through WDA and closes the session", async () => {
    const server = await startWda({ screenshotBase64: TINY_PNG_BASE64 });
    const driver = new IosDriver({ platform: "linux", wdaUrl: server.url });
    const target = { surface: "ios" as const, kind: "device" as const, udid: "DEVICE-1" };

    const snapshot = await driver.snapshot(target);
    expect(snapshot.refs["@e1"]?.name).toBe("Log in");

    const shot = await driver.screenshot(target);
    expect(shot).toEqual({
      data: TINY_PNG_BASE64,
      mimeType: "image/png",
      format: "png",
      width: 1,
      height: 1
    });
    await driver.close();
    expect(server.requests.some((req) => req.method === "DELETE" && req.path === "/session/session-abc")).toBe(true);
  });

  it("reports WDA-backed capabilities when the agent is reachable", async () => {
    const server = await startWda();
    const executor = new FakeSimctlExecutor();
    const driver = new IosDriver({ platform: "darwin", executor, wdaUrl: server.url });
    const caps = await driver.capabilities();
    expect(caps).toMatchObject({
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true,
      permissions: { simctl: true, wda: true }
    });
    expect(caps.actions).toEqual(
      expect.arrayContaining(["click", "type", "scroll", "press", "open"])
    );
  });
});
