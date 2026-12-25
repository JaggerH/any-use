import { describe, expect, it } from "vitest";
import {
  AnyError,
  AnyRouter,
  CHALLENGE_INTERVENTION_HINT,
  createChallengeError,
  detectChallengeFromText,
  isChallengeText,
  normalizeChallengeWebhookUrl,
  toErrorEnvelope,
  type AnyDriver,
  type ChallengeWebhookPayload
} from "../src/index.js";

function makeChallengeDriver(
  behavior: {
    snapshot?: (callIndex: number) => Promise<never> | Promise<{ text: string; treeDiff: boolean; refs: Record<string, { role: string }>; nodeCount: number; truncated: boolean; state: { version: 1; entries: [] }; hiddenCount: number }>;
    act?: (callIndex: number, kind: string) => Promise<never> | Promise<{ kind: string; sideEffectDelivered: "yes" }>;
  }
): AnyDriver & { actCalls: string[]; snapshotCalls: number } {
  const actCalls: string[] = [];
  let snapshotCalls = 0;
  return {
    surface: "browser",
    actCalls,
    get snapshotCalls() {
      return snapshotCalls;
    },
    capabilities: () => ({ snapshot: true, act: true, wait: true, screenshot: true, targets: true }),
    targets: () => [],
    snapshot: async () => {
      snapshotCalls += 1;
      if (behavior.snapshot !== undefined) return behavior.snapshot(snapshotCalls);
      return {
        text: '- button "OK" [ref=@e1]',
        treeDiff: false,
        refs: { "@e1": { role: "button" } },
        nodeCount: 1,
        truncated: false,
        state: { version: 1 as const, entries: [] },
        hiddenCount: 0
      };
    },
    act: async (_target, req) => {
      actCalls.push(req.kind);
      if (behavior.act !== undefined) return behavior.act(actCalls.length, req.kind);
      return { kind: req.kind, sideEffectDelivered: "yes" };
    },
    wait: async () => ({ satisfied: true, elapsedMs: 1, conditions: ["text"] }),
    screenshot: async () => ({ data: "", mimeType: "image/png", format: "png", width: 1, height: 1 })
  };
}

describe("Structured challenge_detected errors & bilingual text detection", () => {
  it("preserves optional details on AnyError and passes them through toErrorEnvelope", () => {
    const err = createChallengeError("Cloudflare Turnstile challenge detected.", {
      provider: "cloudflare_turnstile",
      signal: 'iframe[src*="challenges.cloudflare.com"]',
      url: "https://example.com/login",
      title: "Just a moment...",
      target: "browser:chrome:7",
      detectedAt: "2026-12-25T16:00:00.000Z"
    });
    expect(err.code).toBe("challenge_detected");
    expect(err.retryable).toBe(false);
    expect(err.sideEffectDelivered).toBe("no");
    expect(err.hint).toBe(CHALLENGE_INTERVENTION_HINT);
    expect(err.details).toEqual({
      provider: "cloudflare_turnstile",
      signal: 'iframe[src*="challenges.cloudflare.com"]',
      url: "https://example.com/login",
      title: "Just a moment...",
      target: "browser:chrome:7",
      detectedAt: "2026-12-25T16:00:00.000Z"
    });

    const envelope = toErrorEnvelope(err, "browser:chrome:7");
    expect(envelope.ok).toBe(false);
    expect(envelope.error.details).toEqual(err.details);
    expect(envelope.error.hint).toContain("HUMAN INTERVENTION REQUIRED IMMEDIATELY");
    expect(envelope.error.hint).toContain("Needs you");
  });

  it("detects bilingual English and Chinese challenge phrases while NEVER matching standalone '验证码'", () => {
    const positives: Array<[string, string]> = [
      ["Just a moment...", "cloudflare_turnstile"],
      ["Checking your browser before accessing", "cloudflare_turnstile"],
      ["Cloudflare Turnstile verification", "cloudflare_turnstile"],
      ["DDoS protection by Cloudflare", "cloudflare_turnstile"],
      ["Verify you are a human", "text_challenge"],
      ["Prove you are human to continue", "text_challenge"],
      ["Security check required", "text_challenge"],
      ["Bot verification", "text_challenge"],
      ["Please complete reCAPTCHA", "recaptcha"],
      ["Solve hCaptcha challenge", "hcaptcha"],
      ["请拖动滑块完成拼图", "yidun_or_slider"],
      ["向右滑动完成验证", "yidun_or_slider"],
      ["滑动滑块继续访问", "yidun_or_slider"],
      ["按顺序点击图中文字", "yidun_or_slider"],
      ["依次点击下列汉字", "yidun_or_slider"],
      ["请完成安全验证", "text_challenge"],
      ["人机验证", "text_challenge"],
      ["行为验证", "text_challenge"],
      ["正在验证您的浏览器", "cloudflare_turnstile"],
      ["请完成验证以继续", "text_challenge"],
      ["验证您是真人", "text_challenge"]
    ];
    for (const [sample, expectedProvider] of positives) {
      const match = detectChallengeFromText(sample);
      expect(match, `expected challenge match for: ${sample}`).not.toBeNull();
      expect(match?.provider).toBe(expectedProvider);
      expect(isChallengeText(sample)).toBe(true);
    }

    // False-positive red line: ordinary login forms with SMS/graphic code prompts MUST NOT trigger!
    const negatives = [
      "获取短信验证码",
      "请输入手机号和验证码",
      "请输入图形验证码",
      "发送验证码",
      "验证码登录",
      "重新获取验证码 (59s)",
      "OPPO 安全响应中心 - 提交漏洞",
      "Welcome to Checkout — Enter Email & Password"
    ];
    for (const sample of negatives) {
      expect(detectChallengeFromText(sample), `false positive on: ${sample}`).toBeNull();
      expect(isChallengeText(sample)).toBe(false);
    }
  });
});

describe("AnyRouter.batch immediate abort on challenge_detected", () => {
  it("immediately aborts remaining steps and returns challenge_detected with structured details even when stopOnError is false", async () => {
    const driver = makeChallengeDriver({
      act: async (callIndex, kind) => {
        if (callIndex === 2) {
          throw createChallengeError("GeeTest slider appeared", {
            provider: "geetest",
            signal: ".geetest_popup_box",
            url: "https://example.cn/submit",
            title: "安全验证",
            target: "browser:chrome:5",
            detectedAt: "2026-12-25T16:10:00.000Z"
          });
        }
        return { kind, sideEffectDelivered: "yes" };
      }
    });
    const router = new AnyRouter();
    router.registerDriver(driver);

    const envelope = await router.batch("browser:chrome:5", {
      stopOnError: false,
      postSnapshot: "final",
      steps: [
        { op: "act", request: { kind: "fill", selector: "#title", text: "Hello" } },
        { op: "act", request: { kind: "click", selector: "#submit" } },
        { op: "act", request: { kind: "click", selector: "#after-submit" } }
      ]
    });

    expect(envelope.ok).toBe(false);
    if (envelope.ok) return;
    expect(envelope.target).toBe("browser:chrome:5");
    expect(envelope.error.code).toBe("challenge_detected");
    expect(envelope.error.retryable).toBe(false);
    expect(envelope.error.hint).toBe(CHALLENGE_INTERVENTION_HINT);
    expect(envelope.error.details).toMatchObject({
      provider: "geetest",
      signal: ".geetest_popup_box",
      url: "https://example.cn/submit",
      title: "安全验证",
      target: "browser:chrome:5",
      detectedAt: "2026-12-25T16:10:00.000Z",
      batchStepIndex: 1,
      batchCompleted: 1,
      batchTotal: 3
    });
    // Step 3 must NEVER run, and no post-batch snapshot should run after challenge.
    expect(driver.actCalls).toEqual(["fill", "click"]);
    expect(driver.snapshotCalls).toBe(0);
    await router.close();
  });

  it("surfaces challenge_detected if the postSnapshot:'final' capture hits a challenge", async () => {
    const driver = makeChallengeDriver({
      snapshot: async () => {
        throw createChallengeError("Turnstile after form submit", {
          provider: "cloudflare_turnstile",
          signal: 'iframe[src*="challenges.cloudflare.com"]',
          url: "https://example.com/after",
          title: "Just a moment...",
          target: "browser:chrome:9"
        });
      }
    });
    const router = new AnyRouter();
    router.registerDriver(driver);

    const envelope = await router.batch("browser:chrome:9", {
      postSnapshot: "final",
      steps: [{ op: "act", request: { kind: "click", selector: "#submit" } }]
    });

    expect(envelope.ok).toBe(false);
    if (envelope.ok) return;
    expect(envelope.error.code).toBe("challenge_detected");
    expect(envelope.error.details).toMatchObject({
      provider: "cloudflare_turnstile",
      signal: 'iframe[src*="challenges.cloudflare.com"]',
      url: "https://example.com/after",
      title: "Just a moment...",
      target: "browser:chrome:9"
    });
    await router.close();
  });
});

describe("AnyRouter challengeWebhookUrl fire-and-forget notifier", () => {
  it("validates webhook URLs cleanly", () => {
    expect(normalizeChallengeWebhookUrl(undefined)).toBeUndefined();
    expect(normalizeChallengeWebhookUrl("   ")).toBeUndefined();
    expect(normalizeChallengeWebhookUrl("https://hooks.example.com/alert")).toBe("https://hooks.example.com/alert");
    expect(() => normalizeChallengeWebhookUrl("ftp://bad.example.com")).toThrow(AnyError);
    expect(() => normalizeChallengeWebhookUrl("not-a-url")).toThrow(AnyError);
  });

  it("sends JSON POST with structured payload, debounces 30s per target+url, and never sends when unconfigured", async () => {
    let now = 1_700_000_000_000;
    const calls: Array<{ url: string; init: RequestInit; body: ChallengeWebhookPayload }> = [];
    const mockFetch: typeof fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const bodyText = typeof init?.body === "string" ? init.body : "";
      calls.push({
        url: String(input),
        init: init ?? {},
        body: JSON.parse(bodyText) as ChallengeWebhookPayload
      });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    let currentUrl = "https://target.example.com/checkout";
    const driver = makeChallengeDriver({
      snapshot: async () => {
        throw createChallengeError("Turnstile triggered", {
          provider: "cloudflare_turnstile",
          signal: ".cf-turnstile",
          url: currentUrl,
          title: "Security check",
          target: "browser:chrome:3",
          detectedAt: new Date(now).toISOString()
        });
      }
    });

    const router = new AnyRouter({
      now: () => now,
      challengeWebhookUrl: "https://hooks.example.com/challenge",
      challengeWebhookHost: "cortana",
      challengeWebhookFetch: mockFetch
    });
    router.registerDriver(driver);

    // First hit -> fires immediately
    const res1 = await router.snapshot("browser:chrome:3", { noCache: true });
    expect(res1.ok).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://hooks.example.com/challenge");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.body).toEqual({
      event: "challenge_detected",
      target: "browser:chrome:3",
      host: "cortana",
      provider: "cloudflare_turnstile",
      signal: ".cf-turnstile",
      url: "https://target.example.com/checkout",
      title: "Security check",
      message: "Turnstile triggered",
      timestamp: new Date(now).toISOString()
    });

    // Second hit 10s later on same target+url -> debounced (still 1 call)
    now += 10_000;
    await router.snapshot("browser:chrome:3", { noCache: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(1);

    // Different URL on same target -> NOT debounced (fires 2nd call)
    currentUrl = "https://target.example.com/login";
    await router.snapshot("browser:chrome:3", { noCache: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body.url).toBe("https://target.example.com/login");

    // Original URL after 30s window expires -> fires 3rd call
    currentUrl = "https://target.example.com/checkout";
    now += 25_000; // total elapsed since 1st hit = 35s >= 30s
    await router.snapshot("browser:chrome:3", { noCache: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(3);

    await router.close();

    // Unconfigured webhook -> zero fetch calls
    let silentCalled = false;
    const noWebhookRouter = new AnyRouter({
      challengeWebhookFetch: (async () => {
        silentCalled = true;
        return new Response("ok");
      }) as typeof fetch
    });
    noWebhookRouter.registerDriver(driver);
    const silentRes = await noWebhookRouter.snapshot("browser:chrome:3", { noCache: true });
    expect(silentRes.ok).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(silentCalled).toBe(false);
    await noWebhookRouter.close();
  });

  it("never blocks or fails main response when webhook rejects or hangs past timeout", async () => {
    let aborted = false;
    const hangingFetch: typeof fetch = ((_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      })) as typeof fetch;

    const failingFetch: typeof fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;

    const driver = makeChallengeDriver({
      snapshot: async () => {
        throw createChallengeError("Captcha wall", {
          provider: "hcaptcha",
          signal: ".h-captcha",
          url: "https://example.com/form",
          title: "Verify",
          target: "browser:chrome:1"
        });
      }
    });

    // 1. Immediate rejection must not break or delay return
    const routerFail = new AnyRouter({
      challengeWebhookUrl: "http://127.0.0.1:1/dead",
      challengeWebhookFetch: failingFetch
    });
    routerFail.registerDriver(driver);
    const startedFail = Date.now();
    const resFail = await routerFail.snapshot("browser:chrome:1", { noCache: true });
    expect(resFail.ok).toBe(false);
    expect(Date.now() - startedFail).toBeLessThan(200);
    await routerFail.close();

    // 2. Hanging webhook must return immediately and abort after timeout
    const routerHang = new AnyRouter({
      challengeWebhookUrl: "http://127.0.0.1:9/hang",
      challengeWebhookFetch: hangingFetch,
      challengeWebhookTimeoutMs: 40
    });
    routerHang.registerDriver(driver);
    const startedHang = Date.now();
    const resHang = await routerHang.snapshot("browser:chrome:1", { noCache: true });
    expect(resHang.ok).toBe(false);
    expect(Date.now() - startedHang).toBeLessThan(35);
    await new Promise((r) => setTimeout(r, 80));
    expect(aborted).toBe(true);
    await routerHang.close();
  });
});
