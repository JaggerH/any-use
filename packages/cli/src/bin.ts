#!/usr/bin/env node
import { runCli } from "./cli.js";

const argv = process.argv.slice(2);

/** Commands that intentionally stay resident until a signal or stdin closes. */
function isResidentCommand(args: string[]): boolean {
  const first = args[0];
  if (first === "mcp") return true;
  if (first === "relay" && args[1] === "serve") return true;
  return false;
}

function flushStream(stream: NodeJS.WriteStream, timeoutMs = 1000): Promise<void> {
  return new Promise((resolve) => {
    if (stream.destroyed || !stream.writable) {
      resolve();
      return;
    }
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      stream.write("", finish);
    } catch {
      finish();
    }
  });
}

async function flushAndExit(code: number): Promise<void> {
  process.exitCode = code;
  await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
  process.exit(code);
}

const resident = isResidentCommand(argv);

runCli(argv)
  .then(async (code) => {
    if (resident) {
      process.exitCode = code;
      return;
    }
    await flushAndExit(code);
  })
  .catch(async (error: unknown) => {
    process.stderr.write(`fatal: ${error instanceof Error ? error.message : String(error)}\n`);
    if (resident) {
      process.exitCode = 1;
      return;
    }
    await flushAndExit(1);
  });
