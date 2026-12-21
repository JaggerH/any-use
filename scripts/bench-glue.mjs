#!/usr/bin/env node
// Reproducible glue-layer benchmark. Run `pnpm build` first, then `node scripts/bench-glue.mjs`.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import {
  FileLeaseStore, FileSnapshotCacheStore, OmniRouter, SessionLeaseManager, buildSnapshot, formatTarget, parseTarget
} from "../packages/core/dist/index.js";
import { parseSnapshotText, nodesFromAny, createBrowserDriver } from "../packages/driver-browser/dist/index.js";
import { DesktopA11yDriver, defaultExecCommand } from "../packages/driver-desktop/dist/index.js";
import { createAndroidDriver } from "../packages/driver-android/dist/index.js";
import { parseOrcaTreeText as parseOrca } from "../packages/driver-desktop/dist/index.js";

function bench(name, fn, ms = 120) {
  const warm = performance.now() + 20;
  while (performance.now() < warm) fn();
  const times = [];
  const end = performance.now() + ms;
  while (performance.now() < end || times.length < 2) {
    const start = performance.now();
    fn();
    times.push(performance.now() - start);
    if (times.length > 200) break;
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length / 2)];
  const p99 = times[Math.min(times.length - 1, Math.ceil(times.length * 0.99) - 1)];
  console.log(`${name.padEnd(52)} p50=${p50.toFixed(4)}ms p99=${p99.toFixed(4)}ms ops/s=${(1000 / p50).toFixed(0)}`);
  return { name, p50, p99, opsPerSec: 1000 / p50 };
}
async function benchAsync(name, fn, iterations = 20) {
  await fn();
  const times = [];
  for (let i = 0; i < iterations; i += 1) { const s = performance.now(); await fn(); times.push(performance.now() - s); }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length / 2)];
  console.log(`${name.padEnd(52)} p50=${p50.toFixed(4)}ms ops/s=${(1000 / p50).toFixed(1)}`);
  return { name, p50 };
}

const orcaText = Array.from({ length: 10000 }, (_, i) => `${"  ".repeat(i % 5)}[${i}] button "Submit ${i}"${i % 3 === 0 ? ' value="v"' : ""}${i % 4 === 0 ? " (focused)" : ""}`).join("\n");
const snapText = ["- WebArea \"Shop\"", ...Array.from({ length: 10000 }, (_, i) => `  - button "Action ${i}" [ref=e${i}]`)].join("\n");
const jsonTree = { nodes: Array.from({ length: 5000 }, (_, i) => ({ role: "button", label: `B${i}`, bounds: { x: 0, y: 0, width: 10, height: 10 } })) };
const tree = Array.from({ length: 10000 }, (_, i) => ({ role: i % 5 === 0 ? "group" : "button", name: `N${i}`, key: `k${i}` }));
const dupTree = Array.from({ length: 8000 }, (_, i) => ({ role: "button", name: `D${i}`, key: "dup" }));
const results = [];
results.push(bench("parseOrcaTreeText 10k lines", () => parseOrca(orcaText)));
results.push(bench("parseSnapshotText 10k lines", () => parseSnapshotText(snapText)));
results.push(bench("nodesFromAny JSON 5k nodes", () => nodesFromAny(jsonTree)));
results.push(bench("buildSnapshot full 10k nodes", () => buildSnapshot(tree)));
const first = buildSnapshot(tree);
results.push(bench("buildSnapshot treeDiff unchanged 10k", () => buildSnapshot(tree, { previous: first.state })));
results.push(bench("buildSnapshot duplicate-key 8k", () => buildSnapshot(dupTree)));
results.push(bench("parseTarget+formatTarget roundtrip", () => formatTarget(parseTarget("remote:cortana/browser:chrome:123"))));

const dir = mkdtempSync(join(os.tmpdir(), "omni-bench-"));
try {
  const leasesFile = join(dir, "sessions.json");
  const now = Date.now();
  writeFileSync(leasesFile, JSON.stringify({ version: 1, leases: Array.from({ length: 500 }, (_, i) => ({ sessionId: `s_${i}`, target: `browser:edge:${i}`, acquiredAt: now - 1000, expiresAt: now + 3_600_000, ttlMs: 3_600_000 })) }));
  const leaseManager = new SessionLeaseManager({ store: new FileLeaseStore(leasesFile) });
  results.push(bench("SessionLeaseManager.checkAccess (500 leases)", () => leaseManager.checkAccess("browser:chrome:1")));
  results.push(bench("SessionLeaseManager.status (500 leases)", () => leaseManager.status("browser:chrome:1")));
  results.push(bench("SessionLeaseManager.acquire renew (500 leases)", () => leaseManager.acquire("browser:chrome:renew", { sessionId: "s_renew", ttlMs: 600000 })));

  const cacheFile = join(dir, "snapshot-cache.json");
  const big = buildSnapshot(tree);
  const stub = {
    surface: "browser", name: "stub", capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }), targets: () => [],
    snapshot: async () => big, act: async () => ({ kind: "click", sideEffectDelivered: "yes" }), wait: async () => ({ satisfied: true, elapsedMs: 0, conditions: [] }),
    screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 0, height: 0 })
  };
  const cacheStore = new FileSnapshotCacheStore(cacheFile);
  const router = new OmniRouter({ leaseManager: new SessionLeaseManager({ store: new FileLeaseStore(leasesFile) }), snapshotCacheStore: cacheStore });
  router.registerDriver(stub);
  await router.snapshot("browser:chrome:1");
  results.push(bench("FileSnapshotCacheStore.load hot (10k entries)", () => cacheStore.load()));
  results.push(await benchAsync("router.snapshot (File cache 10k entries + 500 leases)", () => router.snapshot("browser:chrome:1"), 8));
  results.push(await benchAsync("router.act (FileLeaseStore 500 leases)", () => router.act("browser:chrome:1", { kind: "click" }), 20));

  const calls = [];
  const countingExec = async (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (command === "agent-desktop") return { stdout: "", stderr: "not found", exitCode: 127 };
    if (command === "orca" && args[1] === "--help") return { stdout: "Usage", stderr: "", exitCode: 0 };
    if (command === "orca" && args[1] === "capabilities") return { stdout: JSON.stringify({ permissions: { accessibility: true, screenRecording: true } }), stderr: "", exitCode: 0 };
    return { stdout: JSON.stringify({ ok: true, result: { snapshot: { treeText: '[1] button "Save"' } }, sideEffectDelivered: "yes", message: "ok" }), stderr: "", exitCode: 0 };
  };
  const desktopRouter = new OmniRouter();
  desktopRouter.registerDriver(new DesktopA11yDriver({ exec: countingExec }));
  calls.length = 0; await desktopRouter.snapshot("desktop:app/Notes");
  console.log(`Desktop first snapshot exec calls: ${calls.length} (${calls.join(" | ")})`);
  calls.length = 0; await desktopRouter.snapshot("desktop:app/Notes");
  console.log(`Desktop second snapshot exec calls: ${calls.length} (${calls.join(" | ")})`);
  calls.length = 0; await desktopRouter.targets();
  console.log(`Desktop targets exec calls: ${calls.length} (${calls.join(" | ")})`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const probeResults = {};
for (const [name, make] of [
  ["BrowserDriver.capabilities cold", () => createBrowserDriver()],
  ["AndroidDriver.capabilities cold", () => createAndroidDriver()],
  ["DesktopA11yDriver.capabilities cold", () => new DesktopA11yDriver({ env: {} })]
]) {
  const t = performance.now();
  await make().capabilities();
  const elapsed = performance.now() - t;
  console.log(`${name.padEnd(52)} ${elapsed.toFixed(1)}ms`);
  probeResults[name] = elapsed;
}
for (const [name, make] of [
  ["BrowserDriver.capabilities warm fresh instance", () => createBrowserDriver()],
  ["AndroidDriver.capabilities warm fresh instance", () => createAndroidDriver()],
  ["DesktopA11yDriver.capabilities warm fresh instance", () => new DesktopA11yDriver({ env: {} })]
]) {
  const t = performance.now();
  await make().capabilities();
  console.log(`${name.padEnd(52)} ${(performance.now() - t).toFixed(3)}ms`);
}
void defaultExecCommand;
