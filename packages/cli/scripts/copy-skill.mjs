import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(scriptDir, "..");
const repoRoot = resolve(packageDir, "..", "..");
const source = join(repoRoot, "SKILL.md");
const outDir = join(packageDir, "dist");
const dest = join(outDir, "SKILL.md");

if (!existsSync(source)) {
  console.error(`copy-skill: missing ${source}`);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
copyFileSync(source, dest);

const binPath = join(outDir, "bin.js");
if (existsSync(binPath)) chmodSync(binPath, 0o755);
console.log(`copied SKILL.md -> ${dest}`);
