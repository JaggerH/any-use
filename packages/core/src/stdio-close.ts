import { spawn } from "node:child_process";

/** Minimal shape of an MCP client bound to a stdio transport. */
export interface StdioClientCloseTarget {
  close(): Promise<void>;
}

/** Minimal shape of an MCP `StdioClientTransport` needed for cross-platform teardown. */
export interface StdioTransportCloseTarget {
  readonly pid?: number | null;
  readonly stderr?: unknown;
  close?(): Promise<void>;
}

export interface CloseStdioClientOptions {
  /** Time to wait for cooperative shutdown before force-cleaning. Default: 1500ms. */
  timeoutMs?: number;
  /** Time to wait for the fallback process-tree kill. Default: 2000ms. */
  killTimeoutMs?: number;
}

const DEFAULT_CLOSE_TIMEOUT_MS = 1500;
const DEFAULT_KILL_TIMEOUT_MS = 2000;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Release the piped stderr stream before closing the transport.
 *
 * On Windows, a child process tree that inherits pipes (or a PassThrough still
 * ref'd by a libuv handle) can keep the Node event loop alive long after the
 * MCP server itself has exited. Destroying and unref'ing the stream releases
 * those handles immediately on every platform.
 */
function releaseStderr(transport: StdioTransportCloseTarget): void {
  const stderr = transport.stderr as
    | {
        on?: (event: string, listener: () => void) => unknown;
        removeAllListeners?: (event: string) => unknown;
        unref?: () => void;
        destroy?: () => void;
      }
    | null
    | undefined;
  if (stderr == null || typeof stderr !== "object") return;
  try {
    stderr.on?.("error", () => {});
    stderr.removeAllListeners?.("data");
    stderr.unref?.();
    stderr.destroy?.();
  } catch {
    /* best-effort cleanup */
  }
}

async function terminateProcessTree(pid: number, timeoutMs: number): Promise<void> {
  if (!isProcessAlive(pid)) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let child: ReturnType<typeof spawn> | undefined;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve();
      };
      try {
        child = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true
        });
      } catch {
        done();
        return;
      }
      timer = setTimeout(() => {
        try {
          child?.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        done();
      }, timeoutMs);
      timer.unref?.();
      child.once("error", done);
      child.once("exit", done);
    });
  }
  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/**
 * Close an MCP stdio client without ever hanging the host process.
 *
 * Captures the transport pid up front, destroys/unrefs the piped stderr stream,
 * races `client.close()`/`transport.close()` against a short timeout, and
 * force-kills the whole child process tree (`taskkill /PID <pid> /T /F` on
 * Windows, SIGKILL elsewhere) if the child is still alive afterwards.
 */
export async function closeStdioClient(
  client: StdioClientCloseTarget,
  transport: StdioTransportCloseTarget,
  options: CloseStdioClientOptions = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
  const pid =
    typeof transport.pid === "number" && Number.isInteger(transport.pid) && transport.pid > 0
      ? transport.pid
      : null;

  releaseStderr(transport);

  const shutdown = (async (): Promise<void> => {
    try {
      await client.close();
    } catch {
      /* already closed / transport gone */
    }
    try {
      await transport.close?.();
    } catch {
      /* already closed */
    }
  })();

  await Promise.race([shutdown, delay(timeoutMs)]);

  if (pid !== null && isProcessAlive(pid)) {
    await terminateProcessTree(pid, killTimeoutMs);
  }
}
