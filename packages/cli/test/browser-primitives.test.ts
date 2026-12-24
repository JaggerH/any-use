import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SnapshotView } from "@any-use/core";
import { runCli, type CliIO } from "../src/index.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function context(): { io: CliIO; stdout: () => string; stderr: () => string; run: (argv: string[]) => Promise<number> } {
  const dir = mkdtempSync(join(os.tmpdir(), "omni-cli-primitives-"));
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    cwd: dir,
    env: {
      ...process.env,
      ANY_USE_SESSIONS_FILE: join(dir, "sessions.json"),
      ANY_USE_MOCK_STATE_FILE: join(dir, "mock-state.json"),
      ANY_USE_SNAPSHOT_CACHE_FILE: join(dir, "snapshot-cache.json")
    },
    homeDir: dir
  };
  delete io.env.ANY_USE_RELAYS;
  delete io.env.ANY_USE_CDP_URL;
  delete io.env.ANY_USE_BROWSER_ENGINE;
  delete io.env.OMNI_USE_RELAYS;
  delete io.env.OMNI_USE_CDP_URL;
  delete io.env.OMNI_USE_BROWSER_ENGINE;
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { io, stdout: () => out.join(""), stderr: () => err.join(""), run: (argv) => { out.length = 0; err.length = 0; return runCli(argv, io); } };
}

function parse<T = Record<string, unknown>>(text: string): {
  ok: boolean;
  data?: T;
  snapshot?: SnapshotView;
  error?: { code: string; message: string };
} {
  return JSON.parse(text) as { ok: boolean; data?: T; snapshot?: SnapshotView; error?: { code: string; message: string } };
}

function refByName(snapshot: SnapshotView | undefined, role: string, name: string): string {
  if (!snapshot) throw new Error("missing snapshot");
  const entry = Object.entries(snapshot.refs).find(([, info]) => info.role === role && info.name === name);
  if (!entry) throw new Error(`no ref for ${role} "${name}"`);
  return entry[0];
}

describe("CLI act browser primitives (--expression, --file, --selector)", () => {
  it("runs tab-open, eval, upload and tab-close through the mock router", async () => {
    const ctx = context();
    expect(
      await ctx.run([
        "act",
        "browser:chrome:1",
        "tab-open",
        "--url",
        "https://example.com/new",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const opened = parse<{ data?: { tabId: string; target: string; url: string } }>(ctx.stdout());
    expect(opened.ok).toBe(true);
    expect(opened.data?.data).toMatchObject({
      tabId: "3",
      target: "browser:chrome:3",
      url: "https://example.com/new"
    });

    const evalCtx = ctx;
    expect(
      await evalCtx.run([
        "act",
        "browser:chrome:3",
        "eval",
        "--expression",
        "document.title",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const evaluated = parse<{ data?: { value?: string } }>(evalCtx.stdout());
    expect(evaluated.data?.data?.value).toBe("Mock Page — example.com");

    const uploadCtx = ctx;
    expect(await uploadCtx.run(["snapshot", "browser:chrome:1", "--full-tree", "--mock", "--json"])).toBe(0);
    const snap = parse(uploadCtx.stdout());
    const acceptRef = refByName(snap.snapshot, "button", "Accept cookies");
    expect(
      await uploadCtx.run([
        "act",
        "browser:chrome:1",
        "upload",
        "--ref",
        acceptRef,
        "--file",
        "/tmp/a.pdf",
        "--file",
        "/tmp/b.pdf",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const uploaded = parse<{ data?: { paths?: string[] } }>(uploadCtx.stdout());
    expect(uploaded.data).toMatchObject({ ref: acceptRef });
    expect(uploaded.data?.data).toMatchObject({ paths: ["/tmp/a.pdf", "/tmp/b.pdf"] });

    expect(
      await uploadCtx.run([
        "act",
        "browser:chrome:1",
        "upload",
        "--selector",
        "#file-input",
        "--file",
        "/tmp/only.pdf",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const bySelector = parse<{ data?: { paths?: string[]; selector?: string } }>(uploadCtx.stdout());
    expect(bySelector.data?.data).toMatchObject({ paths: ["/tmp/only.pdf"], selector: "#file-input" });

    expect(
      await uploadCtx.run([
        "act",
        "browser:chrome:1",
        "click",
        "--selector",
        '[contenteditable="true"]',
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const clickedBySelector = parse<{ data?: { selector?: string } }>(uploadCtx.stdout());
    expect(clickedBySelector.ok).toBe(true);
    expect(clickedBySelector.data?.data).toMatchObject({ selector: '[contenteditable="true"]' });

    expect(
      await uploadCtx.run([
        "act",
        "browser:chrome:1",
        "fill",
        "--selector",
        '[contenteditable="true"]',
        "--text",
        "复现步骤\n第二行",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const filledBySelector = parse<{ data?: { selector?: string; text?: string } }>(uploadCtx.stdout());
    expect(filledBySelector.ok).toBe(true);
    expect(filledBySelector.data?.data).toMatchObject({
      selector: '[contenteditable="true"]',
      text: "复现步骤\n第二行"
    });

    expect(
      await uploadCtx.run(["act", "browser:chrome:3", "tab-close", "--mock", "--json"])
    ).toBe(0);
    const closed = parse<{ data?: { closed?: boolean; tabId?: string } }>(uploadCtx.stdout());
    expect(closed.data?.data).toMatchObject({ closed: true, tabId: "3" });
  });

  it("reports invalid arguments for missing expression or files", async () => {
    const ctx = context();
    expect(await ctx.run(["act", "browser:chrome:1", "eval", "--mock", "--json"])).toBe(1);
    const missingExpr = parse(ctx.stdout());
    expect(missingExpr.ok).toBe(false);
    expect(missingExpr.error?.code).toBe("invalid_argument");

    const uploadCtx = ctx;
    expect(
      await uploadCtx.run([
        "act",
        "browser:chrome:1",
        "upload",
        "--selector",
        "#file",
        "--mock",
        "--json"
      ])
    ).toBe(1);
    const missingFiles = parse(uploadCtx.stdout());
    expect(missingFiles.error?.code).toBe("invalid_argument");
  });
});
