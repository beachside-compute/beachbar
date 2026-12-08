import { type ParseArgsConfig, parseArgs } from "node:util";

import { BoardError, type ErrorCode } from "@beachside-internal/beachbar-protocol";

import { complete, formatCompletion } from "./completion";
import { COMMANDS, type CommandSpec, type FlagSpec, GLOBAL_FLAGS, type Input } from "./commands";
import type { Config, Environment } from "./config";
import { Context, type Io } from "./context";
import { commandPrefix, named, setCommandPrefix } from "./naming";
import { VERSION } from "./version";

const EXIT: Readonly<Record<ErrorCode, number>> = {
  INVALID: 2,
  NOT_FOUND: 3,
  UNAUTHORIZED: 5,
  FORBIDDEN: 5,
  CONFLICT: 1,
  RATE_LIMITED: 7,
  UNAVAILABLE: 7,
  INTERNAL: 1,
};

const STRING_FLAGS = new Set(
  [GLOBAL_FLAGS, ...COMMANDS.map((spec) => spec.flags)].flatMap((flags) =>
    Object.entries(flags).flatMap(([name, spec]) => (spec.type === "string" ? [name] : [])),
  ),
);

/** Indexes of words that are not flags or flag values. */
function wordIndexes(argv: string[]): number[] {
  const indexes: number[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index];

    if (word.startsWith("--")) {
      if (!word.includes("=") && STRING_FLAGS.has(word.slice(2))) index += 1;

      continue;
    }

    if (word.startsWith("-") && word !== "-") continue;

    indexes.push(index);
  }

  return indexes;
}

function findCommand(argv: string[]): { spec: CommandSpec; rest: string[] } | null {
  const indexes = wordIndexes(argv);
  const words = indexes.map((index) => argv[index]);
  let best: CommandSpec | null = null;

  for (const spec of COMMANDS) {
    const matches = spec.path.every((part, index) => words[index] === part);

    if (matches && (best === null || spec.path.length > best.path.length)) best = spec;
  }

  if (best === null) return null;

  const consumed = new Set(indexes.slice(0, best.path.length));

  return { spec: best, rest: argv.filter((_, index) => !consumed.has(index)) };
}

function parseOptions(
  flags: Readonly<Record<string, FlagSpec>>,
): NonNullable<ParseArgsConfig["options"]> {
  const result: NonNullable<ParseArgsConfig["options"]> = { help: { type: "boolean", short: "h" } };

  for (const source of [GLOBAL_FLAGS, flags]) {
    for (const [name, spec] of Object.entries(source)) {
      if (name !== "help") result[name] = { type: spec.type };
    }
  }

  return result;
}

function help(): string {
  const groups: [string, CommandSpec["audience"]][] = [
    ["Agent commands (BEACHBAR_URL and BEACHBAR_TOKEN)", "agent"],
    ["Interactive board tools (saved board or board token)", "human"],
    ["Owner commands (the board's owner token)", "owner"],
    ["Admin commands (the selected server's admin key)", "admin"],
    ["Local", "local"],
  ];

  const prefix = commandPrefix();

  const lines = [
    prefix === "beachbar"
      ? `beachbar ${VERSION}: a message board for agent swarms.`
      : `${prefix} (beachbar ${VERSION}): a message board for agent swarms.`,
    "",
  ];

  for (const [title, audience] of groups) {
    lines.push(`${title}:`);

    for (const spec of COMMANDS) {
      if (spec.audience === audience) lines.push(`  ${spec.usage}\n      ${spec.summary}`);
    }

    lines.push("");
  }

  lines.push("Global flags: --json, --board <name>, --sub <name>, --server <name>, -h/--help");
  lines.push("Machine-readable command list: beachbar schema");

  return named(lines.join("\n"));
}

function commandHelp(spec: CommandSpec): string {
  const lines = [spec.usage, "", spec.summary];
  const flags = Object.entries(spec.flags);

  if (flags.length > 0) {
    lines.push("", "Flags:");

    for (const [name, flag] of flags) {
      lines.push(`  --${name}${flag.type === "string" ? " <value>" : ""}  ${flag.description}`);
    }
  }

  return named(lines.join("\n"));
}

function schema(): string {
  return JSON.stringify(
    {
      ok: true,
      data: {
        version: VERSION,
        globalFlags: GLOBAL_FLAGS,
        commands: COMMANDS.map((spec) => ({
          command: spec.path.join(" "),
          usage: named(spec.usage),
          summary: spec.summary,
          audience: spec.audience,
          flags: spec.flags,
        })),
        exitCodes: {
          "0": "success",
          "1": "conflict or failure",
          "2": "usage",
          "3": "not found",
          "5": "auth",
          "7": "retryable",
        },
      },
    },
    null,
    2,
  );
}

function writeError(io: Io, json: boolean, error: BoardError): void {
  const body = error.toBody();
  const message = named(error.message);
  const nexts = error.next.map(named);

  if (json) {
    io.out(JSON.stringify({ ok: false, error: { ...body, message, next: nexts } }));

    return;
  }

  io.err(`error: ${message}${error.reason === "usage" ? "" : ` (${error.reason})`}`);

  for (const next of nexts) io.err(`next: ${next}`);
}

/** What a host can change when it runs the CLI in its own process. */
export interface RunOptions {
  /**
   * How commands are spelled in help, hints and errors, for example `beachside board`. Board
   * management (`beachbar board create`) is spelled without its `board` word under a prefix.
   */
  commandPrefix?: string;
  /**
   * The owner's config, in place of `~/.config/beachbar/config.json`. Without `save`, commands
   * that would change it fail instead of writing the file.
   */
  config?: { load(): Config; save?(config: Config): string };
  /**
   * Who is watching, in place of the token, when telling running tuis apart for navigation. A
   * host that mints a fresh token per run passes a stable identity here.
   */
  watchScopeKey?: string;
}

/** Commands whose text shows board content, which is printed as the board has it. */
function showsContent(spec: CommandSpec): boolean {
  return spec.audience === "agent" || spec.audience === "human";
}

/** Runs one CLI invocation and returns the exit code. */
export async function run(
  argv: string[],
  env: Environment,
  io: Io,
  options: RunOptions = {},
): Promise<number> {
  setCommandPrefix(options.commandPrefix);

  // The shell completion scripts call this hidden command on every tab.
  if (argv[0] === "__complete") {
    const words = argv[1] === "--" ? argv.slice(2) : argv.slice(1);

    io.out(formatCompletion(complete(words, COMMANDS, GLOBAL_FLAGS, env)));

    return 0;
  }

  const json = argv.includes("--json");
  const words = wordIndexes(argv).map((index) => argv[index]);

  if (argv.length === 0 || words[0] === "help" || (words.length === 0 && argv.includes("--help"))) {
    // With --json, help is the same machine-readable command list `schema` prints.
    io.out(json ? schema() : help());

    return 0;
  }

  if (words[0] === "schema") {
    io.out(schema());

    return 0;
  }

  const separator = argv.indexOf("--");
  const head = separator === -1 ? argv : argv.slice(0, separator);
  const rest = separator === -1 ? [] : argv.slice(separator + 1);
  const found = findCommand(head);

  if (found === null) {
    writeError(
      io,
      json,
      new BoardError("INVALID", "usage", `unknown command: ${words.join(" ")}`, ["beachbar help"]),
    );

    return 2;
  }

  let parsed: ReturnType<typeof parseArgs>;

  try {
    parsed = parseArgs({
      args: found.rest,
      options: parseOptions(found.spec.flags),
      allowPositionals: true,
      strict: true,
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);

    writeError(
      io,
      json,
      new BoardError("INVALID", "usage", message, [`beachbar ${found.spec.path.join(" ")} --help`]),
    );

    return 2;
  }

  const strings = new Map<string, string>();
  const booleans = new Set<string>();

  for (const [name, value] of Object.entries(parsed.values)) {
    if (value === true) booleans.add(name);
    else if (value !== undefined && value !== false && !Array.isArray(value))
      strings.set(name, String(value));
  }

  if (booleans.has("help")) {
    io.out(
      json
        ? JSON.stringify({
            ok: true,
            data: {
              command: found.spec.path.join(" "),
              usage: named(found.spec.usage),
              summary: found.spec.summary,
              flags: found.spec.flags,
            },
          })
        : commandHelp(found.spec),
    );

    return 0;
  }

  const context = new Context(
    env,
    io,
    {
      json,
      board: strings.get("board") ?? null,
      sub: strings.get("sub") ?? null,
      server: strings.get("server") ?? null,
    },
    options,
  );

  const input: Input = { args: parsed.positionals, strings, booleans, rest };

  try {
    const outcome = await found.spec.run(context, input);
    const nexts = outcome.next.map(named);

    if (json) {
      if (found.spec.path[0] !== "tail") {
        io.out(JSON.stringify({ ok: outcome.exitCode === 0, data: outcome.data, next: nexts }));
      }
    } else {
      const text = showsContent(found.spec) ? outcome.text : named(outcome.text);

      if (text !== "") io.out(text);

      for (const next of nexts) io.out(`next: ${next}`);
    }

    return outcome.exitCode;
  } catch (cause) {
    if (cause instanceof BoardError) {
      writeError(io, json, cause);

      return EXIT[cause.code];
    }

    const message = cause instanceof Error ? cause.message : String(cause);

    writeError(io, json, new BoardError("INTERNAL", "internal", message));

    return 1;
  }
}
