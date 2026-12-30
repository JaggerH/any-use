import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ChallengeResolver,
  parseChallengePolicyMode,
  type ChallengeSolver,
  type ChallengeSolverContext
} from "@any-use/core";

function context(): Omit<ChallengeSolverContext, "attempt"> {
  return {
    target: "browser:chrome:1",
    operation: "snapshot",
    request: { interactive: true },
    details: {
      provider: "recaptcha",
      signal: 'iframe[src*="google.com/recaptcha"]',
      url: "https://example.com/login",
      title: "Sign in",
      target: "browser:chrome:1",
      detectedAt: "2026-12-29T00:00:00.000Z"
    }
  };
}

describe("challenge resolution policy", () => {
  it("defaults to escalate and accepts explicit auto values", () => {
    expect(parseChallengePolicyMode(null)).toBe("escalate");
    expect(parseChallengePolicyMode("")).toBe("escalate");
    expect(parseChallengePolicyMode("escalate")).toBe("escalate");
    expect(parseChallengePolicyMode("auto")).toBe("auto");
    expect(parseChallengePolicyMode("1")).toBe("auto");
    expect(parseChallengePolicyMode("true")).toBe("auto");
  });
});

describe("ChallengeResolver", () => {
  it("never calls solvers in escalate mode and writes no artifact", async () => {
    let called = 0;
    const solver: ChallengeSolver = {
      id: "never",
      supports: () => true,
      solve: async () => {
        called += 1;
        return { solved: true, solver: "never" };
      }
    };
    const resolver = new ChallengeResolver({ mode: "escalate", solvers: [solver] });
    const result = await resolver.resolve(context());
    expect(result).toEqual({ attempted: false, solved: false, attempts: [] });
    expect(called).toBe(0);
  });

  it("tries supported solvers in order, stops on success, and writes an artifact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "any-use-challenge-"));
    try {
      const order: string[] = [];
      const skip: ChallengeSolver = {
        id: "skip",
        supports: () => false,
        solve: async () => {
          order.push("skip");
          return { solved: true, solver: "skip" };
        }
      };
      const fail: ChallengeSolver = {
        id: "fail",
        supports: () => true,
        solve: async () => {
          order.push("fail");
          return { solved: false, solver: "fail", reason: "not enough details" };
        }
      };
      const pass: ChallengeSolver = {
        id: "pass",
        supports: () => true,
        solve: async (ctx) => {
          order.push(`pass:${ctx.attempt}`);
          return { solved: true, solver: "pass", data: { text: "abc" } };
        }
      };
      const after: ChallengeSolver = {
        id: "after",
        supports: () => true,
        solve: async () => {
          order.push("after");
          return { solved: true, solver: "after" };
        }
      };
      let now = 1_000;
      const resolver = new ChallengeResolver({
        mode: "auto",
        solvers: [skip, fail, pass, after],
        maxAttempts: 2,
        artifactDir: dir,
        now: () => (now += 10)
      });
      const result = await resolver.resolve(context());
      expect(result.attempted).toBe(true);
      expect(result.solved).toBe(true);
      expect(result.solver).toBe("pass");
      expect(result.attempts).toHaveLength(2);
      expect(result.attempts[0]).toMatchObject({ solver: "fail", attempt: 1, solved: false, reason: "not enough details" });
      expect(result.attempts[1]).toMatchObject({ solver: "pass", attempt: 1, solved: true });
      expect(order).toEqual(["fail", "pass:1"]);
      expect(result.artifactPath).toBeDefined();
      const artifacts = readdirSync(dir);
      expect(artifacts).toHaveLength(1);
      const artifact = JSON.parse(readFileSync(join(dir, artifacts[0] as string), "utf8")) as {
        schemaVersion: number;
        solved: boolean;
        context: { target: string };
        attempts: unknown[];
      };
      expect(artifact.schemaVersion).toBe(1);
      expect(artifact.solved).toBe(true);
      expect(artifact.context.target).toBe("browser:chrome:1");
      expect(artifact.attempts).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries solvers up to maxAttempts and records thrown solver errors", async () => {
    let calls = 0;
    const flaky: ChallengeSolver = {
      id: "flaky",
      supports: () => true,
      solve: async () => {
        calls += 1;
        if (calls === 1) throw new Error("ocr sidecar offline");
        return { solved: true, solver: "flaky" };
      }
    };
    const resolver = new ChallengeResolver({ mode: "auto", solvers: [flaky], maxAttempts: 3 });
    const result = await resolver.resolve(context());
    expect(calls).toBe(2);
    expect(result.solved).toBe(true);
    expect(result.attempts[0]).toMatchObject({ solver: "flaky", attempt: 1, solved: false, reason: "ocr sidecar offline" });
    expect(result.attempts[1]).toMatchObject({ solver: "flaky", attempt: 2, solved: true });
  });
});
