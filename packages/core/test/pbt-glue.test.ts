import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  FileLeaseStore,
  MemoryLeaseStore,
  OMNI_ERROR_CODES,
  OmniError,
  OmniRouter,
  SessionLeaseManager,
  buildSnapshot,
  formatTarget,
  parseTarget,
  type A11yNode,
  type SnapshotEntry
} from "@omni-use/core";

class Rng {
  private state: number;
  constructor(seed: number) { this.state = seed >>> 0 || 1; }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) >>> 0;
  }
  int(max: number): number { return this.next() % max; }
  pick<T>(items: readonly T[]): T { return items[this.int(items.length)] as T; }
  bool(p = 0.5): boolean { return this.next() / 0x1_0000_0000 < p; }
}

function makeTree(count: number, rng: Rng, duplicateKeys = false): A11yNode[] {
  const roots: A11yNode[] = [];
  const all: A11yNode[] = [];
  const roles = ["button", "textbox", "heading", "group", "link", "checkbox"];
  for (let i = 0; i < count; i += 1) {
    const node: A11yNode = { role: rng.pick(roles), name: `Node ${i}`, key: duplicateKeys ? "dup" : `k${i}` };
    if (rng.bool(0.2)) node.disabled = true;
    if (rng.bool(0.1)) node.value = `v${i}`;
    all.push(node);
    if (roots.length === 0 || rng.bool(0.25)) roots.push(node);
    else {
      const parent = rng.pick(all);
      (parent.children ??= []).push(node);
    }
  }
  return roots;
}

describe("PBT: targets, snapshots, treeDiff, errors", () => {
  it("roundtrips 500 generated valid targets and rejects malformed/invalid formatted structs", () => {
    const rng = new Rng(42);
    const safe = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-";
    const token = (n: number): string => Array.from({ length: n }, () => safe[rng.int(safe.length)]).join("");
    for (let i = 0; i < 500; i += 1) {
      const inner = rng.pick([
        `browser:${rng.pick(["chrome", "edge"])}${rng.bool() ? `:${token(4)}` : ""}`,
        `desktop:app/App ${i}`,
        `desktop:window/w-${i}`,
        `android:emu-${i}:5555`,
        `ios:${rng.pick(["sim", "device"])}/UDID-${i}`
      ]);
      const raw = rng.bool(0.3) ? `remote:host-${i}/${inner}` : inner;
      const parsed = parseTarget(raw);
      expect(formatTarget(parsed)).toBe(raw);
      expect(parseTarget(formatTarget(parsed))).toEqual(parsed);
    }
    for (const bad of ["", "browser:", "browser:chrome:", "remote:/browser:chrome", "remote:host/", "remote:host/remote:x/browser:chrome", "desktop:app/a/b"]) {
      expect(() => parseTarget(bad)).toThrowError(OmniError);
    }
    expect(() => formatTarget({ surface: "browser", browser: "chrome", tabId: "" })).toThrowError(OmniError);
    expect(() => formatTarget({ surface: "desktop", kind: "app", id: "a/b" })).toThrowError(OmniError);
  });

  it("keeps snapshots bounded, refs unique and treeDiff exact across 200 random trees/mutations", () => {
    const rng = new Rng(7);
    for (let i = 0; i < 200; i += 1) {
      const tree = makeTree(rng.int(30) + 1, rng, rng.bool(0.2));
      const opts = {
        ...(rng.bool() ? { interactive: true } : {}),
        ...(rng.bool() ? { query: rng.pick(["Node", "button", "1"]) } : {}),
        ...(rng.bool() ? { maxNodes: rng.int(20) + 1 } : {}),
        ...(rng.bool() ? { maxDepth: rng.int(3) + 1 } : {})
      };
      const result = buildSnapshot(tree, opts);
      if (opts.maxNodes) expect(result.nodeCount).toBeLessThanOrEqual(opts.maxNodes);
      if (opts.maxDepth) for (const entry of result.state.entries) expect(entry.depth).toBeLessThanOrEqual(opts.maxDepth);
      const refs = result.state.entries.map((e) => e.ref).filter((r): r is string => r !== undefined);
      expect(new Set(refs).size).toBe(refs.length);
      for (const ref of Object.keys(result.refs)) expect(refs).toContain(ref);

      const first = buildSnapshot(tree);
      const next = structuredClone(tree);
      const flat: A11yNode[] = [];
      const walk = (list: A11yNode[]): void => { for (const n of list) { flat.push(n); if (n.children) walk(n.children); } };
      walk(next);
      if (flat.length > 0) {
        const target = rng.pick(flat);
        if (rng.bool()) target.name = `${target.name ?? ""}!`;
        else target.disabled = !target.disabled;
      }
      const second = buildSnapshot(next, { previous: first.state });
      const full = buildSnapshot(next);
      if (!second.treeDiff) expect(second.text).toBe(full.text);
      else {
        const curById = new Map(second.state.entries.map((e) => [e.id, e]));
        const expected: string[] = [];
        for (const prev of first.state.entries) {
          const cur = curById.get(prev.id);
          if (!cur) expected.push(`- ${"  ".repeat(Math.max(0, prev.depth - 1))}${prev.text}`);
          else if (cur.text !== prev.text || cur.depth !== prev.depth) expected.push(`~ ${"  ".repeat(Math.max(0, cur.depth - 1))}${cur.text}`);
        }
        expect(second.text).toBe(expected.length === 0 ? "No change in accessibility tree" : expected.join("\n"));
      }
    }
  });

  it("handles 5000-deep trees iteratively with maxDepth without stack overflow and normalizes metadata", () => {
    let root: A11yNode = { role: "group", name: "root" };
    const head = root;
    for (let i = 1; i < 5000; i += 1) { const child: A11yNode = { role: "group", name: `n${i}` }; root.children = [child]; root = child; }
    const result = buildSnapshot([head], { maxDepth: 5 });
    expect(result.nodeCount).toBe(5);
    expect(result.truncated).toBe(true);
    expect(result.hiddenCount).toBe(4995);
    const a = buildSnapshot([{ role: "button", key: "k", name: "" }]);
    const b = buildSnapshot([{ role: "button", key: "k" }], { previous: a.state });
    expect(b.text).toBe("No change in accessibility tree");
    expect(a.state.entries[0]).toEqual(b.state.entries[0]);
  });

  it("validates OmniError codes/sideEffectDelivered and router read-only sideEffect", async () => {
    const bogus = new OmniError("bogus_code" as never, "x", { sideEffectDelivered: "sometimes" as never });
    expect(bogus.code).toBe("internal_error");
    expect(["no", "maybe", "yes"]).toContain(bogus.sideEffectDelivered);
    for (const code of OMNI_ERROR_CODES) expect(new OmniError(code, "x").code).toBe(code);
    const router = new OmniRouter();
    router.registerDriver({
      surface: "browser", name: "exploder",
      capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
      targets: () => { throw new Error("boom"); },
      snapshot: async () => { throw new Error("boom"); },
      act: async () => ({ kind: "click", sideEffectDelivered: "yes" }),
      wait: async () => { throw new Error("boom"); },
      screenshot: async () => { throw new Error("boom"); }
    });
    for (const env of [
      await router.targets(),
      await router.snapshot("browser:chrome"),
      await router.wait("browser:chrome", { text: "x" }),
      await router.screenshot("browser:chrome")
    ]) {
      expect(env.ok).toBe(false);
      if (!env.ok) {
        expect(env.error.code).toBe("internal_error");
        expect(env.error.sideEffectDelivered).toBe("no");
      }
    }
  });

  it("defends snapshot/act envelopes against challenge markers", async () => {
    const router = new OmniRouter();
    router.registerDriver({
      surface: "browser", name: "fake",
      capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
      targets: () => [],
      snapshot: async () => ({ ...buildSnapshot([{ role: "heading", name: "Turnstile challenge" }]) }),
      act: async () => ({ kind: "click", sideEffectDelivered: "yes", message: "CAPTCHA shown" }),
      wait: async () => ({ satisfied: true, elapsedMs: 0, conditions: [] }),
      screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 0, height: 0 })
    });
    const snap = await router.snapshot("browser:chrome");
    expect(snap.ok).toBe(false);
    if (!snap.ok) expect(snap.error.code).toBe("challenge_detected");
    const act = await router.act("browser:chrome", { kind: "click" });
    expect(act.ok).toBe(false);
    if (!act.ok) expect(act.error.code).toBe("challenge_detected");
  });
});

describe("PBT: SessionLeaseManager invariants and cross-process lock", () => {
  it("preserves mutex/expiry/renewal and requires sessionId or force for release", () => {
    let now = 1000;
    const manager = new SessionLeaseManager({ store: new MemoryLeaseStore(), now: () => now });
    const lease = manager.acquire("browser:chrome:1", { sessionId: "s_a", ttlMs: 500 });
    expect(() => manager.acquire("browser:chrome:1", { sessionId: "s_b" })).toThrowError(OmniError);
    expect(manager.checkAccess("browser:chrome:1", "s_a")).toEqual(lease);
    expect(() => manager.checkAccess("browser:chrome:1", "s_b")).toThrowError(OmniError);
    now = 1200;
    const renewed = manager.acquire("browser:chrome:1", { sessionId: "s_a", ttlMs: 500 });
    expect(renewed.expiresAt).toBe(1700);
    expect(renewed.acquiredAt).toBe(lease.acquiredAt);
    expect(() => manager.release({ target: "browser:chrome:1" })).toThrowError(OmniError);
    expect(manager.release({ target: "browser:chrome:1", sessionId: "s_a" }).sessionId).toBe("s_a");
    manager.acquire("browser:chrome:1", { sessionId: "s_a", ttlMs: 500 });
    expect(manager.release({ target: "browser:chrome:1", force: true }).sessionId).toBe("s_a");
    now = 2000;
    manager.acquire("browser:chrome:1", { sessionId: "s_a", ttlMs: 500 });
    now = 2500;
    expect(manager.list()).toEqual([]);
    expect(manager.acquire("browser:chrome:1", { sessionId: "s_b" }).sessionId).toBe("s_b");
  });

  it("fails closed on corrupt lease files", () => {
    const dir = mkdtempSync(join(os.tmpdir(), "omni-corrupt-"));
    try {
      const file = join(dir, "sessions.json");
      writeFileSync(file, "{broken", "utf8");
      expect(() => new FileLeaseStore(file).load()).toThrowError(OmniError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows exactly one winner across 8 concurrent processes acquiring the same target", async () => {
    const dir = mkdtempSync(join(os.tmpdir(), "omni-lock-"));
    try {
      const srcDir = join(process.cwd(), "packages/core/src");
      for (const name of ["errors", "target", "session"]) {
        const source = readFileSync(join(srcDir, `${name}.ts`), "utf8");
        const out = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
        writeFileSync(join(dir, `${name}.js`), out.outputText, "utf8");
      }
      const file = join(dir, "sessions.json");
      const now = Date.now();
      writeFileSync(file, JSON.stringify({ version: 1, leases: Array.from({ length: 300 }, (_, i) => ({
        sessionId: `seed_${i}`, target: `browser:edge:${i}`, acquiredAt: now - 1000, expiresAt: now + 3_600_000, ttlMs: 3_600_000
      })) }), "utf8");
      const sessionUrl = pathToFileURL(join(dir, "session.js")).href;
      const childCode = `
        const { SessionLeaseManager, FileLeaseStore } = await import(process.argv[1]);
        const start = Number(process.argv[4]);
        while (Date.now() < start) {}
        try {
          new SessionLeaseManager({ store: new FileLeaseStore(process.argv[2]) }).acquire(process.argv[5], { sessionId: process.argv[3], ttlMs: 60000 });
          console.log("ok");
        } catch (e) { console.log(e.code ?? "error"); }
      `;
      const startAt = Date.now() + 500;
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise<string>((resolve) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", childCode, sessionUrl, file, `racer_${i}`, String(startAt), "browser:chrome:race"], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        child.stdout.on("data", (chunk) => { out += String(chunk); }); child.stderr.on("data", (chunk) => { out += String(chunk); });
        child.on("close", () => resolve(out.trim()));
      })));
      expect(results.filter((r) => r === "ok")).toHaveLength(1);
      expect(results.filter((r) => r === "session_conflict")).toHaveLength(7);
      const stored = JSON.parse(readFileSync(file, "utf8")) as { leases: Array<{ target: string }> };
      expect(stored.leases.filter((lease) => lease.target === "browser:chrome:race")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
