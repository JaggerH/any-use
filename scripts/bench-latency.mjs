#!/usr/bin/env node
/**
 * Lightweight latency benchmark for the omni-use fast path.
 *
 *   node scripts/bench-latency.mjs --mock [--iterations 20]
 *   node scripts/bench-latency.mjs --real [--iterations 5]
 *
 * --mock is fully offline: it compares uncached vs cached permission probes,
 * snapshot+act vs act reusing the post-action snapshot, and full-tree vs
 * maxDepth-pruned snapshots, reporting upstream call counts plus p50/p95 ms.
 * --real exercises local drivers (desktop first, browser when reachable).
 * Output is a single JSON document on stdout.
 */
import { performance } from "node:perf_hooks";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const argv = process.argv.slice(2);

function argValue(name, fallback) {
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  return value === undefined ? fallback : value;
}

const realMode = argv.includes("--real");
const mockMode = argv.includes("--mock") || !realMode;
const iterations = Math.max(1, Number.parseInt(argValue("--iterations", mockMode ? "20" : "5"), 10) || (mockMode ? 20 : 5));

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(percentile(sorted, 0.95)),
    meanMs: round(sorted.length === 0 ? 0 : total / sorted.length),
    minMs: round(sorted.length === 0 ? 0 : sorted[0]),
    maxMs: round(sorted.length === 0 ? 0 : sorted[sorted.length - 1])
  };
}

async function timed(fn) {
  const started = performance.now();
  await fn();
  return performance.now() - started;
}

function distPath(relative) {
  const full = join(repoRoot, relative);
  if (!existsSync(full)) {
    throw new Error(`Missing build artifact ${relative}. Run \`pnpm build\` before the benchmark.`);
  }
  return pathToFileURL(full).href;
}

const core = await import(distPath("packages/core/dist/index.js"));
const desktop = await import(distPath("packages/driver-desktop/dist/index.js"));

const DESKTOP_SNAPSHOT_TREE = [
  'Window "Notes"',
  '  button "Save"',
  '  textbox "Body" value="hello"'
].join("\n");

function agentDesktopEnvelope(command, data) {
  return { version: "2.7", ok: true, command, data };
}

async function benchPermissionCache() {
  const makeExec = (counter) => async (command, args) => {
    if (command !== "agent-desktop") return { stdout: "", stderr: "missing", exitCode: 127 };
    counter.calls += 1;
    if (args[0] === "status") counter.status += 1;
    if (args[0] === "snapshot") counter.snapshot += 1;
    // Simulate one spawned upstream process hop per CLI call.
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1));
    if (args[0] === "status") {
      return {
        stdout: JSON.stringify(agentDesktopEnvelope("status", {
          permissions: {
            accessibility: { state: "granted" },
            screen_recording: { state: "granted" }
          }
        })),
        stderr: "",
        exitCode: 0
      };
    }
    if (args[0] === "snapshot") {
      return {
        stdout: JSON.stringify(agentDesktopEnvelope("snapshot", {
          tree: { role: "window", name: "Notes", children: [{ role: "button", name: "Save" }] }
        })),
        stderr: "",
        exitCode: 0
      };
    }
    return { stdout: "", stderr: "unexpected", exitCode: 1 };
  };
  const target = { surface: "desktop", kind: "app", id: "Notes" };
  const run = async (ttlMs) => {
    const counter = { calls: 0, status: 0, snapshot: 0 };
    const backend = new desktop.AgentDesktopCliBackend({
      exec: makeExec(counter),
      platform: "linux",
      permissionCacheTtlMs: ttlMs
    });
    const samples = [];
    for (let i = 0; i < iterations; i += 1) {
      samples.push(await timed(() => backend.snapshot(target)));
    }
    await backend.close?.();
    return {
      iterations,
      permissionCacheTtlMs: ttlMs,
      upstreamCalls: { statusProbes: counter.status, snapshots: counter.snapshot, total: counter.calls },
      latency: summarize(samples)
    };
  };
  return {
    unit: "AgentDesktopCliBackend.snapshot (simulated 1ms CLI hop)",
    uncached: await run(0),
    cached: await run(60_000)
  };
}

async function benchPostSnapshotReuse() {
  const target = { surface: "desktop", kind: "app", id: "Notes" };
  const wrapForCounts = (driver) => {
    const counts = { snapshot: 0, act: 0 };
    const proxy = new Proxy(driver, {
      get(object, property, receiver) {
        if (property === "snapshot") {
          return (...args) => {
            counts.snapshot += 1;
            return object.snapshot(...args);
          };
        }
        if (property === "act") {
          return (...args) => {
            counts.act += 1;
            return object.act(...args);
          };
        }
        const value = Reflect.get(object, property, receiver);
        return typeof value === "function" ? value.bind(object) : value;
      }
    });
    return { proxy, counts };
  };
  const refByName = (refs, name) => {
    for (const [ref, info] of Object.entries(refs ?? {})) {
      if (info?.name === name) return ref;
    }
    return undefined;
  };

  const baseline = wrapForCounts(new core.MockDriver({ surface: "desktop", asyncDelayMs: 0 }));
  const baseSnap = await baseline.proxy.snapshot(target);
  const baseRef = refByName(baseSnap.refs, "Save") ?? "@e1";
  baseline.counts.snapshot = 0;
  baseline.counts.act = 0;
  const baselineSamples = [];
  for (let i = 0; i < iterations; i += 1) {
    baselineSamples.push(await timed(async () => {
      await baseline.proxy.snapshot(target);
      await baseline.proxy.act(target, { kind: "click", ref: baseRef });
    }));
  }

  const optimized = wrapForCounts(new core.MockDriver({ surface: "desktop", asyncDelayMs: 0 }));
  const first = await optimized.proxy.snapshot(target);
  let ref = refByName(first.refs, "Save") ?? "@e1";
  optimized.counts.snapshot = 0;
  optimized.counts.act = 0;
  const optimizedSamples = [];
  let snapshotsReturned = 0;
  for (let i = 0; i < iterations; i += 1) {
    let postSnapshot;
    optimizedSamples.push(await timed(async () => {
      const result = await optimized.proxy.act(target, { kind: "click", ref });
      postSnapshot = result.snapshot;
      if (postSnapshot) snapshotsReturned += 1;
      ref = refByName(postSnapshot?.refs, "Save") ?? ref;
    }));
  }
  return {
    unit: "MockDriver desktop click",
    baselineSnapshotPlusAct: {
      iterations,
      upstreamCalls: { snapshots: baseline.counts.snapshot, acts: baseline.counts.act, total: baseline.counts.snapshot + baseline.counts.act },
      latency: summarize(baselineSamples)
    },
    actReusesPostSnapshot: {
      iterations,
      upstreamCalls: { snapshots: optimized.counts.snapshot, acts: optimized.counts.act, total: optimized.counts.snapshot + optimized.counts.act },
      postSnapshotsReturned: snapshotsReturned,
      latency: summarize(optimizedSamples)
    }
  };
}

function buildDeepTree(depth, branching) {
  if (depth <= 0) {
    return [{ role: "text", name: `leaf-${Math.random().toString(36).slice(2, 8)}` }];
  }
  const children = [];
  for (let i = 0; i < branching; i += 1) {
    const nested = buildDeepTree(depth - 1, branching);
    children.push({
      role: "group",
      name: `group-${depth}-${i}`,
      children: depth === 1 ? [{ role: "button", name: `button-${depth}-${i}` }] : nested
    });
  }
  return [{ role: "window", name: `window-${depth}`, children }];
}

async function benchMaxDepth() {
  const tree = buildDeepTree(8, 3);
  const full = { renderMs: [], nodeCount: 0, hiddenCount: 0, truncated: false };
  for (let i = 0; i < iterations; i += 1) {
    let result;
    full.renderMs.push(await timed(() => {
      result = core.buildSnapshot(tree, {});
    }));
    full.nodeCount = result.nodeCount;
    full.hiddenCount = result.hiddenCount;
    full.truncated = result.truncated;
  }
  const prunedDepth = 4;
  const pruned = { maxDepth: prunedDepth, renderMs: [], nodeCount: 0, hiddenCount: 0, truncated: false };
  for (let i = 0; i < iterations; i += 1) {
    let result;
    pruned.renderMs.push(await timed(() => {
      result = core.buildSnapshot(tree, { maxDepth: prunedDepth });
    }));
    pruned.nodeCount = result.nodeCount;
    pruned.hiddenCount = result.hiddenCount;
    pruned.truncated = result.truncated;
  }
  return {
    unit: "core.buildSnapshot deep synthetic tree (depth 8, branching 3)",
    full: {
      iterations,
      nodeCount: full.nodeCount,
      hiddenCount: full.hiddenCount,
      truncated: full.truncated,
      latency: summarize(full.renderMs)
    },
    pruned: {
      iterations,
      maxDepth: prunedDepth,
      nodeCount: pruned.nodeCount,
      hiddenCount: pruned.hiddenCount,
      truncated: pruned.truncated,
      latency: summarize(pruned.renderMs)
    },
    nodeReductionRatio: full.nodeCount === 0 ? 0 : round(pruned.nodeCount / full.nodeCount, 3)
  };
}

async function benchBatch() {
  const target = "desktop:app/Notes";
  const stepCount = 4;
  const makeSteps = () => [
    { op: "snapshot", request: { fullTree: true } },
    { op: "act", request: { kind: "click", ref: "@e2" } },
    { op: "snapshot", request: { fullTree: true } },
    { op: "act", request: { kind: "click", ref: "@e2" } }
  ];
  const singleSamples = [];
  let singleUpstream = 0;
  for (let i = 0; i < iterations; i += 1) {
    const router = core.createMockRouter({ asyncDelayMs: 1 });
    singleSamples.push(await timed(async () => {
      for (const step of makeSteps()) {
        if (step.op === "snapshot") {
          singleUpstream += 1;
          await router.snapshot(target, step.request);
        } else {
          singleUpstream += 1;
          await router.act(target, step.request);
        }
      }
    }));
    await router.close();
  }
  const batchSamples = [];
  let batchUpstream = 0;
  let stoppedEarly = 0;
  for (let i = 0; i < iterations; i += 1) {
    const router = core.createMockRouter({ asyncDelayMs: 1 });
    batchSamples.push(await timed(async () => {
      const envelope = await router.batch(target, { steps: makeSteps(), stopOnError: true });
      if (envelope.ok && envelope.data) {
        batchUpstream += envelope.data.results.length;
        if (envelope.data.stoppedEarly) stoppedEarly += 1;
      }
    }));
    await router.close();
  }
  return {
    unit: `MockRouter ${stepCount} deterministic steps (snapshot+click) per iteration`,
    singleSteps: {
      iterations,
      roundTrips: iterations * stepCount,
      upstreamCalls: singleUpstream,
      latency: summarize(singleSamples)
    },
    singleBatch: {
      iterations,
      roundTrips: iterations,
      upstreamCalls: batchUpstream,
      stoppedEarly,
      latency: summarize(batchSamples)
    },
    roundTripReductionRatio: round(iterations / (iterations * stepCount), 3)
  };
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

async function benchReal() {
  const phases = {};
  const errors = {};
  const measureAsync = async (name, fn) => {
    const samples = [];
    try {
      for (let i = 0; i < iterations; i += 1) {
        samples.push(await timed(fn));
      }
      phases[name] = { iterations: samples.length, latency: summarize(samples) };
    } catch (error) {
      errors[name] = errorText(error);
    }
  };

  const desktopDriver = new desktop.DesktopA11yDriver({ timeoutMs: 15_000 });
  let desktopTargets = [];
  try {
    desktopTargets = await desktopDriver.targets();
    phases.targets = { iterations: 1, count: desktopTargets.length, latency: summarize([]) };
  } catch (error) {
    errors.targets = errorText(error);
  }
  const desktopTarget = desktopTargets[0]?.target;
  if (desktopTarget) {
    const parsedDesktop = core.parseTarget(desktopTarget);
    await measureAsync("capabilitiesFirst", () => desktopDriver.capabilities());
    await measureAsync("capabilitiesCached", () => desktopDriver.capabilities());
    await measureAsync("snapshotFull", () => desktopDriver.snapshot(parsedDesktop, { fullTree: true }));
    await measureAsync("snapshotMaxDepth4", () => desktopDriver.snapshot(parsedDesktop, { maxDepth: 4, fullTree: true }));
  } else if (!errors.desktopTarget) {
    errors.desktopTarget = "No local desktop target found.";
  }
  try {
    await desktopDriver.close();
  } catch { /* best effort */ }

  try {
    const browser = await import(distPath("packages/driver-browser/dist/index.js"));
    const browserDriver = browser.createBrowserDriver({ timeoutMs: 15_000 });
    let browserTargets = [];
    try {
      browserTargets = await browserDriver.targets();
    } catch (error) {
      errors.browserTargets = errorText(error);
    }
    const browserTarget = browserTargets[0]?.target;
    if (browserTarget) {
      const parsedBrowser = core.parseTarget(browserTarget);
      await measureAsync("browserSnapshot", () => browserDriver.snapshot(parsedBrowser, {}));
    } else if (!errors.browserTargets) {
      errors.browserTargets = "No local browser target found.";
    }
    await browserDriver.close();
  } catch (error) {
    errors.browser = errorText(error);
  }

  return { phases, errors };
}

const output = {
  mode: mockMode && !realMode ? "mock" : "real",
  iterations,
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  generatedAt: new Date().toISOString()
};

if (output.mode === "mock") {
  output.scenarios = {
    permissionCache: await benchPermissionCache(),
    postSnapshotReuse: await benchPostSnapshotReuse(),
    maxDepthPrune: await benchMaxDepth(),
    batchVsSingleSteps: await benchBatch()
  };
} else {
  output.results = await benchReal();
}

process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
