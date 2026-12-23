import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import type { ActRequest } from "./driver.js";
import { AnyError } from "./errors.js";

/** Default-safe policy for high-risk browser primitives (`eval` and `upload`). */
export interface ActSecurityPolicy {
  /** When `false`, in-page JS evaluation (`eval`) is denied. */
  allowEval?: boolean;
  /** Allowed upload directories. An empty array denies every upload. */
  uploadDirs?: string[];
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
function canonicalPath(input: string, depth = 0): string {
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

function isContainedPath(allowedDir: string, candidatePath: string): boolean {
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
  req: Pick<ActRequest, "kind" | "paths">,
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
