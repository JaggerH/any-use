import { describe, expect, it } from "vitest";
import { createMockRouter, type OmniEnvelope, type OmniSuccessEnvelope, type SnapshotView } from "../src/index.js";

function unwrap<T>(envelope: OmniEnvelope<T>): OmniSuccessEnvelope<T> {
  if (!envelope.ok) {
    throw new Error(`expected ok envelope, got ${envelope.error.code}: ${envelope.error.message}`);
  }
  return envelope;
}

function firstRef(snapshot: OmniSuccessEnvelope<unknown>["snapshot"], role: string, name: string): string {
  if (!snapshot) throw new Error("missing snapshot");
  const entry = Object.entries(snapshot.refs).find(
    ([, info]) => info.role === role && info.name === name
  );
  if (!entry) throw new Error(`no ref for ${role} "${name}"`);
  return entry[0];
}

describe("MockDriver browser primitives", () => {
  it("exposes the new browser actions without adding them to desktop", async () => {
    const router = createMockRouter();
    const caps = unwrap(await router.targets({ includeCapabilities: true }));
    expect(caps.data?.capabilities?.browser?.actions).toEqual(
      expect.arrayContaining(["tab-open", "tab-close", "eval", "upload"])
    );
    expect(caps.data?.capabilities?.desktop?.actions).not.toContain("tab-open");
    expect(caps.data?.capabilities?.desktop?.actions).not.toContain("eval");
  });

  it("opens, evaluates on, lists and closes tabs in the offline world", async () => {
    const router = createMockRouter();
    const opened = unwrap(
      await router.act("browser:chrome:1", { kind: "tab-open", url: "https://example.com/new" })
    );
    expect(opened.data?.data).toMatchObject({
      upstream: "mock",
      tool: "tab-open",
      tabId: "3",
      target: "browser:chrome:3",
      url: "https://example.com/new"
    });

    const targets = unwrap(await router.targets({ surface: "browser" }));
    expect(targets.data?.targets.map((item) => item.target)).toContain("browser:chrome:3");

    const snapshot = unwrap(await router.snapshot("browser:chrome:3", { fullTree: true }));
    expect(snapshot.snapshot?.text).toContain('Mock Page — example.com');

    const evaluated = unwrap(
      await router.act("browser:chrome:3", { kind: "eval", expression: "document.title" })
    );
    expect(evaluated.data?.data).toMatchObject({
      upstream: "mock",
      tool: "eval",
      value: "Mock Page — example.com"
    });

    const arithmetic = unwrap(
      await router.act("browser:chrome:3", { kind: "eval", expression: "1 + 2" })
    );
    expect(arithmetic.data?.data?.value).toBe(3);

    const missingExpression = await router.act("browser:chrome:3", { kind: "eval" });
    expect(missingExpression.ok).toBe(false);
    if (!missingExpression.ok) expect(missingExpression.error.code).toBe("invalid_argument");

    const closed = unwrap(await router.act("browser:chrome:3", { kind: "tab-close" }));
    expect(closed.data?.data).toEqual({
      upstream: "mock",
      tool: "tab-close",
      closed: true,
      tabId: "3",
      target: "browser:chrome:3"
    });

    const afterClose = unwrap(await router.targets({ surface: "browser" }));
    expect(afterClose.data?.targets.map((item) => item.target)).not.toContain("browser:chrome:3");

    const missingTab = await router.act("browser:chrome", { kind: "tab-close" });
    expect(missingTab.ok).toBe(false);
    if (!missingTab.ok) expect(missingTab.error.code).toBe("invalid_argument");

    // Tab ids are never reused after tab-close.
    const reopened = unwrap(
      await router.act("browser:chrome:1", { kind: "tab-open", url: "https://example.com/again" })
    );
    expect(reopened.data?.data).toMatchObject({ tabId: "4", target: "browser:chrome:4" });
  });

  it("uploads to a snapshot ref or selector and validates arguments", async () => {
    const router = createMockRouter();
    const snap = unwrap(await router.snapshot("browser:chrome:1", { fullTree: true }));
    const acceptRef = firstRef(snap.snapshot, "button", "Accept cookies");

    const byRef = unwrap(
      await router.act("browser:chrome:1", {
        kind: "upload",
        ref: acceptRef,
        paths: ["/tmp/a.pdf", "/tmp/b.pdf"]
      })
    );
    expect(byRef.data?.data).toEqual({
      upstream: "mock",
      tool: "upload",
      paths: ["/tmp/a.pdf", "/tmp/b.pdf"]
    });
    expect(byRef.data?.ref).toBe(acceptRef);

    const bySelector = unwrap(
      await router.act("browser:chrome:1", {
        kind: "upload",
        selector: "#file-input",
        paths: ["/tmp/a.pdf"]
      })
    );
    expect(bySelector.data?.data).toEqual({
      upstream: "mock",
      tool: "upload",
      paths: ["/tmp/a.pdf"],
      selector: "#file-input"
    });

    const missingPaths = await router.act("browser:chrome:1", {
      kind: "upload",
      selector: "#file-input"
    });
    expect(missingPaths.ok).toBe(false);
    if (!missingPaths.ok) expect(missingPaths.error.code).toBe("invalid_argument");

    const emptyPath = await router.act("browser:chrome:1", {
      kind: "upload",
      selector: "#file-input",
      paths: ["  "]
    });
    expect(emptyPath.ok).toBe(false);
    if (!emptyPath.ok) expect(emptyPath.error.code).toBe("invalid_argument");

    const missingTarget = await router.act("browser:chrome:1", {
      kind: "upload",
      paths: ["/tmp/a.pdf"]
    });
    expect(missingTarget.ok).toBe(false);
    if (!missingTarget.ok) expect(missingTarget.error.code).toBe("invalid_argument");
  });

  it("rejects browser primitives on desktop targets", async () => {
    const router = createMockRouter();
    for (const req of [
      { kind: "tab-open" },
      { kind: "eval", expression: "1 + 1" },
      { kind: "upload", selector: "#f", paths: ["/tmp/a.pdf"] }
    ]) {
      const result = await router.act("desktop:app/Notes", req);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("invalid_argument");
    }
  });
});
