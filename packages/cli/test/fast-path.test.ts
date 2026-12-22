import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OmniEnvelope, SnapshotView } from "@omni-use/core";
import { runCli, type CliIO } from "../src/index.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) cleanup();
  }
});

function createContext(): {
  run: (argv: string[]) => Promise<number>;
  stdout: () => string;
  stderr: () => string;
} {
  const dir = mkdtempSync(join(os.tmpdir(), "omni-cli-fast-"));
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = {
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
    cwd: dir,
    env: {
      ...process.env,
      OMNI_USE_SESSIONS_FILE: join(dir, "sessions.json"),
      OMNI_USE_MOCK_STATE_FILE: join(dir, "mock-state.json"),
      OMNI_USE_SNAPSHOT_CACHE_FILE: join(dir, "snapshot-cache.json")
    },
    homeDir: dir
  };
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return {
    stdout: () => out.join(""),
    stderr: () => err.join(""),
    run: (argv) => {
      out.length = 0;
      err.length = 0;
      return runCli(argv, io);
    }
  };
}

function parseJson<T = Record<string, unknown>>(text: string): OmniEnvelope<T> {
  return JSON.parse(text) as OmniEnvelope<T>;
}

function refFor(snapshot: SnapshotView | undefined, name: string): string {
  if (!snapshot) throw new Error("missing snapshot");
  for (const [ref, info] of Object.entries(snapshot.refs)) {
    if (info.name === name) return ref;
  }
  throw new Error(`no ref for ${name}`);
}

describe("CLI fast path flags and rendering", () => {
  it("supports --max-depth and validates it", async () => {
    const ctx = createContext();
    // --help returns 0 and documents the new flag
    expect(await ctx.run(["--help"])).toBe(0);
    expect(ctx.stdout()).toContain("--max-depth");

    expect(await ctx.run(["snapshot", "browser:chrome:1", "--mock", "--max-depth", "1", "--json"])).toBe(0);
    const pruned = parseJson<{ truncated: boolean; }>(ctx.stdout());
    expect(pruned.ok).toBe(true);
    if (pruned.ok) {
      expect(pruned.data?.truncated).toBe(true);
      expect(pruned.snapshot?.truncated).toBe(true);
      expect(pruned.snapshot?.text).toContain("more not shown");
    }

    expect(await ctx.run(["snapshot", "browser:chrome:1", "--mock", "--max-depth", "abc", "--json"])).toBe(1);
    const bad = parseJson(ctx.stdout());
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe("invalid_argument");

    expect(await ctx.run(["snapshot", "browser:chrome:1", "--mock", "--max-depth", "0", "--json"])).toBe(1);
  });

  it("passes act snapshot/timings through --json and hints refs updated in human output", async () => {
    const jsonCtx = createContext();
    expect(await jsonCtx.run(["snapshot", "desktop:app/Notes", "--mock", "--json"])).toBe(0);
    const initial = parseJson(jsonCtx.stdout());
    if (!initial.ok) throw new Error("expected snapshot");
    const saveRef = refFor(initial.snapshot, "Save");
    expect(await jsonCtx.run(["act", "desktop:app/Notes", "click", "--ref", saveRef, "--mock", "--json"])).toBe(0);
    const acted = parseJson<{
      kind: string;
      snapshot?: SnapshotView;
      timingsMs?: { total: number; upstream?: number };
    }>(jsonCtx.stdout());
    expect(acted.ok).toBe(true);
    if (acted.ok) {
      expect(acted.data?.snapshot?.text).toContain('button "Save"');
      expect(acted.data?.snapshot?.refs["@e1"]).toBeDefined();
      expect(typeof acted.data?.timingsMs?.total).toBe("number");
    }

    const human = createContext();
    await human.run(["snapshot", "desktop:app/Notes", "--mock", "--json"]);
    const snap = parseJson(human.stdout());
    if (!snap.ok) throw new Error("expected snapshot");
    const ref = refFor(snap.snapshot, "Save");
    expect(await human.run(["act", "desktop:app/Notes", "click", "--ref", ref, "--mock"])).toBe(0);
    expect(human.stdout()).toContain("refs updated");
  });
});
