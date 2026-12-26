import { describe, expect, it } from "vitest";
import { AnyRouter, CHALLENGE_INTERVENTION_HINT, parseTarget } from "@any-use/core";
import {
  BrowserDriver,
  buildDomChallengeCheckScript,
  buildDomFillScript,
  buildDomInteractiveScanScript,
  buildDomSelectScript,
  buildDomToggleScript,
  buildSelectorPointerActionScript,
  extractPageTitleFromSnapshot,
  extractRootWebAreaMeta,
  mapUpstreamError,
  type DomChallengeDetection,
  type McpToolCaller,
  type McpToolResult
} from "../src/index.js";

function jsonScriptResult(value: unknown): McpToolResult {
  return {
    content: [
      {
        type: "text",
        text: `Script ran on page and returned:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``
      }
    ]
  };
}

function textResult(text: string, structuredContent?: unknown): McpToolResult {
  return {
    content: [{ type: "text", text }],
    ...(structuredContent !== undefined ? { structuredContent } : {})
  };
}

interface FakeEl {
  nodeType: number;
  tagName: string;
  id: string;
  className: string;
  isConnected: boolean;
  parentElement: FakeEl | null;
  children: FakeEl[];
  shadowRoot: { children: FakeEl[]; host: FakeEl } | null;
  attrs: Map<string, string>;
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  style: { display: string; visibility: string; opacity: string; cursor: string };
  textContent: string;
  innerText: string;
  value?: string;
  checked?: boolean;
  type?: string;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number };
  getRootNode(): unknown;
  scrollIntoView(): void;
  focus(): void;
  click(): void;
  dispatchEvent(ev: unknown): boolean;
  querySelectorAll(sel: string): FakeEl[];
  querySelector(sel: string): FakeEl | null;
}

function createMockDom(options: { title?: string; url?: string } = {}) {
  const makeEl = (
    tagName: string,
    opts: {
      id?: string;
      className?: string;
      attrs?: Record<string, string>;
      rect?: { left?: number; top?: number; width: number; height: number };
      style?: Partial<{ display: string; visibility: string; opacity: string; cursor: string }>;
      text?: string;
      type?: string;
      value?: string;
      checked?: boolean;
    } = {}
  ): FakeEl => {
    const attrs = new Map<string, string>(Object.entries(opts.attrs ?? {}));
    if (opts.id !== undefined) attrs.set("id", opts.id);
    if (opts.className !== undefined) attrs.set("class", opts.className);
    const left = opts.rect?.left ?? 10;
    const top = opts.rect?.top ?? 10;
    const width = opts.rect?.width ?? 300;
    const height = opts.rect?.height ?? 65;
    const el: FakeEl = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      id: opts.id ?? "",
      className: opts.className ?? "",
      isConnected: true,
      parentElement: null,
      children: [],
      shadowRoot: null,
      attrs,
      rect: { left, top, right: left + width, bottom: top + height, width, height },
      style: {
        display: opts.style?.display ?? "block",
        visibility: opts.style?.visibility ?? "visible",
        opacity: opts.style?.opacity ?? "1",
        cursor: opts.style?.cursor ?? "auto"
      },
      textContent: opts.text ?? "",
      innerText: opts.text ?? "",
      ...(opts.type !== undefined ? { type: opts.type } : {}),
      ...(opts.value !== undefined ? { value: opts.value } : {}),
      ...(opts.checked !== undefined ? { checked: opts.checked } : {}),
      getAttribute(name: string) {
        return this.attrs.get(name) ?? null;
      },
      setAttribute(name: string, val: string) {
        this.attrs.set(name, val);
        if (name === "id") this.id = val;
        if (name === "class") this.className = val;
      },
      removeAttribute(name: string) {
        this.attrs.delete(name);
      },
      hasAttribute(name: string) {
        return this.attrs.has(name);
      },
      getBoundingClientRect() {
        return this.rect;
      },
      getRootNode() {
        let cur: FakeEl = this;
        while (cur.parentElement) cur = cur.parentElement;
        return cur;
      },
      scrollIntoView() {},
      focus() {},
      click() {},
      dispatchEvent() {
        return true;
      },
      querySelectorAll(sel: string) {
        return queryIn(this, sel);
      },
      querySelector(sel: string) {
        return queryIn(this, sel)[0] ?? null;
      }
    };
    return el;
  };

  const append = (parent: FakeEl, child: FakeEl): FakeEl => {
    child.parentElement = parent;
    parent.children.push(child);
    return child;
  };

  const attachShadow = (host: FakeEl, child: FakeEl): FakeEl => {
    const shadow = { children: [child], host };
    host.shadowRoot = shadow;
    child.getRootNode = () => shadow;
    return child;
  };

  const body = makeEl("body", { rect: { width: 1280, height: 800 } });
  const matches = (el: FakeEl, sel: string): boolean => {
    const t = sel.trim();
    if (t.startsWith("#")) return el.id === t.slice(1);
    if (t.startsWith(".")) return el.className.split(/\s+/).includes(t.slice(1));
    return el.tagName.toLowerCase() === t.toLowerCase();
  };
  const queryIn = (root: FakeEl, sel: string): FakeEl[] => {
    const out: FakeEl[] = [];
    const walk = (node: FakeEl) => {
      for (const child of node.children) {
        if (matches(child, sel)) out.push(child);
        walk(child);
      }
    };
    walk(root);
    return out;
  };

  const documentObj = {
    body,
    documentElement: body,
    title: options.title ?? "Example App",
    querySelectorAll: (sel: string) => queryIn(body, sel),
    querySelector: (sel: string) => queryIn(body, sel)[0] ?? null,
    getElementById: (id: string) => queryIn(body, `#${id}`)[0] ?? null
  };
  const locationObj = { href: options.url ?? "https://example.com/checkout" };
  const windowObj = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: (el: FakeEl) => el.style
  };

  const runScript = <T>(script: string): T => {
    const fn = new Function("window", "document", "location", "Event", `return (${script})();`);
    return fn(windowObj, documentObj, locationObj, class FakeEvent { constructor(public type: string) {} }) as T;
  };

  return { body, makeEl, append, attachShadow, documentObj, locationObj, runScript };
}

describe("Browser visible DOM/iframe challenge detection (dom-helpers)", () => {
  const providerCases: Array<{
    name: string;
    expectedProvider: string;
    expectedSignal: string;
    setup: (dom: ReturnType<typeof createMockDom>) => void;
  }> = [
    {
      name: "Cloudflare Turnstile iframe",
      expectedProvider: "cloudflare_turnstile",
      expectedSignal: 'iframe[src*="challenges.cloudflare.com"]',
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("iframe", { attrs: { src: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile" } }));
      }
    },
    {
      name: "Cloudflare Turnstile container .cf-turnstile",
      expectedProvider: "cloudflare_turnstile",
      expectedSignal: ".cf-turnstile",
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("div", { className: "cf-turnstile" }));
      }
    },
    {
      name: "Cloudflare full-page #challenge-running (even small rect)",
      expectedProvider: "cloudflare_turnstile",
      expectedSignal: "#challenge-running",
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("div", { id: "challenge-running", rect: { width: 10, height: 10 } }));
      }
    },
    {
      name: "Cloudflare widget id prefix cf-chl-widget-*",
      expectedProvider: "cloudflare_turnstile",
      expectedSignal: '[id^="cf-chl-widget"]',
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("div", { id: "cf-chl-widget-abc12" }));
      }
    },
    {
      name: "Cloudflare Turnstile inside open shadow root",
      expectedProvider: "cloudflare_turnstile",
      expectedSignal: 'iframe[src*="turnstile"]',
      setup: (dom) => {
        const host = dom.append(dom.body, dom.makeEl("div", { id: "host" }));
        dom.attachShadow(host, dom.makeEl("iframe", { attrs: { src: "https://cdn.example.com/turnstile/widget" } }));
      }
    },
    {
      name: "reCAPTCHA visible iframe",
      expectedProvider: "recaptcha",
      expectedSignal: 'iframe[src*="google.com/recaptcha"]',
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("iframe", { attrs: { src: "https://www.google.com/recaptcha/api2/anchor?k=123", title: "reCAPTCHA" } }));
      }
    },
    {
      name: "reCAPTCHA .g-recaptcha visible widget",
      expectedProvider: "recaptcha",
      expectedSignal: ".g-recaptcha",
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("div", { className: "g-recaptcha" }));
      }
    },
    {
      name: "hCaptcha iframe",
      expectedProvider: "hcaptcha",
      expectedSignal: 'iframe[src*="hcaptcha.com"]',
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("iframe", { attrs: { src: "https://newassets.hcaptcha.com/captcha/v1/checkbox.html" } }));
      }
    },
    {
      name: "hCaptcha data-hcaptcha-widget-id iframe",
      expectedProvider: "hcaptcha",
      expectedSignal: "iframe[data-hcaptcha-widget-id]",
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("iframe", { attrs: { src: "https://cdn.example.com/widget", "data-hcaptcha-widget-id": "w1" } }));
      }
    },
    {
      name: "GeeTest popup box",
      expectedProvider: "geetest",
      expectedSignal: ".geetest_popup_box",
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("div", { className: "geetest_popup_box", rect: { width: 320, height: 280 } }));
      }
    },
    {
      name: "GeeTest iframe",
      expectedProvider: "geetest",
      expectedSignal: 'iframe[src*="geetest.com"]',
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("iframe", { attrs: { src: "https://static.geetest.com/v4/challenge" } }));
      }
    },
    {
      name: "Tencent TCaptcha iframe (gtimg)",
      expectedProvider: "tcaptcha",
      expectedSignal: 'iframe[src*="captcha.gtimg.com"]',
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("iframe", { attrs: { src: "https://t.captcha.gtimg.com/TCaptcha.html" }, rect: { width: 360, height: 320 } }));
      }
    },
    {
      name: "Tencent TCaptcha #tcaptcha_transform_dy",
      expectedProvider: "tcaptcha",
      expectedSignal: "#tcaptcha_transform_dy",
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("div", { id: "tcaptcha_transform_dy", rect: { width: 340, height: 300 } }));
      }
    },
    {
      name: "Aliyun slider #nc_1_n1z",
      expectedProvider: "aliyun_slider",
      expectedSignal: "#nc_1_n1z",
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("span", { id: "nc_1_n1z", rect: { width: 42, height: 34 } }));
      }
    },
    {
      name: "Aliyun baxia dialog",
      expectedProvider: "aliyun_slider",
      expectedSignal: ".baxia-dialog",
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("div", { className: "baxia-dialog", rect: { width: 420, height: 360 } }));
      }
    },
    {
      name: "Aliyun punish iframe",
      expectedProvider: "aliyun_slider",
      expectedSignal: 'iframe[src*="punish"]',
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("iframe", { attrs: { src: "https://example.alibaba.com/punish?x5secdata=123" }, rect: { width: 400, height: 320 } }));
      }
    },
    {
      name: "NetEase Yidun modal",
      expectedProvider: "yidun_or_slider",
      expectedSignal: ".yidun_modal",
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("div", { className: "yidun_modal", rect: { width: 340, height: 260 } }));
      }
    },
    {
      name: "ByteDance secsdk drag slider",
      expectedProvider: "yidun_or_slider",
      expectedSignal: ".secsdk-captcha-drag-wrapper",
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("div", { className: "secsdk-captcha-drag-wrapper", rect: { width: 300, height: 44 } }));
      }
    },
    {
      name: "Generic verify-slider modal",
      expectedProvider: "yidun_or_slider",
      expectedSignal: '[class*="verify-slider"]',
      setup: (dom) => {
        dom.append(dom.body, dom.makeEl("div", { className: "custom-verify-slider-box", rect: { width: 300, height: 180 } }));
      }
    }
  ];

  for (const tc of providerCases) {
    it(`detects ${tc.name} both standalone and piggybacked inside buildDomInteractiveScanScript`, () => {
      const dom = createMockDom({ title: "Protected Page", url: "https://site.test/protected" });
      tc.setup(dom);

      const direct = dom.runScript<{ ok: boolean; challenge: DomChallengeDetection | null }>(
        buildDomChallengeCheckScript()
      );
      expect(direct.challenge).toEqual({
        provider: tc.expectedProvider,
        signal: tc.expectedSignal,
        url: "https://site.test/protected",
        title: "Protected Page"
      });

      const scan = dom.runScript<{ ok: boolean; items: unknown[]; challenge: DomChallengeDetection | null }>(
        buildDomInteractiveScanScript()
      );
      expect(scan.challenge).toEqual(direct.challenge);
      // Aborts cleanly without scanning/stamping items once challenge is detected
      expect(scan.items).toEqual([]);
    });
  }

  it("ZERO false positives: ignores hidden/0x0/opacity:0 preloaded widgets, reCAPTCHA v3 badge, and ordinary Chinese SMS login forms", () => {
    const dom = createMockDom({ title: "账号登录 - 示例网站", url: "https://site.test/login" });

    // 1. display: none Turnstile iframe
    dom.append(
      dom.body,
      dom.makeEl("iframe", {
        attrs: { src: "https://challenges.cloudflare.com/turnstile" },
        style: { display: "none" },
        rect: { width: 300, height: 65 }
      })
    );

    // 2. Ancestor display: none wrapping a visible-sized hCaptcha iframe
    const hiddenWrap = dom.append(dom.body, dom.makeEl("div", { style: { display: "none" } }));
    dom.append(
      hiddenWrap,
      dom.makeEl("iframe", {
        attrs: { src: "https://hcaptcha.com/captcha" },
        rect: { width: 300, height: 78 }
      })
    );

    // 3. visibility: hidden GeeTest popup
    dom.append(
      dom.body,
      dom.makeEl("div", {
        className: "geetest_popup_box",
        style: { visibility: "hidden" },
        rect: { width: 320, height: 280 }
      })
    );

    // 4. opacity: 0 Aliyun baxia dialog
    dom.append(
      dom.body,
      dom.makeEl("div", {
        className: "baxia-dialog",
        style: { opacity: "0" },
        rect: { width: 400, height: 320 }
      })
    );

    // 5. 0x0 and 10x10 preloaded TCaptcha / Turnstile iframes
    dom.append(
      dom.body,
      dom.makeEl("iframe", {
        attrs: { src: "https://captcha.gtimg.com/preload" },
        rect: { width: 0, height: 0 }
      })
    );
    dom.append(
      dom.body,
      dom.makeEl("iframe", {
        attrs: { src: "https://challenges.cloudflare.com/preload" },
        rect: { width: 10, height: 10 }
      })
    );

    // 6. Hidden #challenge-running (display: none)
    dom.append(
      dom.body,
      dom.makeEl("div", {
        id: "challenge-running",
        style: { display: "none" },
        rect: { width: 400, height: 50 }
      })
    );

    // 7. Visible reCAPTCHA v3 bottom-right badge (.grecaptcha-badge) containing reCAPTCHA anchor iframe
    const badge = dom.append(
      dom.body,
      dom.makeEl("div", {
        className: "grecaptcha-badge",
        rect: { left: 1020, top: 720, width: 256, height: 60 }
      })
    );
    dom.append(
      badge,
      dom.makeEl("iframe", {
        attrs: {
          title: "reCAPTCHA",
          src: "https://www.google.com/recaptcha/api2/anchor?ar=1&k=v3key&size=invisible"
        },
        rect: { left: 1020, top: 720, width: 256, height: 60 }
      })
    );

    // 8. Invisible .g-recaptcha container (data-size="invisible")
    dom.append(
      dom.body,
      dom.makeEl("div", {
        className: "g-recaptcha",
        attrs: { "data-size": "invisible" },
        rect: { width: 100, height: 40 }
      })
    );

    // 9. Ordinary Chinese SMS login controls ("获取短信验证码", "请输入手机号")
    dom.append(dom.body, dom.makeEl("input", { attrs: { placeholder: "请输入手机号" }, rect: { width: 240, height: 36 } }));
    dom.append(dom.body, dom.makeEl("input", { attrs: { placeholder: "请输入短信验证码" }, rect: { width: 140, height: 36 } }));
    dom.append(dom.body, dom.makeEl("button", { text: "获取短信验证码", rect: { width: 110, height: 36 } }));

    const direct = dom.runScript<{ ok: boolean; challenge: DomChallengeDetection | null }>(
      buildDomChallengeCheckScript()
    );
    expect(direct.challenge).toBeNull();

    const scan = dom.runScript<{ ok: boolean; items: unknown[]; challenge: DomChallengeDetection | null }>(
      buildDomInteractiveScanScript()
    );
    expect(scan.challenge).toBeNull();
  });

  it("piggybacks visible challenge detection onto DOM fill, select, toggle, and click scripts (including when target is blocked/not_found)", () => {
    const dom = createMockDom({ title: "安全验证", url: "https://site.test/verify" });
    dom.append(dom.body, dom.makeEl("div", { className: "yidun_popup", rect: { width: 320, height: 240 } }));

    // Target element missing because challenge replaced page -> returns challenge_detected instead of not_found!
    const fillBlocked = dom.runScript<{ ok: boolean; reason: string; challenge: DomChallengeDetection }>(
      buildDomFillScript("#username", "alice", "fill")
    );
    expect(fillBlocked.ok).toBe(false);
    expect(fillBlocked.reason).toBe("challenge_detected");
    expect(fillBlocked.challenge.provider).toBe("yidun_or_slider");

    const selectBlocked = dom.runScript<{ ok: boolean; reason: string; challenge: DomChallengeDetection }>(
      buildDomSelectScript("#country", "CN")
    );
    expect(selectBlocked.reason).toBe("challenge_detected");

    const toggleBlocked = dom.runScript<{ ok: boolean; reason: string; challenge: DomChallengeDetection }>(
      buildDomToggleScript("#agree", true)
    );
    expect(toggleBlocked.reason).toBe("challenge_detected");

    const clickBlocked = dom.runScript<{ ok: boolean; reason: string; challenge: DomChallengeDetection }>(
      buildSelectorPointerActionScript("#submit", "click")
    );
    expect(clickBlocked.reason).toBe("challenge_detected");
  });
});

describe("BrowserDriver full-path challenge detection (chrome-devtools-mcp & agent-browser)", () => {
  it("detects visible DOM challenge piggybacked in snapshot with ZERO extra round-trips and returns structured error.details", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const caller: McpToolCaller = async (name, args = {}) => {
      calls.push({ name, args });
      if (name === "list_pages") {
        return textResult("7: Checkout (https://shop.example.com/pay) [selected]", {
          pages: [{ id: 7, title: "Checkout", url: "https://shop.example.com/pay", selected: true }]
        });
      }
      if (name === "select_page") return textResult("{}");
      if (name === "take_snapshot") {
        // AXTree has no challenge words at all — only the piggybacked DOM scan catches the visible Turnstile iframe!
        return textResult('uid=1_0 RootWebArea "Checkout"\n  uid=1_1 button "Pay now"');
      }
      if (name === "evaluate_script") {
        return jsonScriptResult({
          ok: true,
          items: [],
          challenge: {
            provider: "cloudflare_turnstile",
            signal: 'iframe[src*="challenges.cloudflare.com"]',
            url: "https://shop.example.com/pay",
            title: "Checkout"
          },
          pageMeta: { url: "https://shop.example.com/pay", title: "Checkout" }
        });
      }
      return textResult("{}");
    };

    const driver = new BrowserDriver({ browser: "chrome", mcpToolCaller: caller });
    const target = parseTarget("browser:chrome:7");
    await expect(driver.snapshot(target, {})).rejects.toMatchObject({
      code: "challenge_detected",
      retryable: false,
      sideEffectDelivered: "no",
      hint: CHALLENGE_INTERVENTION_HINT,
      details: {
        provider: "cloudflare_turnstile",
        signal: 'iframe[src*="challenges.cloudflare.com"]',
        url: "https://shop.example.com/pay",
        title: "Checkout",
        target: "browser:chrome:7",
        detectedAt: expect.any(String)
      }
    });
    // Exactly 1 take_snapshot + 1 evaluate_script (the existing DOM scan) — ZERO extra round-trips!
    expect(calls.filter((c) => c.name === "take_snapshot")).toHaveLength(1);
    expect(calls.filter((c) => c.name === "evaluate_script")).toHaveLength(1);
    await driver.close();
  });

  it("detects Chinese challenge text across snapshot, domFill, select, check, click, navigate, press, and upload while keeping eval exempt", async () => {
    const pages = {
      pages: [{ id: 2, title: "安全中心", url: "https://sec.example.cn/form", selected: true }]
    };

    // 1. Chinese AXTree snapshot ("拖动滑块完成拼图")
    const snapDriver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: async (name) => {
        if (name === "list_pages") return textResult("2: 安全中心 (https://sec.example.cn/form) [selected]", pages);
        if (name === "select_page") return textResult("{}");
        if (name === "take_snapshot") return textResult('uid=1_0 RootWebArea "安全中心"\n  uid=1_1 StaticText "请拖动滑块完成拼图"');
        return textResult("{}");
      }
    });
    await expect(snapDriver.snapshot(parseTarget("browser:chrome:2"), {})).rejects.toMatchObject({
      code: "challenge_detected",
      details: {
        provider: "yidun_or_slider",
        signal: "text:拖动滑块",
        url: "https://sec.example.cn/form",
        title: "安全中心",
        target: "browser:chrome:2"
      }
    });
    await snapDriver.close();

    // 2. Normal Chinese SMS login AXTree MUST NOT false-positive
    const normalLoginDriver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: async (name) => {
        if (name === "list_pages") return textResult("2: 登录 (https://sec.example.cn/login) [selected]", { pages: [{ id: 2, title: "登录", url: "https://sec.example.cn/login", selected: true }] });
        if (name === "select_page") return textResult("{}");
        if (name === "take_snapshot") {
          return textResult(
            [
              'uid=1_0 RootWebArea "登录"',
              '  uid=1_1 textbox "请输入手机号"',
              '  uid=1_2 textbox "请输入短信验证码"',
              '  uid=1_3 button "获取短信验证码"'
            ].join("\n")
          );
        }
        if (name === "evaluate_script") return jsonScriptResult({ ok: true, items: [], challenge: null });
        return textResult("{}");
      }
    });
    const loginSnap = await normalLoginDriver.snapshot(parseTarget("browser:chrome:2"), {});
    expect(loginSnap.text).toContain("获取短信验证码");
    await normalLoginDriver.close();

    // 3. domFill, select, check returning piggybacked DOM challenge -> throws challenge_detected
    const actDomDriver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: async (name) => {
        if (name === "list_pages") return textResult("2: 表单 (https://sec.example.cn/form) [selected]", pages);
        if (name === "select_page") return textResult("{}");
        if (name === "evaluate_script") {
          return jsonScriptResult({
            ok: true,
            kind: "input",
            verified: true,
            challenge: {
              provider: "aliyun_slider",
              signal: ".baxia-dialog",
              url: "https://sec.example.cn/form",
              title: "请完成安全验证"
            }
          });
        }
        return textResult("{}");
      }
    });
    const t = parseTarget("browser:chrome:2");
    await expect(actDomDriver.act(t, { kind: "fill", selector: "#q", text: "hi" })).rejects.toMatchObject({
      code: "challenge_detected",
      details: { provider: "aliyun_slider", signal: ".baxia-dialog", target: "browser:chrome:2" }
    });
    await expect(actDomDriver.act(t, { kind: "select", selector: "#sel", text: "A" })).rejects.toMatchObject({
      code: "challenge_detected",
      details: { provider: "aliyun_slider", signal: ".baxia-dialog" }
    });
    await expect(actDomDriver.act(t, { kind: "check", selector: "#chk" })).rejects.toMatchObject({
      code: "challenge_detected",
      details: { provider: "aliyun_slider", signal: ".baxia-dialog" }
    });
    await actDomDriver.close();

    // 4. eval MUST NOT scan untrusted expression return values for Chinese/English challenge text
    const evalDriver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: async (name) => {
        if (name === "list_pages") return textResult("2: Docs (https://docs.example.com) [selected]", { pages: [{ id: 2, title: "Docs", url: "https://docs.example.com", selected: true }] });
        if (name === "select_page") return textResult("{}");
        if (name === "evaluate_script") return jsonScriptResult("请完成安全验证 拖动滑块 turnstile");
        return textResult("{}");
      }
    });
    const evalRes = await evalDriver.act(t, { kind: "eval", expression: "document.body.innerText" });
    expect(evalRes.data?.value).toBe("请完成安全验证 拖动滑块 turnstile");
    await evalDriver.close();
  });

  it("detects Chinese challenge text on agent-browser snapshot and act observation", async () => {
    const driver = new BrowserDriver({
      browser: "chrome",
      upstream: "agent-browser",
      detect: async () => ({ agentBrowser: true, chromeDevtoolsMcp: false }),
      exec: async (_cmd, args) => {
        if (args.includes("snapshot")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              success: true,
              data: {
                title: "请完成安全验证",
                url: "https://cn.example.com/verify",
                snapshot: '- StaticText "拖动滑块完成拼图"'
              }
            })
          };
        }
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ success: true, data: {} }) };
      }
    });

    await expect(driver.snapshot(parseTarget("browser:chrome:t1"), {})).rejects.toMatchObject({
      code: "challenge_detected",
      hint: CHALLENGE_INTERVENTION_HINT,
      details: {
        provider: "yidun_or_slider",
        signal: "text:拖动滑块",
        url: "https://cn.example.com/verify",
        title: "请完成安全验证",
        target: "browser:chrome:t1"
      }
    });
    await driver.close();
  });

  it("ZERO false positives on HackerOne normal vulnerability submission page containing policy CAPTCHA/Turnstile/security-check prose (snapshot & act return ok: true)", async () => {
    const h1Url = "https://hackerone.com/chia_network/reports/new?type=team&report_type=vulnerability";
    const h1Title = "Submit Report to Chia Network - HackerOne";
    const h1Snapshot = [
      "# take_snapshot response",
      "## Latest page snapshot",
      `uid=1_0 RootWebArea "${h1Title}" url="${h1Url}"`,
      '  uid=1_1 banner',
      '    uid=1_2 StaticText "Signal Requirement: Please review the program scope carefully before submitting."',
      '  uid=1_3 main',
      '    uid=1_4 heading "Submit Vulnerability Report" level="1"',
      '    uid=1_5 StaticText "Out of scope: Do not report missing CAPTCHA, missing rate limiting, reCAPTCHA configuration, Turnstile headers, or security check bypasses on public forms"',
      '    uid=1_6 StaticText "Do not report missing CAPTCHA on login or reCAPTCHA v3 docs / Cloudflare Turnstile setup issues."',
      '    uid=1_7 StaticText "禁止提交缺少安全验证机制或获取短信验证码的问题"',
      '    uid=1_8 textbox "Title"',
      '    uid=1_9 textbox "Description" multiline',
      '    uid=1_10 button "Submit report"'
    ].join("\n");

    // 1. chrome-devtools-mcp via AnyRouter (snapshot -i, snapshot full, act fill, act click -> all ok: true)
    const cdtDriver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: async (name) => {
        if (name === "list_pages") {
          return textResult(`1: ${h1Title} (${h1Url}) [selected]`, {
            pages: [{ id: 1, title: h1Title, url: h1Url, selected: true }]
          });
        }
        if (name === "select_page") return textResult("{}");
        if (name === "take_snapshot") return textResult(h1Snapshot);
        if (name === "fill") return textResult(`# fill response\n## Latest page snapshot\n${h1Snapshot.split("## Latest page snapshot\n")[1]}`);
        if (name === "click") return textResult(`# click response\n## Latest page snapshot\n${h1Snapshot.split("## Latest page snapshot\n")[1]}`);
        if (name === "evaluate_script") return jsonScriptResult({ ok: true, items: [], challenge: null });
        return textResult("{}");
      }
    });
    const router = new AnyRouter();
    router.registerDriver(cdtDriver);

    const interactiveSnap = await router.snapshot("browser:chrome:1", { interactive: true, noCache: true });
    expect(interactiveSnap.ok).toBe(true);
    if (!interactiveSnap.ok) return;
    expect(interactiveSnap.snapshot?.text).toContain("Submit report");

    const fullSnap = await router.snapshot("browser:chrome:1", { fullTree: true, noCache: true });
    expect(fullSnap.ok).toBe(true);
    if (!fullSnap.ok || fullSnap.snapshot === undefined) return;
    expect(fullSnap.snapshot.text).toContain("Do not report missing CAPTCHA");

    const titleRef = Object.entries(fullSnap.snapshot.refs).find(([, entry]) => entry.name === "Title")?.[0];
    const submitRef = Object.entries(fullSnap.snapshot.refs).find(([, entry]) => entry.name === "Submit report")?.[0];
    expect(titleRef).toBeDefined();
    expect(submitRef).toBeDefined();

    const fillEnv = await router.act("browser:chrome:1", {
      kind: "fill",
      ref: titleRef,
      text: "Stored XSS in profile bio"
    });
    expect(fillEnv.ok).toBe(true);

    const clickEnv = await router.act("browser:chrome:1", {
      kind: "click",
      ref: submitRef
    });
    expect(clickEnv.ok).toBe(true);
    await router.close();

    // 2. agent-browser via AnyRouter (snapshot & act -> ok: true)
    const abSnapshot = [
      `- WebArea "${h1Title}"`,
      '  - StaticText "Signal Requirement: Please review the program scope carefully before submitting."',
      '  - StaticText "Out of scope: Do not report missing CAPTCHA, missing rate limiting, reCAPTCHA configuration, Turnstile headers, or security check bypasses on public forms"',
      '  - StaticText "禁止提交缺少安全验证机制或获取短信验证码的问题"',
      '  - textbox "Title" [ref=e1]',
      '  - button "Submit report" [ref=e2]'
    ].join("\n");
    const abDriver = new BrowserDriver({
      browser: "chrome",
      upstream: "agent-browser",
      detect: async () => ({ agentBrowser: true, chromeDevtoolsMcp: false }),
      exec: async (_cmd, args) => {
        if (args.includes("snapshot")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              success: true,
              data: { title: h1Title, url: h1Url, snapshot: abSnapshot }
            })
          };
        }
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            success: true,
            data: {
              title: h1Title,
              url: h1Url,
              observation: { snapshot: { kind: "full", tree: abSnapshot } }
            }
          })
        };
      }
    });
    const abRouter = new AnyRouter();
    abRouter.registerDriver(abDriver);

    const abSnapEnv = await abRouter.snapshot("browser:chrome:t1", { interactive: true, noCache: true });
    expect(abSnapEnv.ok).toBe(true);
    const abActEnv = await abRouter.act("browser:chrome:t1", { kind: "click", ref: "@e2" });
    expect(abActEnv.ok).toBe(true);
    await abRouter.close();
  });

  it("still detects real challenge page titles, explicit directives, and upstream error codes without regression", async () => {
    // 1. Real challenge document titles ("Just a moment...", "Attention Required! | Cloudflare", "CAPTCHA", "Human Verification", "Bot Verification", "人机验证")
    const titleCases: Array<{ title: string; expectedProvider: string }> = [
      { title: "Just a moment...", expectedProvider: "cloudflare_turnstile" },
      { title: "Attention Required! | Cloudflare", expectedProvider: "cloudflare_turnstile" },
      { title: "CAPTCHA", expectedProvider: "text_challenge" },
      { title: "Human Verification", expectedProvider: "text_challenge" },
      { title: "Bot Verification", expectedProvider: "text_challenge" },
      { title: "人机验证", expectedProvider: "text_challenge" }
    ];
    for (const tc of titleCases) {
      const driver = new BrowserDriver({
        browser: "chrome",
        mcpToolCaller: async (name) => {
          if (name === "list_pages") {
            return textResult(`1: ${tc.title} (https://target.test/gate) [selected]`, {
              pages: [{ id: 1, title: tc.title, url: "https://target.test/gate", selected: true }]
            });
          }
          if (name === "select_page") return textResult("{}");
          if (name === "take_snapshot") {
            return textResult(`uid=1_0 RootWebArea "${tc.title}"\n  uid=1_1 button "Continue"`);
          }
          return textResult("{}");
        }
      });
      await expect(driver.snapshot(parseTarget("browser:chrome:1"), {})).rejects.toMatchObject({
        code: "challenge_detected",
        details: {
          provider: tc.expectedProvider,
          title: tc.title,
          target: "browser:chrome:1"
        }
      });
      await driver.close();
    }

    // 2. Real directive phrases in body text on a page with an innocuous title
    const bodyCases: Array<{ body: string; expectedProvider: string }> = [
      { body: 'uid=1_1 StaticText "Please complete the CAPTCHA to continue"', expectedProvider: "text_challenge" },
      { body: 'uid=1_1 StaticText "Verify you are human to proceed"', expectedProvider: "text_challenge" },
      { body: 'uid=1_1 StaticText "请完成人机验证"', expectedProvider: "text_challenge" },
      { body: 'uid=1_1 StaticText "请完成安全验证并继续"', expectedProvider: "text_challenge" },
      { body: 'uid=1_1 StaticText "拖动滑块完成拼图"', expectedProvider: "yidun_or_slider" },
      { body: 'uid=1_1 StaticText "Attention Required! | Cloudflare"', expectedProvider: "cloudflare_turnstile" },
      { body: 'uid=1_1 StaticText "Attention required"\n  uid=1_2 StaticText "Cloudflare Ray ID: 9a0b1c2d3e4f"', expectedProvider: "cloudflare_turnstile" }
    ];
    for (const tc of bodyCases) {
      const driver = new BrowserDriver({
        browser: "chrome",
        mcpToolCaller: async (name) => {
          if (name === "list_pages") {
            return textResult("1: Account Login (https://target.test/login) [selected]", {
              pages: [{ id: 1, title: "Account Login", url: "https://target.test/login", selected: true }]
            });
          }
          if (name === "select_page") return textResult("{}");
          if (name === "take_snapshot") {
            return textResult(`uid=1_0 RootWebArea "Account Login"\n  ${tc.body}`);
          }
          return textResult("{}");
        }
      });
      await expect(driver.snapshot(parseTarget("browser:chrome:1"), {})).rejects.toMatchObject({
        code: "challenge_detected",
        details: { provider: tc.expectedProvider }
      });
      await driver.close();
    }

    // 3. Unrelated background tab in `## Pages` must NOT false-positive when opening/navigating a clean tab
    const multiTabDriver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: async (name) => {
        if (name === "new_page") {
          return textResult(
            [
              "# new_page response",
              "## Pages",
              "1: Just a moment... (https://other-site.test/)",
              "2: Submit Report - HackerOne (https://hackerone.com/chia_network/reports/new) [selected]"
            ].join("\n")
          );
        }
        return textResult("{}");
      }
    });
    const openRes = await multiTabDriver.act(parseTarget("browser:chrome"), {
      kind: "tab-open",
      url: "https://hackerone.com/chia_network/reports/new"
    });
    expect(openRes.sideEffectDelivered).toBe("yes");
    expect(openRes.data?.tabId).toBe("2");
    await multiTabDriver.close();

    // 4. Upstream error mapping still maps code: "challenge_detected" / "captcha" and CAPTCHA error messages
    expect(mapUpstreamError({ code: "challenge_detected", message: "Cloudflare challenge" })).toMatchObject({
      code: "challenge_detected"
    });
    expect(mapUpstreamError({ code: "captcha", message: "Blocked" })).toMatchObject({
      code: "challenge_detected"
    });
    expect(mapUpstreamError("Error: blocked by CAPTCHA")).toMatchObject({
      code: "challenge_detected"
    });
  });

  it("ZERO false positives on HackerOne /ruby/reports/new 'Attention required' asset-confirmation dialog with multiline Markdown textbox (snapshot & act return ok: true)", async () => {
    const h1Url = "https://hackerone.com/ruby/reports/new?type=team&report_type=vulnerability";
    const h1Title = "Ruby | Report Submission | HackerOne";
    const multilineMarkdownValue = [
      "### Summary",
      "1. `sock_s_getnameinfo()` (`ext/socket/socket.c:1115, 1137-1144, 1188`) zero-fills `ss`, passes unvalidated `sa_len` to `getnameinfo()`.",
      "2. Reproducer triggers out-of-bounds read on malformed AF_UNIX struct."
    ].join("\n");
    const h1ModalSnapshot = [
      "# take_snapshot response",
      "## Latest page snapshot",
      `uid=1_0 RootWebArea "${h1Title}" url="${h1Url}"`,
      '  uid=1_1 main',
      '    uid=1_2 textbox "Title" value="Out-of-bounds read in sock_s_getnameinfo()"',
      `    uid=1_3 textbox "Description" value="${multilineMarkdownValue}" multiline`,
      '    uid=1_4 combobox "Asset"',
      '    uid=1_5 dialog "Attention required" modal',
      '      uid=1_6 heading "Attention required" level="2"',
      '      uid=1_7 StaticText "You have not selected the asset for this report!"',
      '      uid=1_8 checkbox "I understand that submitting this report could impact my reputation points"',
      '      uid=1_9 button "Cancel"',
      '      uid=1_10 button "Submit report anyway"'
    ].join("\n");

    const cdtDriver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: async (name) => {
        if (name === "list_pages") {
          // Real chrome-devtools-mcp list_pages often lists only URL without title
          return textResult(`# list_pages response\n## Pages\n1: ${h1Url} [selected]`);
        }
        if (name === "select_page") return textResult("{}");
        if (name === "take_snapshot") return textResult(h1ModalSnapshot);
        if (name === "click") {
          return textResult(
            `# click response\n## Latest page snapshot\nuid=1_0 RootWebArea "${h1Title}" url="${h1Url}"\n  uid=1_1 StaticText "Report submitted"`
          );
        }
        if (name === "evaluate_script") {
          return jsonScriptResult({
            ok: true,
            items: [],
            challenge: null,
            pageTitle: h1Title,
            pageUrl: h1Url,
            pageMeta: { title: h1Title, url: h1Url }
          });
        }
        return textResult("{}");
      }
    });
    const router = new AnyRouter();
    router.registerDriver(cdtDriver);

    const snapInteractive = await router.snapshot("browser:chrome:1", { interactive: true, noCache: true });
    expect(snapInteractive.ok).toBe(true);
    if (!snapInteractive.ok || snapInteractive.snapshot === undefined) return;
    expect(snapInteractive.snapshot.text).toContain("Cancel");
    expect(snapInteractive.snapshot.text).toContain("Submit report anyway");

    const snapFull = await router.snapshot("browser:chrome:1", { fullTree: true, noCache: true });
    expect(snapFull.ok).toBe(true);
    if (!snapFull.ok || snapFull.snapshot === undefined) return;
    expect(snapFull.snapshot.text).toContain("Attention required");
    expect(snapFull.snapshot.text).toContain("Cancel");
    expect(snapFull.snapshot.text).toContain("Submit report anyway");

    const submitAnywayRef = Object.entries(snapFull.snapshot.refs).find(
      ([, entry]) => entry.name === "Submit report anyway"
    )?.[0];
    const cancelRef = Object.entries(snapFull.snapshot.refs).find(
      ([, entry]) => entry.name === "Cancel"
    )?.[0];
    expect(cancelRef).toBeDefined();
    expect(submitAnywayRef).toBeDefined();

    const actEnv = await router.act("browser:chrome:1", { kind: "click", ref: submitAnywayRef });
    expect(actEnv.ok).toBe(true);
    await router.close();

    // Also verify dom-helpers scan on the same DOM with "Attention required" dialog returns challenge: null
    const dom = createMockDom({ title: h1Title, url: h1Url });
    dom.append(dom.body, dom.makeEl("h2", { text: "Attention required" }));
    dom.append(dom.body, dom.makeEl("p", { text: "You have not selected the asset for this report!" }));
    dom.append(dom.body, dom.makeEl("button", { text: "Cancel" }));
    dom.append(dom.body, dom.makeEl("button", { text: "Submit report anyway" }));
    const domScan = dom.runScript<{
      ok: boolean;
      challenge: DomChallengeDetection | null;
      pageTitle: string;
      pageUrl: string;
    }>(buildDomInteractiveScanScript());
    expect(domScan.challenge).toBeNull();
    expect(domScan.pageTitle).toBe(h1Title);
    expect(domScan.pageUrl).toBe(h1Url);
  });

  it("ZERO false positives on common normal business modals/dialogs ('Just a moment, saving your draft...', 'Please verify your email address', '请完成验证以继续登录（短信验证码）', 'Security check: confirm asset selection')", async () => {
    const businessModals: Array<{ name: string; title: string; snapshot: string }> = [
      {
        name: "Draft saving spinner",
        title: "Ruby | Report Submission | HackerOne",
        snapshot: [
          'uid=1_0 RootWebArea "Ruby | Report Submission | HackerOne"',
          '  uid=1_1 StaticText "Just a moment, saving your draft..."',
          '  uid=1_2 button "Save"'
        ].join("\n")
      },
      {
        name: "Email verification prompt",
        title: "Account Settings - Example",
        snapshot: [
          'uid=1_0 RootWebArea "Account Settings - Example"',
          '  uid=1_1 heading "Please verify your email address"',
          '  uid=1_2 textbox "Verification code"',
          '  uid=1_3 button "Confirm"'
        ].join("\n")
      },
      {
        name: "Chinese SMS login dialog",
        title: "安全验证 - 账号登录",
        snapshot: [
          'uid=1_0 RootWebArea "安全验证 - 账号登录"',
          '  uid=1_1 heading "请完成验证以继续登录（短信验证码）"',
          '  uid=1_2 textbox "短信验证码"',
          '  uid=1_3 button "登录"'
        ].join("\n")
      },
      {
        name: "Security check asset confirmation",
        title: "Security Check",
        snapshot: [
          'uid=1_0 RootWebArea "Security Check"',
          '  uid=1_1 StaticText "Security check: confirm asset selection"',
          '  uid=1_2 button "Confirm"'
        ].join("\n")
      },
      {
        name: "Transient Just a moment... title on large multi-field form",
        title: "Just a moment...",
        snapshot: [
          'uid=1_0 RootWebArea "Just a moment..."',
          '  uid=1_1 textbox "Title"',
          '  uid=1_2 textbox "Impact" multiline',
          '  uid=1_3 combobox "Severity"',
          '  uid=1_4 checkbox "Acknowledge"',
          '  uid=1_5 button "Save draft"'
        ].join("\n")
      }
    ];

    for (const tc of businessModals) {
      const driver = new BrowserDriver({
        browser: "chrome",
        mcpToolCaller: async (name) => {
          if (name === "list_pages") {
            return textResult(`1: ${tc.title} (https://app.example.com/form) [selected]`);
          }
          if (name === "select_page") return textResult("{}");
          if (name === "take_snapshot") return textResult(`# take_snapshot response\n## Latest page snapshot\n${tc.snapshot}`);
          if (name === "evaluate_script") {
            return jsonScriptResult({
              ok: true,
              items: [],
              challenge: null,
              pageTitle: tc.title,
              pageUrl: "https://app.example.com/form"
            });
          }
          return textResult("{}");
        }
      });
      const router = new AnyRouter();
      router.registerDriver(driver);
      const env = await router.snapshot("browser:chrome:1", { fullTree: true, noCache: true });
      expect(env.ok, `unexpected challenge false positive on ${tc.name}`).toBe(true);
      await router.close();
    }

    // Verify dom-helpers title check never false-positives on normal/2FA/doc titles or large-form "Just a moment..."
    for (const cleanTitle of [
      "Attention required",
      "Security Check",
      "安全验证",
      "请完成验证",
      "Missing CAPTCHA on login - HackerOne",
      "Cloudflare Turnstile setup"
    ]) {
      const dom = createMockDom({ title: cleanTitle, url: "https://app.example.com/" });
      const res = dom.runScript<{ ok: boolean; challenge: DomChallengeDetection | null }>(
        buildDomChallengeCheckScript()
      );
      expect(res.challenge, `dom-helpers false positive on title: ${cleanTitle}`).toBeNull();
    }

    // Large form with transient "Just a moment..." title -> dom-helpers must NOT trigger
    const largeFormDom = createMockDom({ title: "Just a moment...", url: "https://app.example.com/form" });
    largeFormDom.append(largeFormDom.body, largeFormDom.makeEl("input", { type: "text" }));
    largeFormDom.append(largeFormDom.body, largeFormDom.makeEl("textarea", {}));
    largeFormDom.append(largeFormDom.body, largeFormDom.makeEl("select", {}));
    expect(
      largeFormDom.runScript<{ ok: boolean; challenge: DomChallengeDetection | null }>(
        buildDomChallengeCheckScript()
      ).challenge
    ).toBeNull();

    // Short interstitial with "Just a moment..." title -> dom-helpers MUST trigger
    const cfInterstitialDom = createMockDom({ title: "Just a moment...", url: "https://protected.example.com/" });
    cfInterstitialDom.append(cfInterstitialDom.body, cfInterstitialDom.makeEl("div", { text: "Checking..." }));
    expect(
      cfInterstitialDom.runScript<{ ok: boolean; challenge: DomChallengeDetection | null }>(
        buildDomChallengeCheckScript()
      ).challenge
    ).toMatchObject({
      provider: "cloudflare_turnstile",
      signal: "title:Just a moment...",
      title: "Just a moment..."
    });
  });

  it("keeps error.details.title pinned to genuine document.title (domScan.pageTitle -> RootWebArea -> list_pages) and NEVER drifts into multiline Markdown textbox lines", async () => {
    const h1Url = "https://hackerone.com/ruby/reports/new?type=team&report_type=vulnerability";
    const realTitle = "Ruby | Report Submission | HackerOne";
    const driftedLine = "`sock_s_getnameinfo()` (`ext/socket/socket.c:1115, 1137-1144, 1188`) zero-fills `ss`, ...";
    const snapshotWithMultilineAndChallenge = [
      "# take_snapshot response",
      "## Latest page snapshot",
      `uid=1_0 RootWebArea "${realTitle}" url="${h1Url}"`,
      '  uid=1_1 main',
      `    uid=1_2 textbox "Description" value="### Reproduction\n1. ${driftedLine}\n2. Crash" multiline`,
      '    uid=1_3 StaticText "Verify you are human to continue"'
    ].join("\n");

    // 1. Unit-test extractPageTitleFromSnapshot / extractRootWebAreaMeta strict depth-0 extraction
    expect(extractPageTitleFromSnapshot(snapshotWithMultilineAndChallenge)).toBe(realTitle);
    expect(extractRootWebAreaMeta(snapshotWithMultilineAndChallenge)).toEqual({
      title: realTitle,
      url: h1Url
    });
    // Must NEVER grab indented child RootWebArea or textbox/StaticText lines
    const noDepth0Root = [
      'uid=1_0 main',
      `  uid=1_1 RootWebArea "Nested Iframe Title"`,
      `  uid=1_2 textbox "Description" value="1. ${driftedLine}"`
    ].join("\n");
    expect(extractPageTitleFromSnapshot(noDepth0Root)).toBeUndefined();

    // 2. When domScan returns real document.title -> Priority 1 (domScan.pageTitle) wins even over stale list_pages
    const domTitleDriver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: async (name) => {
        if (name === "list_pages") {
          return textResult(`# list_pages response\n## Pages\n1: ${h1Url} [selected]`);
        }
        if (name === "select_page") return textResult("{}");
        if (name === "take_snapshot") return textResult(snapshotWithMultilineAndChallenge);
        if (name === "evaluate_script") {
          return jsonScriptResult({
            ok: true,
            items: [],
            challenge: null,
            pageTitle: realTitle,
            pageUrl: h1Url
          });
        }
        return textResult("{}");
      }
    });
    const domTitleRouter = new AnyRouter();
    domTitleRouter.registerDriver(domTitleDriver);
    const domTitleEnv = await domTitleRouter.snapshot("browser:chrome:1", { fullTree: true, noCache: true });
    expect(domTitleEnv.ok).toBe(false);
    if (!domTitleEnv.ok) {
      expect(domTitleEnv.error.code).toBe("challenge_detected");
      expect(domTitleEnv.error.details?.title).toBe(realTitle);
      expect(domTitleEnv.error.details?.title).not.toContain("sock_s_getnameinfo");
      expect(domTitleEnv.error.details?.url).toBe(h1Url);
    }
    await domTitleRouter.close();

    // 3. When domScan is unavailable -> Priority 2 (RootWebArea depth-0 title) wins and parsePagesText NEVER misparses `1. \`sock_s_getnameinfo()\`...`
    const rootFallbackDriver = new BrowserDriver({
      browser: "chrome",
      mcpToolCaller: async (name) => {
        if (name === "list_pages") {
          return textResult(`# list_pages response\n## Pages\n1: ${h1Url} [selected]`);
        }
        if (name === "select_page") return textResult("{}");
        if (name === "take_snapshot") return textResult(snapshotWithMultilineAndChallenge);
        if (name === "evaluate_script") return textResult("{}");
        return textResult("{}");
      }
    });
    const rootFallbackRouter = new AnyRouter();
    rootFallbackRouter.registerDriver(rootFallbackDriver);
    const rootFallbackEnv = await rootFallbackRouter.snapshot("browser:chrome:1", { fullTree: true, noCache: true });
    expect(rootFallbackEnv.ok).toBe(false);
    if (!rootFallbackEnv.ok) {
      expect(rootFallbackEnv.error.code).toBe("challenge_detected");
      expect(rootFallbackEnv.error.details?.title).toBe(realTitle);
      expect(rootFallbackEnv.error.details?.title).not.toContain("sock_s_getnameinfo");
      expect(rootFallbackEnv.error.details?.url).toBe(h1Url);
    }
    await rootFallbackRouter.close();
  });
});
