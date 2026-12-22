#!/usr/bin/env node
/**
 * Cross-platform install + acceptance verification for omni-use.
 *
 * Zero external dependencies. Runs five hard checks and exits non-zero when any
 * hard check fails. Intended to run unchanged on Linux, macOS and Windows:
 *
 *   1. Environment + build artifacts + bundled upstream entrypoints
 *   2. `omni-use doctor --json` (exit 0, pure JSON, allReady, no hang)
 *   3. `omni-use targets --json` (mock + real, no hang, no mobile-mcp stderr)
 *   4. `omni-use mcp` stdio smoke (6 tools, omni_targets, default-safe eval)
 *   5. `omni-use relay serve` local smoke (401 without token, 200 with token)
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const binPath = join(repoRoot, "packages", "cli", "dist", "bin.js");
const isWindows = process.platform === "win32";

const EXPECTED_TOOLS = [
  "omni_targets",
  "omni_snapshot",
  "omni_act",
  "omni_wait",
  "omni_screenshot",
  "omni_session"
];

const UPSTREAMS = [
  { surface: "browser", package: "agent-browser", from: "packages/driver-browser", entry: "bin/agent-browser.js" },
  {
    surface: "browser",
    package: "chrome-devtools-mcp",
    from: "packages/driver-browser",
    entry: "out/Default/gen/src/bin/chrome-devtools-mcp.js"
  },
  { surface: "desktop", package: "agent-desktop", from: "packages/driver-desktop", entry: "bin/agent-desktop" },
  {
    surface: "android",
    package: "@mobilenext/mobile-mcp",
    from: "packages/driver-android",
    entry: "lib/index.js"
  },
  {
    surface: "ios",
    package: "@mobilenext/mobile-mcp",
    from: "packages/driver-ios",
    entry: "lib/index.js"
  }
];

function parseJsonStrict(text) {
  const trimmed = text.trim();
  if (trimmed === "") return { valid: false, error: "empty stdout", value: undefined };
  try {
    return { valid: true, value: JSON.parse(trimmed) };
  } catch (error) {
    return { valid: false, error: error instanceof Error ? error.message : String(error), value: undefined };
  }
}

function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (!isWindows && child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    /* already gone or not a group leader */
  }
  try {
    child.kill("SIGKILL");
  } catch {
    /* already gone */
  }
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolvePromise) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolvePromise({ exited: true, code: child.exitCode, signal: child.signalCode });
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const timer = setTimeout(() => finish({ exited: false, code: null, signal: null }), timeoutMs);
    child.once("exit", (code, signal) => finish({ exited: true, code, signal }));
    child.once("error", () => finish({ exited: true, code: null, signal: null }));
  });
}

/** Run the built CLI with a hard timeout and captured stdout/stderr. */
function runCli(args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [binPath, ...args], {
      cwd: repoRoot,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: !isWindows
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        exitCode,
        signal,
        timedOut,
        durationMs: Date.now() - started,
        stdout,
        stderr
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killChild(child);
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", (error) => {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      finish(null, null);
    });
    child.once("exit", (code, signal) => finish(code, signal));
  });
}

function checkEnvironment() {
  const upstreams = UPSTREAMS.map((upstream) => {
    try {
      const requireFromPackage = createRequire(pathToFileURL(join(repoRoot, upstream.from, "package.json")));
      const manifestPath = requireFromPackage.resolve(`${upstream.package}/package.json`);
      const packageDir = dirname(manifestPath);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      const candidates = [upstream.entry];
      if (typeof manifest.bin === "string") candidates.push(manifest.bin);
      else if (manifest.bin && typeof manifest.bin === "object") candidates.push(...Object.values(manifest.bin));
      if (typeof manifest.main === "string") candidates.push(manifest.main);
      let entryPath = null;
      for (const candidate of candidates) {
        const absolute = resolve(packageDir, candidate);
        if (existsSync(absolute)) {
          entryPath = absolute;
          break;
        }
      }
      return {
        surface: upstream.surface,
        package: upstream.package,
        resolved: entryPath !== null,
        entry: entryPath,
        version: typeof manifest.version === "string" ? manifest.version : undefined
      };
    } catch (error) {
      return {
        surface: upstream.surface,
        package: upstream.package,
        resolved: false,
        entry: null,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });
  const binExists = existsSync(binPath);
  const allUpstreamsResolved = upstreams.every((entry) => entry.resolved);
  const ok = binExists && allUpstreamsResolved;
  return {
    id: "environment",
    name: "Environment, build artifact and bundled upstreams",
    ok,
    hard: true,
    details: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      binPath,
      binExists,
      upstreams
    },
    error: ok
      ? undefined
      : [
          binExists ? null : `missing build artifact ${binPath} (run pnpm build)`,
          allUpstreamsResolved
            ? null
            : `unresolved upstreams: ${upstreams
                .filter((entry) => !entry.resolved)
                .map((entry) => entry.package)
                .join(", ")}`
        ]
          .filter(Boolean)
          .join("; ")
  };
}

async function checkDoctor() {
  const result = await runCli(["doctor", "--json"], { timeoutMs: 15_000 });
  const parsed = parseJsonStrict(result.stdout);
  const envelope = parsed.valid ? parsed.value : undefined;
  const data = envelope && envelope.ok === true ? envelope.data : undefined;
  const allReady = data?.allReady === true;
  const ok =
    !result.timedOut &&
    result.exitCode === 0 &&
    parsed.valid &&
    envelope?.ok === true &&
    allReady;
  const surfaces = {};
  if (data?.surfaces && typeof data.surfaces === "object") {
    for (const [surface, report] of Object.entries(data.surfaces)) {
      surfaces[surface] = {
        status: report?.status,
        ready: report?.ready === true,
        engine: report?.engine
      };
    }
  }
  const reasons = [];
  if (result.timedOut) reasons.push("timed out after 15000ms");
  if (result.exitCode !== 0) reasons.push(`exit code ${result.exitCode}`);
  if (!parsed.valid) reasons.push(`stdout is not pure JSON: ${parsed.error}`);
  else if (envelope?.ok !== true) reasons.push("envelope.ok is not true");
  else if (!allReady) reasons.push("allReady is not true");
  return {
    id: "doctor",
    name: "omni-use doctor --json",
    ok,
    hard: true,
    details: {
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      jsonValid: parsed.valid,
      allReady,
      node: data?.node,
      surfaces,
      relays: data?.relays,
      stderr: result.stderr.trim() || undefined
    },
    error: ok ? undefined : reasons.join("; ")
  };
}

function summarizeTargets(data) {
  const bySurface = {};
  const targets = Array.isArray(data?.targets) ? data.targets : [];
  for (const info of targets) {
    const surface = typeof info?.surface === "string" ? info.surface : "unknown";
    bySurface[surface] = (bySurface[surface] ?? 0) + 1;
  }
  const unavailable = {};
  if (data?.unavailable && typeof data.unavailable === "object") {
    for (const [key, value] of Object.entries(data.unavailable)) {
      unavailable[key] = {
        code: value?.code,
        message: value?.message
      };
    }
  }
  return { total: targets.length, bySurface, unavailable };
}

async function checkTargets() {
  const mock = await runCli(["targets", "--json", "--mock"], { timeoutMs: 15_000 });
  const mockParsed = parseJsonStrict(mock.stdout);
  const mockEnvelope = mockParsed.valid ? mockParsed.value : undefined;
  const mockOk = !mock.timedOut && mock.exitCode === 0 && mockParsed.valid && mockEnvelope?.ok === true;

  const real = await runCli(["targets", "--json"], { timeoutMs: 25_000 });
  const realParsed = parseJsonStrict(real.stdout);
  const realEnvelope = realParsed.valid ? realParsed.value : undefined;
  const mobileNoise = /mobile-mcp|server running on stdio/i.test(real.stderr);
  const realOk =
    !real.timedOut &&
    real.exitCode === 0 &&
    realParsed.valid &&
    realEnvelope?.ok === true &&
    !mobileNoise;

  const reasons = [];
  if (mock.timedOut) reasons.push("mock targets timed out");
  if (mock.exitCode !== 0) reasons.push(`mock targets exit code ${mock.exitCode}`);
  if (!mockParsed.valid) reasons.push(`mock targets stdout is not pure JSON: ${mockParsed.error}`);
  else if (mockEnvelope?.ok !== true) reasons.push("mock targets envelope.ok is not true");
  if (real.timedOut) reasons.push("real targets timed out after 25000ms");
  if (real.exitCode !== 0) reasons.push(`real targets exit code ${real.exitCode}`);
  if (!realParsed.valid) reasons.push(`real targets stdout is not pure JSON: ${realParsed.error}`);
  else if (realEnvelope?.ok !== true) reasons.push("real targets envelope.ok is not true");
  if (mobileNoise) reasons.push("real targets stderr contains mobile-mcp noise");

  return {
    id: "targets",
    name: "omni-use targets --json (mock + real)",
    ok: mockOk && realOk,
    hard: true,
    details: {
      mock: {
        ok: mockOk,
        exitCode: mock.exitCode,
        timedOut: mock.timedOut,
        durationMs: mock.durationMs,
        jsonValid: mockParsed.valid,
        summary: summarizeTargets(mockEnvelope?.data),
        stderr: mock.stderr.trim() || undefined
      },
      real: {
        ok: realOk,
        exitCode: real.exitCode,
        timedOut: real.timedOut,
        durationMs: real.durationMs,
        jsonValid: realParsed.valid,
        mobileMcpStderrNoise: mobileNoise,
        summary: summarizeTargets(realEnvelope?.data),
        stderr: real.stderr.trim() || undefined
      }
    },
    error: reasons.length > 0 ? reasons.join("; ") : undefined
  };
}

function parseToolEnvelope(response) {
  const text = response?.result?.content?.find?.((item) => item?.type === "text")?.text;
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function checkMcpStdio() {
  const started = Date.now();
  const child = spawn(process.execPath, [binPath, "mcp", "--mock"], {
    cwd: repoRoot,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  let stderr = "";
  let stdoutBuffer = "";
  const pending = new Map();
  let nextId = 1;
  let closedEarly = false;
  const reasons = [];

  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += String(chunk);
    let index;
    while ((index = stdoutBuffer.indexOf("\n")) >= 0) {
      const line = stdoutBuffer.slice(0, index).trim();
      stdoutBuffer = stdoutBuffer.slice(index + 1);
      if (line === "") continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message && message.id !== undefined && pending.has(message.id)) {
        const resolvePending = pending.get(message.id);
        pending.delete(message.id);
        resolvePending(message);
      }
    }
  });
  child.once("exit", () => {
    closedEarly = true;
    for (const [, resolvePending] of pending) {
      resolvePending({ error: { code: -32000, message: "server exited" } });
    }
    pending.clear();
  });

  const request = (method, params) => {
    const id = nextId;
    nextId += 1;
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolvePromise({ error: { code: -32001, message: `timeout waiting for ${method}` } });
      }, 10_000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolvePromise(message);
      });
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        resolvePromise({ error: { code: -32002, message: error instanceof Error ? error.message : String(error) } });
      }
    });
  };
  const notify = (method, params) => {
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    } catch {
      /* server closed */
    }
  };

  const details = {
    durationMs: 0,
    tools: [],
    exactlySixTools: false,
    targetsCallOk: false,
    evalDeniedByDefault: false,
    exitCode: null,
    gracefulExit: false,
    stderr: undefined
  };

  try {
    const init = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "verify-platform", version: "1.0.0" }
    });
    if (init?.error) reasons.push(`initialize failed: ${init.error.message ?? "unknown error"}`);
    notify("notifications/initialized", {});

    const listed = await request("tools/list", {});
    const tools = Array.isArray(listed?.result?.tools) ? listed.result.tools : [];
    const names = tools.map((tool) => tool.name);
    details.tools = names;
    details.exactlySixTools =
      names.length === 6 && EXPECTED_TOOLS.every((name) => names.includes(name));
    if (!details.exactlySixTools) reasons.push(`expected exactly 6 omni_* tools, got ${names.join(", ") || "none"}`);

    const targetsResponse = await request("tools/call", { name: "omni_targets", arguments: {} });
    const targetsEnvelope = parseToolEnvelope(targetsResponse);
    details.targetsCallOk = targetsEnvelope?.ok === true;
    if (!details.targetsCallOk) reasons.push("omni_targets tool call did not return ok:true");

    const evalResponse = await request("tools/call", {
      name: "omni_act",
      arguments: { target: "browser:chrome:1", kind: "eval", expression: "1 + 1" }
    });
    const evalEnvelope = parseToolEnvelope(evalResponse);
    details.evalDeniedByDefault =
      evalResponse?.result?.isError === true &&
      evalEnvelope?.ok === false &&
      evalEnvelope?.error?.code === "permission_denied";
    if (!details.evalDeniedByDefault) reasons.push("omni_act eval was not denied with permission_denied by default");

    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    const exited = await waitForExit(child, 5_000);
    details.exitCode = exited.code;
    details.gracefulExit = exited.exited && exited.code === 0;
    if (!details.gracefulExit) {
      reasons.push(`mcp stdio did not exit cleanly (exited=${exited.exited}, code=${exited.code}, signal=${exited.signal})`);
    }
  } catch (error) {
    reasons.push(error instanceof Error ? error.message : String(error));
  } finally {
    if (!closedEarly) killChild(child);
  }
  details.durationMs = Date.now() - started;
  details.stderr = stderr.trim() || undefined;
  return {
    id: "mcp-stdio",
    name: "omni-use mcp stdio 6-tool smoke",
    ok: reasons.length === 0,
    hard: true,
    details,
    error: reasons.length > 0 ? reasons.join("; ") : undefined
  };
}

function findFreePort() {
  return new Promise((resolvePromise, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolvePromise(port));
    });
  });
}

async function checkRelay() {
  const started = Date.now();
  const token = `verify-${randomBytes(12).toString("hex")}`;
  const reasons = [];
  const details = {
    durationMs: 0,
    tokenConfigured: true,
    listeningUrl: null,
    noTokenStatus: null,
    healthWithTokenStatus: null,
    targetsWithTokenStatus: null,
    gracefulExit: false
  };
  let child;
  let stderr = "";
  let stdout = "";
  try {
    const port = await findFreePort();
    child = spawn(
      process.execPath,
      [binPath, "relay", "serve", "--mock", "--host", "127.0.0.1", "--port", String(port), "--token", token],
      {
        cwd: repoRoot,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: !isWindows
      }
    );
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const url = await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error("relay did not start within 10000ms")), 10_000);
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        const match = /listening on (http:\/\/[^\s]+)/.exec(stdout);
        if (match) {
          clearTimeout(timer);
          resolvePromise(match[1]);
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`relay exited early with code ${code}: ${stderr.trim()}`));
      });
    });
    details.listeningUrl = url;

    const noTokenResponse = await fetch(`${url}/v1/targets`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    details.noTokenStatus = noTokenResponse.status;
    if (noTokenResponse.status !== 401) reasons.push(`expected 401 without token, got ${noTokenResponse.status}`);

    const healthResponse = await fetch(`${url}/health`, {
      headers: { authorization: `Bearer ${token}` }
    });
    details.healthWithTokenStatus = healthResponse.status;
    const healthBody = await healthResponse.json().catch(() => undefined);
    if (healthResponse.status !== 200) reasons.push(`expected 200 for /health with token, got ${healthResponse.status}`);
    else if (healthBody?.ok !== true) reasons.push("/health body did not report ok:true");

    const targetsResponse = await fetch(`${url}/v1/targets`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`
      },
      body: "{}"
    });
    details.targetsWithTokenStatus = targetsResponse.status;
    const targetsBody = await targetsResponse.json().catch(() => undefined);
    if (targetsResponse.status !== 200) reasons.push(`expected 200 for /v1/targets with token, got ${targetsResponse.status}`);
    else if (targetsBody?.ok !== true) reasons.push("/v1/targets body did not report ok:true");

    try {
      child.kill("SIGTERM");
    } catch {
      /* already gone */
    }
    const exited = await waitForExit(child, 5_000);
    details.gracefulExit = exited.exited;
    if (!exited.exited) {
      killChild(child);
      reasons.push("relay did not exit after SIGTERM");
    }
  } catch (error) {
    reasons.push(error instanceof Error ? error.message : String(error));
    if (child) killChild(child);
  } finally {
    if (child && child.exitCode === null) killChild(child);
  }
  details.durationMs = Date.now() - started;
  details.stderr = stderr.trim() || undefined;
  return {
    id: "relay-serve",
    name: "omni-use relay serve local smoke",
    ok: reasons.length === 0,
    hard: true,
    details,
    error: reasons.length > 0 ? reasons.join("; ") : undefined
  };
}

function renderTable(result) {
  const rows = result.checks.map((check) => [
    check.id,
    check.ok ? "PASS" : "FAIL",
    check.ok ? "ok" : check.error ?? "failed"
  ]);
  const header = ["CHECK", "STATUS", "DETAIL"];
  const widths = [0, 0, 0];
  for (const row of [header, ...rows]) {
    for (let i = 0; i < row.length; i += 1) {
      widths[i] = Math.max(widths[i], String(row[i] ?? "").length);
    }
  }
  const formatRow = (row) =>
    row.map((cell, index) => (index === row.length - 1 ? String(cell ?? "") : String(cell ?? "").padEnd(widths[index]))).join("  ").trimEnd();
  const lines = [];
  lines.push(`omni-use verify:platform — ${result.ok ? "PASS" : "FAIL"}`);
  lines.push(
    `Platform: ${result.platform.os}/${result.platform.arch} · Node ${result.platform.node} · ${result.summary.passed}/${result.summary.total} checks passed`
  );
  lines.push("");
  lines.push(formatRow(header));
  lines.push(widths.map((width) => "-".repeat(width)).join("  "));
  for (const row of rows) lines.push(formatRow(row));
  return lines.join("\n");
}

async function main() {
  const checks = [];
  checks.push(checkEnvironment());
  checks.push(await checkDoctor());
  checks.push(await checkTargets());
  checks.push(await checkMcpStdio());
  checks.push(await checkRelay());
  const passed = checks.filter((check) => check.ok).length;
  const result = {
    ok: checks.every((check) => !check.hard || check.ok),
    generatedAt: new Date().toISOString(),
    platform: {
      os: process.platform,
      arch: process.arch,
      node: process.version
    },
    summary: {
      total: checks.length,
      passed,
      failed: checks.length - passed
    },
    checks
  };
  console.log(renderTable(result));
  console.log("");
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((error) => {
  console.error(`verify-platform fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exitCode = 1;
});
