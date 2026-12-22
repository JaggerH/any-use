import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

/**
 * A Node-based executable shipped inside an npm dependency installed under
 * `node_modules`. Invoking it as `process.execPath` with `[...prefixArgs, ...args]`
 * works identically on Windows, Linux and macOS without `.cmd` shell shims,
 * PATH lookups, or `npx -y` cold-start downloads.
 */
export interface BundledNodeBin {
  /** Node runtime that launches the bundled script (`process.execPath`). */
  command: string;
  /** Leading argv items placed before command arguments (the absolute script path). */
  prefixArgs: string[];
  /** Absolute path to the resolved entry script. */
  path: string;
  /** Absolute path to the installed upstream package directory. */
  packageDir: string;
}

export interface ResolveBundledOptions {
  /**
   * Module URL/string used as the resolution origin for `createRequire`.
   * Defaults to this module's URL, which resolves `@omni-use/core` own
   * dependencies. Drivers pass their own `import.meta.url` so their
   * dependencies resolve from their package's `node_modules`.
   */
  resolveFrom?: string | URL;
}

/**
 * Resolve a JS entrypoint shipped by an installed npm package via
 * `createRequire`, returning the executable command + prefix arguments.
 *
 * Returns `undefined` when the package is not installed or the entry file does
 * not exist, so callers can fall back to system PATH / `npx`.
 */
export function resolveBundledNodeBin(
  packageName: string,
  binRelativePath: string,
  resolveFromOrOptions: string | URL | ResolveBundledOptions = {}
): BundledNodeBin | undefined {
  try {
    const resolveFrom =
      typeof resolveFromOrOptions === "string" || resolveFromOrOptions instanceof URL
        ? resolveFromOrOptions
        : (resolveFromOrOptions.resolveFrom ?? import.meta.url);
    const require = createRequire(resolveFrom);
    const packageJsonPath = require.resolve(`${packageName}/package.json`);
    const packageDir = dirname(packageJsonPath);
    const entryPath = resolve(packageDir, binRelativePath);
    if (!existsSync(entryPath)) return undefined;
    return {
      command: process.execPath,
      prefixArgs: [entryPath],
      path: entryPath,
      packageDir
    };
  } catch {
    return undefined;
  }
}
