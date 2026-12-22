import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OmniError } from "@omni-use/core";

export const SKILL_AGENTS = ["claude", "codex", "orca", "generic"] as const;

export type SkillAgent = (typeof SKILL_AGENTS)[number];

export function isSkillAgent(value: string): value is SkillAgent {
  return (SKILL_AGENTS as readonly string[]).includes(value);
}

/** Locate the bundled SKILL.md (dist/SKILL.md after build, or repository root during dev). */
export function findSkillFile(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "SKILL.md"),
    join(here, "..", "SKILL.md"),
    join(here, "..", "..", "SKILL.md"),
    join(here, "..", "..", "..", "SKILL.md"),
    join(here, "..", "..", "..", "..", "SKILL.md")
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new OmniError("internal_error", "Bundled SKILL.md was not found.", {
    hint: "Run `pnpm build` (which copies SKILL.md into the CLI dist) or reinstall the omni-use package."
  });
}

export function readSkillContent(): string {
  return readFileSync(findSkillFile(), "utf8").replace(/\r\n/g, "\n");
}

export interface SkillInstallOptions {
  dir?: string;
  cwd?: string;
  homeDir?: string;
}

/** Resolve the directory where SKILL.md should be installed for an agent. */
export function resolveSkillInstallDir(agent: SkillAgent, options: SkillInstallOptions = {}): string {
  if (options.dir !== undefined && options.dir.trim() !== "") {
    return resolve(options.cwd ?? process.cwd(), options.dir);
  }
  const home = options.homeDir ?? os.homedir();
  const cwd = options.cwd ?? process.cwd();
  switch (agent) {
    case "claude":
      return join(home, ".claude", "skills", "omni-use");
    case "codex":
      return join(home, ".codex", "skills", "omni-use");
    case "orca":
      return join(home, ".orca", "skills", "omni-use");
    case "generic":
      return join(cwd, ".omni-use", "skills", "omni-use");
  }
}

export interface SkillInstallResult {
  agent: SkillAgent;
  dir: string;
  path: string;
}

/** Write the bundled SKILL.md into the agent's skills directory. */
export function installSkill(agent: SkillAgent, options: SkillInstallOptions = {}): SkillInstallResult {
  const content = readSkillContent();
  const dir = resolveSkillInstallDir(agent, options);
  const filePath = join(dir, "SKILL.md");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(filePath, content, "utf8");
  } catch (error) {
    throw new OmniError(
      "internal_error",
      `Failed to install SKILL.md to ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      { hint: "Check directory permissions or pass --dir <writable-path>." }
    );
  }
  return { agent, dir, path: filePath };
}
