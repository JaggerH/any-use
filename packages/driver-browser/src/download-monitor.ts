import { readdirSync, statSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import {
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  MAX_DOWNLOAD_TIMEOUT_MS,
  defaultDownloadDir,
  type DownloadedFileInfo
} from "@any-use/core";

const PARTIAL_DOWNLOAD_SUFFIX_RE = /\.(?:crdownload|tmp|part|download)$/i;
const IGNORED_OS_ENTRY_RE = /^(?:\.DS_Store|desktop\.ini|Thumbs\.db|\.com\.google\.Chrome\..+)$/i;
const DOWNLOAD_ARCHIVE_URL_RE =
  /\.(?:zip|tar\.gz|tgz|gz|bz2|xz|7z|rar|log|txt|csv|xlsx?|pdf|apk|ipa|dmg|pkg|exe|msi|bin|json)(?:$|[?#])/i;

export const DEFAULT_DOWNLOAD_POLL_INTERVAL_MS = 250;

export interface DownloadFileBaselineEntry {
  size: number;
  mtimeMs: number;
}

export interface DownloadDirSnapshot {
  dir: string;
  completed: Map<string, DownloadFileBaselineEntry>;
  partials: Map<string, DownloadFileBaselineEntry>;
}

export interface DownloadMonitorOptions {
  downloadDir?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface DownloadMonitorResult {
  downloads: DownloadedFileInfo[];
  elapsedMs: number;
  sawPartialTransfer: boolean;
}

export interface NetworkRequestSummary {
  reqid: number;
  method?: string;
  url: string;
  status?: number;
  resourceType?: string;
  contentDisposition?: string;
  looksLikeDownload: boolean;
}

export function resolveDownloadDir(downloadDir?: string): string {
  if (typeof downloadDir === "string" && downloadDir.trim() !== "") {
    return resolvePath(downloadDir.trim());
  }
  return resolvePath(defaultDownloadDir());
}

export function resolveDownloadTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.min(MAX_DOWNLOAD_TIMEOUT_MS, Math.max(1, Math.trunc(timeoutMs)));
  }
  return DEFAULT_DOWNLOAD_TIMEOUT_MS;
}

export function isPartialDownloadFilename(filename: string): boolean {
  return PARTIAL_DOWNLOAD_SUFFIX_RE.test(filename);
}

/**
 * Snapshot all regular files currently in `dir`, separating completed files
 * from active partial transfer markers (`.crdownload`, `.tmp`, `.part`, `.download`).
 * Missing directories yield empty maps rather than throwing.
 */
export function snapshotDownloadDir(dir: string): DownloadDirSnapshot {
  const completed = new Map<string, DownloadFileBaselineEntry>();
  const partials = new Map<string, DownloadFileBaselineEntry>();
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return { dir, completed, partials };
  }
  for (const name of entries) {
    if (IGNORED_OS_ENTRY_RE.test(name)) continue;
    const fullPath = join(dir, name);
    let st;
    try {
      st = statSync(fullPath);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const info: DownloadFileBaselineEntry = { size: st.size, mtimeMs: st.mtimeMs };
    if (isPartialDownloadFilename(name)) {
      partials.set(name, info);
    } else {
      completed.set(name, info);
    }
  }
  return { dir, completed, partials };
}

/**
 * Poll `baseline.dir` until at least one new/updated file completes and its
 * size stabilizes (with no active new `.crdownload`/`.tmp`/`.part` markers),
 * or until `timeoutMs` elapses.
 */
export async function waitForDownloads(
  baseline: DownloadDirSnapshot,
  options: DownloadMonitorOptions = {}
): Promise<DownloadMonitorResult> {
  const timeoutMs = resolveDownloadTimeoutMs(options.timeoutMs);
  const pollIntervalMs =
    typeof options.pollIntervalMs === "number" && Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs >= 1
      ? Math.trunc(options.pollIntervalMs)
      : DEFAULT_DOWNLOAD_POLL_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
      }));

  const startedAt = now();
  const stability = new Map<string, { size: number; stableTicks: number }>();
  let sawPartialTransfer = false;

  for (;;) {
    const current = snapshotDownloadDir(baseline.dir);

    const activePartials: Array<{ name: string; entry: DownloadFileBaselineEntry }> = [];
    for (const [name, entry] of current.partials.entries()) {
      const prev = baseline.partials.get(name);
      if (prev === undefined || entry.size !== prev.size || entry.mtimeMs > prev.mtimeMs + 1) {
        activePartials.push({ name, entry });
      }
    }
    if (activePartials.length > 0) {
      sawPartialTransfer = true;
    }

    const completedNew: Array<{ name: string; entry: DownloadFileBaselineEntry }> = [];
    for (const [name, entry] of current.completed.entries()) {
      const prev = baseline.completed.get(name);
      if (prev === undefined || entry.size !== prev.size || entry.mtimeMs > prev.mtimeMs + 1) {
        completedNew.push({ name, entry });
        const tracked = stability.get(name);
        if (tracked !== undefined && tracked.size === entry.size) {
          tracked.stableTicks += 1;
        } else {
          stability.set(name, { size: entry.size, stableTicks: 0 });
        }
      }
    }

    // Completed files are ready once no new partial markers remain and every
    // newly landed file's size has been stable across at least one poll cycle
    // (2 ticks for 0-byte files so in-flight writes are not reported prematurely).
    const allCompletedStable =
      completedNew.length > 0 &&
      activePartials.length === 0 &&
      completedNew.every(({ name, entry }) => {
        const tracked = stability.get(name);
        if (!tracked) return false;
        const requiredTicks = entry.size > 0 ? 1 : 2;
        return tracked.stableTicks >= requiredTicks;
      });

    if (allCompletedStable) {
      return {
        downloads: completedNew
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(({ name, entry }) => ({
            filename: name,
            path: join(baseline.dir, name),
            sizeBytes: entry.size,
            state: "completed"
          })),
        elapsedMs: Math.max(0, now() - startedAt),
        sawPartialTransfer
      };
    }

    const elapsedMs = Math.max(0, now() - startedAt);
    if (elapsedMs >= timeoutMs) {
      const results: DownloadedFileInfo[] = [
        ...completedNew
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(({ name, entry }) => ({
            filename: name,
            path: join(baseline.dir, name),
            sizeBytes: entry.size,
            state: "completed" as const
          })),
        ...activePartials
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(({ name, entry }) => ({
            filename: name,
            path: join(baseline.dir, name),
            sizeBytes: entry.size,
            state: "in_progress" as const
          }))
      ];
      return {
        downloads: results,
        elapsedMs,
        sawPartialTransfer
      };
    }

    const remaining = timeoutMs - elapsedMs;
    await sleep(Math.max(1, Math.min(pollIntervalMs, remaining)));
  }
}

/**
 * Parse `chrome-devtools-mcp` `list_network_requests` text/structured output into
 * concise request summaries for download diagnostics.
 */
export function parseNetworkRequestsOutput(text: string): NetworkRequestSummary[] {
  if (typeof text !== "string" || text.trim() === "") return [];
  const results: NetworkRequestSummary[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match =
      /^reqid=(\d+)\s+(?:([A-Z]+)\s+)?(https?:\/\/\S+)(.*)$/i.exec(line);
    if (match === null) continue;
    const reqid = Number.parseInt(match[1] as string, 10);
    if (!Number.isFinite(reqid)) continue;
    const method = match[2]?.toUpperCase();
    const url = match[3] as string;
    const tail = match[4] ?? "";
    const statusMatch = /\[(?:status=)?(\d{3})\]|\bstatus[=:\s]+(\d{3})\b/i.exec(tail);
    const statusStr = statusMatch?.[1] ?? statusMatch?.[2];
    const status = statusStr !== undefined ? Number.parseInt(statusStr, 10) : undefined;
    const looksLikeDownload =
      DOWNLOAD_ARCHIVE_URL_RE.test(url) ||
      /(?:download|attachment|export|archive)/i.test(url) ||
      /attachment/i.test(tail);
    results.push({
      reqid,
      ...(method !== undefined ? { method } : {}),
      url,
      ...(status !== undefined && Number.isFinite(status) ? { status } : {}),
      looksLikeDownload
    });
  }
  return results;
}

/** Extract `Content-Disposition` header value from `get_network_request` text output if present. */
export function extractContentDispositionHeader(text: string): string | undefined {
  if (typeof text !== "string" || text === "") return undefined;
  const match = /(?:^|\r?\n)\s*content-disposition\s*:\s*([^\r\n]+)/i.exec(text);
  return match !== null ? (match[1] as string).trim() : undefined;
}
