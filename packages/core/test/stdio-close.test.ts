import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { closeStdioClient } from "../src/index.js";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

describe("closeStdioClient", () => {
  it("closes client and transport, and destroys piped stderr", async () => {
    const events: string[] = [];
    const stderr = new PassThrough();
    const transport = {
      pid: null,
      stderr,
      close: async () => {
        events.push("transport-close");
      }
    };
    const client = {
      close: async () => {
        events.push("client-close");
      }
    };

    await closeStdioClient(client, transport);

    expect(events).toEqual(["client-close", "transport-close"]);
    expect(stderr.destroyed).toBe(true);
  });

  it("bounds close time and kills a lingering child process", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
    const pid = child.pid;
    expect(pid).toBeTypeOf("number");

    const stderr = new PassThrough();
    const started = Date.now();
    await closeStdioClient(
      { close: () => new Promise<void>(() => {}) },
      { pid, stderr, close: async () => {} },
      { timeoutMs: 100, killTimeoutMs: 3000 }
    );

    expect(stderr.destroyed).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(await waitUntil(() => !isAlive(pid as number), 3000)).toBe(true);
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once("exit", () => resolve());
    });
  });
});
