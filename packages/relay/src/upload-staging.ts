import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AnyError,
  REMOTE_UPLOAD_DEFAULT_TTL_MS,
  REMOTE_UPLOAD_MAX_FILE_BYTES,
  REMOTE_UPLOAD_MAX_TOTAL_BYTES,
  REMOTE_UPLOAD_STAGING_DIR_NAME,
  canonicalPath,
  isContainedPath,
  sanitizeStagedFilename
} from "@any-use/core";

export interface RelayUploadStagerOptions {
  /** Allowed upload directories configured on the relay server. Empty denies all staged uploads. */
  uploadDirs: readonly string[];
  /** Retention TTL for staged files in ms (default 300_000 = 5 minutes). */
  ttlMs?: number;
  /** Maximum decoded bytes per staged file (default 25 MiB). */
  maxFileBytes?: number;
  /** Maximum decoded bytes across all staged files in a single request (default 50 MiB). */
  maxTotalBytes?: number;
  /** Clock function (injectable for tests). */
  now?: () => number;
}

interface PendingStagingDir {
  dir: string;
  expiresAt: number;
}

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deduplicateFilename(name: string, used: Set<string>): string {
  const key = (value: string): string => (process.platform === "win32" ? value.toLowerCase() : value);
  if (!used.has(key(name))) {
    used.add(key(name));
    return name;
  }
  const dot = name.lastIndexOf(".");
  const hasExt = dot > 0 && dot < name.length - 1;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : "";
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${stem}-${suffix}${ext}`;
    if (!used.has(key(candidate))) {
      used.add(key(candidate));
      return candidate;
    }
  }
  const fallback = `${stem}-${randomUUID().slice(0, 8)}${ext}`;
  used.add(key(fallback));
  return fallback;
}

/**
 * Safely materializes client-staged upload files inside
 * `<resolvedUploadDirs[0]>/.any-use-staging/<uuid>/` and deletes expired
 * directories after a configurable TTL (default 5 minutes) so browser async
 * upload handlers (`FileReader` / `FormData` / XHR) never see `ERR_FILE_NOT_FOUND`.
 */
export class RelayUploadStager {
  private readonly resolvedUploadDirs: string[];
  private readonly stagingRoot: string | undefined;
  private readonly ttlMs: number;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly now: () => number;
  private readonly pending: PendingStagingDir[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(options: RelayUploadStagerOptions) {
    this.resolvedUploadDirs = options.uploadDirs
      .map((dir) => (typeof dir === "string" ? dir.trim() : ""))
      .filter((dir) => dir.length > 0)
      .map((dir) => canonicalPath(dir));
    this.stagingRoot =
      this.resolvedUploadDirs.length > 0
        ? join(this.resolvedUploadDirs[0] as string, REMOTE_UPLOAD_STAGING_DIR_NAME)
        : undefined;
    this.ttlMs =
      typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? Math.trunc(options.ttlMs)
        : REMOTE_UPLOAD_DEFAULT_TTL_MS;
    this.maxFileBytes =
      typeof options.maxFileBytes === "number" && Number.isFinite(options.maxFileBytes) && options.maxFileBytes > 0
        ? Math.trunc(options.maxFileBytes)
        : REMOTE_UPLOAD_MAX_FILE_BYTES;
    this.maxTotalBytes =
      typeof options.maxTotalBytes === "number" && Number.isFinite(options.maxTotalBytes) && options.maxTotalBytes > 0
        ? Math.trunc(options.maxTotalBytes)
        : REMOTE_UPLOAD_MAX_TOTAL_BYTES;
    this.now = options.now ?? (() => Date.now());
    this.sweepStaleOnStartup();
  }

  /** Configured staging root directory, or undefined when uploadDirs is empty. */
  get rootDir(): string | undefined {
    return this.stagingRoot;
  }

  /** Best-effort startup sweep removing leftover `.any-use-staging/*` entries older than TTL. */
  sweepStaleOnStartup(): void {
    if (this.stagingRoot === undefined) return;
    let entries: string[];
    try {
      entries = readdirSync(this.stagingRoot);
    } catch {
      return;
    }
    const cutoff = this.now() - this.ttlMs;
    const canonicalRoot = canonicalPath(this.stagingRoot);
    for (const entryName of entries) {
      const entryPath = join(this.stagingRoot, entryName);
      try {
        const canonicalEntry = canonicalPath(entryPath);
        if (!isContainedPath(canonicalRoot, canonicalEntry)) continue;
        const st = statSync(canonicalEntry);
        if (st.mtimeMs <= cutoff) {
          rmSync(canonicalEntry, { recursive: true, force: true });
        }
      } catch {
        // Best-effort cleanup; never crash startup.
      }
    }
  }

  /**
   * Validate, decode, and write client-staged files into a fresh UUID staging
   * directory under `resolvedUploadDirs[0]/.any-use-staging/`.
   * Immediately deletes the directory if any file fails validation or write.
   * On success, schedules delayed TTL removal (never deleting synchronously).
   */
  stageFiles(rawStagedFiles: unknown, budget: { usedBytes: number } = { usedBytes: 0 }): string[] {
    if (this.resolvedUploadDirs.length === 0 || this.stagingRoot === undefined) {
      throw new AnyError(
        "permission_denied",
        "File upload requires an explicit allowed directory.",
        {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Pass --upload-dir <dir> or set ANY_USE_UPLOAD_DIRS."
        }
      );
    }
    if (!Array.isArray(rawStagedFiles) || rawStagedFiles.length === 0) {
      throw new AnyError(
        "invalid_argument",
        'Remote upload "stagedFiles" must be a non-empty array.',
        { retryable: false, sideEffectDelivered: "no" }
      );
    }

    const decoded: Array<{ safeName: string; bytes: Buffer }> = [];
    const usedNames = new Set<string>();
    let batchBytes = 0;

    for (let i = 0; i < rawStagedFiles.length; i += 1) {
      const item = rawStagedFiles[i];
      if (!isRecord(item) || typeof item.name !== "string" || typeof item.contentBase64 !== "string") {
        throw new AnyError(
          "invalid_argument",
          `stagedFiles[${i}] must include string "name" and "contentBase64".`,
          { retryable: false, sideEffectDelivered: "no" }
        );
      }
      if (item.sizeBytes !== undefined) {
        if (
          typeof item.sizeBytes !== "number" ||
          !Number.isFinite(item.sizeBytes) ||
          !Number.isInteger(item.sizeBytes) ||
          item.sizeBytes < 0
        ) {
          throw new AnyError(
            "invalid_argument",
            `stagedFiles[${i}].sizeBytes must be a non-negative integer.`,
            { retryable: false, sideEffectDelivered: "no" }
          );
        }
        if (item.sizeBytes > this.maxFileBytes) {
          throw new AnyError(
            "invalid_argument",
            `Staged file "${item.name}" (${item.sizeBytes} bytes) exceeds the per-file limit of ${this.maxFileBytes} bytes.`,
            { retryable: false, sideEffectDelivered: "no" }
          );
        }
      }

      const cleanB64 = item.contentBase64.replace(/\s+/g, "");
      const estimatedBytes = Math.ceil((cleanB64.length * 3) / 4);
      if (estimatedBytes > this.maxFileBytes + 4) {
        throw new AnyError(
          "invalid_argument",
          `Staged file "${item.name}" exceeds the per-file limit of ${this.maxFileBytes} bytes.`,
          { retryable: false, sideEffectDelivered: "no" }
        );
      }
      if (cleanB64.length > 0 && (cleanB64.length % 4 !== 0 || !STRICT_BASE64_RE.test(cleanB64))) {
        throw new AnyError(
          "invalid_argument",
          `Staged file "${item.name}" has invalid base64 content.`,
          { retryable: false, sideEffectDelivered: "no" }
        );
      }

      const bytes = Buffer.from(cleanB64, "base64");
      if (item.sizeBytes !== undefined && item.sizeBytes !== bytes.length) {
        throw new AnyError(
          "invalid_argument",
          `Staged file "${item.name}" sizeBytes (${item.sizeBytes}) does not match decoded byte length (${bytes.length}).`,
          { retryable: false, sideEffectDelivered: "no" }
        );
      }
      if (bytes.length > this.maxFileBytes) {
        throw new AnyError(
          "invalid_argument",
          `Staged file "${item.name}" (${bytes.length} bytes) exceeds the per-file limit of ${this.maxFileBytes} bytes.`,
          { retryable: false, sideEffectDelivered: "no" }
        );
      }
      if (budget.usedBytes + batchBytes + bytes.length > this.maxTotalBytes) {
        throw new AnyError(
          "invalid_argument",
          `Total staged upload size (${budget.usedBytes + batchBytes + bytes.length} bytes) exceeds the per-request limit of ${this.maxTotalBytes} bytes.`,
          { retryable: false, sideEffectDelivered: "no" }
        );
      }
      batchBytes += bytes.length;
      const safeName = deduplicateFilename(sanitizeStagedFilename(item.name, i), usedNames);
      decoded.push({ safeName, bytes });
    }

    const allowedRoot = this.resolvedUploadDirs[0] as string;
    const batchDir = join(this.stagingRoot, randomUUID());
    const stagedPaths: string[] = [];
    try {
      mkdirSync(batchDir, { recursive: true, mode: 0o700 });
      const canonicalBatchDir = canonicalPath(batchDir);
      if (!isContainedPath(allowedRoot, canonicalBatchDir)) {
        throw new AnyError(
          "permission_denied",
          "Staging directory escaped the allowed upload directory.",
          { retryable: false, sideEffectDelivered: "no" }
        );
      }
      for (const file of decoded) {
        const destPath = join(canonicalBatchDir, file.safeName);
        const preCanonical = canonicalPath(destPath);
        if (!isContainedPath(canonicalBatchDir, preCanonical) || !isContainedPath(allowedRoot, preCanonical)) {
          throw new AnyError(
            "permission_denied",
            `Sanitized upload filename "${file.safeName}" escaped the staging directory.`,
            { retryable: false, sideEffectDelivered: "no" }
          );
        }
        writeFileSync(destPath, file.bytes, { mode: 0o600 });
        const postCanonical = canonicalPath(destPath);
        if (!isContainedPath(canonicalBatchDir, postCanonical) || !isContainedPath(allowedRoot, postCanonical)) {
          throw new AnyError(
            "permission_denied",
            `Written upload file "${file.safeName}" escaped the staging directory.`,
            { retryable: false, sideEffectDelivered: "no" }
          );
        }
        stagedPaths.push(postCanonical);
      }
      budget.usedBytes += batchBytes;
      this.pending.push({ dir: canonicalBatchDir, expiresAt: this.now() + this.ttlMs });
      this.scheduleNextSweep();
      return stagedPaths;
    } catch (error) {
      try {
        rmSync(batchDir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup of incomplete staging dir */
      }
      if (error instanceof AnyError) throw error;
      throw new AnyError(
        "internal_error",
        `Failed to write staged upload file: ${error instanceof Error ? error.message : String(error)}`,
        { retryable: false, sideEffectDelivered: "no" }
      );
    }
  }

  /** Remove any tracked staging directories whose TTL has elapsed. */
  sweepExpired(nowMs: number = this.now()): number {
    let removed = 0;
    const remaining: PendingStagingDir[] = [];
    for (const item of this.pending) {
      if (item.expiresAt <= nowMs) {
        try {
          rmSync(item.dir, { recursive: true, force: true });
        } catch {
          /* best-effort cleanup */
        }
        removed += 1;
      } else {
        remaining.push(item);
      }
    }
    this.pending.length = 0;
    this.pending.push(...remaining);
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.closed && this.pending.length > 0) {
      this.scheduleNextSweep();
    }
    return removed;
  }

  private scheduleNextSweep(): void {
    if (this.closed || this.pending.length === 0) return;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    let earliest = this.pending[0]!.expiresAt;
    for (let i = 1; i < this.pending.length; i += 1) {
      if (this.pending[i]!.expiresAt < earliest) earliest = this.pending[i]!.expiresAt;
    }
    const delay = Math.max(10, earliest - this.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.sweepExpired();
    }, delay);
    this.timer.unref?.();
  }

  /** Stop background sweep timers on relay shutdown. */
  close(): void {
    this.closed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
