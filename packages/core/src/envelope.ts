import type { OmniErrorPayload } from "./errors.js";
import type { A11yRect } from "./tree.js";

/** Lightweight description of a snapshot ref exposed to clients. */
export interface SnapshotRefInfo {
  role: string;
  name?: string;
  key?: string;
  /** Cached element bounds from the upstream tree, when available. */
  rect?: A11yRect;
}

/** The snapshot portion of a successful envelope. */
export interface SnapshotView {
  /** Full or delta(-prefixed) text rendering of the accessibility tree. */
  text: string;
  /** True when `text` is a delta against the previous snapshot (including "No change"). */
  treeDiff: boolean;
  /** Map of `@eN` ref to a short description of the referenced element. */
  refs: Record<string, SnapshotRefInfo>;
  /** Number of node lines rendered (excluding truncation placeholders). */
  nodeCount: number;
  /** True when maxNodes/maxDepth hid part of the tree. */
  truncated: boolean;
}

export interface OmniSuccessEnvelope<T = unknown> {
  ok: true;
  target?: string;
  data?: T;
  snapshot?: SnapshotView;
}

export interface OmniFailureEnvelope {
  ok: false;
  target?: string;
  error: OmniErrorPayload;
}

/** Unified machine-readable response envelope used by CLI --json and all MCP tools. */
export type OmniEnvelope<T = unknown> = OmniSuccessEnvelope<T> | OmniFailureEnvelope;

export function okEnvelope<T>(data?: T, extra: { target?: string; snapshot?: SnapshotView } = {}): OmniSuccessEnvelope<T> {
  const envelope: OmniSuccessEnvelope<T> = { ok: true };
  if (extra.target !== undefined) envelope.target = extra.target;
  if (data !== undefined) envelope.data = data;
  if (extra.snapshot !== undefined) envelope.snapshot = extra.snapshot;
  return envelope;
}

export function errorEnvelope(error: OmniErrorPayload, target?: string): OmniFailureEnvelope {
  const envelope: OmniFailureEnvelope = { ok: false, error };
  if (target !== undefined) envelope.target = target;
  return envelope;
}

export function isSuccessEnvelope<T>(envelope: OmniEnvelope<T>): envelope is OmniSuccessEnvelope<T> {
  return envelope.ok === true;
}
