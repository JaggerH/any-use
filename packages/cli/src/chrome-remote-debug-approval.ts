import {
  parseTarget,
  type AnyDriver,
  type DriverTargetInfo,
  type ParsedTarget
} from "@any-use/core";

export const CHROME_AUTO_ALLOW_REMOTE_DEBUG_ENV = "ANY_USE_CHROME_AUTO_ALLOW_REMOTE_DEBUG";
export const LEGACY_CHROME_AUTO_ALLOW_REMOTE_DEBUG_ENV = "OMNI_USE_CHROME_AUTO_ALLOW_REMOTE_DEBUG";

const PROMPT_RE = /远程调试|remote debugging/i;
const CHROME_APP_RE = /chrome|chromium|msedge|edge/i;
const ALLOW_BUTTON_RE = /^(?:允许|allow)(?:\s*(?:一次|once))?$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isChromeWindow(target: DriverTargetInfo): boolean {
  if (target.surface !== "desktop" || !target.target.startsWith("desktop:window/")) return false;
  const meta = isRecord(target.meta) ? target.meta : null;
  const app = typeof meta?.app === "string" ? meta.app : "";
  return CHROME_APP_RE.test(`${app} ${target.title ?? ""}`);
}

export interface ChromeRemoteDebugApprovalResult {
  approved: boolean;
  target?: string;
  button?: string;
}

/**
 * Uses the desktop accessibility surface to find Chrome's native
 * "Allow remote debugging?" modal and click its Allow button.
 *
 * This is intentionally outside the browser/CDP path: while the modal is up,
 * the browser has not granted a CDP connection yet, so page JS cannot see it.
 */
export async function approveChromeRemoteDebuggingOnce(
  desktop: AnyDriver,
  options: { inspectActiveChrome?: boolean } = {}
): Promise<ChromeRemoteDebugApprovalResult> {
  const targets = await desktop.targets();
  const windows = targets.filter(
    (target) => target.surface === "desktop" && target.target.startsWith("desktop:window/")
  );
  let candidates = windows.filter((target) => PROMPT_RE.test(target.title ?? ""));
  if (candidates.length === 0 && options.inspectActiveChrome !== false) {
    candidates = windows.filter((target) => isChromeWindow(target));
  }
  for (const target of candidates.slice(0, 4)) {
    let parsed: ParsedTarget;
    try {
      parsed = parseTarget(target.target);
    } catch {
      continue;
    }
    let snapshot;
    try {
      snapshot = await desktop.snapshot(parsed, { interactive: true, skipChallengeCheck: true });
    } catch {
      continue;
    }
    const haystack = `${target.title ?? ""}\n${snapshot.text}`;
    if (!PROMPT_RE.test(haystack)) continue;
    const button = snapshot.state.entries.find(
      (entry) =>
        typeof entry.ref === "string" &&
        entry.disabled !== true &&
        /button|按钮/i.test(entry.role) &&
        typeof entry.name === "string" &&
        ALLOW_BUTTON_RE.test(entry.name.trim())
    );
    if (button?.ref === undefined || button?.ref === "") continue;
    try {
      await desktop.act(parsed, { kind: "click", ref: button.ref });
    } catch {
      continue;
    }
    return { approved: true, target: target.target, button: button.name ?? "Allow" };
  }
  return { approved: false };
}

export interface ChromeRemoteDebugApproverOptions {
  /** Poll cadence while a connection-triggered approval window is active. */
  intervalMs?: number;
  /** How long to watch after each connect/reconnect trigger. */
  windowMs?: number;
  /** Inspect the active Chrome window on every Nth tick (title matches run every tick). */
  inspectActiveChromeEvery?: number;
  onApproved?: (result: ChromeRemoteDebugApprovalResult) => void;
}

export interface ChromeRemoteDebugApprover {
  /** Call immediately before a new chrome-devtools-mcp connection is created. */
  trigger(reason?: string): void;
  stop(): void;
}

/**
 * Event-driven watcher for Chrome's remote-debugging modal.
 * It does no polling until `trigger()` is called by a browser MCP
 * connect/reconnect, and automatically stops when the window expires or the
 * Allow button is clicked. Timers are unref'd so one-shot commands exit.
 */
export function createChromeRemoteDebuggingApprover(
  desktop: AnyDriver,
  options: ChromeRemoteDebugApproverOptions = {}
): ChromeRemoteDebugApprover {
  const intervalMs = options.intervalMs ?? 600;
  const windowMs = options.windowMs ?? 30_000;
  const inspectEvery = Math.max(1, options.inspectActiveChromeEvery ?? 2);
  let stopped = false;
  let running = false;
  let tick = 0;
  let deadline = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = (): void => {
    if (stopped || timer !== null || deadline === 0) return;
    if (Date.now() >= deadline) {
      deadline = 0;
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, intervalMs);
    timer.unref?.();
  };

  const run = async (): Promise<void> => {
    if (stopped || running || deadline === 0) return;
    if (Date.now() >= deadline) {
      deadline = 0;
      return;
    }
    running = true;
    try {
      tick += 1;
      const result = await approveChromeRemoteDebuggingOnce(desktop, {
        inspectActiveChrome: tick % inspectEvery === 1
      });
      if (result.approved) {
        deadline = 0;
        clearTimer();
        options.onApproved?.(result);
        return;
      }
    } catch {
      // The desktop engine may be unavailable or permission-denied; never
      // disturb the primary browser operation.
    } finally {
      running = false;
    }
    schedule();
  };

  return {
    trigger(_reason?: string): void {
      if (stopped) return;
      deadline = Date.now() + windowMs;
      if (timer === null && !running) {
        tick = 0;
        void run();
      }
    },
    stop(): void {
      stopped = true;
      deadline = 0;
      clearTimer();
    }
  };
}
