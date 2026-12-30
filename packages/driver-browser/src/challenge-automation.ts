import { AnyError, type BrowserTarget } from "@any-use/core";
import type { AgentBrowserUpstream } from "./agent-browser.js";
import type { ChromeDevtoolsMcpUpstream } from "./chrome-devtools-mcp.js";
import { buildDomChallengeCheckScript } from "./dom-helpers.js";
import { buildHumanizedDragPath, type DragPoint } from "./mouse-trajectory.js";

type BrowserAdapter = AgentBrowserUpstream | ChromeDevtoolsMcpUpstream;

export interface ChallengeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ChallengeImageCandidate {
  selector?: string;
  src?: string;
  dataUrl?: string;
  rect?: ChallengeRect;
}

export interface ChallengeInputCandidate {
  selector: string;
  type: string;
  rect?: ChallengeRect;
}

export interface ChallengeButtonCandidate {
  selector: string;
  label: string;
  rect?: ChallengeRect;
}

export interface ChallengeSliderCandidate {
  handleSelector?: string;
  handleRect?: ChallengeRect;
}

export interface ChallengeWidgetCandidate {
  kind?: string;
  selector: string;
  siteKey?: string;
  rect?: ChallengeRect;
}

export interface ChallengeFrameCandidate {
  selector?: string;
  src?: string;
  title?: string;
  rect?: ChallengeRect;
}

export interface ChallengePageInspection {
  url: string;
  title: string;
  viewport?: { width: number; height: number; devicePixelRatio: number };
  userAgent?: string;
  language?: string;
  bodyText?: string;
  challenge: unknown | null;
  images: ChallengeImageCandidate[];
  inputs: ChallengeInputCandidate[];
  buttons: ChallengeButtonCandidate[];
  sliders: ChallengeSliderCandidate[];
  widgets: ChallengeWidgetCandidate[];
  frames?: ChallengeFrameCandidate[];
}

export interface ChallengeAutomationOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollIntervalMs?: number;
  random?: () => number;
}

export interface ChallengeAutomation {
  inspect(): Promise<ChallengePageInspection>;
  fillText(inputSelector: string, text: string): Promise<boolean>;
  submit(inputSelector: string, submitSelector?: string): Promise<boolean>;
  drag(handleSelector: string, distance: number): Promise<boolean>;
  waitForClear(timeoutMs?: number): Promise<boolean>;
  challengeState(): Promise<{ present: boolean; challenge: unknown | null }>;
}

const PROBE_FUNCTION = `() => {
  var rectOf = function (el) {
    var r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  var isVisible = function (el) {
    if (!el || el.isConnected === false) return false;
    var style = window.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden") return false;
    if (parseFloat(style.opacity || "1") <= 0) return false;
    var r = el.getBoundingClientRect();
    return r.width >= 2 && r.height >= 2 && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
  };
  var cssEscape = function (value) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, function (c) { return "\\\\" + c; });
  };
  var selectorOf = function (el) {
    if (el.id) return "#" + cssEscape(el.id);
    var name = el.getAttribute("name");
    if (name) return el.tagName.toLowerCase() + '[name="' + String(name).replace(/"/g, '\\\\"') + '"]';
    var parts = [];
    var cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement) {
      var part = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift("#" + cssEscape(cur.id));
        break;
      }
      var parent = cur.parentElement;
      if (parent) {
        var siblings = Array.prototype.filter.call(parent.children, function (node) { return node.tagName === cur.tagName; });
        if (siblings.length > 1) part += ":nth-of-type(" + (siblings.indexOf(cur) + 1) + ")";
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  };
  var imageDataOf = function (el) {
    try {
      if (el.tagName === "CANVAS") {
        var canvasUrl = el.toDataURL("image/png");
        return typeof canvasUrl === "string" ? canvasUrl : null;
      }
      if (el.tagName === "IMG") {
        var w = el.naturalWidth || el.width;
        var h = el.naturalHeight || el.height;
        if (!w || !h) return null;
        var c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        var ctx = c.getContext("2d");
        if (!ctx) return null;
        ctx.drawImage(el, 0, 0);
        var imageUrl = c.toDataURL("image/png");
        return typeof imageUrl === "string" ? imageUrl : null;
      }
    } catch (e) {
      return null;
    }
    return null;
  };
  var inputs = [];
  var inputNodes = document.querySelectorAll("input, textarea");
  for (var i = 0; i < inputNodes.length && inputs.length < 12; i += 1) {
    var input = inputNodes[i];
    if (!isVisible(input) || input.disabled || input.readOnly) continue;
    var type = String(input.getAttribute("type") || "text").toLowerCase();
    if (["hidden", "checkbox", "radio", "file", "submit", "button", "reset", "image"].indexOf(type) !== -1) continue;
    inputs.push({ selector: selectorOf(input), type: type, rect: rectOf(input) });
  }
  var images = [];
  var imageNodes = document.querySelectorAll("img, canvas");
  for (var j = 0; j < imageNodes.length && images.length < 24; j += 1) {
    var image = imageNodes[j];
    if (!isVisible(image)) continue;
    var src = image.tagName === "IMG" ? String(image.currentSrc || image.src || "") : "";
    var hint = (String(image.id || "") + " " + String(image.className || "") + " " + String(image.getAttribute("alt") || "") + " " + src).toLowerCase();
    var score = 0;
    if (/captcha|verify|code|yzm|vcode|check|challenge|slide|puzzle|security|human|robot|valid/.test(hint)) score += 4;
    var dataUrl = imageDataOf(image);
    if (dataUrl) score += 2;
    var imageRect = rectOf(image);
    for (var k = 0; k < inputs.length; k += 1) {
      var inputRect = inputs[k].rect;
      if (!inputRect) continue;
      var dx = (imageRect.x + imageRect.width / 2) - (inputRect.x + inputRect.width / 2);
      var dy = (imageRect.y + imageRect.height / 2) - (inputRect.y + inputRect.height / 2);
      if (Math.sqrt(dx * dx + dy * dy) < 360) { score += 3; break; }
    }
    images.push({
      selector: selectorOf(image),
      ...(src ? { src: src } : {}),
      ...(dataUrl ? { dataUrl: dataUrl } : {}),
      rect: imageRect,
      score: score
    });
  }
  images.sort(function (a, b) {
    if (b.score !== a.score) return b.score - a.score;
    return (b.rect.width * b.rect.height) - (a.rect.width * a.rect.height);
  });
  var buttons = [];
  var buttonNodes = document.querySelectorAll("button, input[type=submit], input[type=button], [role=button], a");
  for (var m = 0; m < buttonNodes.length && buttons.length < 16; m += 1) {
    var button = buttonNodes[m];
    if (!isVisible(button)) continue;
    var label = String(button.innerText || button.value || button.getAttribute("aria-label") || "").trim();
    if (!label) continue;
    buttons.push({ selector: selectorOf(button), label: label.slice(0, 80), rect: rectOf(button) });
  }
  var sliders = [];
  var sliderNodes = document.querySelectorAll(
    "#nc_1_n1z, #nc_1_n1z * , .geetest_slider_button, .geetest_slide_btn, .geetest_btn, .yidun_slider, [class*='slider'] [class*='handle'], [class*='slide'] [class*='btn'], [class*='captcha'] [class*='slider']"
  );
  for (var n = 0; n < sliderNodes.length && sliders.length < 4; n += 1) {
    var slider = sliderNodes[n];
    if (!isVisible(slider)) continue;
    sliders.push({ handleSelector: selectorOf(slider), handleRect: rectOf(slider) });
  }
  var widgets = [];
  var widgetNodes = document.querySelectorAll("[data-sitekey], .cf-turnstile, .g-recaptcha, .h-captcha");
  for (var p = 0; p < widgetNodes.length && widgets.length < 8; p += 1) {
    var widget = widgetNodes[p];
    if (!isVisible(widget)) continue;
    var widgetKind = widget.classList.contains("cf-turnstile")
      ? "turnstile"
      : widget.classList.contains("g-recaptcha")
        ? "recaptcha"
        : widget.classList.contains("h-captcha")
          ? "hcaptcha"
          : "unknown";
    var siteKey = widget.getAttribute("data-sitekey");
    widgets.push({
      kind: widgetKind,
      selector: selectorOf(widget),
      ...(siteKey ? { siteKey: siteKey } : {}),
      rect: rectOf(widget)
    });
  }
  if (widgets.length === 0) {
    var turnstileInputs = document.querySelectorAll(
      'input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]'
    );
    if (turnstileInputs.length > 0) {
      var ti = turnstileInputs[0];
      var host = ti && ti.parentElement ? ti.parentElement : null;
      while (host && !isVisible(host) && host.parentElement) host = host.parentElement;
      if (host && isVisible(host)) {
        var hostRect = rectOf(host);
        widgets.push({
          kind: "turnstile",
          selector: selectorOf(ti),
          rect: {
            x: hostRect.x,
            y: hostRect.y,
            width: Math.min(hostRect.width, 300),
            height: Math.min(hostRect.height, 65)
          }
        });
      }
    }
  }
  var frames = [];
  var frameNodes = document.querySelectorAll("iframe");
  for (var q = 0; q < frameNodes.length && frames.length < 12; q += 1) {
    var frame = frameNodes[q];
    if (!isVisible(frame)) continue;
    var frameSrc = String(frame.getAttribute("src") || frame.src || "");
    var frameTitle = String(frame.getAttribute("title") || "");
    frames.push({
      selector: selectorOf(frame),
      src: frameSrc,
      title: frameTitle,
      rect: rectOf(frame)
    });
  }
  return {
    url: String(location.href || ""),
    title: String(document.title || ""),
    viewport: { width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio || 1 },
    userAgent: String(navigator.userAgent || ""),
    language: String(navigator.language || ""),
    bodyText: document.body && typeof document.body.innerText === "string" ? document.body.innerText.slice(0, 4000) : "",
    inputs: inputs,
    images: images.slice(0, 8),
    buttons: buttons,
    sliders: sliders,
    widgets: widgets,
    frames: frames
  };
}`;

const FILL_FUNCTION = `(args) => {
  var selector = args[0];
  var value = args[1];
  var el = document.querySelector(selector);
  if (!el) return { ok: false, reason: "not_found" };
  if (el.disabled || el.readOnly) return { ok: false, reason: "not_editable" };
  try { el.focus(); } catch (e) {}
  var proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  var desc = Object.getOwnPropertyDescriptor(proto, "value");
  if (desc && typeof desc.set === "function") desc.set.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true };
}`;

const SUBMIT_FUNCTION = `(args) => {
  var inputSelector = args[0];
  var submitSelector = args[1];
  var target = null;
  if (typeof submitSelector === "string" && submitSelector !== "") {
    target = document.querySelector(submitSelector);
  }
  var input = document.querySelector(inputSelector);
  if (!target && input) {
    var form = input.closest ? input.closest("form") : null;
    if (form) target = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
    if (!target) {
      var candidates = document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]');
      for (var i = 0; i < candidates.length; i += 1) {
        var candidate = candidates[i];
        var label = String(candidate.innerText || candidate.value || candidate.getAttribute("aria-label") || "");
        var style = window.getComputedStyle(candidate);
        if (!style || style.display === "none" || style.visibility === "hidden") continue;
        if (/verify|submit|confirm|continue|login|sign in|提交|验证|确定|继续|登录/i.test(label)) {
          target = candidate;
          break;
        }
      }
    }
  }
  if (target && typeof target.click === "function") {
    target.click();
    return { ok: true, mode: "click" };
  }
  if (input) {
    try { input.focus(); } catch (e) {}
    var keyOptions = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
    input.dispatchEvent(new KeyboardEvent("keydown", keyOptions));
    input.dispatchEvent(new KeyboardEvent("keyup", keyOptions));
    return { ok: true, mode: "enter" };
  }
  return { ok: false, reason: "no_submit_target" };
}`;

const DRAG_FUNCTION = `async (args) => {
  var selector = args[0];
  var points = Array.isArray(args[1]) ? args[1] : [];
  var el = document.querySelector(selector);
  if (!el) return { ok: false, reason: "not_found" };
  var rect = el.getBoundingClientRect();
  var startX = rect.left + rect.width / 2;
  var startY = rect.top + rect.height / 2;
  var sleep = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };
  var fire = function (node, type, x, y, buttons) {
    var base = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: buttons, view: window };
    if (typeof PointerEvent === "function") {
      try {
        var pointerOptions = Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true }, base);
        node.dispatchEvent(new PointerEvent(type, pointerOptions));
      } catch (e) {}
    }
    var mouseType = type === "pointerdown" ? "mousedown" : type === "pointermove" ? "mousemove" : type === "pointerup" ? "mouseup" : "";
    if (mouseType) {
      try { node.dispatchEvent(new MouseEvent(mouseType, base)); } catch (e) {}
    }
  };
  fire(el, "pointerdown", startX, startY, 1);
  await sleep(40);
  var lastX = startX;
  var lastY = startY;
  for (var i = 0; i < points.length; i += 1) {
    var point = points[i];
    var delay = Math.max(0, Number(point.delayMs) || 0);
    if (delay > 0) await sleep(delay);
    lastX = startX + (Number(point.x) || 0);
    lastY = startY + (Number(point.y) || 0);
    fire(el, "pointermove", lastX, lastY, 1);
    fire(document, "pointermove", lastX, lastY, 1);
  }
  await sleep(30);
  fire(el, "pointerup", lastX, lastY, 0);
  fire(document, "pointerup", lastX, lastY, 0);
  return { ok: true };
}`;

const PAGE_HTML_FUNCTION = `(args) => {
  var limit = Number(args[0]) || 400000;
  var html = document.documentElement ? document.documentElement.outerHTML : "";
  return String(html).slice(0, limit);
}`;

const TURNSTILE_TOKEN_FUNCTION = `() => {
  try {
    var nodes = document.querySelectorAll('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]');
    for (var i = 0; i < nodes.length; i += 1) {
      if (nodes[i].value && String(nodes[i].value).length > 0) return true;
    }
    if (window.turnstile && typeof window.turnstile.getResponse === "function") {
      var response = window.turnstile.getResponse();
      if (response && String(response).length > 0) return true;
    }
  } catch (e) {}
  return false;
}`;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function rectValue(value: unknown): ChallengeRect | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const x = numberValue(record.x);
  const y = numberValue(record.y);
  const width = numberValue(record.width);
  const height = numberValue(record.height);
  if (x === null || y === null || width === null || height === null) return undefined;
  return { x, y, width, height };
}

function normalizeInspection(raw: unknown, challenge: unknown | null): ChallengePageInspection {
  const record = asRecord(raw);
  if (!record) {
    return {
      url: "",
      title: "",
      challenge,
      images: [],
      inputs: [],
      buttons: [],
      sliders: [],
      widgets: [],
      frames: []
    };
  }
  const inputs = Array.isArray(record.inputs)
    ? record.inputs
        .map((item) => {
          const input = asRecord(item);
          const selector = input ? stringValue(input.selector) : null;
          if (!input || !selector) return null;
          const rect = rectValue(input.rect);
          return {
            selector,
            type: stringValue(input.type) ?? "text",
            ...(rect ? { rect } : {})
          } satisfies ChallengeInputCandidate;
        })
        .filter((item): item is ChallengeInputCandidate => item !== null)
    : [];
  const images = Array.isArray(record.images)
    ? record.images
        .map((item) => {
          const image = asRecord(item);
          if (!image) return null;
          const selector = stringValue(image.selector) ?? undefined;
          const src = stringValue(image.src) ?? undefined;
          const dataUrl = stringValue(image.dataUrl) ?? undefined;
          const rect = rectValue(image.rect);
          if (!selector && !src && !dataUrl) return null;
          return {
            ...(selector ? { selector } : {}),
            ...(src ? { src } : {}),
            ...(dataUrl ? { dataUrl } : {}),
            ...(rect ? { rect } : {})
          } satisfies ChallengeImageCandidate;
        })
        .filter((item): item is ChallengeImageCandidate => item !== null)
    : [];
  const buttons = Array.isArray(record.buttons)
    ? record.buttons
        .map((item) => {
          const button = asRecord(item);
          const selector = button ? stringValue(button.selector) : null;
          const label = button ? stringValue(button.label) : null;
          if (!button || !selector || !label) return null;
          const rect = rectValue(button.rect);
          return {
            selector,
            label,
            ...(rect ? { rect } : {})
          } satisfies ChallengeButtonCandidate;
        })
        .filter((item): item is ChallengeButtonCandidate => item !== null)
    : [];
  const sliders = Array.isArray(record.sliders)
    ? record.sliders
        .map((item) => {
          const slider = asRecord(item);
          if (!slider) return null;
          const handleSelector = stringValue(slider.handleSelector) ?? undefined;
          const handleRect = rectValue(slider.handleRect);
          if (!handleSelector && !handleRect) return null;
          return {
            ...(handleSelector ? { handleSelector } : {}),
            ...(handleRect ? { handleRect } : {})
          } satisfies ChallengeSliderCandidate;
        })
        .filter((item): item is ChallengeSliderCandidate => item !== null)
    : [];
  const widgets = Array.isArray(record.widgets)
    ? record.widgets
        .map((item) => {
          const widget = asRecord(item);
          const selector = widget ? stringValue(widget.selector) : null;
          if (!widget || !selector) return null;
          const kind = stringValue(widget.kind) ?? undefined;
          const siteKey = stringValue(widget.siteKey) ?? undefined;
          const rect = rectValue(widget.rect);
          return {
            selector,
            ...(kind ? { kind } : {}),
            ...(siteKey ? { siteKey } : {}),
            ...(rect ? { rect } : {})
          } satisfies ChallengeWidgetCandidate;
        })
        .filter((item): item is ChallengeWidgetCandidate => item !== null)
    : [];
  const frames = Array.isArray(record.frames)
    ? record.frames
        .map((item) => {
          const frame = asRecord(item);
          if (!frame) return null;
          const selector = stringValue(frame.selector) ?? undefined;
          const src = stringValue(frame.src) ?? undefined;
          const title = stringValue(frame.title) ?? undefined;
          const rect = rectValue(frame.rect);
          if (!selector && !src && !title) return null;
          return {
            ...(selector ? { selector } : {}),
            ...(src ? { src } : {}),
            ...(title ? { title } : {}),
            ...(rect ? { rect } : {})
          } satisfies ChallengeFrameCandidate;
        })
        .filter((item): item is ChallengeFrameCandidate => item !== null)
    : [];
  const viewportRecord = asRecord(record.viewport);
  const viewport =
    viewportRecord &&
    numberValue(viewportRecord.width) !== null &&
    numberValue(viewportRecord.height) !== null &&
    numberValue(viewportRecord.devicePixelRatio) !== null
      ? {
          width: numberValue(viewportRecord.width) as number,
          height: numberValue(viewportRecord.height) as number,
          devicePixelRatio: numberValue(viewportRecord.devicePixelRatio) as number
        }
      : undefined;
  return {
    url: stringValue(record.url) ?? "",
    title: stringValue(record.title) ?? "",
    ...(viewport ? { viewport } : {}),
    ...(stringValue(record.userAgent) ? { userAgent: stringValue(record.userAgent) as string } : {}),
    ...(stringValue(record.language) ? { language: stringValue(record.language) as string } : {}),
    ...(stringValue(record.bodyText) ? { bodyText: stringValue(record.bodyText) as string } : {}),
    challenge,
    images,
    inputs,
    buttons,
    sliders,
    widgets,
    frames
  };
}

/**
 * Browser-side implementation of the challenge automation primitives.
 * It deliberately rides on the upstream `eval` tool for DOM inspection and
 * synthetic form events, and on the upstream screenshot tool for evidence.
 * Slider dragging is a best-effort synthetic pointer sequence until the
 * upstream exposes trusted CDP mouse primitives.
 */
export class BrowserChallengeAutomation implements ChallengeAutomation {
  private adapter: BrowserAdapter;
  private target: BrowserTarget;
  private sleep: (ms: number) => Promise<void>;
  private now: () => number;
  private pollIntervalMs: number;
  private random: () => number;

  constructor(adapter: BrowserAdapter, target: BrowserTarget, options: ChallengeAutomationOptions = {}) {
    this.adapter = adapter;
    this.target = target;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? (() => Date.now());
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.random = options.random ?? Math.random;
  }

  private async evaluateFunction<T>(fnSource: string, args: unknown[] = []): Promise<T> {
    const serializedArgs = args.map((arg) => JSON.stringify(arg)).join(",");
    const expression = `(${fnSource})(${serializedArgs})`;
    const result = await this.adapter.act(
      this.target,
      { kind: "eval", expression, skipPostSnapshot: true },
      undefined
    );
    const data = asRecord(result.data);
    return (data ? data.value : undefined) as T;
  }

  async challengeState(): Promise<{ present: boolean; challenge: unknown | null }> {
    const raw = await this.evaluateFunction<unknown>(buildDomChallengeCheckScript());
    const record = asRecord(raw);
    const challenge = record && "challenge" in record ? record.challenge : null;
    return { present: challenge !== null && challenge !== undefined, challenge: challenge ?? null };
  }

  async inspect(): Promise<ChallengePageInspection> {
    const raw = await this.evaluateFunction<unknown>(PROBE_FUNCTION);
    let challenge: unknown | null = null;
    try {
      challenge = (await this.challengeState()).challenge;
    } catch {
      challenge = null;
    }
    const inspection = normalizeInspection(raw, challenge);
    if (challenge !== null) inspection.challenge = challenge;
    return inspection;
  }

  async fillText(inputSelector: string, text: string): Promise<boolean> {
    const raw = await this.evaluateFunction<unknown>(FILL_FUNCTION, [inputSelector, text]);
    return asRecord(raw)?.ok === true;
  }

  async submit(inputSelector: string, submitSelector?: string): Promise<boolean> {
    const raw = await this.evaluateFunction<unknown>(SUBMIT_FUNCTION, [inputSelector, submitSelector ?? null]);
    return asRecord(raw)?.ok === true;
  }

  async drag(handleSelector: string, distance: number): Promise<boolean> {
    const points = buildHumanizedDragPath(distance, { random: this.random });
    const raw = await this.evaluateFunction<unknown>(DRAG_FUNCTION, [handleSelector, points]);
    return asRecord(raw)?.ok === true;
  }

  async waitForClear(timeoutMs = 5_000): Promise<boolean> {
    const deadline = this.now() + Math.max(0, timeoutMs);
    for (;;) {
      try {
        if (!(await this.challengeState()).present) return true;
      } catch {
        // A navigation may temporarily invalidate evaluate_script; keep polling.
      }
      if (this.now() >= deadline) return false;
      await this.sleep(this.pollIntervalMs);
    }
  }

  async screenshotBase64(): Promise<string | null> {
    try {
      const shot = await this.adapter.screenshot(this.target, { format: "png" });
      return shot.data;
    } catch {
      return null;
    }
  }

  async readPageHtml(maxChars = 400_000): Promise<string | null> {
    try {
      const raw = await this.evaluateFunction<unknown>(PAGE_HTML_FUNCTION, [maxChars]);
      return typeof raw === "string" ? raw : null;
    } catch {
      return null;
    }
  }

  async clickAt(x: number, y: number): Promise<boolean> {
    try {
      await this.adapter.act(
        this.target,
        { kind: "click", x, y, skipPostSnapshot: true },
        undefined
      );
      return true;
    } catch (error) {
      // A challenge can be thrown right after the trusted click; the click
      // itself may still have landed, so let the solver verify the outcome.
      if (error instanceof AnyError && error.code === "challenge_detected") return true;
      return false;
    }
  }

  async clickTurnstileSnapshot(timeoutMs = 10_000): Promise<boolean> {
    const candidate = this.adapter as BrowserAdapter & {
      clickCloudflareChallengeFrame?: (target: BrowserTarget, timeoutMs?: number) => Promise<boolean>;
    };
    if (typeof candidate.clickCloudflareChallengeFrame !== "function") return false;
    try {
      return await candidate.clickCloudflareChallengeFrame(this.target, timeoutMs);
    } catch {
      return false;
    }
  }

  private async hasTurnstileToken(): Promise<boolean> {
    try {
      return (await this.evaluateFunction<unknown>(TURNSTILE_TOKEN_FUNCTION)) === true;
    } catch {
      return false;
    }
  }

  async waitForTurnstileToken(timeoutMs = 5_000): Promise<boolean> {
    const deadline = this.now() + Math.max(0, timeoutMs);
    for (;;) {
      if (await this.hasTurnstileToken()) return true;
      if (this.now() >= deadline) return false;
      await this.sleep(this.pollIntervalMs);
    }
  }
}

export type { BrowserAdapter, DragPoint };
