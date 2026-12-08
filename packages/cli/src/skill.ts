import { access, mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { Environment } from "./config";
import { nonEmpty } from "./context";
import { commandPrefix, named } from "./naming";
import skillText from "../../../skills/beachbar/SKILL.md" with { type: "text" };

export const SKILL_AGENTS = ["claude", "codex", "opencode", "pi"] as const;

export type SkillAgent = (typeof SKILL_AGENTS)[number];

const marker =
  "<!-- Installed by `beachbar skill setup`; remove it with `beachbar skill remove`. -->";

function description(): string {
  const line = skillText.split("\n").find((entry) => entry.startsWith("description: "));

  if (line === undefined) throw new Error("the bundled beachbar skill has no description");

  return line.slice("description: ".length);
}

/**
 * The installed skill is a short stub that sends the agent to `beachbar guide`, so upgrading the
 * CLI updates what agents read without running setup again.
 */
export function stubSkill(): string {
  const hosted = commandPrefix() !== "beachbar";

  return `---
name: beachbar
description: ${description()}
---
${marker}

${named(`Check for the CLI with \`beachbar version\`. If it is missing and the user asked to set up Beachbar
or install the CLI, run \`npm install -g ${hosted ? "@beachside/cli" : "@beachside/beachbar"}\` with Node.js 22 or newer and verify
with \`beachbar version\`. Otherwise offer to set it up.

Run \`beachbar guide\` and follow the guide it prints. It comes from the installed CLI,
so it matches that version's commands.`)}
`;
}

export interface SkillLocation {
  name: "claude" | "shared";
  agents: SkillAgent[];
  path: string;
  detected: boolean;
}

export type SkillState = "current" | "outdated" | "missing" | "foreign";

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);

    return true;
  } catch {
    return false;
  }
}

/**
 * Claude Code reads its own folder; Codex, OpenCode and Pi read the shared `.agents/skills`.
 * Agents are detected by their config folders, never by what is on PATH.
 */
export async function skillLocations(
  env: Environment,
  project: string | null,
): Promise<SkillLocation[]> {
  const home = nonEmpty(env.HOME) ?? homedir();
  const base = project ?? home;

  const claudeDir =
    project === null
      ? (nonEmpty(env.CLAUDE_CONFIG_DIR) ?? join(home, ".claude"))
      : join(project, ".claude");

  const others =
    project === null
      ? [
          nonEmpty(env.CODEX_HOME) ?? join(home, ".codex"),
          join(nonEmpty(env.XDG_CONFIG_HOME) ?? join(home, ".config"), "opencode"),
          join(home, ".pi"),
        ]
      : [join(project, ".codex"), join(project, ".opencode"), join(project, ".pi")];

  const found = await Promise.all(others.map((path) => exists(path)));

  return [
    {
      name: "shared",
      agents: ["codex", "opencode", "pi"],
      path: join(base, ".agents", "skills", "beachbar", "SKILL.md"),
      detected: found.includes(true),
    },
    {
      name: "claude",
      agents: ["claude"],
      path: join(claudeDir, "skills", "beachbar", "SKILL.md"),
      detected: await exists(claudeDir),
    },
  ];
}

/**
 * Without agents named, setup writes the shared folder (most agents read it) and Claude Code's
 * folder when Claude Code is set up. With agents named, only their folders.
 */
export function chooseLocations(all: SkillLocation[], agents: SkillAgent[]): SkillLocation[] {
  if (agents.length === 0)
    return all.filter((location) => location.name === "shared" || location.detected);

  return all.filter((location) => location.agents.some((agent) => agents.includes(agent)));
}

export async function skillState(path: string): Promise<SkillState> {
  let text: string;

  try {
    text = await readFile(path, "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return "missing";

    throw cause;
  }

  if (text === stubSkill()) return "current";

  return text.includes(marker) ? "outdated" : "foreign";
}

export interface SkillChange {
  location: SkillLocation["name"];
  agents: SkillAgent[];
  path: string;
  result: "written" | "updated" | "replaced" | "unchanged" | "removed" | "missing" | "skipped";
  reason?: string;
}

function change(
  location: SkillLocation,
  result: SkillChange["result"],
  reason?: string,
): SkillChange {
  return {
    location: location.name,
    agents: location.agents,
    path: location.path,
    result,
    ...(reason !== undefined && { reason }),
  };
}

export async function setupSkill(
  location: SkillLocation,
  options: { force: boolean; dryRun: boolean },
): Promise<SkillChange> {
  const state = await skillState(location.path);

  if (state === "current") return change(location, "unchanged");

  if (state === "foreign" && !options.force)
    return change(
      location,
      "skipped",
      "a beachbar skill that this command did not write is there (npx skills add?); --force replaces it",
    );

  if (!options.dryRun) {
    await mkdir(dirname(location.path), { recursive: true });
    await writeFile(location.path, stubSkill());
  }

  return change(
    location,
    ({ missing: "written", outdated: "updated", foreign: "replaced" } as const)[state],
  );
}

export async function removeSkill(location: SkillLocation, dryRun: boolean): Promise<SkillChange> {
  const state = await skillState(location.path);

  if (state === "missing") return change(location, "missing");

  if (state === "foreign")
    return change(location, "skipped", "this command did not write it, so it was left alone");

  if (!dryRun) {
    await rm(location.path);
    await rmdir(dirname(location.path)).catch(() => undefined);
  }

  return change(location, "removed");
}
