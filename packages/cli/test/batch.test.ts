import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnyRouter, createMockRouter, type BatchResult, type AnyEnvelope } from "@any-use/core";
import { startRelayServer } from "@any-use/relay";
import { runCli, type CliIO } from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Ctx {
  io: CliIO;
  homeDir: string;
  stdout: () => string;
  stderr: () => string;
  run: (argv: string[]) => Promise<number>;
}

function createContext(): Ctx {
  const dir = mkdtempSync(join(os.tmpdir(), "omni-cli-batch-"));
  const out: string[] = [];
  const err: string[] = [];
  const homeDir = join(dir, "home");
  mkdirSync(homeDir, { recursive: true });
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
    homeDir
  };
  delete io.env.ANY_USE_RELAY_TOKEN;
  delete io.env.ANY_USE_RELAYS;
  delete io.env.ANY_USE_CDP_URL;
  delete io.env.ANY_USE_BROWSER_ENGINE;
  delete io.env.ANY_USE_ALLOW_EVAL;
  delete io.env.ANY_USE_UPLOAD_DIRS;
  delete io.env.OMNI_USE_RELAY_TOKEN;
  delete io.env.OMNI_USE_RELAYS;
  delete io.env.OMNI_USE_CDP_URL;
  delete io.env.OMNI_USE_BROWSER_ENGINE;
  delete io.env.OMNI_USE_ALLOW_EVAL;
  delete io.env.OMNI_USE_UPLOAD_DIRS;
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return {
    io,
    homeDir,
    stdout: () => out.join(""),
    stderr: () => err.join(""),
    run: (argv) => {
      out.length = 0;
      err.length = 0;
      return runCli(argv, io);
    }
  };
}

function parse<T = Record<string, unknown>>(text: string): AnyEnvelope<T> {
  return JSON.parse(text) as AnyEnvelope<T>;
}

describe("any-use batch CLI", () => {
  it("runs ordered act/wait/snapshot steps with --mock and returns BatchResult JSON", async () => {
    const ctx = createContext();
    const steps = [
      { op: "snapshot", request: { fullTree: true } },
      { op: "act", request: { kind: "click", ref: "@e2" } },
      { op: "wait", request: { text: "Saved", timeoutMs: 200 } },
      { op: "snapshot", request: {} }
    ];
    expect(
      await ctx.run(["batch", "desktop:app/Notes", "--steps", JSON.stringify(steps), "--mock", "--json"])
    ).toBe(0);
    const envelope = parse<BatchResult>(ctx.stdout());
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.target).toBe("desktop:app/Notes");
    expect(envelope.data).toMatchObject({ completed: 4, total: 4, stoppedEarly: false });
    expect(envelope.data?.results.map((step) => step.op)).toEqual(["snapshot", "act", "wait", "snapshot"]);
    expect(envelope.data?.results[1]?.snapshot?.text).toContain("Saved");
    expect(typeof envelope.data?.totalDurationMs).toBe("number");

    const human = createContext();
    expect(
      await human.run(["batch", "desktop:app/Notes", "--steps", JSON.stringify(steps), "--mock"])
    ).toBe(0);
    expect(human.stdout()).toContain("batch 4/4 completed");
    expect(human.stdout()).toContain("step 1 act: ok");
  });

  it("stops early by default and continues with --continue-on-error", async () => {
    const steps = [
      { op: "snapshot", request: {} },
      { op: "act", request: { kind: "teleport" } },
      { op: "snapshot", request: {} }
    ];
    const stoppedCtx = createContext();
    expect(
      await stoppedCtx.run(["batch", "desktop:app/Notes", "--steps", JSON.stringify(steps), "--mock", "--json"])
    ).toBe(0);
    const stopped = parse<BatchResult>(stoppedCtx.stdout());
    expect(stopped.ok).toBe(true);
    if (stopped.ok) {
      expect(stopped.data).toMatchObject({ completed: 1, total: 3, stoppedEarly: true });
      expect(stopped.data?.results).toHaveLength(2);
      expect(stopped.data?.results[1]?.error?.code).toBe("invalid_argument");
    }

    const continueCtx = createContext();
    expect(
      await continueCtx.run([
        "batch",
        "desktop:app/Notes",
        "--steps",
        JSON.stringify(steps),
        "--continue-on-error",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const continued = parse<BatchResult>(continueCtx.stdout());
    expect(continued.ok).toBe(true);
    if (continued.ok) {
      expect(continued.data).toMatchObject({ completed: 2, total: 3, stoppedEarly: false });
      expect(continued.data?.results).toHaveLength(3);
    }
  });

  it("reports invalid arguments for missing/invalid --steps and step limits", async () => {
    const missing = createContext();
    expect(await missing.run(["batch", "desktop:app/Notes", "--mock", "--json"])).toBe(1);
    const missingEnv = parse(missing.stdout());
    expect(missingEnv.ok).toBe(false);
    if (!missingEnv.ok) expect(missingEnv.error.code).toBe("invalid_argument");

    const badJson = createContext();
    expect(
      await badJson.run(["batch", "desktop:app/Notes", "--steps", "{not-json", "--mock", "--json"])
    ).toBe(1);
    const badJsonEnv = parse(badJson.stdout());
    expect(badJsonEnv.ok).toBe(false);
    if (!badJsonEnv.ok) expect(badJsonEnv.error.code).toBe("invalid_argument");

    const empty = createContext();
    expect(await empty.run(["batch", "desktop:app/Notes", "--steps", "[]", "--mock", "--json"])).toBe(1);
    const emptyEnv = parse(empty.stdout());
    expect(emptyEnv.ok).toBe(false);
    if (!emptyEnv.ok) expect(emptyEnv.error.code).toBe("invalid_argument");

    const tooMany = createContext();
    const steps = Array.from({ length: 21 }, () => ({ op: "snapshot", request: {} }));
    expect(
      await tooMany.run(["batch", "desktop:app/Notes", "--steps", JSON.stringify(steps), "--mock", "--json"])
    ).toBe(1);
    const tooManyEnv = parse(tooMany.stdout());
    expect(tooManyEnv.ok).toBe(false);
    if (!tooManyEnv.ok) expect(tooManyEnv.error.code).toBe("invalid_argument");
  });

  it("enforces --upload-dir policy on batch upload steps", async () => {
    const root = mkdtempSync(join(os.tmpdir(), "omni-cli-batch-upload-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    mkdirSync(allowed);
    mkdirSync(outside);
    const okFile = join(allowed, "ok.pdf");
    const badFile = join(outside, "secret.pdf");
    writeFileSync(okFile, "ok");
    writeFileSync(badFile, "secret");

    const ctx = createContext();
    const insideSteps = [
      { op: "snapshot", request: {} },
      { op: "act", request: { kind: "upload", selector: "#file", paths: [okFile] } }
    ];
    expect(
      await ctx.run([
        "batch",
        "browser:chrome:1",
        "--steps",
        JSON.stringify(insideSteps),
        "--upload-dir",
        allowed,
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const inside = parse<BatchResult>(ctx.stdout());
    expect(inside.ok).toBe(true);
    if (inside.ok) expect(inside.data?.completed).toBe(2);

    const outsideSteps = [
      { op: "act", request: { kind: "upload", selector: "#file", paths: [badFile] } }
    ];
    expect(
      await ctx.run([
        "batch",
        "browser:chrome:1",
        "--steps",
        JSON.stringify(outsideSteps),
        "--upload-dir",
        allowed,
        "--mock",
        "--json"
      ])
    ).toBe(1);
    const outsideEnvelope = parse(ctx.stdout());
    expect(outsideEnvelope.ok).toBe(false);
    if (!outsideEnvelope.ok) expect(outsideEnvelope.error.code).toBe("permission_denied");
  });

  it("forwards a remote batch in one relay /v1/batch call", async () => {
    const router = createMockRouter({ asyncDelayMs: 0 });
    let batchCalls = 0;
    const originalBatch = router.batch.bind(router);
    router.batch = async (target, request) => {
      batchCalls += 1;
      return originalBatch(target, request);
    };
    const running = await startRelayServer(router, {
      host: "127.0.0.1",
      port: 0,
      token: "batch-relay-token",
      env: {}
    });
    cleanups.push(async () => {
      await running.close();
      await router.close();
    });

    const ctx = createContext();
    const relayDir = join(ctx.homeDir, ".config", "any-use");
    mkdirSync(relayDir, { recursive: true });
    writeFileSync(
      join(relayDir, "relays.json"),
      JSON.stringify({ cortana: { url: running.url, token: "batch-relay-token" } }),
      "utf8"
    );

    const steps = [
      { op: "snapshot", request: { fullTree: true } },
      { op: "act", request: { kind: "click", ref: "@e2" } },
      { op: "snapshot", request: {} }
    ];
    expect(
      await ctx.run([
        "batch",
        "remote:cortana/desktop:app/Notes",
        "--steps",
        JSON.stringify(steps),
        "--json"
      ])
    ).toBe(0);
    const envelope = parse<BatchResult>(ctx.stdout());
    expect(envelope.ok).toBe(true);
    if (envelope.ok) {
      expect(envelope.data).toMatchObject({ completed: 3, total: 3, stoppedEarly: false });
    }
    expect(batchCalls).toBe(1);
  });

  it("supports --steps-file <path>, --steps-file - (stdin), --post-snapshot, wait --selector, and screenshot --annotate", async () => {
    const ctx = createContext();
    const stepsPayload = {
      postSnapshot: "final",
      steps: [
        { op: "act", request: { kind: "fill", selector: 'input[name="title"]', text: "Vuln Title" } },
        { op: "wait", delayMs: 1 },
        { op: "wait", request: { selector: ".form-ready", timeoutMs: 200 } }
      ]
    };
    const filePath = join(ctx.io.cwd, "form-steps.json");
    writeFileSync(filePath, JSON.stringify(stepsPayload), "utf8");

    expect(
      await ctx.run(["batch", "browser:chrome:1", "--steps-file", filePath, "--mock", "--json"])
    ).toBe(0);
    const fromFile = parse<BatchResult>(ctx.stdout());
    expect(fromFile.ok).toBe(true);
    if (fromFile.ok) {
      expect(fromFile.data).toMatchObject({ completed: 3, total: 3, stoppedEarly: false });
      expect(fromFile.snapshot?.text).toContain("Mock Shop");
    }

    // --steps-file - reads from stdin (readStdin hook) with --post-snapshot none
    ctx.io.readStdin = () => JSON.stringify(stepsPayload.steps);
    expect(
      await ctx.run([
        "batch",
        "browser:chrome:1",
        "--steps-file",
        "-",
        "--post-snapshot",
        "none",
        "--mock",
        "--json"
      ])
    ).toBe(0);
    const fromStdin = parse<BatchResult>(ctx.stdout());
    expect(fromStdin.ok).toBe(true);
    if (fromStdin.ok) {
      expect(fromStdin.data).toMatchObject({ completed: 3, total: 3 });
      expect(fromStdin.snapshot).toBeUndefined();
      expect(fromStdin.data?.snapshot).toBeUndefined();
    }

    // Passing both --steps and --steps-file is rejected
    expect(
      await ctx.run([
        "batch",
        "browser:chrome:1",
        "--steps",
        "[]",
        "--steps-file",
        filePath,
        "--mock",
        "--json"
      ])
    ).toBe(1);

    // wait --selector CLI flag
    expect(
      await ctx.run(["wait", "browser:chrome:1", "--selector", ".option-list", "--timeout", "200", "--mock", "--json"])
    ).toBe(0);
    const waited = parse<{ satisfied: boolean; matched?: { selector?: string } }>(ctx.stdout());
    expect(waited.ok).toBe(true);
    if (waited.ok) expect(waited.data?.matched?.selector).toBe(".option-list");

    // screenshot --annotate CLI flag
    const shotOut = join(ctx.io.cwd, "annotated.png");
    expect(
      await ctx.run(["screenshot", "browser:chrome:1", "--annotate", "--out", shotOut, "--mock", "--json"])
    ).toBe(0);
    const shot = parse<{ format: string; savedTo: string }>(ctx.stdout());
    expect(shot.ok).toBe(true);
    if (shot.ok) expect(shot.data?.savedTo).toBe(shotOut);
  });
});
