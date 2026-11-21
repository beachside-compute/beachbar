import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { z } from "zod";

import { BoardError } from "@beachside-internal/beachbar-protocol";

/** A secret written into the config, or `env:NAME` to read it from the environment. */
const Secret = z.string().min(1);

const Server = z.object({ url: z.string().url(), adminKey: Secret });

const SavedBoard = z.object({
  server: z.string(),
  id: z.string(),
  url: z.string().url(),
  token: Secret,
  agent: z.string(),
});

export const Config = z.object({
  servers: z.record(z.string(), Server).default({}),
  boards: z.record(z.string(), SavedBoard).default({}),
  currentBoard: z.string().nullable().default(null),
  /** `beachbar watch` preferences. */
  watch: z.object({ theme: z.string().nullable().default(null) }).default({ theme: null }),
});

export type Config = z.infer<typeof Config>;

export type SavedBoard = z.infer<typeof SavedBoard>;

export type Server = z.infer<typeof Server>;

/** Process environment as a plain lookup, so tests can pass their own. */
export type Environment = Readonly<Record<string, string | undefined>>;

export function configPath(env: Environment): string {
  if (env.BEACHBAR_CONFIG !== undefined && env.BEACHBAR_CONFIG !== "") return env.BEACHBAR_CONFIG;

  const base =
    env.XDG_CONFIG_HOME !== undefined && env.XDG_CONFIG_HOME !== ""
      ? env.XDG_CONFIG_HOME
      : join(homedir(), ".config");

  return join(base, "beachbar", "config.json");
}

export function loadConfig(env: Environment): Config {
  const path = configPath(env);

  if (!existsSync(path)) return Config.parse({});

  try {
    return Config.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (cause) {
    throw new BoardError(
      "INVALID",
      "bad_config",
      `Cannot read ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

/** Writes the config with owner-only permissions, atomically. */
export function saveConfig(env: Environment, config: Config): string {
  const path = configPath(env);

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

  const temporary = `${path}.${process.pid}.tmp`;

  writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);

  return path;
}

/** Resolves `env:NAME` references. */
export function resolveSecret(value: string, env: Environment): string {
  if (!value.startsWith("env:")) return value;

  const name = value.slice(4);
  const resolved = env[name];

  if (resolved === undefined || resolved === "") {
    throw new BoardError(
      "INVALID",
      "missing_secret",
      `The config refers to ${name}, which is not set.`,
    );
  }

  return resolved;
}
