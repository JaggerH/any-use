import type {
  ChallengeSolver,
  ChallengeSolverContext,
  ChallengeSolverResult
} from "@any-use/core";
import type { ChallengeAutomation, ChallengePageInspection, ChallengeRect } from "./challenge-automation.js";
import type { DdddOcrClient } from "./ddddocr.js";

const TEXT_CHALLENGE_KINDS = new Set(["text_challenge"]);
const SLIDER_CHALLENGE_KINDS = new Set(["geetest", "tcaptcha", "aliyun_slider", "yidun_or_slider"]);
const SUBMIT_LABEL_RE = /verify|submit|confirm|continue|login|sign in|check|提交|验证|确定|继续|登录/i;
const TEXT_INPUT_TYPES = new Set(["text", "tel", "number", "search", "email", ""]);

export interface DdddOcrSolverOptions {
  client: DdddOcrClient;
  automation: ChallengeAutomation;
  /** Optional character range hint, e.g. "0123456789" or "abcdefghijklmnopqrstuvwxyz0123456789". */
  charsetRange?: string;
  /** How long to wait for challenge markers to disappear after an interaction. */
  verifyTimeoutMs?: number;
  id?: string;
}

function center(rect: ChallengeRect | undefined): { x: number; y: number } | undefined {
  if (!rect) return undefined;
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function distance(a: { x: number; y: number } | undefined, b: { x: number; y: number } | undefined): number {
  if (!a || !b) return Number.POSITIVE_INFINITY;
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function area(rect: ChallengeRect | undefined): number {
  return rect ? rect.width * rect.height : 0;
}

/**
 * Local OCR solver plugin backed by a ddddocr sidecar.
 * It covers non-semantic text captchas and classic slider gap finding; it is
 * intentionally not advertised for Turnstile/reCAPTCHA/hCaptcha image grids.
 */
export class DdddOcrSolver implements ChallengeSolver {
  readonly id: string;
  private client: DdddOcrClient;
  private automation: ChallengeAutomation;
  private charsetRange?: string;
  private verifyTimeoutMs: number;
  private charsetConfigured = false;

  constructor(options: DdddOcrSolverOptions) {
    this.id = options.id ?? "ddddocr";
    this.client = options.client;
    this.automation = options.automation;
    this.charsetRange = options.charsetRange;
    this.verifyTimeoutMs = options.verifyTimeoutMs ?? 5_000;
  }

  supports(context: ChallengeSolverContext): boolean {
    const provider = context.details.provider;
    return TEXT_CHALLENGE_KINDS.has(provider) || SLIDER_CHALLENGE_KINDS.has(provider);
  }

  async solve(context: ChallengeSolverContext): Promise<ChallengeSolverResult> {
    const provider = context.details.provider;
    if (SLIDER_CHALLENGE_KINDS.has(provider)) return this.solveSlider(provider);
    if (TEXT_CHALLENGE_KINDS.has(provider)) return this.solveText();
    return this.fail(`unsupported_kind:${this.id}`);
  }

  private fail(reason: string, data?: unknown): ChallengeSolverResult {
    return {
      solved: false,
      solver: this.id,
      reason,
      ...(data !== undefined ? { data } : {})
    };
  }

  private async ensureCharsetRange(): Promise<void> {
    if (this.charsetConfigured || !this.charsetRange) return;
    this.charsetConfigured = true;
    try {
      await this.client.setCharsetRange(this.charsetRange);
    } catch {
      // The OCR call itself will surface any sidecar outage.
    }
  }

  private selectTextImage(inspection: ChallengePageInspection) {
    return inspection.images.find((image) => typeof image.dataUrl === "string" && image.dataUrl.length > 8) ?? null;
  }

  private selectInput(inspection: ChallengePageInspection, imageRect: ChallengeRect | undefined) {
    const inputs = inspection.inputs.filter((input) => TEXT_INPUT_TYPES.has(input.type));
    if (inputs.length === 0) return undefined;
    const target = center(imageRect);
    return [...inputs].sort((left, right) => distance(center(left.rect), target) - distance(center(right.rect), target))[0] ?? undefined;
  }

  private selectSubmit(
    inspection: ChallengePageInspection,
    input: { selector: string; rect?: ChallengeRect }
  ): string | undefined {
    const candidates = inspection.buttons.filter((button) => SUBMIT_LABEL_RE.test(button.label));
    if (candidates.length === 0) return undefined;
    const target = center(input.rect);
    const sorted = [...candidates].sort((left, right) => distance(center(left.rect), target) - distance(center(right.rect), target));
    return sorted[0]?.selector ?? undefined;
  }

  private async solveText(): Promise<ChallengeSolverResult> {
    const inspection = await this.automation.inspect();
    if (inspection.challenge === null) {
      return { solved: true, solver: this.id, reason: "challenge_already_cleared" };
    }
    const image = this.selectTextImage(inspection);
    if (!image || !image.dataUrl) return this.fail("missing_captcha_image");
    const input = this.selectInput(inspection, image.rect);
    if (!input) return this.fail("missing_text_input");
    await this.ensureCharsetRange();
    const ocr = await this.client.ocr(image.dataUrl);
    const text = ocr.text.trim();
    if (text === "") return this.fail("ocr_empty");
    const filled = await this.automation.fillText(input.selector, text);
    if (!filled) return this.fail("fill_failed", { text: text.slice(0, 64) });
    const submitSelector = this.selectSubmit(inspection, input);
    const submitted = await this.automation.submit(input.selector, submitSelector ?? undefined);
    if (!submitted) return this.fail("submit_failed", { text: text.slice(0, 64) });
    const cleared = await this.automation.waitForClear(this.verifyTimeoutMs);
    return {
      solved: cleared,
      solver: this.id,
      ...(cleared ? { reason: "text_challenge_cleared" } : { reason: "challenge_still_present" }),
      data: { kind: "text", text: text.slice(0, 64), submitMode: submitSelector ? "click" : "enter" }
    };
  }

  private async solveSlider(kind: string): Promise<ChallengeSolverResult> {
    const inspection = await this.automation.inspect();
    if (inspection.challenge === null) {
      return { solved: true, solver: this.id, reason: "challenge_already_cleared" };
    }
    const slider = inspection.sliders.find((item) => item.handleSelector && item.handleRect);
    if (!slider || !slider.handleSelector) return this.fail("missing_slider_handle");
    const assets = inspection.images
      .filter((image) => typeof image.dataUrl === "string" && image.dataUrl.length > 8)
      .sort((left, right) => area(left.rect) - area(right.rect));
    if (assets.length < 2) return this.fail("missing_slider_images");
    const target = assets[0];
    const background = assets[assets.length - 1];
    if (!target?.dataUrl || !background?.dataUrl) return this.fail("missing_slider_images");
    let gapX = 0;
    let method = "";
    let matchError = "";
    try {
      const match = await this.client.slideMatch(target.dataUrl, background.dataUrl);
      if (match.x > 0) {
        gapX = match.x;
        method = "slide_match";
      }
    } catch (error) {
      matchError = error instanceof Error ? error.message : String(error);
    }
    if (gapX <= 0) {
      try {
        const comparison = await this.client.slideComparison(target.dataUrl, background.dataUrl);
        if (comparison.x > 0) {
          gapX = comparison.x;
          method = "slide_comparison";
        }
      } catch (error) {
        matchError = error instanceof Error ? error.message : String(error);
      }
    }
    if (gapX <= 0) return this.fail("slider_gap_not_found", matchError !== "" ? { error: matchError.slice(0, 200) } : undefined);
    const handleRect = slider.handleRect as ChallengeRect;
    const backgroundRect = background.rect;
    const handleOffset = backgroundRect ? Math.max(0, handleRect.x - backgroundRect.x) : 0;
    const distance = Math.max(1, Math.round(gapX - handleOffset));
    const dragged = await this.automation.drag(slider.handleSelector, distance);
    if (!dragged) return this.fail("drag_failed", { kind, gapX, distance, method });
    const cleared = await this.automation.waitForClear(this.verifyTimeoutMs);
    return {
      solved: cleared,
      solver: this.id,
      ...(cleared ? { reason: "slider_challenge_cleared" } : { reason: "challenge_still_present" }),
      data: { kind, gapX, distance, method }
    };
  }
}
