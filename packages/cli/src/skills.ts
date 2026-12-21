import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errMsg, intErr } from "@omni-use/core";

export const SKILL_AGENTS = ["claude", "codex", "orca", "generic"] as const;
export type SkillAgent = (typeof SKILL_AGENTS)[number];
export const isSkillAgent = (v: string): v is SkillAgent =>
  (SKILL_AGENTS as readonly string[]).includes(v);

export function findSkillFile() {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i += 1) {
    const p = join(dir, "SKILL.md");
    if (existsSync(p)) return p;
    dir = dirname(dir);
  }
  throw intErr("Bundled SKILL.md was not found.", "Run `pnpm build` or reinstall.");
}

export const readSkillContent = () => readFileSync(findSkillFile(), "utf8");

export interface SkillInstallOptions {
  dir?: string;
  cwd?: string;
  homeDir?: string;
}
export interface SkillInstallResult {
  agent: SkillAgent;
  dir: string;
  path: string;
}

export function resolveSkillInstallDir(agent: SkillAgent, options: SkillInstallOptions = {}) {
  const cwd = options.cwd ?? process.cwd();
  if (options.dir?.trim()) return resolve(cwd, options.dir);
  return agent === "generic"
    ? join(cwd, ".omni-use", "skills", "omni-use")
    : join(options.homeDir ?? os.homedir(), `.${agent}`, "skills", "omni-use");
}

export function installSkill(
  agent: SkillAgent,
  options: SkillInstallOptions = {},
): SkillInstallResult {
  const content = readSkillContent();
  const dir = resolveSkillInstallDir(agent, options);
  const path = join(dir, "SKILL.md");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, content, "utf8");
  } catch (e) {
    throw intErr(`Failed to install SKILL.md to ${path}: ${errMsg(e)}`);
  }
  return { agent, dir, path };
}
