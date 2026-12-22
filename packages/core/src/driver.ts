import type { OmniErrorPayload, SideEffectDelivered } from "./errors.js";
import type { SessionLease } from "./session.js";
import type { Surface, ParsedTarget } from "./target.js";
import type { SnapshotBuildResult, SnapshotOptions } from "./tree.js";

export interface DriverCapabilities {
  snapshot: boolean;
  act: boolean;
  wait: boolean;
  screenshot: boolean;
  targets: boolean;
  actions?: string[];
  permissions?: Record<string, boolean>;
  notes?: string;
}

export interface DriverTargetInfo {
  target: string;
  surface: Surface;
  title?: string;
  url?: string;
  pid?: number;
  active?: boolean;
  meta?: Record<string, unknown>;
}

export const ACT_KINDS = [
  "click",
  "right-click",
  "type",
  "fill",
  "press",
  "key",
  "scroll",
  "navigate",
  "goto",
  "open",
  "focus",
  "hover",
  "tab-open",
  "tab-close",
  "eval",
  "upload"
] as const;

export type ActKind = (typeof ACT_KINDS)[number];

export interface ActRequest {
  kind: ActKind | string;
  ref?: string;
  text?: string;
  url?: string;
  key?: string;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  /** Window-relative logical coordinates for click/right-click/scroll without a ref. */
  x?: number;
  y?: number;
  foreground?: boolean;
  /** JavaScript expression/script for the `eval` action. */
  expression?: string;
  /** File paths on the browser host for the `upload` action. */
  paths?: string[];
  /** Optional CSS selector for `upload` (or CSS-selector recipe bridging). */
  selector?: string;
  /** Active session lease id (forwarded by the router) for upstream snapshot namespaces. */
  sessionId?: string;
}

export interface ActResult {
  kind: string;
  ref?: string;
  sideEffectDelivered: SideEffectDelivered;
  readonly delivery?: "background" | "foreground";
  message?: string;
  data?: Record<string, unknown>;
  /** Fresh post-action snapshot captured from the upstream response (avoids a second snapshot round-trip). */
  snapshot?: SnapshotBuildResult;
  /** Optional latency breakdown: full act handling time and time spent in the upstream engine. */
  timingsMs?: { total: number; upstream?: number };
}

export interface WaitRequest {
  text?: string;
  gone?: string;
  enabled?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export interface WaitResult {
  satisfied: true;
  elapsedMs: number;
  conditions: string[];
  matched?: {
    text?: string;
    gone?: string;
    enabledRef?: string;
    enabledKey?: string;
  };
}

export type ScreenshotFormat = "png" | "jpeg" | "webp";

export interface ScreenshotRequest {
  fullPage?: boolean;
  format?: ScreenshotFormat;
}

export interface ScreenshotResult {
  data: string;
  mimeType: string;
  format: ScreenshotFormat;
  width: number;
  height: number;
  scale?: number;
}

export interface SnapshotRequestOptions extends SnapshotOptions {
  fullTree?: boolean;
  /** Optional subtree root ref (e.g. @e10) from the latest snapshot. */
  rootRef?: string;
  /** Active session lease id (forwarded by the router) for upstream snapshot namespaces. */
  sessionId?: string;
}

/**
 * One deterministic step inside a small relay-side batch. Steps execute in
 * order against the same target and inherit the batch session/foreground.
 */
export interface BatchStep {
  op: "act" | "wait" | "snapshot";
  request: ActRequest | WaitRequest | SnapshotRequestOptions;
}

/** A small deterministic sequence (max 20 steps) executed atomically per step in order. */
export interface BatchRequest {
  steps: readonly BatchStep[];
  /** Default true: stop immediately after the first failing step. */
  stopOnError?: boolean;
  /** Session lease id applied to every step. */
  sessionId?: string;
  /** Foreground fallback applied to act steps when they omit it. */
  foreground?: boolean;
}

export interface BatchStepResult {
  index: number;
  op: BatchStep["op"];
  ok: boolean;
  data?: unknown;
  snapshot?: SnapshotBuildResult;
  error?: OmniErrorPayload;
  durationMs: number;
}

export interface BatchResult {
  completed: number;
  total: number;
  stoppedEarly: boolean;
  results: BatchStepResult[];
  totalDurationMs: number;
}

/** A platform driver adapts one surface to the six atomic verbs. */
export interface OmniDriver {
  readonly surface: Surface;
  readonly name?: string;
  capabilities(): DriverCapabilities | Promise<DriverCapabilities>;
  targets(): DriverTargetInfo[] | Promise<DriverTargetInfo[]>;
  snapshot(target: ParsedTarget, opts?: SnapshotRequestOptions): Promise<SnapshotBuildResult>;
  act(target: ParsedTarget, req: ActRequest): Promise<ActResult>;
  wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult>;
  screenshot(target: ParsedTarget, req?: ScreenshotRequest): Promise<ScreenshotResult>;
  onSessionRelease?(target: ParsedTarget, lease: SessionLease): void | Promise<void>;
  close?(): Promise<void>;
}
