import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import type { ActRequest, BatchRequest, StagedUploadFile } from "./driver.js";
import { AnyError } from "./errors.js";

/** Maximum size of a single client-staged remote upload file (25 MiB). */
export const REMOTE_UPLOAD_MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Maximum total size of all client-staged files in a single request (50 MiB). */
export const REMOTE_UPLOAD_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
/** Subdirectory created inside the relay's first allowed uploadDir for staged files. */
export const REMOTE_UPLOAD_STAGING_DIR_NAME = ".any-use-staging";
/** Default retention TTL for staged files on the relay host (5 minutes). */
export const REMOTE_UPLOAD_DEFAULT_TTL_MS = 300_000;

const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_STAGED_FILENAME_LEN = 128;
const MAX_STAGED_EXT_LEN = 16;

/** Default-safe policy for high-risk browser primitives (`eval`, `upload`, and `downloadDir`). */
export interface ActSecurityPolicy {
  /** When `false`, in-page JS evaluation (`eval`) is denied. */
  allowEval?: boolean;
  /** Allowed upload directories. An empty array denies every upload. */
  uploadDirs?: string[];
  /** Optional additional allowed download directories (default Downloads dir is always allowed). */
  downloadDirs?: string[];
}

/**
 * Server-safe defaults used by relay and MCP entrypoints: deny `eval` and all
 * uploads unless the operator explicitly enables them.
 */
export function resolveServerActSecurity(policy?: ActSecurityPolicy): {
  allowEval: boolean;
  uploadDirs: string[];
} {
  return {
    allowEval: policy?.allowEval ?? false,
    uploadDirs: policy?.uploadDirs ?? []
  };
}

/** Resolve symlinks (including broken symlink targets) for an existing path or its nearest existing ancestor. */
export function canonicalPath(input: string, depth = 0): string {
  const abs = resolvePath(input);
  try {
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      if (depth < 40) {
        const link = readlinkSync(abs);
        const target = isAbsolute(link) ? link : resolvePath(dirname(abs), link);
        return canonicalPath(target, depth + 1);
      }
      return abs;
    }
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  } catch {
    // Path does not exist yet: canonicalize the nearest existing ancestor and re-append the tail.
  }
  const parent = dirname(abs);
  if (parent === abs) return abs;
  return join(canonicalPath(parent, depth), basename(abs));
}

export function isContainedPath(allowedDir: string, candidatePath: string): boolean {
  let allowed = allowedDir;
  let candidate = candidatePath;
  if (process.platform === "win32") {
    allowed = allowed.toLowerCase();
    candidate = candidate.toLowerCase();
  }
  const rel = relative(allowed, candidate);
  if (rel === "") return false;
  if (rel.startsWith("..")) return false;
  if (isAbsolute(rel)) return false;
  return true;
}

export function isSameOrContainedPath(allowedDir: string, candidatePath: string): boolean {
  let allowed = allowedDir;
  let candidate = candidatePath;
  if (process.platform === "win32") {
    allowed = allowed.toLowerCase();
    candidate = candidate.toLowerCase();
  }
  const rel = relative(allowed, candidate);
  if (rel === "") return true;
  if (rel.startsWith("..")) return false;
  if (isAbsolute(rel)) return false;
  return true;
}

/** Resolve the OS default Chrome/browser Downloads directory on the current host. */
export function defaultDownloadDir(): string {
  return join(os.homedir(), "Downloads");
}

/**
 * Sanitize a user-supplied filename or path into a safe single-segment basename:
 * - strips all `/` and `\` path components and traversal segments (`..`)
 * - strips NUL, ASCII control characters, and Windows-forbidden filename chars
 * - neutralizes Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`)
 * - caps total length while preserving a clean file extension (e.g. `.jpg`, `.zip`)
 */
export function sanitizeStagedFilename(rawName: string, index = 0): string {
  const fallback = `upload-${index + 1}`;
  if (typeof rawName !== "string") return fallback;
  // Take the last non-empty segment after splitting on both POSIX and Windows separators.
  const segments = rawName.split(/[/\\]+/).filter((part) => part.length > 0 && part !== "." && part !== "..");
  let leaf = segments.length > 0 ? (segments[segments.length - 1] as string) : "";
  // Strip NUL, control characters, and Windows-forbidden characters (< > : " / \ | ? *).
  leaf = leaf.replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, "_");
  // Collapse any remaining traversal dots and trim leading/trailing dots & whitespace.
  leaf = leaf.replace(/\.{2,}/g, ".").replace(/^[\s.]+|[\s.]+$/g, "");
  if (leaf === "") return fallback;

  // Separate a clean trailing extension if present.
  let stem = leaf;
  let ext = "";
  const lastDot = leaf.lastIndexOf(".");
  if (lastDot > 0 && lastDot < leaf.length - 1) {
    const candidateExt = leaf.slice(lastDot);
    if (candidateExt.length <= MAX_STAGED_EXT_LEN && /^\.[A-Za-z0-9]+$/.test(candidateExt)) {
      stem = leaf.slice(0, lastDot).replace(/[\s.]+$/g, "");
      ext = candidateExt;
    }
  }
  if (stem === "") stem = fallback;

  // Guard Windows reserved device names (Windows checks the component before the first dot).
  const firstDot = stem.indexOf(".");
  const devicePrefix = firstDot >= 0 ? stem.slice(0, firstDot) : stem;
  if (WINDOWS_RESERVED_DEVICE_RE.test(devicePrefix)) {
    stem = `_${stem}`;
  }

  const maxStemLen = Math.max(1, MAX_STAGED_FILENAME_LEN - ext.length);
  if (stem.length > maxStemLen) {
    stem = stem.slice(0, maxStemLen).replace(/[\s.]+$/g, "");
    if (stem === "") stem = fallback;
  }

  // Re-check device name in case truncation produced one.
  const truncatedFirstDot = stem.indexOf(".");
  const truncatedPrefix = truncatedFirstDot >= 0 ? stem.slice(0, truncatedFirstDot) : stem;
  if (WINDOWS_RESERVED_DEVICE_RE.test(truncatedPrefix)) {
    stem = `_${stem.slice(0, Math.max(1, maxStemLen - 1))}`;
  }

  return `${stem}${ext}`;
}

export interface PrepareRemoteUploadOptions {
  /** Client-side allowed upload directories (`--upload-dir` / `ANY_USE_UPLOAD_DIRS`). */
  uploadDirs?: readonly string[];
  /** Per-file byte limit (default 25 MiB). */
  maxFileBytes?: number;
  /** Per-request cumulative byte limit (default 50 MiB). */
  maxTotalBytes?: number;
  /** Shared mutable byte budget across multiple steps in a batch. */
  budget?: { usedBytes: number };
}

function localPathExists(rawPath: string): boolean {
  try {
    lstatSync(rawPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Inspect a remote `upload` act request on the client side:
 * - Any path that does NOT exist locally (e.g. a remote Windows path such as
 *   `C:\Users\...\a.zip` sent from Linux) is preserved verbatim in `paths` for
 *   100% backward compatibility.
 * - Any path that DOES exist locally MUST pass the client's `uploadDirs`
 *   whitelist (symlink & `..` safe), be a regular file, and fit within the
 *   per-file / per-request byte limits before being read and attached as
 *   `stagedFiles`. Unauthorized local files fail closed locally with
 *   `permission_denied` and are never read or transmitted.
 */
export function prepareRemoteUploadActRequest(
  req: ActRequest,
  options: PrepareRemoteUploadOptions = {}
): ActRequest {
  if (req.kind !== "upload") return req;
  if (!Array.isArray(req.paths) || req.paths.length === 0) return req;

  const maxFileBytes =
    typeof options.maxFileBytes === "number" && Number.isFinite(options.maxFileBytes) && options.maxFileBytes > 0
      ? Math.trunc(options.maxFileBytes)
      : REMOTE_UPLOAD_MAX_FILE_BYTES;
  const maxTotalBytes =
    typeof options.maxTotalBytes === "number" && Number.isFinite(options.maxTotalBytes) && options.maxTotalBytes > 0
      ? Math.trunc(options.maxTotalBytes)
      : REMOTE_UPLOAD_MAX_TOTAL_BYTES;
  const budget = options.budget ?? { usedBytes: 0 };

  const uploadDirs = (options.uploadDirs ?? [])
    .map((dir) => (typeof dir === "string" ? dir.trim() : ""))
    .filter((dir) => dir.length > 0);
  const allowedDirs = uploadDirs.map((dir) => canonicalPath(dir));

  const passthroughPaths: string[] = [];
  const stagedFiles: StagedUploadFile[] = Array.isArray(req.stagedFiles) ? [...req.stagedFiles] : [];
  let stagedAny = false;

  for (let i = 0; i < req.paths.length; i += 1) {
    const rawPath = req.paths[i];
    if (typeof rawPath !== "string" || rawPath.trim() === "") {
      passthroughPaths.push(rawPath as string);
      continue;
    }
    if (!localPathExists(rawPath)) {
      passthroughPaths.push(rawPath);
      continue;
    }

    // Local file exists: strictly enforce client-side uploadDirs whitelist BEFORE reading any bytes!
    if (allowedDirs.length === 0) {
      throw new AnyError(
        "permission_denied",
        `Local file upload "${rawPath}" requires an explicit client --upload-dir or ANY_USE_UPLOAD_DIRS whitelist.`,
        {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Pass --upload-dir <dir> or set ANY_USE_UPLOAD_DIRS on the client."
        }
      );
    }
    const candidate = canonicalPath(rawPath);
    if (!allowedDirs.some((allowed) => isContainedPath(allowed, candidate))) {
      throw new AnyError(
        "permission_denied",
        `Upload path "${rawPath}" is outside the allowed client upload directories.`,
        {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Add an allowed directory with --upload-dir <dir> or ANY_USE_UPLOAD_DIRS."
        }
      );
    }

    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(candidate);
    } catch (error) {
      throw new AnyError(
        "not_found",
        `Upload file "${rawPath}" could not be accessed: ${error instanceof Error ? error.message : String(error)}`,
        { retryable: false, sideEffectDelivered: "no" }
      );
    }
    if (!st.isFile()) {
      throw new AnyError(
        "invalid_argument",
        `Upload path "${rawPath}" is not a regular file.`,
        {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Pass paths to regular files (directories and special files cannot be uploaded)."
        }
      );
    }
    if (st.size > maxFileBytes) {
      throw new AnyError(
        "invalid_argument",
        `Upload file "${rawPath}" (${st.size} bytes) exceeds the per-file remote upload limit of ${maxFileBytes} bytes.`,
        {
          retryable: false,
          sideEffectDelivered: "no",
          hint: `Keep each uploaded file at or below ${Math.floor(maxFileBytes / (1024 * 1024))} MiB.`
        }
      );
    }
    if (budget.usedBytes + st.size > maxTotalBytes) {
      throw new AnyError(
        "invalid_argument",
        `Total remote upload size (${budget.usedBytes + st.size} bytes) exceeds the per-request limit of ${maxTotalBytes} bytes.`,
        {
          retryable: false,
          sideEffectDelivered: "no",
          hint: `Keep total uploaded bytes per request at or below ${Math.floor(maxTotalBytes / (1024 * 1024))} MiB.`
        }
      );
    }

    const bytes = readFileSync(candidate);
    if (bytes.length > maxFileBytes) {
      throw new AnyError(
        "invalid_argument",
        `Upload file "${rawPath}" (${bytes.length} bytes) exceeds the per-file remote upload limit of ${maxFileBytes} bytes.`,
        { retryable: false, sideEffectDelivered: "no" }
      );
    }
    if (budget.usedBytes + bytes.length > maxTotalBytes) {
      throw new AnyError(
        "invalid_argument",
        `Total remote upload size (${budget.usedBytes + bytes.length} bytes) exceeds the per-request limit of ${maxTotalBytes} bytes.`,
        { retryable: false, sideEffectDelivered: "no" }
      );
    }
    budget.usedBytes += bytes.length;
    stagedFiles.push({
      name: sanitizeStagedFilename(rawPath, i),
      contentBase64: bytes.toString("base64"),
      sizeBytes: bytes.length
    });
    stagedAny = true;
  }

  if (!stagedAny) return req;
  const next: ActRequest = {
    ...req,
    stagedFiles
  };
  if (passthroughPaths.length > 0) {
    next.paths = passthroughPaths;
  } else {
    delete next.paths;
  }
  return next;
}

/** Prepare any `op: "act", kind: "upload"` steps inside a remote batch request with a shared total byte budget. */
export function prepareRemoteUploadBatchRequest(
  req: BatchRequest,
  options: PrepareRemoteUploadOptions = {}
): BatchRequest {
  if (!Array.isArray(req.steps) || req.steps.length === 0) return req;
  const budget = options.budget ?? { usedBytes: 0 };
  let changed = false;
  const steps = req.steps.map((step) => {
    if (step.op !== "act" || !step.request) return step;
    const actReq = step.request as ActRequest;
    if (actReq.kind !== "upload") return step;
    const prepared = prepareRemoteUploadActRequest(actReq, { ...options, budget });
    if (prepared === actReq) return step;
    changed = true;
    return { ...step, request: prepared };
  });
  return changed ? { ...req, steps } : req;
}

/** Optional context passed to `assertActSecurity`. */
export interface AssertActSecurityOptions {
  /**
   * When `true`, the target is a `remote:<host>/...` target that will be
   * forwarded to a remote relay host. Local `allowEval` policy is still
   * enforced fail-closed, while `uploadDirs` path validation is delegated to
   * the remote relay host (which enforces its own fail-closed whitelist
   * against the remote host's filesystem).
   */
  remoteTarget?: boolean;
}

/**
 * Enforce an optional act security policy before invoking any driver.
 *
 * - `security.allowEval === false` rejects `eval` (for both local and remote targets).
 * - `security.uploadDirs !== undefined` requires every local upload path to live
 *   inside one of the allowed directories after resolving symlinks and `..`.
 *   For `remote:<host>/...` targets (`remoteTarget: true`), upload path validation
 *   is delegated to the remote relay host.
 */
export function assertActSecurity(
  policy: ActSecurityPolicy | undefined,
  req: Pick<ActRequest, "kind" | "paths" | "downloadDir">,
  options?: AssertActSecurityOptions
): void {
  if (policy === undefined) return;
  if (req.kind === "eval" && policy.allowEval === false) {
    throw new AnyError(
      "permission_denied",
      "In-page JS evaluation (eval) is disabled by default.",
      {
        retryable: false,
        sideEffectDelivered: "no",
        hint: "Start relay/mcp with --allow-eval or set ANY_USE_ALLOW_EVAL=1."
      }
    );
  }
  if (
    typeof req.downloadDir === "string" &&
    req.downloadDir.trim() !== "" &&
    options?.remoteTarget !== true
  ) {
    if (req.downloadDir.includes("\0")) {
      throw new AnyError("invalid_argument", "downloadDir must not contain NUL bytes.", {
        retryable: false,
        sideEffectDelivered: "no"
      });
    }
    const candidate = canonicalPath(req.downloadDir.trim());
    const allowedRoots = [
      canonicalPath(defaultDownloadDir()),
      ...(policy.downloadDirs ?? []).map((dir) => canonicalPath(dir)),
      ...(policy.uploadDirs ?? []).map((dir) => canonicalPath(dir))
    ];
    if (!allowedRoots.some((allowed) => isSameOrContainedPath(allowed, candidate))) {
      throw new AnyError(
        "permission_denied",
        `Download directory "${req.downloadDir}" is outside the allowed download directories (default ~/Downloads or configured allowed dirs).`,
        {
          retryable: false,
          sideEffectDelivered: "no",
          hint: "Omit --download-dir to use the host's default Downloads folder, or choose a directory inside ~/Downloads or an allowed --upload-dir."
        }
      );
    }
  }
  if (req.kind === "upload" && policy.uploadDirs !== undefined) {
    if (options?.remoteTarget === true) return;
    if (policy.uploadDirs.length === 0) {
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
    const allowedDirs = policy.uploadDirs.map((dir) => canonicalPath(dir));
    const paths = Array.isArray(req.paths) ? req.paths : [];
    for (const rawPath of paths) {
      if (typeof rawPath !== "string") continue;
      const candidate = canonicalPath(rawPath);
      if (!allowedDirs.some((allowed) => isContainedPath(allowed, candidate))) {
        throw new AnyError(
          "permission_denied",
          `Upload path "${rawPath}" is outside the allowed upload directories.`,
          {
            retryable: false,
            sideEffectDelivered: "no",
            hint: "Add an allowed directory with --upload-dir <dir> or ANY_USE_UPLOAD_DIRS."
          }
        );
      }
    }
  }
}
