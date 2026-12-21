import type { OmniErrorPayload } from "./errors.js";

export interface SnapshotRefInfo {
  role: string;
  name?: string;
  key?: string;
}
export interface SnapshotView {
  text: string;
  treeDiff: boolean;
  refs: Record<string, SnapshotRefInfo>;
  nodeCount: number;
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
export type OmniEnvelope<T = unknown> = OmniSuccessEnvelope<T> | OmniFailureEnvelope;
export interface OkEnvelopeExtra {
  target?: string;
  snapshot?: SnapshotView;
}

export function okEnvelope<T>(data?: T, extra: OkEnvelopeExtra = {}): OmniSuccessEnvelope<T> {
  return {
    ok: true,
    ...(extra.target !== undefined ? { target: extra.target } : {}),
    ...(data !== undefined ? { data } : {}),
    ...(extra.snapshot !== undefined ? { snapshot: extra.snapshot } : {}),
  };
}
export const errorEnvelope = (error: OmniErrorPayload, target?: string): OmniFailureEnvelope => ({
  ok: false,
  error,
  ...(target !== undefined ? { target } : {}),
});
export const isSuccessEnvelope = <T>(env: OmniEnvelope<T>): env is OmniSuccessEnvelope<T> =>
  env.ok === true;
