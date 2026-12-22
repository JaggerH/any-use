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
import http from "node:http";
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
const browser = await import(distPath("packages/driver-browser/dist/index.js"));
const relay = await import(distPath("packages/relay/dist/index.js"));

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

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

async function benchSnapshotCache() {
  const target = "desktop:app/Notes";
  const inner = new core.MockDriver({ surface: "desktop", asyncDelayMs: 0 });
  const counts = { snapshot: 0 };
  const proxy = new Proxy(inner, {
    get(object, property, receiver) {
      if (property === "snapshot") {
        return async (...args) => {
          counts.snapshot += 1;
          await sleep(1);
          return object.snapshot(...args);
        };
      }
      const value = Reflect.get(object, property, receiver);
      return typeof value === "function" ? value.bind(object) : value;
    }
  });
  const router = new core.OmniRouter({ snapshotCacheTtlMs: 60_000 });
  router.registerDriver(proxy);

  const coldSamples = [];
  for (let i = 0; i < iterations; i += 1) {
    coldSamples.push(
      await timed(async () => {
        const envelope = await router.snapshot(target, { noCache: true });
        if (!envelope.ok) throw new Error("cold snapshot failed");
      })
    );
  }
  const coldUpstreamCalls = counts.snapshot;

  counts.snapshot = 0;
  const warm = await router.snapshot(target, {});
  if (!warm.ok) throw new Error("warm snapshot failed");
  const warmUpstreamCalls = counts.snapshot;
  const cachedSamples = [];
  let cacheHits = 0;
  for (let i = 0; i < iterations; i += 1) {
    cachedSamples.push(
      await timed(async () => {
        const envelope = await router.snapshot(target, {});
        if (!envelope.ok) throw new Error("cached snapshot failed");
        if (envelope.data?.meta?.cacheHit === true) cacheHits += 1;
      })
    );
  }
  const cachedUpstreamCalls = counts.snapshot - warmUpstreamCalls;
  await router.close();
  const coldP50 = summarize(coldSamples).p50Ms;
  const cachedP50 = summarize(cachedSamples).p50Ms;
  return {
    unit: "OmniRouter.snapshot on unchanged MockDriver desktop target (simulated 1ms upstream hop)",
    coldScan: {
      iterations,
      upstreamCalls: coldUpstreamCalls,
      latency: summarize(coldSamples)
    },
    cachedHit: {
      iterations,
      upstreamCalls: cachedUpstreamCalls,
      cacheHits,
      cacheHitRate: round(iterations === 0 ? 0 : cacheHits / iterations, 3),
      latency: summarize(cachedSamples)
    },
    p50SpeedupFactor: cachedP50 === 0 ? null : round(coldP50 / cachedP50, 2)
  };
}

async function benchSelectPageReuse() {
  const operations = 10;
  const PAGES = [
    { id: 1, title: "Home", url: "https://example.com", selected: true },
    { id: 2, title: "Docs", url: "https://example.com/docs", selected: false }
  ];
  const makeCaller = (counter) => async (name, args = {}) => {
    counter.calls += 1;
    counter.byName[name] = (counter.byName[name] ?? 0) + 1;
    await sleep(1);
    if (name === "list_pages") {
      return {
        content: [{ type: "text", text: "1: Home (https://example.com) [selected]" }],
        structuredContent: { pages: PAGES }
      };
    }
    if (name === "select_page") return { content: [{ type: "text", text: "{}" }] };
    if (name === "take_snapshot") {
      return {
        content: [{ type: "text", text: 'uid=1_0 RootWebArea "Shop"\n  uid=1_1 button "Go"' }]
      };
    }
    if (name === "click") {
      void args;
      return { content: [{ type: "text", text: "Clicked" }] };
    }
    return { content: [{ type: "text", text: "{}" }] };
  };

  // Baseline: explicitly re-select the page before every click.
  const baseCounter = { calls: 0, byName: {} };
  const baseCaller = makeCaller(baseCounter);
  await baseCaller("list_pages", {});
  const baselineSamples = [];
  for (let i = 0; i < operations; i += 1) {
    baselineSamples.push(
      await timed(async () => {
        await baseCaller("select_page", { pageId: 1 });
        await baseCaller("click", { pageId: 1, uid: "1_1", includeSnapshot: true });
      })
    );
  }

  // Optimized: snapshot establishes page 1 + refs, all consecutive acts skip select_page.
  const optCounter = { calls: 0, byName: {} };
  const driver = new browser.BrowserDriver({
    browser: "chrome",
    mcpToolCaller: makeCaller(optCounter)
  });
  const target = core.parseTarget("browser:chrome:1");
  await driver.snapshot(target, {});
  const selectAfterSnapshot = optCounter.byName.select_page ?? 0;
  const optimizedSamples = [];
  for (let i = 0; i < operations; i += 1) {
    optimizedSamples.push(
      await timed(async () => {
        const result = await driver.act(target, { kind: "click", ref: "@e1" });
        if (result.sideEffectDelivered !== "yes") throw new Error("click failed");
      })
    );
  }
  const totalSelectCalls = optCounter.byName.select_page ?? 0;
  await driver.close();
  return {
    unit: "chrome-devtools-mcp same-tab consecutive acts (simulated 1ms MCP hop per tool call)",
    operations,
    baselineSelectEveryAct: {
      selectPageCalls: baseCounter.byName.select_page ?? 0,
      clickCalls: baseCounter.byName.click ?? 0,
      latency: summarize(baselineSamples)
    },
    optimizedHandlePinning: {
      selectPageCalls: totalSelectCalls,
      selectPageCallsDuringSnapshot: selectAfterSnapshot,
      selectPageCallsForActs: totalSelectCalls - selectAfterSnapshot,
      clicks: optCounter.byName.click ?? 0,
      redundantSelectPageSkipped: operations - (totalSelectCalls - selectAfterSnapshot),
      latency: summarize(optimizedSamples)
    }
  };
}

function rawHealthOnce(url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: "GET", agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
    req.on("error", reject);
    req.end();
  });
}

async function benchRelayKeepAlive() {
  const token = "bench-relay-token";
  const router = core.createMockRouter({ asyncDelayMs: 0 });
  const running = await relay.startRelayServer(router, {
    token,
    host: "127.0.0.1",
    port: 0,
    env: { OMNI_USE_RELAY_TOKEN: "" }
  });
  const burst = Math.max(20, iterations);
  let keepAliveConnections = 0;
  let baselineConnections = 0;
  try {
    let connectionMode = "keep";
    running.server.on("connection", () => {
      if (connectionMode === "keep") keepAliveConnections += 1;
      else baselineConnections += 1;
    });
    const client = new relay.RemoteRelayClient({ baseUrl: running.url, token });
    const rssBefore = process.memoryUsage();
    const keepAliveSamples = [];
    for (let i = 0; i < burst; i += 1) {
      keepAliveSamples.push(await timed(() => client.health("local")));
    }
    const rssAfter = process.memoryUsage();
    const freeSockets = client.poolStats().freeSockets;
    client.close();
    const rssAfterClose = process.memoryUsage();
    const keepAliveRequests = burst;

    // Baseline: a fresh TCP connection per request (agent: false).
    connectionMode = "baseline";
    const baselineSamples = [];
    for (let i = 0; i < burst; i += 1) {
      baselineSamples.push(await timed(() => rawHealthOnce(`${running.url}/health`)));
    }

    return {
      unit: `RemoteRelayClient.health x${burst} sequential requests to local relay (127.0.0.1)`,
      requests: keepAliveRequests,
      baselineNewConnectionPerRequest: {
        connections: baselineConnections,
        latency: summarize(baselineSamples)
      },
      keepAlivePooled: {
        connections: keepAliveConnections,
        freeSocketsAfterBurst: freeSockets,
        latency: summarize(keepAliveSamples),
        socketReuseFactor: round(baselineSamples.length / Math.max(1, keepAliveConnections), 2)
      },
      memory: {
        rssBeforeMB: round(rssBefore.rss / 1024 / 1024, 2),
        rssAfterBurstMB: round(rssAfter.rss / 1024 / 1024, 2),
        rssAfterCloseMB: round(rssAfterClose.rss / 1024 / 1024, 2),
        rssDeltaBurstMB: round((rssAfter.rss - rssBefore.rss) / 1024 / 1024, 2),
        heapUsedDeltaBurstMB: round((rssAfter.heapUsed - rssBefore.heapUsed) / 1024 / 1024, 2)
      }
    };
  } finally {
    await running.close();
    await router.close();
  }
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
    snapshotCache: await benchSnapshotCache(),
    selectPageReuse: await benchSelectPageReuse(),
    maxDepthPrune: await benchMaxDepth(),
    batchVsSingleSteps: await benchBatch(),
    relayKeepAlive: await benchRelayKeepAlive()
  };
} else {
  output.results = await benchReal();
}

process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
