import { afterEach, describe, expect, it } from "vitest";
import {
  AnyError,
  createMockRouter,
  type AnyEnvelope,
  type AnySuccessEnvelope,
  type SnapshotView
} from "@any-use/core";
import {
  RELAY_HEADERS_TIMEOUT_MS,
  RELAY_KEEP_ALIVE_TIMEOUT_MS,
  RemoteDriverProxy,
  RemoteRelayClient,
  createRelayServer,
  envelopeToAnyError,
  startRelayServer,
  type RunningRelayServer,
} from "../src/index.js";

const TOKEN = "relay-super-secret-token";
const EMPTY_ENV: NodeJS.ProcessEnv = { ANY_USE_RELAY_TOKEN: "" };

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close !== undefined) await close();
  }
});

async function startLocal(
  options: Parameters<typeof startRelayServer>[1] = {}
): Promise<RunningRelayServer> {
  const running = await startRelayServer(createMockRouter({ asyncDelayMs: 20 }), {
    host: "127.0.0.1",
    port: 0,
    env: EMPTY_ENV,
    ...options
  });
  closers.push(() => running.close());
  return running;
}

function expectOk<T>(envelope: AnyEnvelope<T>): AnySuccessEnvelope<T> {
  if (!envelope.ok) {
    throw new Error(`expected ok envelope, got ${envelope.error.code}: ${envelope.error.message}`);
  }
  return envelope;
}

function refFor(snapshot: SnapshotView | undefined, name: string): string {
  if (snapshot === undefined) throw new Error("missing snapshot");
  for (const [ref, info] of Object.entries(snapshot.refs)) {
    if (info.name === name) return ref;
  }
  throw new Error(`no ref for "${name}" in ${JSON.stringify(snapshot.refs)}`);
}

async function expectRejectsOmni(promise: Promise<unknown>, code: string): Promise<AnyError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AnyError);
    expect((error as AnyError).code).toBe(code);
    return error as AnyError;
  }
  throw new Error(`expected rejection with ${code}`);
}

function expectThrowsPolicy(fn: () => unknown): AnyError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AnyError);
    return error as AnyError;
  }
  throw new Error("expected AnyError to be thrown");
}

async function fetchJson(
  url: string,
  init?: RequestInit
): Promise<{ status: number; text: string; body: unknown }> {
  const response = await fetch(url, init);
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    body = undefined;
  }
  return { status: response.status, text, body };
}

describe("createRelayServer configuration and keep-alive", () => {
  it("refuses to run without a token unless allowInsecureLocalhost is set with a loopback bind", () => {
    const router = createMockRouter();
    const missing = expectThrowsPolicy(() => createRelayServer(router, { env: EMPTY_ENV }));
    expect(missing.code).toBe("permission_denied");
    expect(missing.sideEffectDelivered).toBe("no");
    expect(missing.hint).toContain("ANY_USE_RELAY_TOKEN");

    const lanHost = expectThrowsPolicy(() =>
      createRelayServer(router, {
        host: "0.0.0.0",
        allowInsecureLocalhost: true,
        env: EMPTY_ENV
      })
    );
    expect(lanHost.code).toBe("permission_denied");
    expect(lanHost.sideEffectDelivered).toBe("no");

    const insecureLoopback = createRelayServer(router, {
      host: "127.0.0.1",
      port: 0,
      allowInsecureLocalhost: true,
      env: EMPTY_ENV
    });
    expect(insecureLoopback.relayOptions.authRequired).toBe(false);
    expect(insecureLoopback.relayOptions.allowInsecureLocalhost).toBe(true);

    const tokenLan = createRelayServer(router, { token: TOKEN, host: "0.0.0.0" });
    expect(tokenLan.relayOptions.authRequired).toBe(true);
    expect(tokenLan.relayOptions.hostName).toBeTruthy();
  });

  it("sets keepAliveTimeout=120s and headersTimeout=125s", async () => {
    const running = await startLocal({ token: TOKEN });
    expect(RELAY_KEEP_ALIVE_TIMEOUT_MS).toBe(120_000);
    expect(RELAY_HEADERS_TIMEOUT_MS).toBe(125_000);
    expect(running.server.keepAliveTimeout).toBe(120_000);
    expect(running.server.headersTimeout).toBe(125_000);
    expect(running.server.keepAliveTimeout).toBe(120_000);
    expect(running.server.headersTimeout).toBeGreaterThan(running.server.keepAliveTimeout);
    expect(running.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });
});

describe("relay HTTP endpoints, auth and health", () => {
  it("serves unauthenticated /health with only non-sensitive metadata", async () => {
    const running = await startLocal({ token: TOKEN, hostName: "cortana" });
    const health = await fetchJson(`${running.url}/health`);
    expect(health.status).toBe(200);
    expect(health.body).toEqual({
      ok: true,
      host: "cortana",
      surfaces: ["browser", "desktop"],
      version: "0.1.0"
    });
    expect(health.text).not.toContain(TOKEN);
    expect(health.text).not.toContain("token");
  });

  it("rejects missing/wrong bearer tokens with 401 AnyEnvelope and allows the right token", async () => {
    const running = await startLocal({ token: TOKEN });
    const url = `${running.url}/v1/targets`;

    const headerVariants: Array<Record<string, string>> = [
      {},
      { Authorization: "Bearer wrong-token" },
      { Authorization: TOKEN },
      { Authorization: `Basic ${TOKEN}` }
    ];
    for (const headers of headerVariants) {
      const denied = await fetchJson(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: "{}"
      });
      expect(denied.status).toBe(401);
      expect(denied.text).not.toContain(TOKEN);
      const envelope = denied.body as AnyEnvelope<unknown>;
      expect(envelope.ok).toBe(false);
      if (!envelope.ok) {
        expect(envelope.error.code).toBe("permission_denied");
        expect(envelope.error.retryable).toBe(false);
        expect(envelope.error.sideEffectDelivered).toBe("no");
        expect(envelope.error.hint).toBeTruthy();
      }
    }

    const allowed = await fetchJson(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: "{}"
    });
    expect(allowed.status).toBe(200);
    const envelope = allowed.body as AnyEnvelope<{ targets: Array<{ target: string }> }>;
    expect(envelope.ok).toBe(true);
    if (envelope.ok) {
      expect(envelope.data?.targets.map((target) => target.target)).toContain("desktop:app/Notes");
    }

    const lowerScheme = await fetchJson(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `bearer ${TOKEN}` },
      body: "{}"
    });
    expect(lowerScheme.status).toBe(200);
  });

  it("allows unauthenticated loopback requests only with allowInsecureLocalhost:true", async () => {
    const running = await startLocal({ allowInsecureLocalhost: true });
    expect(running.host).toBe("127.0.0.1");
    const health = await fetchJson(`${running.url}/health`);
    expect(health.status).toBe(200);
    const targets = await fetchJson(`${running.url}/v1/targets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    expect(targets.status).toBe(200);
    expect((targets.body as AnyEnvelope<unknown>).ok).toBe(true);

    const client = new RemoteRelayClient({ baseUrl: running.url });
    const viaClient = expectOk(await client.targets("local"));
    expect(viaClient.data?.targets.length).toBeGreaterThan(0);
  });

  it("returns AnyEnvelope errors for malformed bodies, unknown routes and wrong methods", async () => {
    const running = await startLocal({ token: TOKEN });
    const auth = { Authorization: `Bearer ${TOKEN}` };

    const invalidJson = await fetchJson(`${running.url}/v1/act`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: "{not json"
    });
    expect(invalidJson.status).toBe(400);
    const invalidEnvelope = invalidJson.body as AnyEnvelope<unknown>;
    expect(invalidEnvelope.ok).toBe(false);
    if (!invalidEnvelope.ok) expect(invalidEnvelope.error.code).toBe("invalid_argument");

    const unknown = await fetchJson(`${running.url}/v1/unknown`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: "{}"
    });
    expect(unknown.status).toBe(404);
    const unknownEnvelope = unknown.body as AnyEnvelope<unknown>;
    expect(unknownEnvelope.ok).toBe(false);
    if (!unknownEnvelope.ok) expect(unknownEnvelope.error.code).toBe("not_found");

    const wrongMethod = await fetchJson(`${running.url}/v1/targets`, {
      method: "GET",
      headers: auth
    });
    expect(wrongMethod.status).toBe(405);
    const methodEnvelope = wrongMethod.body as AnyEnvelope<unknown>;
    expect(methodEnvelope.ok).toBe(false);
    if (!methodEnvelope.ok) expect(methodEnvelope.error.code).toBe("invalid_argument");
  });
});

describe("RemoteRelayClient + RemoteDriverProxy end-to-end", () => {
  it("forwards all six verbs for remote:<host>/<innerTarget> and preserves envelopes", async () => {
    const router = createMockRouter({ asyncDelayMs: 20 });
    const running = await startRelayServer(router, {
      token: TOKEN,
      host: "127.0.0.1",
      port: 0,
      hostName: "cortana-node",
      env: EMPTY_ENV
    });
    closers.push(() => running.close());

    const client = new RemoteRelayClient({ baseUrl: running.url, token: TOKEN });
    const proxy = new RemoteDriverProxy(client, { host: "cortana" });
    const remoteTarget = "remote:cortana/browser:chrome:1";

    // 0. health
    const health = await client.health("cortana");
    expect(health.host).toBe("cortana-node");
    expect(health.surfaces).toContain("browser");

    // 1. targets
    const targetsEnvelope = expectOk(
      await proxy.targets({ host: "cortana", surface: "browser", includeCapabilities: true })
    );
    expect(targetsEnvelope.data?.targets.map((target) => target.target)).toContain("browser:chrome:1");
    expect(targetsEnvelope.data?.capabilities?.browser?.snapshot).toBe(true);
    expect(targetsEnvelope.data?.targets.every((target) => target.surface === "browser")).toBe(true);

    // 2. snapshot (+ incremental treeDiff on the second call)
    const firstSnapshot = expectOk(await proxy.snapshot(remoteTarget, { fullTree: true }));
    expect(firstSnapshot.target).toBe("browser:chrome:1");
    expect(firstSnapshot.snapshot?.treeDiff).toBe(false);
    expect(firstSnapshot.snapshot?.text).toContain('dialog "Cookie banner"');
    const acceptRef = refFor(firstSnapshot.snapshot, "Accept cookies");

    const secondSnapshot = expectOk(await proxy.snapshot(remoteTarget));
    expect(secondSnapshot.snapshot?.treeDiff).toBe(true);
    expect(secondSnapshot.snapshot?.text).toBe("No change in accessibility tree");

    // 3. act: dismiss cookie banner
    const accepted = expectOk(await proxy.act(remoteTarget, { kind: "click", ref: acceptRef }));
    expect(accepted.target).toBe("browser:chrome:1");
    expect(accepted.data).toMatchObject({
      kind: "click",
      ref: acceptRef,
      sideEffectDelivered: "yes"
    });
    expect(accepted.data?.message).toContain("cookie banner");

    // act: fill search and click Search
    const afterDismiss = expectOk(await proxy.snapshot(remoteTarget, { fullTree: true }));
    const searchFieldRef = refFor(afterDismiss.snapshot, "Search");
    const searchButtonRef = refFor(afterDismiss.snapshot, "Search");
    // There are both a textbox "Search" and a button "Search"; select by role from refs.
    const searchButton = Object.entries(afterDismiss.snapshot?.refs ?? {}).find(
      ([, info]) => info.role === "button" && info.name === "Search"
    )?.[0];
    const searchField = Object.entries(afterDismiss.snapshot?.refs ?? {}).find(
      ([, info]) => info.role === "textbox" && info.name === "Search"
    )?.[0];
    expect(searchField).toBeTruthy();
    expect(searchButton).toBeTruthy();
    expect(searchFieldRef).toBeTruthy();
    expect(searchButtonRef).toBeTruthy();

    const filled = expectOk(
      await proxy.act(remoteTarget, { kind: "fill", ref: searchField as string, text: "hello" })
    );
    expect(filled.data?.sideEffectDelivered).toBe("yes");
    const searched = expectOk(
      await proxy.act(remoteTarget, { kind: "click", ref: searchButton as string })
    );
    expect(searched.data?.sideEffectDelivered).toBe("yes");

    // 4. wait (text) + wait (gone)
    const waited = expectOk(
      await proxy.wait(remoteTarget, { text: "Result 1 for hello", timeoutMs: 1000, pollIntervalMs: 10 })
    );
    expect(waited.data?.satisfied).toBe(true);
    expect(waited.data?.conditions).toEqual(['text="Result 1 for hello"']);
    expect(waited.data?.matched?.text).toBe("Result 1 for hello");

    const gone = expectOk(await proxy.wait(remoteTarget, { gone: "Cookie banner", timeoutMs: 500 }));
    expect(gone.data?.matched?.gone).toBe("Cookie banner");

    // 5. screenshot
    const shot = expectOk(await proxy.screenshot(remoteTarget, { format: "png" }));
    expect(shot.data?.format).toBe("png");
    expect(shot.data?.mimeType).toBe("image/png");
    expect(shot.data?.width).toBeGreaterThan(0);
    expect(shot.data?.height).toBeGreaterThan(0);
    expect(shot.data?.data.length).toBeGreaterThan(0);

    // 6. session (acquire / status / conflict / release)
    const acquired = expectOk(
      await proxy.session({
        op: "acquire",
        target: remoteTarget,
        owner: "agent-e2e",
        sessionId: "s_e2e",
        ttlMs: 60_000
      })
    );
    expect(acquired.data?.active).toBe(true);
    expect(acquired.data?.lease?.sessionId).toBe("s_e2e");
    expect(acquired.data?.lease?.target).toBe("browser:chrome:1");
    expect(acquired.data?.lease?.owner).toBe("agent-e2e");

    const status = expectOk(await proxy.session({ op: "status", target: remoteTarget }));
    expect(status.data?.active).toBe(true);
    expect(status.data?.lease?.sessionId).toBe("s_e2e");

    const conflict = await proxy.session({
      op: "acquire",
      target: remoteTarget,
      sessionId: "s_other",
      owner: "other-agent"
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe("session_conflict");
      expect(conflict.error.retryable).toBe(true);
      expect(conflict.error.sideEffectDelivered).toBe("no");
      expect(conflict.error.hint).toBeTruthy();
    }

    const listed = expectOk(await proxy.session({ op: "list", host: "cortana" }));
    expect(listed.data?.leases?.some((lease) => lease.sessionId === "s_e2e")).toBe(true);

    const released = expectOk(await proxy.session({ op: "release", target: remoteTarget }));
    expect(released.data?.active).toBe(false);
  });

  it("resolves per-host endpoints, rejects non-remote targets, and never leaks error fields", async () => {
    const router = createMockRouter();
    const running = await startRelayServer(router, {
      token: TOKEN,
      host: "127.0.0.1",
      port: 0,
      env: EMPTY_ENV
    });
    closers.push(() => running.close());

    const client = new RemoteRelayClient({ hosts: { cortana: running.url }, token: TOKEN });
    const proxy = new RemoteDriverProxy(client);
    const snap = expectOk(await proxy.snapshot("remote:cortana/browser:chrome:1", { fullTree: true }));
    expect(snap.target).toBe("browser:chrome:1");

    const nonRemote = await proxy.snapshot("browser:chrome:1");
    expect(nonRemote.ok).toBe(false);
    if (!nonRemote.ok) {
      expect(nonRemote.error.code).toBe("invalid_argument");
      expect(nonRemote.target).toBe("browser:chrome:1");
    }

    const noHostTargets = await proxy.targets();
    expect(noHostTargets.ok).toBe(false);
    if (!noHostTargets.ok) expect(noHostTargets.error.code).toBe("invalid_argument");
  });

  it("losslessly passes remote AnyError codes, retryable, sideEffectDelivered and hint", async () => {
    const router = createMockRouter();
    const running = await startRelayServer(router, {
      token: TOKEN,
      host: "127.0.0.1",
      port: 0,
      env: EMPTY_ENV
    });
    closers.push(() => running.close());
    const client = new RemoteRelayClient({ baseUrl: running.url, token: TOKEN });
    const proxy = new RemoteDriverProxy(client, { host: "cortana" });
    const remoteTarget = "remote:cortana/browser:chrome:1";

    const directStale = await router.act("browser:chrome:1", { kind: "click", ref: "@e999" });
    const remoteStale = await proxy.act(remoteTarget, { kind: "click", ref: "@e999" });
    expect(remoteStale).toEqual(directStale);
    expect(remoteStale.ok).toBe(false);
    if (!remoteStale.ok) {
      expect(remoteStale.error.code).toBe("stale_ref");
      expect(remoteStale.error.retryable).toBe(true);
      expect(remoteStale.error.sideEffectDelivered).toBe("no");
      expect(remoteStale.error.hint).toBeTruthy();
      const rebuilt = envelopeToAnyError(remoteStale);
      expect(rebuilt).toBeInstanceOf(AnyError);
      expect(rebuilt?.code).toBe("stale_ref");
      expect(rebuilt?.retryable).toBe(true);
      expect(rebuilt?.sideEffectDelivered).toBe("no");
      expect(rebuilt?.hint).toBe(remoteStale.error.hint);
    }

    // Covered element error (blocked by cookie banner): hint + sideEffectDelivered survive.
    const snap = expectOk(await proxy.snapshot(remoteTarget, { fullTree: true }));
    const submitRef = refFor(snap.snapshot, "Submit order");
    const directCovered = await router.act("browser:chrome:1", { kind: "click", ref: submitRef });
    const remoteCovered = await proxy.act(remoteTarget, { kind: "click", ref: submitRef });
    expect(remoteCovered).toEqual(directCovered);
    expect(remoteCovered.ok).toBe(false);
    if (!remoteCovered.ok) {
      expect(remoteCovered.error.code).toBe("covered");
      expect(remoteCovered.error.retryable).toBe(false);
      expect(remoteCovered.error.sideEffectDelivered).toBe("no");
      expect((remoteCovered.error.hint ?? "").toLowerCase()).toContain("cookie banner");
    }

    // Auth failure via a wrong-token client preserves the server's 401 envelope fields.
    const wrongClient = new RemoteRelayClient({ baseUrl: running.url, token: "wrong-token" });
    const wrongProxy = new RemoteDriverProxy(wrongClient, { host: "cortana" });
    const denied = await wrongProxy.snapshot(remoteTarget);
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe("permission_denied");
      expect(denied.error.retryable).toBe(false);
      expect(denied.error.sideEffectDelivered).toBe("no");
      expect(denied.error.hint).toBeTruthy();
    }
  });

  it("relays foreground session leases and act delivery fields losslessly", async () => {
    const router = createMockRouter();
    const running = await startRelayServer(router, {
      token: TOKEN,
      host: "127.0.0.1",
      port: 0,
      env: EMPTY_ENV
    });
    closers.push(() => running.close());
    const client = new RemoteRelayClient({ baseUrl: running.url, token: TOKEN });
    const proxy = new RemoteDriverProxy(client, { host: "cortana" });
    const remoteTarget = "remote:cortana/desktop:app/Notes";

    const acquired = expectOk(
      await proxy.session({
        op: "acquire",
        target: remoteTarget,
        sessionId: "s_relay_fg",
        foreground: true,
        ttlMs: 60_000
      })
    );
    expect(acquired.data?.lease?.foreground).toBe(true);
    expect(acquired.data?.lease?.target).toBe("desktop:app/Notes");

    const snap = expectOk(await proxy.snapshot(remoteTarget, { sessionId: "s_relay_fg", fullTree: true }));
    const saveRef = refFor(snap.snapshot, "Save");

    const inherited = expectOk(
      await proxy.act(remoteTarget, { kind: "right-click", ref: saveRef, sessionId: "s_relay_fg" })
    );
    expect(inherited.data).toMatchObject({
      kind: "right-click",
      ref: saveRef,
      sideEffectDelivered: "yes",
      delivery: "foreground"
    });

    const overridden = expectOk(
      await proxy.act(remoteTarget, {
        kind: "right-click",
        ref: saveRef,
        foreground: false,
        sessionId: "s_relay_fg"
      })
    );
    expect(overridden.data?.delivery).toBe("background");

    const inheritedClick = expectOk(
      await proxy.act(remoteTarget, { kind: "click", ref: saveRef, sessionId: "s_relay_fg" })
    );
    expect(inheritedClick.data?.delivery).toBe("foreground");

    const released = expectOk(await proxy.session({ op: "release", target: remoteTarget }));
    expect(released.data?.lease?.foreground).toBe(true);
  });

  it("relays window_not_focused error metadata without changing retryability or side effects", async () => {
    const router = createMockRouter();
    router.registerDriver({
      surface: "desktop",
      capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
      targets: () => [{ target: "desktop:app/Notes", surface: "desktop" }],
      snapshot: async () => {
        throw new Error("unused");
      },
      act: async () => {
        throw new AnyError("window_not_focused", "The target window could not be focused.", {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Bring the target window to the foreground (click it on the taskbar) and retry once."
        });
      },
      wait: async () => {
        throw new Error("unused");
      },
      screenshot: async () => {
        throw new Error("unused");
      }
    });
    const running = await startRelayServer(router, {
      token: TOKEN,
      host: "127.0.0.1",
      port: 0,
      env: EMPTY_ENV
    });
    closers.push(() => running.close());
    const client = new RemoteRelayClient({ baseUrl: running.url, token: TOKEN });
    const proxy = new RemoteDriverProxy(client, { host: "cortana" });

    const remote = await proxy.act("remote:cortana/desktop:app/Notes", { kind: "click", ref: "@e1" });
    expect(remote.ok).toBe(false);
    if (!remote.ok) {
      expect(remote.error).toEqual({
        code: "window_not_focused",
        message: "The target window could not be focused.",
        retryable: false,
        sideEffectDelivered: "no",
        hint: "Bring the target window to the foreground (click it on the taskbar) and retry once."
      });
      const rebuilt = envelopeToAnyError(remote);
      expect(rebuilt).toBeInstanceOf(AnyError);
      expect(rebuilt?.code).toBe("window_not_focused");
      expect(rebuilt?.retryable).toBe(false);
      expect(rebuilt?.sideEffectDelivered).toBe("no");
      expect(rebuilt?.hint).toBe(remote.error.hint);
    }
  });

  it("reports target_offline as AnyError from the client and as an envelope from the proxy", async () => {
    const temporary = await startRelayServer(createMockRouter(), {
      token: TOKEN,
      host: "127.0.0.1",
      port: 0,
      env: EMPTY_ENV
    });
    const closedUrl = temporary.url;
    await temporary.close();

    const client = new RemoteRelayClient({ baseUrl: closedUrl, token: TOKEN, timeoutMs: 2_000 });
    const offline = await expectRejectsOmni(client.snapshot("ghost", "browser:chrome:1"), "target_offline");
    expect(offline.retryable).toBe(true);
    expect(offline.sideEffectDelivered).toBe("no");
    expect(offline.hint).toBeTruthy();
    expect(offline.message).toContain("ghost");

    const proxy = new RemoteDriverProxy(client, { host: "ghost" });
    const envelope = await proxy.snapshot("remote:ghost/browser:chrome:1");
    expect(envelope.ok).toBe(false);
    if (!envelope.ok) {
      expect(envelope.error.code).toBe("target_offline");
      expect(envelope.error.retryable).toBe(true);
      expect(envelope.error.sideEffectDelivered).toBe("no");
      expect(envelope.error.hint).toBeTruthy();
    }
    expect(envelope.target).toBe("remote:ghost/browser:chrome:1");

    const sessionOffline = await expectRejectsOmni(client.session("ghost", { op: "list" }), "target_offline");
    expect(sessionOffline.code).toBe("target_offline");
  });

  it("relays snapshot rootRef and act x/y coordinates unchanged", async () => {
    const running = await startLocal({ token: TOKEN });
    const client = new RemoteRelayClient({ baseUrl: running.url, token: TOKEN });
    const proxy = new RemoteDriverProxy(client, { host: "cortana" });
    const target = "remote:cortana/desktop:app/Notes";

    const snap = expectOk(await proxy.snapshot(target, { fullTree: true }));
    const saveRef = refFor(snap.snapshot, "Save");
    const rooted = expectOk(await proxy.snapshot(target, { rootRef: saveRef, fullTree: true }));
    expect(rooted.ok).toBe(true);
    const stale = await proxy.snapshot(target, { rootRef: "@e999" });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe("stale_ref");

    const background = await proxy.act(target, { kind: "click", x: 10, y: 20 });
    expect(background.ok).toBe(false);
    if (!background.ok) expect(background.error.code).toBe("background_unavailable");

    const clicked = expectOk(await proxy.act(target, { kind: "click", x: 10, y: 20, foreground: true }));
    expect(clicked.data).toMatchObject({ kind: "click", delivery: "foreground" });
    const rightClicked = expectOk(await proxy.act(target, { kind: "right-click", x: 3, y: 4, foreground: true }));
    expect(rightClicked.data?.delivery).toBe("foreground");
    const scrolled = expectOk(await proxy.act(target, { kind: "scroll", x: 3, y: 4, foreground: true }));
    expect(scrolled.data?.delivery).toBe("foreground");
  });

  it("relays screenshot foreground flag and session foreground policy unchanged over /v1/screenshot", async () => {
    const received: Array<{ foreground?: boolean; annotate?: boolean; format?: string }> = [];
    const router = createMockRouter();
    router.registerDriver({
      surface: "browser",
      capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
      targets: () => [{ target: "browser:chrome:1", surface: "browser" }],
      snapshot: async () => ({
        text: "",
        treeDiff: false,
        refs: {},
        nodeCount: 0,
        truncated: false,
        state: { version: 1, entries: [] },
        hiddenCount: 0
      }),
      act: async () => ({ kind: "click", sideEffectDelivered: "yes" }),
      wait: async () => ({ satisfied: true, elapsedMs: 0, conditions: [] }),
      screenshot: async (_target, req = {}) => {
        received.push({ foreground: req.foreground, annotate: req.annotate, format: req.format });
        if (req.foreground !== true) {
          throw new AnyError("background_unavailable", "Hidden tab paused", {
            retryable: true,
            sideEffectDelivered: "no"
          });
        }
        return {
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
          mimeType: "image/png",
          format: "png",
          width: 1,
          height: 1
        };
      }
    });
    const running = await startRelayServer(router, {
      token: TOKEN,
      host: "127.0.0.1",
      port: 0,
      env: EMPTY_ENV
    });
    closers.push(() => running.close());
    const client = new RemoteRelayClient({ baseUrl: running.url, token: TOKEN });
    const proxy = new RemoteDriverProxy(client, { host: "cortana" });

    const bg = await proxy.screenshot("remote:cortana/browser:chrome:1", { format: "png" });
    expect(bg.ok).toBe(false);
    if (!bg.ok) expect(bg.error.code).toBe("background_unavailable");
    expect(received.at(-1)).toEqual({ foreground: undefined, annotate: undefined, format: "png" });

    const fg = expectOk(
      await proxy.screenshot("remote:cortana/browser:chrome:1", { format: "png", foreground: true, annotate: true })
    );
    expect(fg.data?.format).toBe("png");
    expect(received.at(-1)).toEqual({ foreground: true, annotate: true, format: "png" });
  });
});
