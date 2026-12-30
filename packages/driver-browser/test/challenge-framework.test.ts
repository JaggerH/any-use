import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AnyError, parseTarget, type ChallengeSolver } from "@any-use/core";
import {
  BrowserDriver,
  CloudflareChallengeSolver,
  DdddOcrClient,
  DdddOcrSolver,
  buildHumanizedDragPath,
  type ChallengeAutomation,
  type ChallengePageInspection,
  type ExecCommandFn,
  type ExecCommandResult
} from "../src/index.js";

const SNAPSHOT_LINES = [
  '- WebArea "Shop"',
  '  - button "Accept" [ref=e1]',
  '  - textbox "Search" [ref=e2]'
].join("\n");

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4a0AAAAASUVORK5CYII=";

function ok(stdout: unknown): ExecCommandResult {
  return { stdout: JSON.stringify(stdout), stderr: "", exitCode: 0 };
}

function commandTail(args: string[]): string[] {
  const session = args.indexOf("--session");
  return session >= 0 ? args.slice(session + 2) : args;
}

function makeAgentDriver(
  handler: (tail: string[]) => unknown,
  options: ConstructorParameters<typeof BrowserDriver>[0] = {}
): BrowserDriver {
  const exec: ExecCommandFn = async (_command, args) => {
    const tail = commandTail(args);
    if (tail[0] === "tab" && !["list", "new", "close", "keep"].includes(tail[1] ?? "")) {
      return ok({ success: true, data: {} });
    }
    return ok(handler(tail));
  };
  return new BrowserDriver({
    exec,
    detect: () => ({ agentBrowser: true, chromeDevtoolsMcp: false }),
    upstream: "agent-browser",
    ...options
  });
}

function inspection(overrides: Partial<ChallengePageInspection> = {}): ChallengePageInspection {
  return {
    url: "https://example.com/login",
    title: "Sign in",
    challenge: { provider: "text_challenge", signal: "text:captcha" },
    images: [
      {
        selector: "#captcha-image",
        dataUrl: "data:image/png;base64,AAAA",
        rect: { x: 80, y: 40, width: 120, height: 40 }
      }
    ],
    inputs: [
      {
        selector: "#captcha-input",
        type: "text",
        rect: { x: 80, y: 100, width: 120, height: 32 }
      }
    ],
    buttons: [
      {
        selector: "#captcha-submit",
        label: "Submit",
        rect: { x: 210, y: 100, width: 80, height: 32 }
      }
    ],
    sliders: [],
    widgets: [],
    ...overrides
  };
}

describe("challenge framework: trajectory", () => {
  it("returns a positive-length eased drag ending exactly at the gap distance", () => {
    const points = buildHumanizedDragPath(180, { random: () => 0.5 });
    expect(points.length).toBeGreaterThanOrEqual(8);
    expect(points[0]?.x).toBeGreaterThan(0);
    expect(points.every((point) => point.x >= 0 && point.x <= 180)).toBe(true);
    expect(points.every((point) => point.delayMs > 0)).toBe(true);
    expect(points[points.length - 1]).toMatchObject({ x: 180, y: 0 });
  });
});

describe("challenge framework: ddddocr client", () => {
  it("calls the documented endpoints and normalizes responses", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      requests.push({ url, body });
      if (url.endsWith("/ocr")) {
        return new Response(JSON.stringify({ result: "AB12", processing_time: 0.01 }), { status: 200 });
      }
      if (url.endsWith("/det")) {
        return new Response(JSON.stringify({ result: [[1, 2, 3, 4]], processing_time: 0.02 }), { status: 200 });
      }
      if (url.endsWith("/slide_match")) {
        return new Response(JSON.stringify({ result: { target_x: 123, target_y: 12, target: [123, 12, 170, 60] } }), {
          status: 200
        });
      }
      if (url.endsWith("/slide_comparison")) {
        return new Response(JSON.stringify({ result: { target: [88, 14] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const client = new DdddOcrClient({ baseUrl: "http://127.0.0.1:8767/", fetch: fetchImpl });

    const ocr = await client.ocr("data:image/png;base64,AAAA");
    expect(ocr.text).toBe("AB12");
    expect(requests[0]).toMatchObject({ url: "http://127.0.0.1:8767/ocr", body: { image: "AAAA" } });

    const det = await client.detect("AAAA");
    expect(det.boxes).toEqual([[1, 2, 3, 4]]);

    const matched = await client.slideMatch("AAAA", "BBBB", { simpleTarget: true });
    expect(matched.x).toBe(123);
    expect(matched.y).toBe(12);
    expect(matched.box).toEqual([123, 12, 170, 60]);
    expect(requests[2]?.body).toMatchObject({ target_image: "AAAA", background_image: "BBBB", simple_target: true });

    const compared = await client.slideComparison("AAAA", "CCCC");
    expect(compared.x).toBe(88);
    expect(compared.y).toBe(14);

    await client.setCharsetRange("ABC123");
    expect(requests[4]?.body).toEqual({ charset_range: ["A", "B", "C", "1", "2", "3"] });
  });

  it("maps sidecar HTTP errors into AnyError", async () => {
    const fetchImpl = (async () => new Response("bad image", { status: 400 })) as typeof fetch;
    const client = new DdddOcrClient({ baseUrl: "http://127.0.0.1:8767", fetch: fetchImpl });
    await expect(client.ocr("AAAA")).rejects.toMatchObject({
      code: "internal_error",
      message: expect.stringContaining("HTTP 400")
    });
  });
});

describe("challenge framework: ddddocr solver", () => {
  it("supports text challenges, fills OCR output, submits, and verifies clearance", async () => {
    const calls: unknown[] = [];
    const client = {
      ocr: async (image: string) => {
        calls.push(["ocr", image]);
        return { text: "AB12", processingTime: 0.01, raw: {} };
      },
      setCharsetRange: async (range: string) => {
        calls.push(["charset", range]);
      },
      slideMatch: async () => {
        throw new Error("unused");
      },
      slideComparison: async () => {
        throw new Error("unused");
      }
    } as unknown as DdddOcrClient;
    const automation: ChallengeAutomation = {
      inspect: async () => inspection(),
      fillText: async (selector, text) => {
        calls.push(["fill", selector, text]);
        return true;
      },
      submit: async (selector, submitSelector) => {
        calls.push(["submit", selector, submitSelector]);
        return true;
      },
      drag: async () => true,
      waitForClear: async () => true,
      challengeState: async () => ({ present: false, challenge: null })
    };
    const solver = new DdddOcrSolver({ client, automation, charsetRange: "AB12" });
    expect(
      solver.supports({
        details: {
          provider: "text_challenge",
          signal: "text:captcha",
          url: "https://example.com/login",
          title: "Sign in",
          target: "browser:chrome:1",
          detectedAt: "2026-12-29T00:00:00.000Z"
        },
        target: "browser:chrome:1",
        operation: "snapshot",
        attempt: 1
      })
    ).toBe(true);
    const result = await solver.solve({
      details: {
        provider: "text_challenge",
        signal: "text:captcha",
        url: "https://example.com/login",
        title: "Sign in",
        target: "browser:chrome:1",
        detectedAt: "2026-12-29T00:00:00.000Z"
      },
      target: "browser:chrome:1",
      operation: "snapshot",
      attempt: 1
    });
    expect(result).toMatchObject({ solved: true, solver: "ddddocr" });
    expect(calls).toContainEqual(["charset", "AB12"]);
    expect(calls).toContainEqual(["ocr", "data:image/png;base64,AAAA"]);
    expect(calls).toContainEqual(["fill", "#captcha-input", "AB12"]);
    expect(calls).toContainEqual(["submit", "#captcha-input", "#captcha-submit"]);
  });

  it("finds a slider gap, drags by the offset, and verifies clearance", async () => {
    const calls: unknown[] = [];
    const client = {
      ocr: async () => ({ text: "", processingTime: 0, raw: {} }),
      setCharsetRange: async () => undefined,
      slideMatch: async () => ({ x: 160, y: 20, box: [160, 20, 200, 60], processingTime: 0, raw: {} }),
      slideComparison: async () => ({ x: 0, y: 0, processingTime: 0, raw: {} })
    } as unknown as DdddOcrClient;
    const automation: ChallengeAutomation = {
      inspect: async () =>
        inspection({
          challenge: { provider: "geetest", signal: "iframe[src*=geetest]" },
          images: [
            {
              selector: "#piece",
              dataUrl: "data:image/png;base64,PIECE",
              rect: { x: 0, y: 0, width: 50, height: 50 }
            },
            {
              selector: "#background",
              dataUrl: "data:image/png;base64,BG",
              rect: { x: 10, y: 0, width: 300, height: 150 }
            }
          ],
          inputs: [],
          buttons: [],
          sliders: [{ handleSelector: "#slider-handle", handleRect: { x: 20, y: 160, width: 40, height: 40 } }]
        }),
      fillText: async () => true,
      submit: async () => true,
      drag: async (selector, distance) => {
        calls.push(["drag", selector, distance]);
        return true;
      },
      waitForClear: async () => true,
      challengeState: async () => ({ present: false, challenge: null })
    };
    const solver = new DdddOcrSolver({ client, automation });
    const result = await solver.solve({
      details: {
        provider: "geetest",
        signal: "iframe[src*=geetest]",
        url: "https://example.com/login",
        title: "Sign in",
        target: "browser:chrome:1",
        detectedAt: "2026-12-29T00:00:00.000Z"
      },
      target: "browser:chrome:1",
      operation: "snapshot",
      attempt: 1
    });
    expect(result).toMatchObject({ solved: true, solver: "ddddocr" });
    expect(calls).toContainEqual(["drag", "#slider-handle", 150]);
  });
});

describe("challenge framework: BrowserDriver auto policy", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves a snapshot challenge, retries the read, and records an artifact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "any-use-driver-challenge-"));
    tempDirs.push(dir);
    let snapshots = 0;
    const solver: ChallengeSolver = {
      id: "fake",
      supports: () => true,
      solve: async () => ({ solved: true, solver: "fake" })
    };
    const driver = makeAgentDriver(
      (tail) => {
        if (tail[0] === "snapshot") {
          snapshots += 1;
          if (snapshots === 1) {
            return {
              success: true,
              data: {
                title: "Just a moment...",
                url: "https://protected.example.com/",
                snapshot: '- WebArea "Just a moment..."\n  - heading "Just a moment..."'
              }
            };
          }
          return { success: true, data: { snapshot: SNAPSHOT_LINES } };
        }
        throw new Error(`unexpected ${tail.join(" ")}`);
      },
      {
        challengePolicy: "auto",
        challengeArtifactDir: dir,
        challengeSolverFactory: () => [solver]
      }
    );
    const target = parseTarget("browser:chrome:t1");
    const result = await driver.snapshot(target, {});
    expect(result.text).toContain('button "Accept"');
    expect(snapshots).toBe(2);
    expect(readdirSync(dir)).toHaveLength(1);
    await driver.close();
  });

  it("returns challenge_resolved for a side-effectful act instead of replaying it", async () => {
    const solver: ChallengeSolver = {
      id: "fake",
      supports: () => true,
      solve: async () => ({ solved: true, solver: "fake" })
    };
    const driver = makeAgentDriver(
      (tail) => {
        if (tail[0] === "snapshot") return { success: true, data: { snapshot: SNAPSHOT_LINES } };
        if (tail[0] === "click") {
          return { success: false, error: { code: "challenge_detected", message: "Cloudflare challenge" } };
        }
        return { success: true, data: {} };
      },
      {
        challengePolicy: "auto",
        challengeSolverFactory: () => [solver]
      }
    );
    const target = parseTarget("browser:chrome:t1");
    await driver.snapshot(target, {});
    await expect(driver.act(target, { kind: "click", ref: "@e1" })).rejects.toMatchObject({
      code: "challenge_resolved",
      retryable: true,
      sideEffectDelivered: "no",
      details: {
        challengeResolution: {
          solved: true,
          attempts: [{ solver: "fake", solved: true }]
        }
      }
    });
    await driver.close();
  });

  it("keeps the existing escalation behavior when the policy is escalate", async () => {
    const driver = makeAgentDriver(
      (tail) => {
        if (tail[0] === "snapshot") {
          return {
            success: true,
            data: {
              title: "Just a moment...",
              url: "https://protected.example.com/",
              snapshot: '- WebArea "Just a moment..."\n  - heading "Just a moment..."'
            }
          };
        }
        return { success: true, data: {} };
      },
      {
        challengePolicy: "escalate",
        challengeSolverFactory: () => [
          {
            id: "should-not-run",
            supports: () => true,
            solve: async () => {
              throw new Error("must not run");
            }
          }
        ]
      }
    );
    await expect(driver.snapshot(parseTarget("browser:chrome:t1"), {})).rejects.toMatchObject({
      code: "challenge_detected"
    });
    await driver.close();
  });
});

describe("challenge framework: Cloudflare solver", () => {
  function challengeContext(): {
    details: {
      provider: string;
      signal: string;
      url: string;
      title: string;
      target: string;
      detectedAt: string;
    };
    target: string;
    operation: string;
    attempt: number;
  } {
    return {
      details: {
        provider: "cloudflare_turnstile",
        signal: 'iframe[src*="challenges.cloudflare.com"]',
        url: "https://example.com/",
        title: "Just a moment...",
        target: "browser:chrome:1",
        detectedAt: "2026-12-30T00:00:00.000Z"
      },
      target: "browser:chrome:1",
      operation: "snapshot",
      attempt: 1
    };
  }

  it("accepts the Cloudflare Turnstile kind for trusted widget clicks", async () => {
    const clicked: string[][] = [];
    let tokenReady = false;
    const automation = {
      inspect: async () =>
        inspection({
          challenge: { provider: "cloudflare_turnstile", signal: "iframe" },
          widgets: [
            {
              kind: "turnstile",
              selector: ".cf-turnstile",
              siteKey: "3x00000000000000000000FF",
              rect: { x: 100, y: 100, width: 300, height: 65 }
            }
          ],
          frames: []
        }),
      fillText: async () => true,
      submit: async () => true,
      drag: async () => true,
      waitForClear: async () => false,
      challengeState: async () => ({ present: true, challenge: {} }),
      clickAt: async (x: number, y: number) => {
        clicked.push([String(x), String(y)]);
        tokenReady = true;
        return true;
      },
      waitForTurnstileToken: async () => tokenReady
    };
    const solver = new CloudflareChallengeSolver({ automation });
    const context = challengeContext();
    expect(solver.supports(context)).toBe(true);
    const result = await solver.solve(context);
    expect(result).toMatchObject({ solved: true, solver: "cloudflare" });
    expect(clicked).toEqual([["130", "133"]]);
  });

  it("also supports localized Cloudflare text challenges", () => {
    const solver = new CloudflareChallengeSolver({ automation: {} as never });
    const context = challengeContext();
    context.details.provider = "text_challenge";
    context.details.signal = "text:验证您是真人";
    context.details.title = "请稍候…";
    expect(solver.supports(context)).toBe(true);
  });

  it("returns solved immediately when an invisible challenge already produced a token", async () => {
    let clicks = 0;
    const automation = {
      inspect: async () =>
        inspection({
          challenge: { provider: "cloudflare_turnstile", signal: "iframe" },
          images: [],
          inputs: [],
          buttons: [],
          widgets: [],
          frames: []
        }),
      fillText: async () => true,
      submit: async () => true,
      drag: async () => true,
      waitForClear: async () => false,
      challengeState: async () => ({ present: true, challenge: {} }),
      clickAt: async () => {
        clicks += 1;
        return true;
      },
      waitForTurnstileToken: async () => true
    };
    const solver = new CloudflareChallengeSolver({ automation });
    const result = await solver.solve(challengeContext());
    expect(result).toMatchObject({ solved: true, reason: "turnstile_token_ready" });
    expect(clicks).toBe(0);
  });

  it("uses the snapshot uid of a closed-shadow Turnstile iframe when DOM probing sees no frame", async () => {
    let snapshotClicks = 0;
    let tokenReady = false;
    const automation = {
      inspect: async () =>
        inspection({
          challenge: { provider: "cloudflare_turnstile", signal: "title:Just a moment..." },
          images: [],
          inputs: [],
          buttons: [],
          widgets: [],
          frames: []
        }),
      fillText: async () => true,
      submit: async () => true,
      drag: async () => true,
      waitForClear: async () => false,
      challengeState: async () => ({ present: true, challenge: {} }),
      clickAt: async () => true,
      waitForTurnstileToken: async () => tokenReady,
      clickTurnstileSnapshot: async () => {
        snapshotClicks += 1;
        tokenReady = true;
        return true;
      }
    };
    const solver = new CloudflareChallengeSolver({ automation });
    const result = await solver.solve(challengeContext());
    expect(result).toMatchObject({ solved: true, reason: "turnstile_token_ready" });
    expect(result.data).toMatchObject({ attempts: [{ source: "snapshot-iframe", clicked: true }] });
    expect(snapshotClicks).toBe(1);
  });
});

describe("challenge framework: evidence capture", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("captures screenshot, DOM, probe and context on challenge even in escalate mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "any-use-challenge-evidence-"));
    tempDirs.push(dir);
    const driver = makeAgentDriver(
      (tail) => {
        if (tail[0] === "snapshot") {
          return {
            success: true,
            data: {
              title: "Just a moment...",
              url: "https://protected.example.com/",
              snapshot: '- WebArea "Just a moment..."\n  - heading "Just a moment..."'
            }
          };
        }
        if (tail[0] === "eval") {
          const expression = Buffer.from(tail[2] ?? "", "base64").toString("utf8");
          if (expression.includes("detectVisibleChallenge")) {
            return {
              success: true,
              data: {
                value: {
                  ok: true,
                  challenge: { provider: "text_challenge", signal: "text:captcha" },
                  pageTitle: "Just a moment...",
                  pageUrl: "https://protected.example.com/"
                }
              }
            };
          }
          if (expression.includes("var rectOf")) {
            return {
              success: true,
              data: {
                value: {
                  url: "https://protected.example.com/",
                  title: "Just a moment...",
                  viewport: { width: 1280, height: 720, devicePixelRatio: 1 },
                  userAgent: "test-ua",
                  language: "en",
                  bodyText: "Verify you are human",
                  inputs: [],
                  images: [],
                  buttons: [],
                  sliders: [],
                  widgets: []
                }
              }
            };
          }
          return { success: true, data: { value: "<html><body>challenge</body></html>" } };
        }
        if (tail[0] === "screenshot") {
          return { success: true, data: { data: TINY_PNG_BASE64 } };
        }
        return { success: true, data: {} };
      },
      {
        challengePolicy: "escalate",
        challengeCapture: true,
        challengeArtifactDir: dir
      }
    );
    await expect(driver.snapshot(parseTarget("browser:chrome:t1"), {})).rejects.toMatchObject({
      code: "challenge_detected",
      details: { evidenceDir: expect.any(String) }
    });
    const evidenceName = readdirSync(dir).find((name) => name.startsWith("challenge-evidence-"));
    expect(evidenceName).toBeDefined();
    const evidenceDir = join(dir, evidenceName as string);
    expect(existsSync(join(evidenceDir, "context.json"))).toBe(true);
    expect(existsSync(join(evidenceDir, "meta.json"))).toBe(true);
    expect(existsSync(join(evidenceDir, "probe.json"))).toBe(true);
    expect(readFileSync(join(evidenceDir, "page.html"), "utf8")).toContain("challenge");
    expect(readFileSync(join(evidenceDir, "screenshot.png")).length).toBeGreaterThan(0);
    expect(
      JSON.parse(readFileSync(join(evidenceDir, "context.json"), "utf8")) as {
        target: string;
        operation: string;
      }
    ).toMatchObject({ target: "browser:chrome:t1", operation: "snapshot" });
    await driver.close();
  });
});

void AnyError;
