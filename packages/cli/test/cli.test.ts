import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnyRouter,
  type DriverCapabilities,
  type AnyDriver,
  type AnyEnvelope,
  type Surface,
  type SnapshotView
} from "@any-use/core";
import type { RunningRelayServer } from "@any-use/relay";
import {
  buildDoctorReport,
  createDefaultDrivers,
  formatDoctorReport,
  registerDefaultDrivers,
  resolveBrowserDriverOptions,
  resolveRelayConfig,
  runCli,
  type CliIO,
  type DoctorReportData
} from "../src/index.js";

interface TestContext {
  io: CliIO;
  dir: string;
  stdout: () => string;
  stderr: () => string;
  cleanup: () => void;
  run: (argv: string[]) => Promise<number>;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) cleanup();
  }
});

function createContext(): TestContext {
  const dir = mkdtempSync(join(os.tmpdir(), "omni-cli-test-"));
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
  const cleanup = () => {
    rmSync(dir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);
  return {
    io,
    dir,
    stdout: () => out.join(""),
    stderr: () => err.join(""),
    cleanup,
    run: (argv: string[]) => {
      out.length = 0;
      err.length = 0;
      return runCli(argv, io);
    }
  };
}

function parseJson<T = Record<string, unknown>>(text: string): AnyEnvelope<T> {
  return JSON.parse(text) as AnyEnvelope<T>;
}

function refFor(snapshot: SnapshotView | undefined, name: string): string {
  if (!snapshot) throw new Error("missing snapshot");
  for (const [ref, info] of Object.entries(snapshot.refs)) {
    if (info.name === name) return ref;
  }
  throw new Error(`no ref for ${name}`);
}

describe("any-use CLI", () => {
  it("prints help and version, and rejects unknown commands", async () => {
    const ctx = createContext();
    expect(await ctx.run(["--help"])).toBe(0);
    expect(ctx.stdout()).toContain("Usage: any-use <command>");
    expect(ctx.stdout()).toContain("any-use mcp");
    expect(ctx.stdout()).toContain("--mock");

    const noArgs = createContext();
    expect(await noArgs.run([])).toBe(0);
    expect(noArgs.stdout()).toContain("Core loop: targets -> snapshot -> act -> wait");

    const version = createContext();
    expect(await version.run(["--version"])).toBe(0);
    expect(version.stdout().trim()).toBe("0.1.0");

    const unknown = createContext();
    expect(await unknown.run(["bogus"])).toBe(1);
    expect(unknown.stderr()).toContain('Unknown command "bogus"');

    const badOption = createContext();
    expect(await badOption.run(["targets", "--mock", "--bogus", "--json"])).toBe(1);
    const envelope = parseJson(badOption.stdout());
    expect(envelope.ok).toBe(false);
    if (!envelope.ok) expect(envelope.error.code).toBe("invalid_argument");
  });

  it("lists targets with --mock, capabilities and surface filtering", async () => {
    const ctx = createContext();
    expect(await ctx.run(["targets", "--mock", "--json"])).toBe(0);
    const envelope = parseJson<{ targets: Array<{ target: string }> }>(ctx.stdout());
    expect(envelope.ok).toBe(true);
    if (envelope.ok) {
      expect(envelope.data?.targets.map((t) => t.target)).toContain("browser:chrome:1");
      expect(envelope.data?.targets.map((t) => t.target)).toContain("desktop:window/101");
    }

    const capsCtx = createContext();
    expect(await capsCtx.run(["targets", "--mock", "--capabilities", "--json"])).toBe(0);
    const caps = parseJson<{ targets: unknown[]; capabilities: { browser: { snapshot: boolean } } }>(capsCtx.stdout());
    expect(caps.ok).toBe(true);
    if (caps.ok) expect(caps.data?.capabilities.browser.snapshot).toBe(true);

    const human = createContext();
    expect(await human.run(["targets", "--mock", "--capabilities"])).toBe(0);
    expect(human.stdout()).toContain("browser:chrome:1");
    expect(human.stdout()).toContain("desktop:app/Notes");
    expect(human.stdout()).toContain("capabilities:");

    const android = createContext();
    expect(await android.run(["targets", "--surface", "android", "--mock", "--json"])).toBe(1);
    const androidEnv = parseJson(android.stdout());
    expect(androidEnv.ok).toBe(false);
    if (!androidEnv.ok) expect(androidEnv.error.code).toBe("unsupported_capability");

  });

  it("runs the full mock loop: snapshot -> covered act -> dismiss -> submit -> wait", async () => {
    const ctx = createContext();
    expect(await ctx.run(["snapshot", "browser:chrome:1", "--mock", "--json"])).toBe(0);
    const first = parseJson<{ treeDiff: boolean; nodeCount: number }>(ctx.stdout());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.target).toBe("browser:chrome:1");
    expect(first.snapshot?.text).toContain('dialog "Cookie banner"');
    expect(first.snapshot?.treeDiff).toBe(false);
    expect(first.data?.treeDiff).toBe(false);
    const acceptRef = refFor(first.snapshot, "Accept cookies");
    const submitRef = refFor(first.snapshot, "Submit order");

    const repeat = createContext();
    await repeat.run(["snapshot", "browser:chrome:1", "--mock", "--json"]);
    await repeat.run(["snapshot", "browser:chrome:1", "--mock", "--json"]);
    const delta = parseJson(repeat.stdout());
    expect(delta.ok).toBe(true);
    if (delta.ok) {
      expect(delta.snapshot?.treeDiff).toBe(true);
      expect(delta.snapshot?.text).toBe("No change in accessibility tree");
    }

    expect(await ctx.run(["act", "browser:chrome:1", "click", "--ref", submitRef, "--mock", "--json"])).toBe(1);
    const coveredEnv = parseJson(ctx.stdout());
    expect(coveredEnv.ok).toBe(false);
    if (!coveredEnv.ok) {
      expect(coveredEnv.error.code).toBe("covered");
      expect(coveredEnv.error.retryable).toBe(false);
      expect(coveredEnv.error.sideEffectDelivered).toBe("no");
      expect(coveredEnv.error.hint).toContain("cookie");
      expect(coveredEnv.target).toBe("browser:chrome:1");
    }

    expect(await ctx.run(["act", "browser:chrome:1", "click", "--ref", submitRef, "--mock"])).toBe(1);
    expect(ctx.stdout()).toBe("");
    expect(ctx.stderr()).toContain("error [browser:chrome:1] [covered]");
    expect(ctx.stderr()).toContain("sideEffectDelivered=no");

    expect(await ctx.run(["act", "browser:chrome:1", "click", "--ref", acceptRef, "--mock", "--json"])).toBe(0);
    const accepted = parseJson<{ sideEffectDelivered: string }>(ctx.stdout());
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.data?.sideEffectDelivered).toBe("yes");

    expect(await ctx.run(["snapshot", "browser:chrome:1", "--mock", "--json"])).toBe(0);
    const afterAccept = parseJson(ctx.stdout());
    expect(afterAccept.ok).toBe(true);
    if (!afterAccept.ok) return;
    expect(afterAccept.snapshot?.treeDiff).toBe(true);
    expect(afterAccept.snapshot?.text).toMatch(/^- .*dialog "Cookie banner"/m);
    const submitRef2 = refFor(afterAccept.snapshot, "Submit order");

    expect(await ctx.run(["act", "browser:chrome:1", "click", "--ref", submitRef2, "--mock", "--json"])).toBe(0);
    const submitted = parseJson<{ sideEffectDelivered: string }>(ctx.stdout());
    expect(submitted.ok).toBe(true);
    if (submitted.ok) expect(submitted.data?.sideEffectDelivered).toBe("yes");

    expect(await ctx.run(["wait", "browser:chrome:1", "--text", "Order placed", "--timeout", "500", "--mock", "--json"])).toBe(0);
    const waited = parseJson<{ satisfied: boolean; conditions: string[] }>(ctx.stdout());
    expect(waited.ok).toBe(true);
    if (waited.ok) {
      expect(waited.data?.satisfied).toBe(true);
      expect(waited.data?.conditions).toEqual(['text="Order placed"']);
    }

    expect(await ctx.run(["snapshot", "browser:chrome:1", "--mock", "--json"])).toBe(0);
    const afterSubmit = parseJson(ctx.stdout());
    expect(afterSubmit.ok).toBe(true);
    if (afterSubmit.ok) {
      expect(afterSubmit.snapshot?.text).toContain('status "Order placed"');
      expect(afterSubmit.snapshot?.treeDiff).toBe(false);
    }
  });

  it("supports snapshot filters, query, max-nodes, full-tree and human output", async () => {
    const ctx = createContext();
    expect(await ctx.run(["snapshot", "browser:chrome:1", "--mock", "-i", "--json"])).toBe(0);
    const interactive = parseJson(ctx.stdout());
    expect(interactive.ok).toBe(true);
    if (interactive.ok) {
      expect(interactive.snapshot?.text).not.toContain('heading "Mock Shop');
      expect(interactive.snapshot?.text).toContain('button "Accept cookies"');
    }

    const queryCtx = createContext();
    expect(await queryCtx.run(["snapshot", "browser:chrome:1", "--mock", "--query", "EMAIL", "--json"])).toBe(0);
    const query = parseJson(queryCtx.stdout());
    expect(query.ok).toBe(true);
    if (query.ok) {
      expect(query.snapshot?.text).toContain('textbox "Email"');
      expect(query.snapshot?.text).not.toContain("Submit order");
    }

    const limitCtx = createContext();
    expect(await limitCtx.run(["snapshot", "browser:chrome:1", "--mock", "--max-nodes", "2", "--json"])).toBe(0);
    const limited = parseJson<{ truncated: boolean }>(limitCtx.stdout());
    expect(limited.ok).toBe(true);
    if (limited.ok) {
      expect(limited.data?.truncated).toBe(true);
      expect(limited.snapshot?.text).toContain("more not shown (snapshot limit)");
    }

    const badLimit = createContext();
    expect(await badLimit.run(["snapshot", "browser:chrome:1", "--mock", "--max-nodes", "abc", "--json"])).toBe(1);
    const badLimitEnv = parseJson(badLimit.stdout());
    expect(badLimitEnv.ok).toBe(false);
    if (!badLimitEnv.ok) expect(badLimitEnv.error.code).toBe("invalid_argument");

    const fullCtx = createContext();
    await fullCtx.run(["snapshot", "browser:chrome:1", "--mock", "--json"]);
    await fullCtx.run(["snapshot", "browser:chrome:1", "--mock", "--json"]);
    expect(await fullCtx.run(["snapshot", "browser:chrome:1", "--mock", "--full-tree", "--json"])).toBe(0);
    const full = parseJson(fullCtx.stdout());
    // stdout contains three envelopes concatenated; parse the last one
    const envelopes = fullCtx.stdout().trim().split(/\n(?=\{)/).map((chunk) => JSON.parse(chunk) as AnyEnvelope);
    const lastFull = envelopes[envelopes.length - 1] as AnyEnvelope;
    expect(lastFull.ok).toBe(true);
    if (lastFull.ok) {
      expect(lastFull.snapshot?.treeDiff).toBe(false);
      expect(lastFull.snapshot?.text).toContain('- WebArea "Mock Shop — Checkout"');
    }
    expect(full.ok).toBeDefined();

    const human = createContext();
    expect(await human.run(["snapshot", "browser:chrome:1", "--mock"])).toBe(0);
    expect(human.stdout()).toContain('- WebArea "Mock Shop — Checkout"');
    expect(human.stdout()).toContain("[ref=@e1]");
    expect(() => JSON.parse(human.stdout())).toThrow();

    const missingTarget = createContext();
    expect(await missingTarget.run(["snapshot", "--mock", "--json"])).toBe(1);
    const missingEnv = parseJson(missingTarget.stdout());
    expect(missingEnv.ok).toBe(false);
    if (!missingEnv.ok) expect(missingEnv.error.code).toBe("invalid_argument");

    const invalidTarget = createContext();
    expect(await invalidTarget.run(["snapshot", "browser:firefox", "--mock", "--json"])).toBe(1);
    const invalidEnv = parseJson(invalidTarget.stdout());
    expect(invalidEnv.ok).toBe(false);
    if (!invalidEnv.ok) expect(invalidEnv.error.code).toBe("invalid_argument");
  });

  it("supports type/fill with write-back, wait --enabled, wait timeouts and remote targets", async () => {
    const ctx = createContext();
    expect(await ctx.run(["snapshot", "browser:chrome:2", "--mock", "--json"])).toBe(0);
    const initial = parseJson(ctx.stdout());
    if (!initial.ok) throw new Error("expected ok");
    const acceptRef = refFor(initial.snapshot, "Accept cookies");
    await ctx.run(["act", "browser:chrome:2", "click", "--ref", acceptRef, "--mock", "--json"]);

    await ctx.run(["snapshot", "browser:chrome:2", "--mock", "--full-tree", "--json"]);
    const fresh = parseJson(ctx.stdout());
    if (!fresh.ok) throw new Error("expected ok");
    const emailRef = refFor(fresh.snapshot, "Email");
    const continueRef = refFor(fresh.snapshot, "Continue");

    const disabled = await ctx.run(["act", "browser:chrome:2", "click", "--ref", continueRef, "--mock", "--json"]);
    expect(disabled).toBe(1);
    const disabledEnv = parseJson(ctx.stdout());
    expect(disabledEnv.ok).toBe(false);
    if (!disabledEnv.ok) expect(disabledEnv.error.code).toBe("disabled");

    expect(await ctx.run(["act", "browser:chrome:2", "type", "--ref", emailRef, "--text", "cli@example.com", "--mock", "--json"])).toBe(0);
    const typed = parseJson(ctx.stdout());
    expect(typed.ok).toBe(true);
    if (typed.ok) expect((typed.data as { sideEffectDelivered: string }).sideEffectDelivered).toBe("yes");

    expect(await ctx.run(["wait", "browser:chrome:2", "--enabled", continueRef, "--timeout", "500", "--mock", "--json"])).toBe(0);
    const enabled = parseJson(ctx.stdout());
    expect(enabled.ok).toBe(true);

    await ctx.run(["snapshot", "browser:chrome:2", "--mock", "--json"]);
    const afterType = parseJson(ctx.stdout());
    if (!afterType.ok) throw new Error("expected ok");
    expect(afterType.snapshot?.text).toContain('value="cli@example.com"');

    expect(await ctx.run(["act", "browser:chrome:2", "fill", "--ref", emailRef, "--text", "", "--mock", "--json"])).toBe(0);
    expect(await ctx.run(["wait", "browser:chrome:2", "--text", "Never appears", "--timeout", "50", "--mock", "--json"])).toBe(1);
    const timeout = parseJson(ctx.stdout());
    expect(timeout.ok).toBe(false);
    if (!timeout.ok) expect(timeout.error.code).toBe("wait_timeout");

    const noCondition = createContext();
    expect(await noCondition.run(["wait", "browser:chrome:1", "--mock", "--json"])).toBe(1);
    const noConditionEnv = parseJson(noCondition.stdout());
    expect(noConditionEnv.ok).toBe(false);
    if (!noConditionEnv.ok) expect(noConditionEnv.error.code).toBe("invalid_argument");

    const humanWait = createContext();
    await humanWait.run(["act", "browser:chrome:1", "press", "--key", "Escape", "--mock", "--json"]);
    expect(await humanWait.run(["wait", "browser:chrome:1", "--gone", "Cookie banner", "--timeout", "500", "--mock"])).toBe(0);
    expect(humanWait.stdout()).toContain("wait satisfied in");

    const remote = createContext();
    expect(await remote.run(["snapshot", "remote:cortana/browser:chrome:123", "--mock", "--json"])).toBe(0);
    const remoteEnv = parseJson(remote.stdout());
    expect(remoteEnv.ok).toBe(true);
    if (remoteEnv.ok) {
      expect(remoteEnv.target).toBe("remote:cortana/browser:chrome:123");
      expect(remoteEnv.snapshot?.text).toContain("Mock Shop");
    }

    const remoteAct = createContext();
    expect(await remoteAct.run(["snapshot", "remote:cortana/browser:chrome:123", "--mock", "--json"])).toBe(0);
    const remoteSnap = parseJson(remoteAct.stdout());
    if (!remoteSnap.ok) throw new Error("expected ok");
    expect(await remoteAct.run([
      "act", "remote:cortana/browser:chrome:123", "click",
      "--ref", refFor(remoteSnap.snapshot, "Accept cookies"), "--mock", "--json"
    ])).toBe(0);
  });

  it("writes screenshots to --out or the default file", async () => {
    const ctx = createContext();
    const outPath = join(ctx.dir, "shots", "page.png");
    expect(await ctx.run(["screenshot", "browser:chrome:1", "--mock", "--out", outPath, "--json"])).toBe(0);
    const envelope = parseJson<{ mimeType: string; format: string; savedTo: string; data: string }>(ctx.stdout());
    expect(envelope.ok).toBe(true);
    if (envelope.ok) {
      expect(envelope.data?.mimeType).toBe("image/png");
      expect(envelope.data?.savedTo).toBe(outPath);
      expect(envelope.data?.data.length).toBeGreaterThan(10);
    }
    expect(existsSync(outPath)).toBe(true);
    const bytes = readFileSync(outPath);
    expect(bytes.subarray(0, 4).toString("hex")).toBe("89504e47");

    const human = createContext();
    expect(await human.run(["screenshot", "desktop:app/Notes", "--mock", "--full-page", "--format", "jpeg", "--json"])).toBe(0);
    const defaultEnvelope = parseJson<{ savedTo: string; format: string; height: number }>(human.stdout());
    expect(defaultEnvelope.ok).toBe(true);
    if (defaultEnvelope.ok) {
      expect(defaultEnvelope.data?.format).toBe("jpeg");
      expect(defaultEnvelope.data?.savedTo.endsWith("any-use-screenshot.jpeg")).toBe(true);
      expect(existsSync(defaultEnvelope.data?.savedTo ?? "")).toBe(true);
    }

    const humanOut = createContext();
    return humanOut.run(["screenshot", "browser:chrome:1", "--mock", "--out", "shot.png"])
      .then((code) => {
        expect(code).toBe(0);
        expect(humanOut.stdout()).toContain("Saved screenshot to");
        expect(existsSync(join(humanOut.dir, "shot.png"))).toBe(true);
      });
  });

  it("manages persistent session leases from the CLI and enforces them on target commands", async () => {
    const ctx = createContext();
    expect(await ctx.run(["session", "acquire", "browser:chrome:1", "--owner", "cli-agent", "--ttl", "60000", "--json"])).toBe(0);
    const acquired = parseJson<{ lease: { sessionId: string; target: string; owner: string } }>(ctx.stdout());
    expect(acquired.ok).toBe(true);
    if (!acquired.ok || !acquired.data?.lease) throw new Error("expected an acquired lease");
    const lease = acquired.data.lease;
    expect(lease?.target).toBe("browser:chrome:1");
    expect(lease?.owner).toBe("cli-agent");
    expect(lease?.sessionId).toMatch(/^s_/);
    expect(existsSync(join(ctx.dir, "sessions.json"))).toBe(true);

    expect(await ctx.run(["session", "list", "--json"])).toBe(0);
    const listed = parseJson<{ leases: unknown[] }>(ctx.stdout());
    expect(listed.ok).toBe(true);
    if (listed.ok) expect(listed.data?.leases).toHaveLength(1);

    expect(await ctx.run(["session", "status", "browser:chrome:1", "--json"])).toBe(0);
    const status = parseJson<{ active: boolean }>(ctx.stdout());
    expect(status.ok).toBe(true);
    if (status.ok) expect(status.data?.active).toBe(true);

    expect(await ctx.run(["session", "status", "browser:edge", "--json"])).toBe(0);
    const inactive = parseJson<{ active: boolean; lease: unknown }>(ctx.stdout());
    expect(inactive.ok).toBe(true);
    if (inactive.ok) {
      expect(inactive.data?.active).toBe(false);
      expect(inactive.data?.lease).toBeNull();
    }

    expect(await ctx.run(["session", "acquire", "browser:chrome:1", "--owner", "intruder", "--json"])).toBe(1);
    const conflict = parseJson(ctx.stdout());
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe("session_conflict");

    expect(await ctx.run(["snapshot", "browser:chrome:1", "--mock", "--json"])).toBe(1);
    const blocked = parseJson(ctx.stdout());
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe("session_conflict");

    expect(await ctx.run(["snapshot", "browser:chrome:1", "--mock", "--session", lease.sessionId, "--json"])).toBe(0);
    const allowed = parseJson(ctx.stdout());
    expect(allowed.ok).toBe(true);

    expect(await ctx.run(["session", "release", "--session", lease.sessionId, "--json"])).toBe(0);
    const released = parseJson<{ active: boolean }>(ctx.stdout());
    expect(released.ok).toBe(true);
    if (released.ok) expect(released.data?.active).toBe(false);

    expect(await ctx.run(["snapshot", "browser:chrome:1", "--mock", "--json"])).toBe(0);

    expect(await ctx.run(["session", "list", "--json"])).toBe(0);
    const humanList = createContext();
    expect(await humanList.run(["session", "list"])).toBe(0);
    expect(humanList.stdout()).toContain("No active session leases.");

    const noOp = createContext();
    expect(await noOp.run(["session", "--json"])).toBe(1);
    const noOpEnv = parseJson(noOp.stdout());
    expect(noOpEnv.ok).toBe(false);
    if (!noOpEnv.ok) expect(noOpEnv.error.code).toBe("invalid_argument");

    const badTtl = createContext();
    expect(await badTtl.run(["session", "acquire", "browser:edge", "--ttl", "soon", "--json"])).toBe(1);
  });

  it("supports --foreground session leases with inherited foreground and per-step override", async () => {
    const ctx = createContext();
    const defaultLease = createContext();
    expect(await defaultLease.run(["session", "acquire", "browser:edge", "--json"])).toBe(0);
    const background = parseJson<{ lease: { foreground: boolean } }>(defaultLease.stdout());
    expect(background.ok).toBe(true);
    if (background.ok) expect(background.data?.lease.foreground).toBe(false);

    expect(
      await ctx.run([
        "session", "acquire", "desktop:app/Notes",
        "--session", "s_cli_fg", "--foreground", "--ttl", "60000", "--json"
      ])
    ).toBe(0);
    const acquired = parseJson<{ lease: { sessionId: string; foreground: boolean } }>(ctx.stdout());
    expect(acquired.ok).toBe(true);
    if (!acquired.ok || !acquired.data?.lease) throw new Error("expected a foreground lease");
    expect(acquired.data.lease.foreground).toBe(true);

    expect(
      await ctx.run(["snapshot", "desktop:app/Notes", "--mock", "--session", "s_cli_fg", "--json"])
    ).toBe(0);
    const snap = parseJson(ctx.stdout());
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    const ref = refFor(snap.snapshot, "Save");

    expect(
      await ctx.run([
        "act", "desktop:app/Notes", "right-click", "--ref", ref,
        "--mock", "--session", "s_cli_fg", "--json"
      ])
    ).toBe(0);
    const inherited = parseJson<{ kind: string; delivery: string }>(ctx.stdout());
    expect(inherited.ok).toBe(true);
    if (inherited.ok) expect(inherited.data).toMatchObject({ kind: "right-click", delivery: "foreground" });

    expect(
      await ctx.run([
        "act", "desktop:app/Notes", "right-click", "--ref", ref,
        "--mock", "--session", "s_cli_fg", "--foreground=false", "--json"
      ])
    ).toBe(0);
    const overridden = parseJson<{ delivery: string }>(ctx.stdout());
    expect(overridden.ok).toBe(true);
    if (overridden.ok) expect(overridden.data?.delivery).toBe("background");

    expect(await ctx.run(["session", "release", "--session", "s_cli_fg", "--json"])).toBe(0);
  });

  it("forwards --root, --x and --y flags and enforces coordinate foreground policy", async () => {
    const snapCtx = createContext();
    expect(await snapCtx.run(["snapshot", "browser:chrome:1", "--mock", "--json"])).toBe(0);
    const initial = parseJson(snapCtx.stdout());
    expect(initial.ok).toBe(true);
    if (!initial.ok || !initial.snapshot) throw new Error("expected snapshot");
    const rootRef = refFor(initial.snapshot, "Accept cookies");
    expect(await snapCtx.run(["snapshot", "browser:chrome:1", "--mock", "--root", rootRef, "--json"])).toBe(0);
    const rooted = parseJson(snapCtx.stdout());
    expect(rooted.ok).toBe(true);
    expect(await snapCtx.run(["snapshot", "browser:chrome:1", "--mock", "--root", "@e999", "--json"])).toBe(1);
    const stale = parseJson(snapCtx.stdout());
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe("stale_ref");

    const coordsCtx = createContext();
    expect(
      await coordsCtx.run(["act", "desktop:app/Notes", "click", "--x", "40", "--y", "60", "--mock", "--json"])
    ).toBe(1);
    const bgClick = parseJson(coordsCtx.stdout());
    expect(bgClick.ok).toBe(false);
    if (!bgClick.ok) expect(bgClick.error.code).toBe("background_unavailable");

    expect(
      await coordsCtx.run([
        "act", "desktop:app/Notes", "click", "--x", "40", "--y", "60",
        "--foreground", "--mock", "--json"
      ])
    ).toBe(0);
    const fgClick = parseJson<{ kind: string; delivery: string }>(coordsCtx.stdout());
    expect(fgClick.ok).toBe(true);
    if (fgClick.ok) expect(fgClick.data).toMatchObject({ kind: "click", delivery: "foreground" });

    expect(
      await coordsCtx.run(["act", "desktop:app/Notes", "right-click", "--x", "1", "--y", "2", "--mock", "--json"])
    ).toBe(1);
    const bgRight = parseJson(coordsCtx.stdout());
    expect(bgRight.ok).toBe(false);
    if (!bgRight.ok) expect(bgRight.error.code).toBe("background_unavailable");
    expect(
      await coordsCtx.run([
        "act", "desktop:app/Notes", "right-click", "--x", "1", "--y", "2",
        "--foreground", "--mock", "--json"
      ])
    ).toBe(0);
    expect(
      await coordsCtx.run([
        "act", "desktop:app/Notes", "scroll", "--x", "1", "--y", "2",
        "--foreground", "--mock", "--json"
      ])
    ).toBe(0);
    expect(
      await coordsCtx.run([
        "act", "desktop:app/Notes", "click", "--x", "-1", "--y", "2",
        "--foreground", "--mock", "--json"
      ])
    ).toBe(1);
    const badCoords = parseJson(coordsCtx.stdout());
    expect(badCoords.ok).toBe(false);
    if (!badCoords.ok) expect(badCoords.error.code).toBe("invalid_argument");
  });

  it("prints and installs SKILL.md for agents and explicit directories", async () => {
    const ctx = createContext();
    expect(await ctx.run(["skills", "print"])).toBe(0);
    const content = ctx.stdout();
    expect(content.startsWith("---\nname: any-use")).toBe(true);
    expect(content).toContain("## Core loop");
    expect(content).toContain("Never use `sleep`");
    expect(content).toContain("challenge_detected");
    expect(content).toContain("Needs you");
    expect(content).toContain("error.details");
    expect(content).toContain("--challenge-webhook");
    expect(content).toContain("ANY_USE_CHALLENGE_WEBHOOK");
    expect(content).toContain("window_not_focused");
    expect(content).toContain("--foreground");
    expect(content).toContain("--root @eN");
    expect(content).toContain("--x <n>");
    expect(content).toContain("--y <n>");

    const installDir = join(ctx.dir, "custom-skills");
    expect(await ctx.run(["skills", "install", "--dir", installDir, "--json"])).toBe(0);
    const installed = parseJson<{ agent: string; path: string }>(ctx.stdout());
    expect(installed.ok).toBe(true);
    if (installed.ok) {
      expect(installed.data?.agent).toBe("generic");
      expect(installed.data?.path).toBe(join(installDir, "SKILL.md"));
    }
    const installedFile = join(installDir, "SKILL.md");
    expect(existsSync(installedFile)).toBe(true);
    expect(readFileSync(installedFile, "utf8")).toBe(content);

    for (const agent of ["claude", "codex", "orca", "generic"] as const) {
      const agentCtx = createContext();
      expect(await agentCtx.run(["skills", "install", "--agent", agent])).toBe(0);
      expect(agentCtx.stdout()).toContain("Installed any-use skill to");
      const expected = agent === "claude"
        ? join(agentCtx.dir, ".claude", "skills", "any-use", "SKILL.md")
        : agent === "codex"
          ? join(agentCtx.dir, ".codex", "skills", "any-use", "SKILL.md")
          : agent === "orca"
            ? join(agentCtx.dir, ".orca", "skills", "any-use", "SKILL.md")
            : join(agentCtx.dir, ".any-use", "skills", "any-use", "SKILL.md");
      expect(existsSync(expected)).toBe(true);
      expect(statSync(expected).size).toBeGreaterThan(500);
      expect(agentCtx.stdout()).toContain(expected);
    }

    const badAgent = createContext();
    expect(await badAgent.run(["skills", "install", "--agent", "unknown", "--json"])).toBe(1);
    const badAgentEnv = parseJson(badAgent.stdout());
    expect(badAgentEnv.ok).toBe(false);
    if (!badAgentEnv.ok) expect(badAgentEnv.error.code).toBe("invalid_argument");

    const badSub = createContext();
    expect(await badSub.run(["skills"])).toBe(1);
    expect(badSub.stderr()).toContain("Unknown skills subcommand");
  });

  it("validates mcp command options without starting a server", async () => {
    const ctx = createContext();
    expect(await ctx.run(["mcp", "--transport", "websocket"])).toBe(1);
    expect(ctx.stderr()).toContain('Unknown transport "websocket"');

    const port = createContext();
    expect(await port.run(["mcp", "--transport", "http", "--port", "not-a-port"])).toBe(1);
    expect(port.stderr()).toContain("--port must be an integer");

    const range = createContext();
    expect(await range.run(["mcp", "--transport", "http", "--port", "70000"])).toBe(1);
    expect(range.stderr()).toContain("--port must be between 0 and 65535");

    const badWebhook = createContext();
    expect(await badWebhook.run(["mcp", "--challenge-webhook", "ftp://invalid.local/hook"])).toBe(1);
    expect(badWebhook.stderr()).toContain("Invalid challenge webhook URL protocol");
  });

  it("supports right-click through the mock CLI", async () => {
    const ctx = createContext();
    expect(await ctx.run(["snapshot", "desktop:app/Notes", "--mock", "--json"])).toBe(0);
    const snap = parseJson(ctx.stdout());
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    const ref = refFor(snap.snapshot, "Save");
    expect(await ctx.run(["act", "desktop:app/Notes", "right-click", "--ref", ref, "--mock", "--json"])).toBe(0);
    const acted = parseJson<{ kind: string; ref: string; sideEffectDelivered: string }>(ctx.stdout());
    expect(acted.ok).toBe(true);
    if (acted.ok) expect(acted.data).toMatchObject({ kind: "right-click", ref, sideEffectDelivered: "yes" });
  });

  it("assembles all four official upstream drivers by default and validates configuration", async () => {
    const browserOptions = resolveBrowserDriverOptions({
      env: { ANY_USE_CDP_URL: "http://127.0.0.1:9222", ANY_USE_BROWSER_ENGINE: "chrome-devtools-mcp" }
    });
    expect(browserOptions).toEqual({ upstream: "chrome-devtools-mcp", cdpUrl: "http://127.0.0.1:9222" });
    expect(resolveBrowserDriverOptions({ env: {} }, { cdpUrl: "http://127.0.0.1:9333" })).toEqual({
      cdpUrl: "http://127.0.0.1:9333"
    });

    const env = {
      ANY_USE_RELAYS: JSON.stringify({ cortana: { url: "http://cortana:8766", token: "tok" } })
    };
    expect(resolveRelayConfig(env, ["peer=http://127.0.0.1:9000,token=abc"])).toEqual({
      cortana: { url: "http://cortana:8766", token: "tok" },
      peer: { url: "http://127.0.0.1:9000", token: "abc" }
    });
    expect(() => resolveRelayConfig({ ANY_USE_RELAYS: "{bad" })).toThrow();
    expect(() => resolveRelayConfig({}, ["missing-equals"])).toThrow();

    const drivers = createDefaultDrivers({ env: {} });
    expect(Object.keys(drivers).sort()).toEqual(["android", "browser", "desktop", "ios"]);
    expect(drivers.browser.surface).toBe("browser");
    expect(drivers.desktop.surface).toBe("desktop");
    expect(drivers.android.surface).toBe("android");
    expect(drivers.ios.surface).toBe("ios");

    const router = new AnyRouter();
    registerDefaultDrivers(router, { env: {} });
    expect(router.registeredSurfaces()).toEqual(["browser", "desktop", "android", "ios"]);
    expect(router.getDriver("browser")?.surface).toBe("browser");
    expect(router.getDriver("desktop")?.surface).toBe("desktop");

    const badEngine = createContext();
    badEngine.io.env.ANY_USE_BROWSER_ENGINE = "puppeteer";
    expect(await badEngine.run(["targets", "--json"])).toBe(1);
    const badEnvelope = parseJson(badEngine.stdout());
    expect(badEnvelope.ok).toBe(false);
    if (!badEnvelope.ok) expect(badEnvelope.error.code).toBe("invalid_argument");

    const badRelayEnv = createContext();
    badRelayEnv.io.env.ANY_USE_RELAYS = "{not-json";
    expect(await badRelayEnv.run(["targets", "--relay", "peer=http://127.0.0.1:9", "--json"])).toBe(1);
    const badRelayEnvelope = parseJson(badRelayEnv.stdout());
    expect(badRelayEnvelope.ok).toBe(false);
    if (!badRelayEnvelope.ok) expect(badRelayEnvelope.error.code).toBe("invalid_argument");
  });

  it("reports doctor JSON/table and checks injected drivers plus relay health", async () => {
    const ctx = createContext();
    expect(await ctx.run(["doctor", "--json"])).toBe(0);
    const envelope = parseJson<DoctorReportData>(ctx.stdout());
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.data?.version).toBe("0.1.0");
    expect(envelope.data?.node.ok).toBe(true);
    expect(Object.keys(envelope.data?.surfaces ?? {})).toEqual(["browser", "desktop", "android", "ios"]);
    for (const [surface, report] of Object.entries(envelope.data?.surfaces ?? {})) {
      expect(report.surface).toBe(surface);
      expect(["Ready", "Not Installed"]).toContain(report.status);
      expect(report.ready).toBe(report.status === "Ready");
      expect(typeof report.engine).toBe("string");
      if (report.ready) expect(report.engine).not.toBe("none");
      else expect(report.installCommand?.length ?? 0).toBeGreaterThan(10);
    }
    expect(envelope.data?.relays).toEqual({});
    expect(typeof envelope.data?.allReady).toBe("boolean");

    const calls: string[] = [];
    const caps = (extra: Record<string, unknown>): DriverCapabilities & Record<string, unknown> => ({
      snapshot: true,
      act: true,
      wait: true,
      screenshot: true,
      targets: true,
      installed: true,
      permissions: { ok: true },
      ...extra
    });
    const fake = (surface: Surface, capabilities: DriverCapabilities & Record<string, unknown>): AnyDriver => ({
      surface,
      capabilities: () => {
        calls.push(surface);
        return capabilities;
      },
      targets: () => [],
      snapshot: async () => {
        throw new Error("unused");
      },
      act: async () => ({ kind: "click", sideEffectDelivered: "no" }),
      wait: async () => ({ satisfied: true, elapsedMs: 0, conditions: [] }),
      screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 0, height: 0 })
    });
    const urls: string[] = [];
    const injected = await buildDoctorReport(
      { env: {} },
      {
        drivers: {
          browser: fake("browser", caps({ upstream: "chrome-devtools-mcp" })),
          desktop: fake("desktop", caps({ backend: "agent-desktop", platform: "linux" })),
          android: fake("android", caps({ upstream: "@mobilenext/mobile-mcp" })),
          ios: fake("ios", caps({ upstream: "@mobilenext/mobile-mcp" }))
        },
        nodeVersion: "18.19.0",
        assembly: { relays: { cortana: { url: "http://cortana.invalid:8766" } } },
        fetch: async (input) => {
          urls.push(String(input));
          return new Response(
            JSON.stringify({ ok: true, host: "cortana", surfaces: ["browser", "desktop"], version: "0.1.0" }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
      }
    );
    expect(injected.ok).toBe(true);
    if (!injected.ok) return;
    expect(calls.slice().sort()).toEqual(["android", "browser", "desktop", "ios"]);
    expect(injected.data?.node).toEqual({ version: "18.19.0", required: ">=20", ok: false });
    expect(injected.data?.allReady).toBe(false);
    expect(injected.data?.surfaces.browser).toMatchObject({
      status: "Ready",
      ready: true,
      installed: true,
      engine: "chrome-devtools-mcp",
      upstream: "chrome-devtools-mcp"
    });
    expect(injected.data?.surfaces.desktop).toMatchObject({
      status: "Ready",
      engine: "agent-desktop",
      backend: "agent-desktop",
      platform: "linux"
    });
    expect(injected.data?.surfaces.android).toMatchObject({ status: "Ready", engine: "@mobilenext/mobile-mcp" });
    expect(injected.data?.surfaces.ios).toMatchObject({ status: "Ready", engine: "@mobilenext/mobile-mcp" });
    expect(urls).toEqual(["http://cortana.invalid:8766/health"]);
    expect(injected.data?.relays.cortana).toMatchObject({
      host: "cortana",
      url: "http://cortana.invalid:8766",
      ok: true,
      status: "Healthy",
      version: "0.1.0",
      surfaces: ["browser", "desktop"]
    });
    const table = formatDoctorReport(injected.data as DoctorReportData);
    expect(table).toContain("any-use doctor 0.1.0");
    expect(table).toContain("Node v18.19.0 (>=20 required): Unsupported");
    expect(table).toMatch(/browser\s+Ready\s+chrome-devtools-mcp/);
    expect(table).toContain("cortana  Healthy  http://cortana.invalid:8766");
    const missingTable = formatDoctorReport({
      version: "0.1.0",
      node: { version: "22.0.0", required: ">=20", ok: true },
      surfaces: {
        browser: { surface: "browser", status: "Not Installed", ready: false, installed: false, engine: "none", installCommand: "npm i -g agent-browser" },
        desktop: { surface: "desktop", status: "Not Installed", ready: false, installed: false, engine: "none", installCommand: "install agent-desktop" },
        android: { surface: "android", status: "Not Installed", ready: false, installed: false, engine: "none", installCommand: "npx -y @mobilenext/mobile-mcp@latest" },
        ios: { surface: "ios", status: "Not Installed", ready: false, installed: false, engine: "none", installCommand: "npx -y @mobilenext/mobile-mcp@latest" }
      },
      relays: {},
      allReady: false
    });
    expect(missingTable).toContain("npm i -g agent-browser");
    expect(missingTable).toContain("Relays: none configured");
  });

  it("validates relay serve options and relays remote targets over HTTP", async () => {
    const noSub = createContext();
    expect(await noSub.run(["relay"])).toBe(1);
    expect(noSub.stderr()).toContain("Unknown relay subcommand");

    const badPort = createContext();
    expect(await badPort.run(["relay", "serve", "--port", "abc"])).toBe(1);
    expect(badPort.stderr()).toContain("--port must be an integer");

    const range = createContext();
    expect(await range.run(["relay", "serve", "--port", "70000"])).toBe(1);
    expect(range.stderr()).toContain("--port must be between 0 and 65535");

    const insecure = createContext();
    expect(await insecure.run(["relay", "serve", "--host", "0.0.0.0", "--port", "0"])).toBe(1);
    expect(insecure.stderr()).toContain("[permission_denied]");

    const badRelay = createContext();
    expect(await badRelay.run(["relay", "serve", "--relay", "broken"])).toBe(1);
    expect(badRelay.stderr()).toContain("Invalid --relay value");

    const badRelayWebhook = createContext();
    expect(await badRelayWebhook.run(["relay", "serve", "--port", "0", "--allow-insecure-localhost", "--challenge-webhook", "not-a-url"])).toBe(1);
    expect(badRelayWebhook.stderr()).toContain("Invalid challenge webhook URL");

    let webhookRouter: AnyRouter | undefined;
    let webhookServer: RunningRelayServer | undefined;
    const webhookCtx = createContext();
    webhookCtx.io.env.ANY_USE_CHALLENGE_WEBHOOK = "https://hooks.example.com/env-challenge";
    webhookCtx.io.onRouter = (router) => {
      webhookRouter = router;
    };
    webhookCtx.io.onRelayServer = (server) => {
      webhookServer = server;
    };
    expect(await webhookCtx.run(["relay", "serve", "--mock", "--port", "0", "--allow-insecure-localhost"])).toBe(0);
    expect(webhookRouter?.challengeWebhookUrl).toBe("https://hooks.example.com/env-challenge");
    await webhookServer?.close();

    let insecureServer: RunningRelayServer | undefined;
    const insecureCtx = createContext();
    insecureCtx.io.onRelayServer = (server) => {
      insecureServer = server;
    };
    expect(await insecureCtx.run(["relay", "serve", "--mock", "--port", "0", "--allow-insecure-localhost"])).toBe(0);
    expect(insecureServer).toBeDefined();
    try {
      const match = /listening on (http:\/\/[^\s]+)/.exec(insecureCtx.stdout());
      expect(match).not.toBeNull();
      const health = await fetch(`${match?.[1] ?? ""}/health`).then((response) => response.json() as Promise<{ ok: boolean; surfaces: string[] }>);
      expect(health.ok).toBe(true);
      expect(health.surfaces).toEqual(["browser", "desktop"]);
    } finally {
      await insecureServer?.close();
    }

    let running: RunningRelayServer | undefined;
    const serverCtx = createContext();
    serverCtx.io.onRelayServer = (server) => {
      running = server;
    };
    expect(await serverCtx.run(["relay", "serve", "--mock", "--port", "0", "--token", "s3cret"])).toBe(0);
    expect(running).toBeDefined();
    const relay = running as RunningRelayServer;
    try {
      const match = /listening on (http:\/\/[^\s]+)/.exec(serverCtx.stdout());
      expect(match).not.toBeNull();
      const baseUrl = (match?.[1] ?? "").replace(/\/+$/, "");
      expect(serverCtx.stdout()).toContain(`GET ${baseUrl}/health`);
      const health = await fetch(`${baseUrl}/health`).then((response) => response.json() as Promise<{ ok: boolean; surfaces: string[] }>);
      expect(health.ok).toBe(true);
      expect(health.surfaces).toEqual(["browser", "desktop"]);

      const clientCtx = createContext();
      clientCtx.io.env.ANY_USE_RELAYS = JSON.stringify({ peer: { url: baseUrl, token: "s3cret" } });
      expect(await clientCtx.run(["snapshot", "remote:peer/browser:chrome:1", "--json"])).toBe(0);
      const snap = parseJson(clientCtx.stdout());
      expect(snap.ok).toBe(true);
      if (!snap.ok) return;
      expect(snap.target).toBe("remote:peer/browser:chrome:1");
      expect(snap.snapshot?.text).toContain('- WebArea "Mock Shop — Checkout"');

      const flagCtx = createContext();
      expect(await flagCtx.run([
        "snapshot", "remote:peer/browser:chrome:1",
        "--relay", "peer=" + baseUrl + ",token=s3cret", "--json"
      ])).toBe(0);
      const flagged = parseJson(flagCtx.stdout());
      expect(flagged.ok).toBe(true);

      const deniedResponse = await fetch(baseUrl + "/v1/targets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
      });
      expect(deniedResponse.status).toBe(401);
      const denied = await deniedResponse.json() as { ok: boolean; error: { code: string } };
      expect(denied.ok).toBe(false);
      expect(denied.error.code).toBe("permission_denied");
    } finally {
      await relay.close();
    }
  });

  it("forwards screenshot --foreground through CLI and relay", async () => {
    const received: Array<{ foreground?: boolean }> = [];
    const serverCtx = createContext();
    let started: RunningRelayServer | undefined;
    serverCtx.io.onRelayServer = (running) => {
      started = running;
    };
    serverCtx.io.onRouter = (router) => {
      const baseDriver = router.getDriver("browser");
      if (!baseDriver) return;
      router.registerDriver({
        surface: "browser",
        capabilities: () => baseDriver.capabilities(),
        targets: () => baseDriver.targets(),
        snapshot: (target, opts) => baseDriver.snapshot(target, opts),
        act: (target, req) => baseDriver.act(target, req),
        wait: (target, req) => baseDriver.wait(target, req),
        screenshot: async (target, req = {}) => {
          received.push({ foreground: req.foreground });
          return baseDriver.screenshot(target, req);
        }
      });
    };
    expect(
      await serverCtx.run([
        "relay", "serve", "--host", "127.0.0.1", "--port", "0", "--token", "fgshot", "--mock"
      ])
    ).toBe(0);
    const relay = started as RunningRelayServer;
    try {
      const baseUrl = relay.url;
      const bgCtx = createContext();
      expect(
        await bgCtx.run([
          "screenshot", "remote:peer/browser:chrome:1",
          "--relay", `peer=${baseUrl},token=fgshot`,
          "--out", join(bgCtx.dir, "bg.png"), "--json"
        ])
      ).toBe(0);
      expect(received.at(-1)).toEqual({ foreground: undefined });

      const fgCtx = createContext();
      expect(
        await fgCtx.run([
          "screenshot", "remote:peer/browser:chrome:1",
          "--foreground",
          "--relay", `peer=${baseUrl},token=fgshot`,
          "--out", join(fgCtx.dir, "fg.png"), "--json"
        ])
      ).toBe(0);
      expect(received.at(-1)).toEqual({ foreground: true });
    } finally {
      await relay.close();
    }
  });
});
