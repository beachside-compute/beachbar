import { execFile } from "node:child_process";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { BoardError, MAX_BODY_BYTES, TOKEN_PREFIX } from "@beachside-internal/beachbar-protocol";

import { type Config, type Environment, loadConfig, resolveSecret } from "./config";
import { nonEmpty } from "./context";
import { commandPrefix } from "./naming";
import { safeText, take } from "./watch/cells";
import rexPack from "../../../integrations/rex/beachbar.lua" with { type: "text" };

export const INTEGRATIONS = [
  { name: "rex", summary: "Rex command palette actions for Watch, tasks, messages and boards" },
] as const;

export type IntegrationName = (typeof INTEGRATIONS)[number]["name"];

export const REX_BINDINGS = [
  'rex.bind("alt+cmd+b", "beachbar_watch")',
  'rex.bind("alt+cmd+i", "beachbar_inbox")',
  'rex.bind("alt+cmd+p", "beachbar_watch", { view = "pings" })',
  'rex.bind("ctrl+b>b", "beachbar_watch")',
];

function rexOutputSecrets(env: Environment, load: () => Config): string[] {
  let config: Config;

  try {
    config = load();
  } catch {
    throw new BoardError(
      "INVALID",
      "bad_config",
      "Beachbar could not check the saved configuration for credentials.",
    );
  }

  const saved = [
    ...Object.values(config.boards).map(({ token }) => token),
    ...Object.values(config.servers).map(({ adminKey }) => adminKey),
  ];

  const values = [env.BEACHBAR_TOKEN, env.BEACHBAR_ADMIN_KEY].filter(
    (value): value is string => value !== undefined && value !== "",
  );

  for (const value of saved) {
    try {
      values.push(resolveSecret(value, env));
    } catch (cause) {
      if (!(cause instanceof BoardError && cause.reason === "missing_secret")) throw cause;
    }
  }

  return values;
}

/** Prepare exactly the text the Rex preview will send, without terminal controls or credentials. */
export function previewRexOutput(
  raw: string,
  env: Environment,
  load: () => Config = () => loadConfig(env),
) {
  const body = safeText(raw).trim();
  const boardToken = new RegExp(`${TOKEN_PREFIX}[A-Za-z0-9_-]{43}`);

  if (body === "")
    throw new BoardError("INVALID", "empty_output", "The terminal excerpt is empty.");

  if (Buffer.byteLength(body) > MAX_BODY_BYTES)
    throw new BoardError("INVALID", "output_too_large", "Choose a shorter terminal excerpt.");

  if (
    boardToken.test(body) ||
    rexOutputSecrets(env, load).some(
      (secret) => body.includes(secret) || body.includes(JSON.stringify(secret).slice(1, -1)),
    )
  )
    throw new BoardError(
      "INVALID",
      "credential_in_output",
      "The excerpt contains a Beachbar credential. Choose a different excerpt.",
    );

  const lines: string[] = [];

  for (const row of body.split("\n")) {
    let rest = row;

    do {
      const [part, after] = take(rest, 64);

      lines.push(part);

      if (lines.length > 250)
        throw new BoardError("INVALID", "output_too_large", "Choose a shorter terminal excerpt.");

      rest = after;
    } while (rest !== "");
  }

  return { body, lines };
}

const packMarker =
  "-- Installed by `beachbar integrations add rex`; `beachbar integrations rm rex` removes it.";

const requireMarker = "-- Added by `beachbar integrations add rex`.";

const requireLine = 'require("beachbar")';

const requireBlock = `${requireMarker}\n${requireLine}\n`;

const defaultCommand = 'command = { "beachside", "board" }, boards = { "ls" }';

if (!rexPack.includes(defaultCommand))
  throw new Error("beachbar.lua no longer sets the default command");

/**
 * The pack as installed: it runs the CLI under the current command prefix. The pack runs
 * `beachside board` by default; a checkout's own `beachbar` lists boards with `board saved`.
 */
export function installedPack(): string {
  const prefix = commandPrefix();
  const words = prefix.split(" ").map((word) => JSON.stringify(word));

  const command =
    prefix === "beachbar"
      ? 'command = { "beachbar" }, boards = { "board", "saved" }'
      : `command = { ${words.join(", ")} }, boards = { "ls" }`;

  return `${packMarker}\n${rexPack.replace(defaultCommand, command)}`;
}

type FileState = "current" | "outdated" | "missing" | "foreign";

export interface RexPaths {
  init: string;
  pack: string;
  /** Where the path came from: a flag (or an answer), REX_CONFIG, or Rex's default. */
  source: "flag" | "env" | "default";
}

function home(env: Environment): string {
  return nonEmpty(env.HOME) ?? homedir();
}

/** Rex's own default: `$XDG_CONFIG_HOME/rex/init.lua`, else `~/.config/rex/init.lua`. */
export function defaultRexInit(env: Environment): string {
  return join(nonEmpty(env.XDG_CONFIG_HOME) ?? join(home(env), ".config"), "rex", "init.lua");
}

function expand(path: string, env: Environment): string {
  return path === "~" || path.startsWith("~/") ? join(home(env), path.slice(1)) : path;
}

export function rexPaths(env: Environment, flag: string | undefined): RexPaths {
  const fromEnv = nonEmpty(env.REX_CONFIG);

  const init =
    flag !== undefined ? expand(flag, env) : fromEnv !== null ? fromEnv : defaultRexInit(env);

  const source = flag !== undefined ? "flag" : fromEnv !== null ? "env" : "default";

  return { init, pack: join(dirname(init), "beachbar.lua"), source };
}

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return null;

    throw cause;
  }
}

function packState(text: string | null): FileState {
  if (text === null) return "missing";

  if (text === installedPack()) return "current";

  return text.startsWith(packMarker) ? "outdated" : "foreign";
}

/** True when init.lua already loads the pack, whoever added the line. */
function requires(init: string | null): boolean {
  return (init ?? "").split("\n").some((line) => line.trim() === requireLine);
}

/** Move the installer-managed block from the old appended layout to the top. */
function installRequire(init: string | null): string {
  const source = init ?? "";
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const code = source.slice(bom.length);

  if (code.startsWith(requireBlock)) return source;

  if (code.includes(requireBlock)) {
    const rest = code.replace(requireBlock, "");

    return `${bom}${requireBlock}${rest}`;
  }

  return requires(code) ? source : `${bom}${requireBlock}${code}`;
}

export interface RexStatus {
  integration: "rex";
  config: string;
  pack: { path: string; state: FileState };
  required: boolean;
  installed: boolean;
}

export async function rexStatus(paths: RexPaths): Promise<RexStatus> {
  const state = packState(await readOrNull(paths.pack));
  const required = requires(await readOrNull(paths.init));

  return {
    integration: "rex",
    config: paths.init,
    pack: { path: paths.pack, state },
    required,
    installed: state === "current" && required,
  };
}

export interface RexChange {
  path: string;
  result: "written" | "updated" | "replaced" | "unchanged" | "removed" | "missing" | "left";
  reason?: string;
}

export async function addRex(
  paths: RexPaths,
  options: { force: boolean; dryRun: boolean; validate?: (path: string) => Promise<void> },
): Promise<RexChange[]> {
  const pack = await readOrNull(paths.pack);
  const state = packState(pack);

  if (state === "foreign" && !options.force) {
    throw new BoardError(
      "CONFLICT",
      "integration_foreign",
      `${paths.pack} exists and beachbar did not write it.`,
      ["beachbar integrations add rex --force   (replaces it)"],
    );
  }

  const init = await readOrNull(paths.init);
  const writePack = state !== "current";
  const updatedInit = installRequire(init);
  const writeInit = updatedInit !== init;
  const changes: RexChange[] = [];

  const packResult = (
    { missing: "written", outdated: "updated", foreign: "replaced", current: "unchanged" } as const
  )[state];

  changes.push({ path: paths.pack, result: packResult });
  changes.push({ path: paths.init, result: writeInit ? "updated" : "unchanged" });

  if (options.dryRun) return changes;

  await mkdir(dirname(paths.pack), { recursive: true });

  let touchedPack = false;
  let touchedInit = false;

  try {
    if (writePack) {
      touchedPack = true;
      await writeFile(paths.pack, installedPack());
    }

    if (writeInit) {
      touchedInit = true;
      await writeFile(paths.init, updatedInit);
    }

    await options.validate?.(paths.init);
  } catch (cause) {
    const rollback = [];

    if (touchedInit) rollback.push(restore(paths.init, init));

    if (touchedPack) rollback.push(restore(paths.pack, pack));

    await Promise.all(rollback);

    throw cause;
  }

  return changes;
}

async function restore(path: string, previous: string | null): Promise<void> {
  if (previous === null) await rm(path, { force: true });
  else await writeFile(path, previous);
}

/** Removes the pack and the line `add` wrote. A line someone added by hand is left alone. */
export async function removeRex(paths: RexPaths, dryRun: boolean): Promise<RexChange[]> {
  const pack = await readOrNull(paths.pack);
  const state = packState(pack);
  const init = await readOrNull(paths.init);
  const changes: RexChange[] = [];

  if (state === "foreign")
    changes.push({ path: paths.pack, result: "left", reason: "beachbar did not write it" });
  else changes.push({ path: paths.pack, result: state === "missing" ? "missing" : "removed" });

  const ours = init !== null && init.includes(requireBlock);

  if (ours) changes.push({ path: paths.init, result: "updated" });
  else if (requires(init))
    changes.push({
      path: paths.init,
      result: "left",
      reason: `remove the ${requireLine} line you added by hand`,
    });

  if (dryRun) return changes;

  if (state === "current" || state === "outdated") await rm(paths.pack);

  if (ours) {
    const stripped = init.replace(`\n${requireBlock}`, "").replace(requireBlock, "");

    if (stripped.trim() === "") await rm(paths.init);
    else await writeFile(paths.init, stripped);
  }

  return changes;
}

async function executable(path: string): Promise<boolean> {
  try {
    await access(path);

    return true;
  } catch {
    return false;
  }
}

/** `rex` on PATH, or the one inside the Mac app, which does not put it on PATH. */
export async function findRex(env: Environment): Promise<string | null> {
  const onPath = (nonEmpty(env.PATH) ?? "").split(delimiter).map((dir) => join(dir, "rex"));

  const app = (name: string) =>
    `/Applications/${name}.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex`;

  for (const candidate of [...onPath, app("Rex"), app("Rex Beta")]) {
    if (await executable(candidate)) return candidate;
  }

  return null;
}

export interface RexRun {
  ok: boolean;
  output: string;
}

export function runRex(binary: string, args: string[], env: Environment): Promise<RexRun> {
  return new Promise((resolve) => {
    execFile(binary, args, { env, timeout: 15_000 }, (error, stdout, stderr) => {
      const output = `${stdout}${stderr}`.trim();

      resolve({ ok: error === null, output });
    });
  });
}
