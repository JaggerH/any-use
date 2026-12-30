import type { AnyErrorPayload, SideEffectDelivered } from "./errors.js";
import type { SnapshotRefInfo, SnapshotView } from "./envelope.js";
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
  "dblclick",
  "right-click",
  "type",
  "fill",
  "select",
  "check",
  "uncheck",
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

/** Client-staged file payload transferred to a remote relay for cross-host uploads. */
export interface StagedUploadFile {
  /** Sanitized basename (no directory separators or traversal segments). */
  name: string;
  /** Base64-encoded file bytes. */
  contentBase64: string;
  /** Exact decoded byte size of the file. */
  sizeBytes: number;
}

/** Metadata describing a file observed in the browser download directory after an action. */
export interface DownloadedFileInfo {
  filename: string;
  path: string;
  sizeBytes: number;
  state: "completed" | "in_progress";
}

export interface ActRequest {
  kind: ActKind | string;
  ref?: string;
  /** Input text for type/fill/select, or visible-text locator for click/dblclick/hover/focus/check/uncheck/upload. */
  text?: string;
  /** Optional rich HTML payload for `fill` on `[contenteditable="true"]` editors (sets both text/html and text/plain on synthetic paste). */
  html?: string;
  /** When true on `fill`, do not clear existing editor contents; collapse caret to the end and append cleanly. */
  append?: boolean;
  /** Explicit visible-text locator usable on all browser actions (including fill/type/select without colliding with input `text`). */
  matchText?: string;
  /** Semantic label locator (<label>, aria-label, aria-labelledby, or visual proximity for unlinked SPA labels). */
  label?: string;
  /** Semantic placeholder locator ([placeholder], [data-placeholder], or custom SPA dropdown placeholder text). */
  placeholder?: string;
  /** Proximity anchor text to locate the nearest interactive control or disambiguate multiple matches. */
  near?: string;
  /** Semantic ARIA role locator (e.g. button, link, menuitem, tab) for browser actions. */
  role?: string;
  /** 0-based index selecting among visible, non-occluded locator matches (browser). */
  nth?: number;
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
  /** Optional client-staged files transferred to a remote relay for cross-host `upload` actions. */
  stagedFiles?: StagedUploadFile[];
  /** Optional CSS selector for browser actions (click, dblclick, hover, focus, fill, type, select, check, uncheck, upload) when no snapshot ref is available. */
  selector?: string;
  /** When true on browser click/dblclick, verify that a file lands in downloadDir and fail with download_not_triggered if none appear. */
  expectDownload?: boolean;
  /** Target download directory on the execution host (defaults to OS homedir/Downloads). */
  downloadDir?: string;
  /** Download verification timeout in ms when expectDownload is true (default 15000, max 60000). */
  downloadTimeoutMs?: number;
  /** Skip capturing a post-action snapshot (used for fast intermediate batch steps). */
  skipPostSnapshot?: boolean;
  /** Include newly revealed interactive refs diff (`addedRefs` / `*` markers) after browser clicks (default true when post-snapshot is enabled). */
  revealDiff?: boolean;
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
  /** Downloaded files observed when expectDownload is enabled on browser click actions. */
  downloads?: DownloadedFileInfo[];
  /** Fresh post-action snapshot captured from the upstream response (avoids a second snapshot round-trip). */
  snapshot?: SnapshotBuildResult;
  /** Newly revealed interactive `@eN` refs compared against the previous snapshot (e.g. custom dropdown options after click). */
  addedRefs?: Record<string, SnapshotRefInfo>;
  /** True when the upstream explicitly reported the tree did not change (e.g. agent-browser unchanged / "No change"). */
  snapshotUnchanged?: boolean;
  /** Observable recovery metadata when a pinned handle was rescued from a stale_ref without side effects. */
  recovery?: {
    staleRef?: {
      rescanned: boolean;
      retried: boolean;
      fromRef?: string;
      ref?: string;
    };
  };
  /** Optional latency breakdown: full act handling time and time spent in the upstream engine. */
  timingsMs?: { total: number; upstream?: number };
}

export interface WaitRequest {
  text?: string;
  gone?: string;
  enabled?: string;
  /** CSS selector to wait for until attached/visible in the DOM (browser). */
  selector?: string;
  /** Lightweight bounded settle delay in ms (<= 10000ms) for UI transitions inside batches. */
  delayMs?: number;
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
    selector?: string;
    delayMs?: number;
  };
}

export type ScreenshotFormat = "png" | "jpeg" | "webp";

export interface ScreenshotRequest {
  fullPage?: boolean;
  format?: ScreenshotFormat;
  /** Opt-in Set-of-Mark overlay drawing numbered `@eN` boxes during capture (cleaned up in finally; default false). */
  annotate?: boolean;
  /** Allow bringing the target to the foreground when background capture is unavailable (default false). */
  foreground?: boolean;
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
  /**
   * Internal opt-out for challenge detection. Used only when scanning a native
   * browser permission dialog whose underlying page may contain challenge-like
   * text; never set this for normal page snapshots.
   */
  skipChallengeCheck?: boolean;
  /** Force bypassing the in-memory snapshot cache for this call. */
  noCache?: boolean;
}

/**
 * One deterministic step inside a small relay-side batch. Steps execute in
 * order against the same target and inherit the batch session/foreground.
 */
export interface BatchStep {
  op: "act" | "wait" | "snapshot";
  request?: ActRequest | WaitRequest | SnapshotRequestOptions;
  /** Shorthand for lightweight `{ op: "wait", delayMs: number }` settle steps (<= 10000ms). */
  delayMs?: number;
}

export type BatchPostSnapshotMode = "final" | "none" | "each";

/** A small deterministic sequence (max 20 steps) executed atomically per step in order. */
export interface BatchRequest {
  steps: readonly BatchStep[];
  /** Default true: stop immediately after the first failing step. */
  stopOnError?: boolean;
  /**
   * Snapshot capture strategy for the batch (default "final"):
   * - "final": intermediate act steps skip post-action snapshots; one final snapshot is captured at the end.
   * - "none": intermediate act steps skip post-action snapshots and no final snapshot is captured.
   * - "each": each act step captures its own post-action snapshot as usual.
   */
  postSnapshot?: BatchPostSnapshotMode;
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
  error?: AnyErrorPayload;
  durationMs: number;
}

export interface BatchResult {
  completed: number;
  total: number;
  stoppedEarly: boolean;
  results: BatchStepResult[];
  /** Single post-batch snapshot captured when postSnapshot === "final" (default). */
  snapshot?: SnapshotView;
  totalDurationMs: number;
}

/** A platform driver adapts one surface to the six atomic verbs. */
export interface AnyDriver {
  readonly surface: Surface;
  readonly name?: string;
  capabilities(): DriverCapabilities | Promise<DriverCapabilities>;
  targets(): DriverTargetInfo[] | Promise<DriverTargetInfo[]>;
  snapshot(target: ParsedTarget, opts?: SnapshotRequestOptions): Promise<SnapshotBuildResult>;
  act(target: ParsedTarget, req: ActRequest): Promise<ActResult>;
  wait(target: ParsedTarget, req: WaitRequest): Promise<WaitResult>;
  screenshot(target: ParsedTarget, req?: ScreenshotRequest): Promise<ScreenshotResult>;
  onSessionRelease?(target: ParsedTarget, lease: SessionLease): void | Promise<void>;
  /**
   * Optional zero-cost state resync used when the router serves a cached
   * snapshot: drivers refresh their pinned ref table from the cached state
   * without re-scanning upstream.
   */
  restoreSnapshotState?(target: ParsedTarget, opts: SnapshotRequestOptions, result: SnapshotBuildResult): void;
  /**
   * Optional upstream change event source (e.g. MCP resource notifications or
   * detected URL/title changes). The router invalidates any cached snapshot for
   * the affected target immediately when notified.
   */
  onTargetChange?(listener: (target?: string) => void): () => void;
  close?(): Promise<void>;
}

/** @deprecated Use `AnyDriver`. */
export type OmniDriver = AnyDriver;
