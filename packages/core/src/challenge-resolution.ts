import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ChallengeDetails } from "./challenge.js";
import { AnyError, type AnyErrorPayload } from "./errors.js";

export type ChallengePolicyMode = "escalate" | "auto";

export const CHALLENGE_POLICY_ENV = "ANY_USE_CHALLENGE_POLICY";
export const LEGACY_CHALLENGE_POLICY_ENV = "OMNI_USE_CHALLENGE_POLICY";
export const CHALLENGE_ARTIFACT_DIR_ENV = "ANY_USE_CHALLENGE_ARTIFACT_DIR";
export const LEGACY_CHALLENGE_ARTIFACT_DIR_ENV = "OMNI_USE_CHALLENGE_ARTIFACT_DIR";
export const CHALLENGE_MAX_ATTEMPTS_ENV = "ANY_USE_CHALLENGE_MAX_ATTEMPTS";

/** Parse the opt-in challenge policy. Anything except an affirmative value keeps the safe default. */
export function parseChallengePolicyMode(raw: string | null | undefined): ChallengePolicyMode {
  if (typeof raw !== "string") return "escalate";
  const value = raw.trim().toLowerCase();
  return value === "auto" || value === "1" || value === "true" || value === "on" ? "auto" : "escalate";
}

/** Parse a bounded positive attempt count, falling back when unset or invalid. */
export function parseChallengeMaxAttempts(raw: string | null | undefined | number, fallback = 2): number {
  const parsed =
    typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(5, Math.trunc(parsed));
}

export interface ChallengeSolverContext {
  /** Structured details from the challenge_detected error. */
  details: ChallengeDetails;
  /** Target URI that encountered the challenge. */
  target: string;
  /** Verb/operation that observed the challenge (snapshot, act:click, wait, ...). */
  operation: string;
  /** Sanitized call request that triggered the challenge. */
  request?: unknown;
  /** 1-based attempt index within the current resolution round. */
  attempt: number;
  /** Optional caller/agent label, when available. */
  caller?: string;
}

export interface ChallengeSolverResult {
  solved: boolean;
  solver: string;
  reason?: string;
  retryable?: boolean;
  data?: unknown;
  /** Paths or ids of evidence files produced by this solve attempt. */
  artifacts?: string[];
}

export interface ChallengeSolver {
  id: string;
  supports(context: ChallengeSolverContext): boolean | Promise<boolean>;
  solve(context: ChallengeSolverContext): Promise<ChallengeSolverResult>;
}

export interface ChallengeResolutionAttempt {
  solver: string;
  attempt: number;
  solved: boolean;
  reason?: string;
  durationMs: number;
  data?: unknown;
  artifacts?: string[];
}

export interface ChallengeResolutionResult {
  attempted: boolean;
  solved: boolean;
  attempts: ChallengeResolutionAttempt[];
  solver?: string;
  artifactPath?: string;
}

export interface ChallengeResolverOptions {
  mode?: ChallengePolicyMode;
  solvers?: ChallengeSolver[];
  maxAttempts?: number;
  /** Directory for JSON evidence bundles; omitted disables persistence. */
  artifactDir?: string;
  now?: () => number;
  /** Optional custom writer (tests or remote storage). */
  writeArtifact?: (path: string, content: string) => Promise<void>;
}

export interface ChallengeResolutionSummary {
  attempted: boolean;
  solved: boolean;
  attempts: ChallengeResolutionAttempt[];
  solver?: string;
  artifactPath?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Rehydrate challenge details from an arbitrary AnyError payload, filling safe defaults. */
export function challengeDetailsFromError(
  payload: AnyErrorPayload | Record<string, unknown>,
  fallbackTarget = ""
): ChallengeDetails {
  const raw = isPlainRecord(payload) && isPlainRecord(payload.details) ? payload.details : payload;
  const details = isPlainRecord(raw) ? raw : {};
  const provider = stringValue(details.provider).trim();
  return {
    ...details,
    provider: provider !== "" ? provider : "unknown",
    signal: stringValue(details.signal) !== "" ? stringValue(details.signal) : "challenge_detected",
    url: stringValue(details.url),
    title: stringValue(details.title),
    target: stringValue(details.target) !== "" ? stringValue(details.target) : fallbackTarget,
    detectedAt: stringValue(details.detectedAt) !== "" ? stringValue(details.detectedAt) : new Date().toISOString()
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message !== "") return error.message;
  return typeof error === "string" && error !== "" ? error : "solver failed";
}

function artifactSummary(resolution: ChallengeResolutionResult): ChallengeResolutionSummary {
  return {
    attempted: resolution.attempted,
    solved: resolution.solved,
    attempts: resolution.attempts,
    ...(resolution.solver !== undefined ? { solver: resolution.solver } : {}),
    ...(resolution.artifactPath !== undefined ? { artifactPath: resolution.artifactPath } : {})
  };
}

/** Attach solver attempts/artifacts to a challenge_detected error without changing its terminal status. */
export function withChallengeResolutionDetails(
  error: AnyError,
  resolution: ChallengeResolutionResult
): AnyError {
  const details = isPlainRecord(error.details) ? { ...error.details } : {};
  details.challengeResolution = artifactSummary(resolution);
  return new AnyError(error.code, error.message, {
    retryable: error.retryable,
    sideEffectDelivered: error.sideEffectDelivered,
    ...(error.hint !== undefined ? { hint: error.hint } : {}),
    details
  });
}

/**
 * Runs an ordered list of pluggable solvers until one reports success.
 * It is deliberately transport-agnostic: drivers provide context and solvers,
 * while this class owns attempt limits, timing, error isolation and artifact JSON.
 */
export class ChallengeResolver {
  private mode: ChallengePolicyMode;
  private solvers: ChallengeSolver[];
  private maxAttempts: number;
  private artifactDir?: string;
  private now: () => number;
  private writeArtifact: (path: string, content: string) => Promise<void>;

  constructor(options: ChallengeResolverOptions = {}) {
    this.mode = options.mode ?? "escalate";
    this.solvers = options.solvers ?? [];
    this.maxAttempts = parseChallengeMaxAttempts(options.maxAttempts ?? 2, 2);
    this.artifactDir = options.artifactDir;
    this.now = options.now ?? (() => Date.now());
    this.writeArtifact =
      options.writeArtifact ??
      (async (path, content) => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content, "utf8");
      });
  }

  async resolve(input: Omit<ChallengeSolverContext, "attempt">): Promise<ChallengeResolutionResult> {
    if (this.mode !== "auto") {
      return { attempted: false, solved: false, attempts: [] };
    }
    const attempts: ChallengeResolutionAttempt[] = [];
    let solved = false;
    let solverId: string | undefined;
    for (let attempt = 1; attempt <= this.maxAttempts && !solved; attempt += 1) {
      for (const solver of this.solvers) {
        const context: ChallengeSolverContext = { ...input, attempt };
        const started = this.now();
        try {
          const supported = await solver.supports(context);
          if (!supported) continue;
          const outcome = await solver.solve(context);
          const result: ChallengeSolverResult = {
            ...outcome,
            solver: outcome.solver !== "" ? outcome.solver : solver.id
          };
          attempts.push({
            solver: solver.id,
            attempt,
            solved: result.solved,
            ...(result.reason !== undefined ? { reason: result.reason } : {}),
            durationMs: Math.max(0, this.now() - started),
            ...(result.data !== undefined ? { data: result.data } : {}),
            ...(result.artifacts !== undefined ? { artifacts: result.artifacts } : {})
          });
          if (result.solved) {
            solved = true;
            solverId = result.solver !== "" ? result.solver : solver.id;
            break;
          }
        } catch (error) {
          attempts.push({
            solver: solver.id,
            attempt,
            solved: false,
            reason: errorMessage(error),
            durationMs: Math.max(0, this.now() - started)
          });
        }
      }
    }
    let artifactPath: string | undefined;
    if (this.artifactDir !== undefined && this.artifactDir !== "") {
      artifactPath = await this.persistArtifact(input, attempts, solved, solverId);
    }
    return {
      attempted: true,
      solved,
      attempts,
      ...(solverId !== undefined ? { solver: solverId } : {}),
      ...(artifactPath !== undefined ? { artifactPath } : {})
    };
  }

  private async persistArtifact(
    context: Omit<ChallengeSolverContext, "attempt">,
    attempts: ChallengeResolutionAttempt[],
    solved: boolean,
    solverId: string | undefined
  ): Promise<string | undefined> {
    if (this.artifactDir === undefined || this.artifactDir === "") return undefined;
    try {
      const timestamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
      const hash = createHash("sha1")
        .update(`${context.target}|${context.operation}|${context.details.url}|${context.details.detectedAt}`)
        .digest("hex")
        .slice(0, 8);
      const path = join(this.artifactDir, `challenge-${timestamp}-${hash}.json`);
      const artifact = {
        schemaVersion: 1,
        recordedAt: new Date(this.now()).toISOString(),
        context,
        attempts,
        solved,
        ...(solverId !== undefined ? { solver: solverId } : {})
      };
      await this.writeArtifact(path, JSON.stringify(artifact, null, 2));
      return path;
    } catch {
      // Evidence capture is best-effort and must never break the primary operation.
      return undefined;
    }
  }
}
