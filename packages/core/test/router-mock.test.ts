import { describe, expect, it } from "vitest";
import {
  ACT_KINDS,
  OmniError,
  OmniRouter,
  createMockRouter,
  formatTarget,
  type OmniEnvelope,
  type OmniSuccessEnvelope,
  type SnapshotView
} from "@omni-use/core";

function unwrap<T>(envelope: OmniEnvelope<T>): OmniSuccessEnvelope<T> {
  if (!envelope.ok) {
    throw new Error(`expected ok envelope, got ${envelope.error.code}: ${envelope.error.message}`);
  }
  return envelope;
}

function refFor(snapshot: SnapshotView | undefined, name: string): string {
  if (!snapshot) throw new Error("missing snapshot");
  for (const [ref, info] of Object.entries(snapshot.refs)) {
    if (info.name === name) return ref;
  }
  throw new Error(`no ref found for "${name}" in ${JSON.stringify(snapshot.refs)}`);
}

async function takeRef(sessionId: string, router: OmniRouter, target: string, name: string): Promise<string> {
  const env = unwrap(await router.snapshot(target, { sessionId, fullTree: true }));
  return refFor(env.snapshot, name);
}

describe("OmniRouter + MockDriver", () => {
  it("lists mock browser and desktop targets with optional capabilities", async () => {
    const router = createMockRouter();
    const plain = unwrap(await router.targets());
    expect(plain.data?.targets.map((t) => t.target)).toEqual([
      "browser:chrome",
      "browser:chrome:1",
      "browser:chrome:2",
      "browser:edge",
      "desktop:app/Notes",
      "desktop:window/101"
    ]);
    expect(plain.data?.capabilities).toBeUndefined();
    expect(plain.data?.targets.every((t) => t.capabilities === undefined)).toBe(true);

    const withCaps = unwrap(await router.targets({ includeCapabilities: true }));
    expect(withCaps.data?.capabilities?.browser?.snapshot).toBe(true);
    expect(withCaps.data?.capabilities?.desktop?.act).toBe(true);
    expect(withCaps.data?.targets.find((t) => t.target === "browser:chrome:1")?.capabilities?.targets).toBe(true);

    const desktopOnly = unwrap(await router.targets({ surface: "desktop" }));
    expect(desktopOnly.data?.targets.map((t) => t.target)).toEqual(["desktop:app/Notes", "desktop:window/101"]);

    const android = await router.targets({ surface: "android" });
    expect(android.ok).toBe(false);
    if (!android.ok) expect(android.error.code).toBe("unsupported_capability");

    const invalid = await router.targets({ surface: "watch" as never });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.code).toBe("invalid_argument");
  });

  it("supports right-click as a first-class mock action", async () => {
    expect(ACT_KINDS).toContain("right-click");
    const router = createMockRouter();
    const withCaps = unwrap(await router.targets({ includeCapabilities: true }));
    expect(withCaps.data?.capabilities?.browser?.actions).toContain("right-click");
    expect(withCaps.data?.capabilities?.desktop?.actions).toContain("right-click");

    const target = "desktop:app/Notes";
    const snap = unwrap(await router.snapshot(target));
    const ref = refFor(snap.snapshot, "Save");
    const rightClicked = unwrap(await router.act(target, { kind: "right-click", ref }));
    expect(rightClicked.data).toMatchObject({ kind: "right-click", ref, sideEffectDelivered: "yes" });
    expect(rightClicked.data?.message).toContain("Right-clicked");

    const missingRef = await router.act(target, { kind: "right-click" });
    expect(missingRef.ok).toBe(false);
    if (!missingRef.ok) expect(missingRef.error.code).toBe("invalid_argument");

    const browserSnap = unwrap(await router.snapshot("browser:chrome:1"));
    const acceptRef = refFor(browserSnap.snapshot, "Accept cookies");
    const browserRightClick = unwrap(await router.act("browser:chrome:1", { kind: "right-click", ref: acceptRef }));
    expect(browserRightClick.data).toMatchObject({ kind: "right-click", ref: acceptRef, sideEffectDelivered: "yes" });
  });

  it("returns empty targets when no driver is registered and errors on direct calls", async () => {
    const router = new OmniRouter();
    const env = unwrap(await router.targets());
    expect(env.data?.targets).toEqual([]);
    const snap = await router.snapshot("browser:chrome:1");
    expect(snap.ok).toBe(false);
    if (!snap.ok) {
      expect(snap.error.code).toBe("unsupported_capability");
      expect(snap.target).toBe("browser:chrome:1");
    }
  });

  it("takes snapshots with refs, interactive/query filters, limits and fullTree", async () => {
    const router = createMockRouter();
    const first = unwrap(await router.snapshot("browser:chrome:1"));
    expect(first.target).toBe("browser:chrome:1");
    expect(first.data).toEqual({ treeDiff: false, nodeCount: first.snapshot?.nodeCount, truncated: false });
    expect(first.snapshot?.text).toContain('- WebArea "Mock Shop — Checkout"');
    expect(first.snapshot?.text).toContain('dialog "Cookie banner"');
    expect(first.snapshot?.text).toContain('button "Submit order"');
    expect(first.snapshot?.refs["@e1"]).toBeDefined();
    expect(first.snapshot?.text).toMatch(/\[ref=@e1\]/);
    expect(first.snapshot).not.toHaveProperty("state");

    const cached = unwrap(await router.snapshot("browser:chrome:1"));
    expect(cached.snapshot?.text).toBe(first.snapshot?.text);
    expect(cached.data).toMatchObject({ meta: { cacheHit: true }, timingsMs: { total: 0, cacheHit: true } });

    const unchanged = unwrap(await router.snapshot("browser:chrome:1", { noCache: true }));
    expect(unchanged.snapshot?.treeDiff).toBe(true);
    expect(unchanged.snapshot?.text).toBe("No change in accessibility tree");

    const full = unwrap(await router.snapshot("browser:chrome:1", { fullTree: true }));
    expect(full.snapshot?.treeDiff).toBe(false);
    expect(full.snapshot?.text).toContain('- WebArea "Mock Shop — Checkout"');

    const interactive = unwrap(await router.snapshot("browser:chrome:1", { interactive: true }));
    expect(interactive.snapshot?.text).not.toContain('heading "Mock Shop — Checkout"');
    expect(interactive.snapshot?.text).toContain('button "Accept cookies"');

    const query = unwrap(await router.snapshot("browser:chrome:1", { query: "email" }));
    expect(query.snapshot?.text).toContain('textbox "Email"');
    expect(query.snapshot?.text).not.toContain('button "Submit order"');
    expect(query.snapshot?.text).toContain('- WebArea "Mock Shop — Checkout"');

    const limited = unwrap(await router.snapshot("browser:chrome:1", { maxNodes: 1 }));
    expect(limited.snapshot?.truncated).toBe(true);
    expect(limited.data?.truncated).toBe(true);
    expect(limited.snapshot?.text).toContain("more not shown (snapshot limit)");

    const depth = unwrap(await router.snapshot("browser:chrome:1", { maxDepth: 1 }));
    expect(depth.snapshot?.truncated).toBe(true);
    expect(depth.snapshot?.text).toContain("more not shown (snapshot limit)");
  });

  it("returns structured errors for invalid targets and unsupported surfaces", async () => {
    const router = createMockRouter();
    const bad = await router.snapshot("browser:firefox");
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.code).toBe("invalid_argument");
      expect(bad.error.retryable).toBe(false);
      expect(bad.error.sideEffectDelivered).toBe("no");
    }

    const android = await router.snapshot("android:emulator-5554");
    expect(android.ok).toBe(false);
    if (!android.ok) {
      expect(android.error.code).toBe("unsupported_capability");
      expect(android.target).toBe("android:emulator-5554");
    }

    const badAct = await router.act("browser:chrome:1", { kind: "teleport" });
    expect(badAct.ok).toBe(false);
    if (!badAct.ok) expect(badAct.error.code).toBe("invalid_argument");

    const emptyAct = await router.act("browser:chrome:1", { kind: "" });
    expect(emptyAct.ok).toBe(false);
    if (!emptyAct.ok) expect(emptyAct.error.code).toBe("invalid_argument");
  });

  it("handles covered elements, cookie dismissal, submit and directed waits", async () => {
    const router = createMockRouter({ asyncDelayMs: 25 });
    const target = "browser:chrome:1";

    const initial = unwrap(await router.snapshot(target));
    const submitRef = refFor(initial.snapshot, "Submit order");
    const covered = await router.act(target, { kind: "click", ref: submitRef });
    expect(covered.ok).toBe(false);
    if (!covered.ok) {
      expect(covered.error.code).toBe("covered");
      expect(covered.error.retryable).toBe(false);
      expect(covered.error.sideEffectDelivered).toBe("no");
      expect(covered.error.hint).toContain("cookie");
      expect(covered.target).toBe(target);
    }

    const acceptRef = refFor(initial.snapshot, "Accept cookies");
    const accepted = unwrap(await router.act(target, { kind: "click", ref: acceptRef }));
    expect(accepted.data?.sideEffectDelivered).toBe("yes");
    expect(accepted.data?.ref).toBe(acceptRef);

    // The dialog disappeared: delta reports removals, refs renumber for survivors.
    const afterAccept = unwrap(await router.snapshot(target));
    expect(afterAccept.snapshot?.treeDiff).toBe(true);
    expect(afterAccept.snapshot?.text).toMatch(/^- .*dialog "Cookie banner"/m);
    expect(accepted.data?.message).toContain("Dismissed the cookie banner");

    await unwrap(await router.wait(target, { gone: "Cookie banner", timeoutMs: 200 }));

    const submitRef2 = refFor(afterAccept.snapshot, "Submit order");
    const submitted = unwrap(await router.act(target, { kind: "click", ref: submitRef2 }));
    expect(submitted.data?.sideEffectDelivered).toBe("yes");

    const afterSubmit = unwrap(await router.snapshot(target));
    expect(afterSubmit.snapshot?.text).toContain('status "Order placed"');
    expect(afterSubmit.snapshot?.treeDiff).toBe(false);

    const waited = unwrap(await router.wait(target, { text: "Order placed", timeoutMs: 200 }));
    expect(waited.data?.satisfied).toBe(true);
    expect(waited.data?.conditions).toEqual(['text="Order placed"']);
  });

  it("types with write-back, enables Continue, and reports disabled/needs_login errors", async () => {
    const router = createMockRouter();
    const target = "browser:chrome";
    const initial = unwrap(await router.snapshot(target));

    const continueRef = refFor(initial.snapshot, "Continue");
    const disabled = await router.act(target, { kind: "click", ref: continueRef });
    // Covered takes precedence while the cookie banner is visible.
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) expect(disabled.error.code).toBe("covered");

    const acceptRef = refFor(initial.snapshot, "Accept cookies");
    await unwrap(await router.act(target, { kind: "click", ref: acceptRef }));

    const afterAccept = unwrap(await router.snapshot(target));
    const continueRef2 = refFor(afterAccept.snapshot, "Continue");
    const stillDisabled = await router.act(target, { kind: "click", ref: continueRef2 });
    expect(stillDisabled.ok).toBe(false);
    if (!stillDisabled.ok) {
      expect(stillDisabled.error.code).toBe("disabled");
      expect(stillDisabled.error.sideEffectDelivered).toBe("no");
    }

    const emailRef = refFor(afterAccept.snapshot, "Email");
    const signInRef = refFor(afterAccept.snapshot, "Sign in");
    const needsLogin = await router.act(target, { kind: "click", ref: signInRef });
    expect(needsLogin.ok).toBe(false);
    if (!needsLogin.ok) expect(needsLogin.error.code).toBe("needs_login");

    const typed = unwrap(await router.act(target, { kind: "type", ref: emailRef, text: "dev@example.com" }));
    expect(typed.data?.sideEffectDelivered).toBe("yes");

    const afterType = unwrap(await router.snapshot(target));
    expect(afterType.snapshot?.text).toContain('value="dev@example.com"');
    expect(afterType.snapshot?.text).toMatch(/- button "Continue" \[ref=@e\d+\]/);
    expect(afterType.snapshot?.text).not.toContain("[disabled]");
    expect(afterType.snapshot?.treeDiff).toBe(true);
    expect(afterType.snapshot?.text).toContain("~ ");

    const enabled = unwrap(await router.wait(target, { enabled: continueRef2, timeoutMs: 100 }));
    expect(enabled.data?.satisfied).toBe(true);
    expect(enabled.data?.matched?.enabledRef).toBe(continueRef2);

    const byText = unwrap(await router.wait(target, { enabled: "Continue", timeoutMs: 100 }));
    expect(byText.data?.satisfied).toBe(true);

    const clickedContinue = unwrap(await router.act(target, { kind: "click", ref: continueRef2 }));
    expect(clickedContinue.data?.sideEffectDelivered).toBe("yes");

    const signed = unwrap(await router.act(target, { kind: "click", ref: signInRef }));
    expect(signed.data?.message).toContain("Signed in as dev@example.com");
    const afterSign = unwrap(await router.snapshot(target));
    expect(afterSign.snapshot?.text).toContain("Signed in as dev@example.com");

    const appended = unwrap(await router.act(target, { kind: "type", ref: emailRef, text: "!" }));
    expect(appended.ok).toBe(true);
    const filled = unwrap(await router.act(target, { kind: "fill", ref: emailRef, text: "new@example.com" }));
    expect(filled.data?.sideEffectDelivered).toBe("yes");
    const afterFill = unwrap(await router.snapshot(target));
    expect(afterFill.snapshot?.text).toContain('value="new@example.com"');
  });

  it("handles stale refs, missing refs, invalid typing targets and reflection states", async () => {
    const router = createMockRouter();
    const target = "browser:chrome:2";

    const noSnapshot = await router.act(target, { kind: "click", ref: "@e1" });
    expect(noSnapshot.ok).toBe(false);
    if (!noSnapshot.ok) expect(noSnapshot.error.code).toBe("stale_ref");

    const snap = unwrap(await router.snapshot(target));
    const signInRef = refFor(snap.snapshot, "Sign in");
    const stale = await router.act(target, { kind: "click", ref: "@e99" });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error.code).toBe("stale_ref");
      expect(stale.error.retryable).toBe(true);
    }

    const badRef = await router.act(target, { kind: "click", ref: "button" });
    expect(badRef.ok).toBe(false);
    if (!badRef.ok) expect(badRef.error.code).toBe("invalid_argument");

    const noRef = await router.act(target, { kind: "click" });
    expect(noRef.ok).toBe(false);
    if (!noRef.ok) expect(noRef.error.code).toBe("invalid_argument");

    const acceptRef = refFor(snap.snapshot, "Accept cookies");
    await unwrap(await router.act(target, { kind: "click", ref: acceptRef }));

    const fresh = unwrap(await router.snapshot(target));
    const signInRef2 = refFor(fresh.snapshot, "Sign in");
    const typeIntoButton = await router.act(target, { kind: "type", ref: signInRef2, text: "nope" });
    expect(typeIntoButton.ok).toBe(false);
    if (!typeIntoButton.ok) expect(typeIntoButton.error.code).toBe("invalid_argument");

    const missingText = await router.act(target, { kind: "type", ref: signInRef2 });
    expect(missingText.ok).toBe(false);
    if (!missingText.ok) expect(missingText.error.code).toBe("invalid_argument");

    const challengeRef = refFor(fresh.snapshot, "Verify you are human");
    const challenge = await router.act(target, { kind: "click", ref: challengeRef });
    expect(challenge.ok).toBe(false);
    if (!challenge.ok) {
      expect(challenge.error.code).toBe("challenge_detected");
      expect(challenge.error.retryable).toBe(false);
      expect(challenge.error.hint).toContain("bypass");
    }

    const navMissing = await router.act(target, { kind: "navigate" });
    expect(navMissing.ok).toBe(false);
    if (!navMissing.ok) expect(navMissing.error.code).toBe("invalid_argument");

    const navBad = await router.act(target, { kind: "navigate", url: "not a url" });
    expect(navBad.ok).toBe(false);
    if (!navBad.ok) expect(navBad.error.code).toBe("invalid_argument");

    const navCaptcha = unwrap(await router.act(target, { kind: "navigate", url: "https://example.test/captcha" }));
    expect(navCaptcha.data?.sideEffectDelivered).toBe("yes");
    const captchaSnap = unwrap(await router.snapshot(target));
    expect(captchaSnap.snapshot?.text).toContain('alert "Verification required"');
    const captchaRef = refFor(captchaSnap.snapshot, "Verify you are human");
    const blocked = await router.act(target, { kind: "click", ref: captchaRef });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe("challenge_detected");

    const navHelp = unwrap(await router.act(target, { kind: "navigate", url: "https://help.example.test" }));
    expect(navHelp.ok).toBe(true);
    const helpSnap = unwrap(await router.snapshot(target));
    expect(helpSnap.snapshot?.text).toContain('- WebArea "Mock Help"');

    const scrolled = unwrap(await router.act(target, { kind: "scroll", direction: "down", amount: 120 }));
    expect(scrolled.data?.sideEffectDelivered).toBe("no");
    expect(scrolled.data?.message).toContain("120px");

    const badScroll = await router.act(target, { kind: "scroll", direction: "diagonal" as never });
    expect(badScroll.ok).toBe(false);
    if (!badScroll.ok) expect(badScroll.error.code).toBe("invalid_argument");
  });

  it("supports async waits, wait enabled refs, and wait timeouts", async () => {
    const router = createMockRouter({ asyncDelayMs: 40 });
    const target = "browser:edge";
    const initial = unwrap(await router.snapshot(target));
    const acceptRef = refFor(initial.snapshot, "Accept cookies");
    await unwrap(await router.act(target, { kind: "click", ref: acceptRef }));

    const fresh = unwrap(await router.snapshot(target));
    const loadMoreRef = refFor(fresh.snapshot, "Load more");
    const clicked = unwrap(await router.act(target, { kind: "click", ref: loadMoreRef }));
    expect(clicked.data?.sideEffectDelivered).toBe("yes");

    const waited = unwrap(await router.wait(target, { text: "Loaded 3 items", timeoutMs: 1000 }));
    expect(waited.data?.satisfied).toBe(true);
    expect(waited.data?.matched?.text).toBe("Loaded 3 items");

    const refs = fresh.snapshot?.refs ?? {};
    const textboxRef = Object.entries(refs).find(([, info]) => info.role === "textbox" && info.name === "Search")?.[0];
    const buttonRef = Object.entries(refs).find(([, info]) => info.role === "button" && info.name === "Search")?.[0];
    expect(textboxRef).toBeDefined();
    expect(buttonRef).toBeDefined();
    await unwrap(await router.act(target, { kind: "fill", ref: textboxRef as string, text: "shoes" }));
    await unwrap(await router.act(target, { kind: "click", ref: buttonRef as string }));
    const searchDone = unwrap(await router.wait(target, { text: "Result 1 for shoes", timeoutMs: 1000 }));
    expect(searchDone.data?.matched?.text).toBe("Result 1 for shoes");

    const started = Date.now();
    const timeout = await router.wait(target, { text: "Never appears", timeoutMs: 60 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(timeout.ok).toBe(false);
    if (!timeout.ok) {
      expect(timeout.error.code).toBe("wait_timeout");
      expect(timeout.error.retryable).toBe(true);
      expect(timeout.error.sideEffectDelivered).toBe("no");
    }

    const none = await router.wait(target, {});
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error.code).toBe("invalid_argument");

    const badRefWait = await router.wait(target, { enabled: "@e99", timeoutMs: 10 });
    expect(badRefWait.ok).toBe(false);
    if (!badRefWait.ok) expect(badRefWait.error.code).toBe("stale_ref");

    const negative = await router.wait(target, { text: "x", timeoutMs: -1 });
    expect(negative.ok).toBe(false);
    if (!negative.ok) expect(negative.error.code).toBe("invalid_argument");
  });

  it("drives desktop targets: snapshot, type, save, menu, keys and focus", async () => {
    const router = createMockRouter();
    const target = "desktop:app/Notes";
    const initial = unwrap(await router.snapshot(target));
    expect(initial.snapshot?.text).toContain('- Application "Notes"');
    expect(initial.snapshot?.text).toContain('textbox "Note title"');

    const titleRef = refFor(initial.snapshot, "Note title");
    const bodyRef = refFor(initial.snapshot, "Note body");
    await unwrap(await router.act(target, { kind: "fill", ref: titleRef, text: "Groceries" }));
    await unwrap(await router.act(target, { kind: "type", ref: bodyRef, text: "Milk" }));
    const edited = unwrap(await router.snapshot(target));
    expect(edited.snapshot?.text).toContain('value="Groceries"');
    expect(edited.snapshot?.text).toContain('value="Milk"');

    const saveRef = Object.entries(edited.snapshot?.refs ?? {}).find(([, info]) => info.role === "button" && info.name === "Save")?.[0];
    const saved = unwrap(await router.act(target, { kind: "click", ref: saveRef as string }));
    expect(saved.data?.sideEffectDelivered).toBe("yes");
    const afterSave = unwrap(await router.snapshot(target));
    expect(afterSave.snapshot?.text).toContain('status "Saved"');

    const pressed = unwrap(await router.act(target, { kind: "press", ref: bodyRef, key: "Enter" }));
    expect(pressed.data?.sideEffectDelivered).toBe("yes");
    const afterEnter = unwrap(await router.snapshot(target));
    expect(afterEnter.snapshot?.text).toContain('value="Milk\\n"');
    expect(afterEnter.snapshot?.treeDiff).toBe(true);
    expect(afterEnter.snapshot?.text).toMatch(/^- .*status "Saved"/m);

    const tabbed = unwrap(await router.act(target, { kind: "press", key: "Tab" }));
    expect(tabbed.data?.message).toContain("Focused");
    const focused = unwrap(await router.act(target, { kind: "press", key: "Enter" }));
    expect(focused.ok).toBe(true);

    const newNoteRef = refFor((unwrap(await router.snapshot(target, { fullTree: true }))).snapshot, "New Note");
    await unwrap(await router.act(target, { kind: "click", ref: newNoteRef }));
    const reset = unwrap(await router.snapshot(target));
    expect(reset.snapshot?.text).toContain('textbox "Note title" [focused] [ref=');

    const windowTarget = "desktop:window/101";
    const windowSnap = unwrap(await router.snapshot(windowTarget));
    expect(windowSnap.snapshot?.text).toContain('window "Notes — Untitled"');

    const focusRef = refFor(windowSnap.snapshot, "Note body");
    const focus = unwrap(await router.act(windowTarget, { kind: "focus", ref: focusRef }));
    expect(focus.data?.sideEffectDelivered).toBe("no");
    const hover = unwrap(await router.act(windowTarget, { kind: "hover", ref: focusRef }));
    expect(hover.data?.message).toContain("Hovered");

    const navDesktop = await router.act(windowTarget, { kind: "navigate", url: "https://example.com" });
    expect(navDesktop.ok).toBe(false);
    if (!navDesktop.ok) expect(navDesktop.error.code).toBe("invalid_argument");
  });

  it("takes screenshots in multiple formats", async () => {
    const router = createMockRouter();
    const png = unwrap(await router.screenshot("browser:chrome:1"));
    expect(png.data?.format).toBe("png");
    expect(png.data?.mimeType).toBe("image/png");
    expect(png.data?.width).toBe(1280);
    expect(png.data?.height).toBe(720);
    expect(Buffer.from(png.data?.data ?? "", "base64").subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");

    const full = unwrap(await router.screenshot("browser:chrome:1", { fullPage: true, format: "jpeg" }));
    expect(full.data?.format).toBe("jpeg");
    expect(full.data?.mimeType).toBe("image/jpeg");
    expect(full.data?.height).toBeGreaterThan(720);

    const desktop = unwrap(await router.screenshot("desktop:app/Notes", { format: "webp" }));
    expect(desktop.data?.mimeType).toBe("image/webp");
    expect(desktop.data?.width).toBe(1024);

    const bad = await router.screenshot("browser:chrome:1", { format: "gif" as never });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe("invalid_argument");
  });

  it("manages session leases through the router and enforces them on operations", async () => {
    const router = createMockRouter();
    const target = "browser:chrome:1";

    const acquired = unwrap(await router.session({ op: "acquire", target, owner: "agent-a", ttlMs: 60_000 }));
    const lease = acquired.data?.lease;
    expect(lease?.sessionId).toMatch(/^s_/);
    expect(acquired.target).toBe(target);
    expect(acquired.data?.active).toBe(true);

    const conflict = await router.session({ op: "acquire", target, owner: "agent-b" });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe("session_conflict");

    const blocked = await router.snapshot(target);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe("session_conflict");

    const other = await router.snapshot(target, { sessionId: "s_intruder" });
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.error.code).toBe("session_conflict");

    const allowed = unwrap(await router.snapshot(target, { sessionId: lease?.sessionId }));
    expect(allowed.snapshot?.text).toContain("Mock Shop");

    const listed = unwrap(await router.session({ op: "list" }));
    expect(listed.data?.leases).toEqual([lease]);

    const status = unwrap(await router.session({ op: "status", target }));
    expect(status.data?.active).toBe(true);
    expect(status.data?.lease).toEqual(lease);

    const missingStatus = unwrap(await router.session({ op: "status", target: "browser:edge" }));
    expect(missingStatus.data?.active).toBe(false);
    expect(missingStatus.data?.lease).toBeNull();

    const released = unwrap(await router.session({ op: "release", sessionId: lease?.sessionId }));
    expect(released.data?.active).toBe(false);
    expect(released.target).toBe(target);

    const afterRelease = unwrap(await router.snapshot(target));
    expect(afterRelease.ok).toBe(true);

    const unknown = await router.session({ op: "steal", target });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.code).toBe("invalid_argument");

    const acquireNoTarget = await router.session({ op: "acquire" });
    expect(acquireNoTarget.ok).toBe(false);
    if (!acquireNoTarget.ok) expect(acquireNoTarget.error.code).toBe("invalid_argument");

    const invalidTarget = await router.session({ op: "acquire", target: "browser:firefox" });
    expect(invalidTarget.ok).toBe(false);
    if (!invalidTarget.ok) expect(invalidTarget.error.code).toBe("invalid_argument");
  });

  it("reports background/foreground delivery and inherits foreground session leases unless overridden", async () => {
    const router = createMockRouter();
    const target = "desktop:app/Notes";
    const snap = unwrap(await router.snapshot(target));
    const saveRef = refFor(snap.snapshot, "Save");

    const defaultAct = unwrap(await router.act(target, { kind: "right-click", ref: saveRef }));
    expect(defaultAct.data?.delivery).toBe("background");

    const acquired = unwrap(
      await router.session({ op: "acquire", target, sessionId: "s_fg", foreground: true, ttlMs: 60_000 })
    );
    expect(acquired.data?.lease?.foreground).toBe(true);

    const inherited = unwrap(
      await router.act(target, { kind: "right-click", ref: saveRef, sessionId: "s_fg" })
    );
    expect(inherited.data?.delivery).toBe("foreground");

    const overridden = unwrap(
      await router.act(target, { kind: "right-click", ref: saveRef, foreground: false, sessionId: "s_fg" })
    );
    expect(overridden.data?.delivery).toBe("background");

    await unwrap(await router.session({ op: "release", sessionId: "s_fg" }));

    const edgeTarget = "desktop:window/101";
    const bgLease = unwrap(
      await router.session({ op: "acquire", target: edgeTarget, sessionId: "s_bg", foreground: false, ttlMs: 60_000 })
    );
    expect(bgLease.data?.lease?.foreground).toBe(false);
    const edgeSnap = unwrap(await router.snapshot(edgeTarget, { sessionId: "s_bg" }));
    const windowSaveRef = refFor(edgeSnap.snapshot, "Save");
    const background = unwrap(
      await router.act(edgeTarget, { kind: "right-click", ref: windowSaveRef, sessionId: "s_bg" })
    );
    expect(background.data?.delivery).toBe("background");
    const oneStepForeground = unwrap(
      await router.act(edgeTarget, {
        kind: "right-click",
        ref: windowSaveRef,
        foreground: true,
        sessionId: "s_bg"
      })
    );
    expect(oneStepForeground.data?.delivery).toBe("foreground");
  });

  it("invokes optional onSessionRelease hooks best-effort on release", async () => {
    const router = new OmniRouter();
    const releasedHooks: Array<{ target: string; sessionId: string; foreground: boolean | undefined }> = [];
    router.registerDriver({
      surface: "browser",
      capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
      targets: () => [{ target: "browser:chrome:1", surface: "browser" }],
      snapshot: async () => {
        throw new OmniError("unsupported_capability", "unused");
      },
      act: async () => {
        throw new OmniError("unsupported_capability", "unused");
      },
      wait: async () => {
        throw new OmniError("unsupported_capability", "unused");
      },
      screenshot: async () => {
        throw new OmniError("unsupported_capability", "unused");
      },
      onSessionRelease: (target, lease) => {
        releasedHooks.push({ target: formatTarget(target), sessionId: lease.sessionId, foreground: lease.foreground });
        throw new Error("cleanup failed");
      }
    });

    const acquired = unwrap(
      await router.session({ op: "acquire", target: "browser:chrome:1", sessionId: "s_hook", foreground: true })
    );
    expect(acquired.ok).toBe(true);
    const released = unwrap(await router.session({ op: "release", sessionId: "s_hook" }));
    expect(released.data?.active).toBe(false);
    expect(releasedHooks).toEqual([
      { target: "browser:chrome:1", sessionId: "s_hook", foreground: true }
    ]);
  });

  it("handles remote-prefixed targets through the mock driver", async () => {
    const router = createMockRouter();
    const env = unwrap(await router.snapshot("remote:cortana/browser:chrome:123"));
    expect(env.target).toBe("remote:cortana/browser:chrome:123");
    expect(env.snapshot?.text).toContain('- WebArea "Mock Shop — Checkout"');
    const ref = Object.entries(env.snapshot?.refs ?? {}).find(([, info]) => info.name === "Accept cookies")?.[0];
    await unwrap(await router.act("remote:cortana/browser:chrome:123", { kind: "click", ref: ref as string }));
    const after = unwrap(await router.snapshot("remote:cortana/browser:chrome:123"));
    expect(after.snapshot?.text).toMatch(/^- .*dialog "Cookie banner"/m);
  });

  it("wraps unknown driver failures in an internal_error envelope", async () => {
    const router = new OmniRouter();
    router.registerDriver({
      surface: "browser",
      capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
      targets: () => [{ target: "browser:chrome", surface: "browser" }],
      snapshot: async () => {
        throw new Error("driver exploded");
      },
      act: async () => {
        throw new OmniError("permission_denied", "no access");
      },
      wait: async () => {
        throw new Error("unreachable");
      },
      screenshot: async () => {
        throw new Error("unreachable");
      }
    });
    const snap = await router.snapshot("browser:chrome");
    expect(snap.ok).toBe(false);
    if (!snap.ok) {
      expect(snap.error.code).toBe("internal_error");
      expect(snap.error.message).toBe("driver exploded");
      expect(snap.error.sideEffectDelivered).toBe("maybe");
    }
    const act = await router.act("browser:chrome", { kind: "click", ref: "@e1" });
    expect(act.ok).toBe(false);
    if (!act.ok) expect(act.error.code).toBe("permission_denied");
  });
});
