import type {
  ChallengeSolver,
  ChallengeSolverContext,
  ChallengeSolverResult
} from "@any-use/core";
import type {
  ChallengeAutomation,
  ChallengePageInspection,
  ChallengeRect
} from "./challenge-automation.js";

export interface CloudflareChallengeAutomation extends ChallengeAutomation {
  clickAt(x: number, y: number): Promise<boolean>;
  waitForTurnstileToken(timeoutMs?: number): Promise<boolean>;
  /** Optional accessibility-snapshot fallback for iframes in closed shadow DOM. */
  clickTurnstileSnapshot?(timeoutMs?: number): Promise<boolean>;
}

export interface CloudflareChallengeSolverOptions {
  automation: CloudflareChallengeAutomation;
  /** Wait for an automatic / invisible challenge to clear before clicking. */
  initialWaitMs?: number;
  /** Wait after each click for a Turnstile token or a cleared interstitial. */
  clickWaitMs?: number;
  /** Final wait after the click budget is exhausted. */
  verifyTimeoutMs?: number;
  /** Time budget for finding/clicking an iframe hidden in a closed shadow root. */
  snapshotClickWaitMs?: number;
  id?: string;
}

interface ClickPoint {
  x: number;
  y: number;
  source: string;
}

function center(rect: ChallengeRect): { x: number; y: number } {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function addPoint(points: ClickPoint[], x: number, y: number, source: string): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (points.some((point) => Math.hypot(point.x - x, point.y - y) < 10)) return;
  points.push({ x: Math.round(x), y: Math.round(y), source });
}

function isCloudflareFrame(src: string, title: string): boolean {
  return /turnstile|challenges\.cloudflare\.com|cdn-cgi\/challenge-platform|cf-chl|challenge-platform/i.test(
    `${src} ${title}`
  );
}

function collectClickPoints(inspection: ChallengePageInspection): ClickPoint[] {
  const points: ClickPoint[] = [];
  for (const widget of inspection.widgets) {
    if (!widget.rect) continue;
    if (widget.kind !== "turnstile" && !/turnstile/i.test(widget.selector)) continue;
    addPoint(
      points,
      widget.rect.x + Math.min(30, widget.rect.width * 0.2),
      widget.rect.y + widget.rect.height / 2,
      `turnstile-widget:${widget.selector}`
    );
    addPoint(
      points,
      widget.rect.x + widget.rect.width / 2,
      widget.rect.y + widget.rect.height / 2,
      `turnstile-widget-center:${widget.selector}`
    );
  }
  for (const frame of inspection.frames ?? []) {
    if (!frame.rect || !isCloudflareFrame(frame.src ?? "", frame.title ?? "")) continue;
    addPoint(
      points,
      frame.rect.x + Math.min(30, frame.rect.width * 0.2),
      frame.rect.y + frame.rect.height / 2,
      `cloudflare-frame:${frame.selector ?? frame.src ?? "unknown"}`
    );
    addPoint(
      points,
      frame.rect.x + frame.rect.width / 2,
      frame.rect.y + frame.rect.height / 2,
      `cloudflare-frame-center:${frame.selector ?? frame.src ?? "unknown"}`
    );
  }
  for (const button of inspection.buttons) {
    if (!button.rect) continue;
    if (!/verify|confirm|human|robot|check|continue|验证|人机|继续/i.test(button.label)) continue;
    const point = center(button.rect);
    addPoint(points, point.x, point.y, `button:${button.label}`);
  }
  return points.slice(0, 6);
}

/**
 * Handles Cloudflare Turnstile widgets and full-page Cloudflare Managed
 * Challenges:
 * 1. wait for an invisible/automatic verification token or clearance;
 * 2. locate the visible Turnstile widget / challenge iframe;
 * 3. send trusted coordinate clicks to the checkbox area;
 * 4. wait for cf-turnstile-response or the interstitial to clear.
 *
 * It intentionally gives up when the interaction turns into a new puzzle
 * instead of looping or guessing.
 */
export class CloudflareChallengeSolver implements ChallengeSolver {
  readonly id: string;
  private automation: CloudflareChallengeAutomation;
  private initialWaitMs: number;
  private clickWaitMs: number;
  private verifyTimeoutMs: number;
  private snapshotClickWaitMs: number;

  constructor(options: CloudflareChallengeSolverOptions) {
    this.id = options.id ?? "cloudflare";
    this.automation = options.automation;
    this.initialWaitMs = options.initialWaitMs ?? 900;
    this.clickWaitMs = options.clickWaitMs ?? 2_400;
    this.verifyTimeoutMs = options.verifyTimeoutMs ?? 8_000;
    this.snapshotClickWaitMs = options.snapshotClickWaitMs ?? 12_000;
  }

  supports(context: ChallengeSolverContext): boolean {
    const provider = context.details.provider;
    if (provider === "cloudflare_turnstile") return true;
    if (provider === "text_challenge") {
      const clues = `${context.details.signal ?? ""} ${context.details.title ?? ""} ${context.details.url ?? ""}`;
      return /验证您是真人|verify you are human|cloudflare|turnstile|请稍候|just a moment/i.test(clues);
    }
    return false;
  }

  private success(reason: string, data?: unknown): ChallengeSolverResult {
    return {
      solved: true,
      solver: this.id,
      reason,
      ...(data !== undefined ? { data } : {})
    };
  }

  private fail(reason: string, data?: unknown): ChallengeSolverResult {
    return {
      solved: false,
      solver: this.id,
      reason,
      ...(data !== undefined ? { data } : {})
    };
  }

  async solve(context: ChallengeSolverContext): Promise<ChallengeSolverResult> {
    const inspection = await this.automation.inspect();
    if (inspection.challenge === null) {
      return this.success("challenge_already_cleared");
    }
    if (await this.automation.waitForTurnstileToken(this.initialWaitMs)) {
      return this.success("turnstile_token_ready");
    }
    if (await this.automation.waitForClear(300)) {
      return this.success("challenge_cleared_without_click");
    }
    let points = collectClickPoints(inspection);
    if (points.length === 0) {
      if (await this.automation.waitForClear(2_000)) {
        return this.success("challenge_cleared_without_click");
      }
      const refreshed = await this.automation.inspect().catch(() => null);
      if (refreshed !== null) points = collectClickPoints(refreshed);
    }
    if (points.length === 0) {
      if (typeof this.automation.clickTurnstileSnapshot === "function") {
        const clicked = await this.automation.clickTurnstileSnapshot(this.snapshotClickWaitMs).catch(() => false);
        if (clicked) {
          const attempts = [{ source: "snapshot-iframe", clicked: true }];
          if (await this.automation.waitForTurnstileToken(this.verifyTimeoutMs)) {
            return this.success("turnstile_token_ready", { attempts });
          }
          if (await this.automation.waitForClear(this.verifyTimeoutMs)) {
            return this.success("challenge_cleared_after_click", { attempts });
          }
          return this.fail("cloudflare_interaction_incomplete", {
            kind: context.details.provider,
            signal: context.details.signal,
            attempts
          });
        }
      }
      if (await this.automation.waitForClear(this.verifyTimeoutMs)) {
        return this.success("challenge_cleared_without_click");
      }
      return this.fail("cloudflare_no_click_target", {
        kind: context.details.provider,
        signal: context.details.signal
      });
    }
    const attempts: Array<ClickPoint & { clicked: boolean }> = [];
    for (const point of points) {
      const clicked = await this.automation.clickAt(point.x, point.y);
      attempts.push({ ...point, clicked });
      if (!clicked) continue;
      if (await this.automation.waitForTurnstileToken(this.clickWaitMs)) {
        return this.success("turnstile_token_ready", { attempts });
      }
      if (await this.automation.waitForClear(1_200)) {
        return this.success("challenge_cleared_after_click", { attempts });
      }
    }
    if (await this.automation.waitForTurnstileToken(this.verifyTimeoutMs)) {
      return this.success("turnstile_token_ready", { attempts });
    }
    if (await this.automation.waitForClear(this.verifyTimeoutMs)) {
      return this.success("challenge_cleared_after_click", { attempts });
    }
    return this.fail("cloudflare_interaction_incomplete", {
      kind: context.details.provider,
      signal: context.details.signal,
      attempts
    });
  }
}
