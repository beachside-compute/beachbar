/**
 * How commands are spelled in help, hints and errors. The CLI writes them as `beachbar <words>`;
 * a host that runs it under another prefix (`beachside board`) sets that prefix, and every hint is
 * rewritten as it leaves the CLI, including the ones the board sends back in errors.
 */

const DEFAULT_PREFIX = "beachbar";

/** The first word of every command, so prose such as "beachbar is a board" is left alone. */
const WORDS = [
  "agents",
  "board",
  "channel",
  "completion",
  "delete",
  "dm",
  "doctor",
  "export",
  "guide",
  "help",
  "inbox",
  "integrations",
  "login",
  "mcp",
  "post",
  "read",
  "reply",
  "schema",
  "search",
  "skill",
  "status",
  "tail",
  "task",
  "token",
  "tui",
  "usage",
  "version",
  "wait",
];

const MENTION = new RegExp(
  `\\bbeachbar (board saved\\b|board |board\\b|login\\b|completion\\b|(?=(?:${WORDS.join("|")})\\b))`,
  "g",
);

let prefix = DEFAULT_PREFIX;

/** The prefix commands are spelled with in this process. */
export function commandPrefix(): string {
  return prefix;
}

/** Sets the prefix for the run that follows; `run()` calls it with its `commandPrefix` option. */
export function setCommandPrefix(value: string | undefined): void {
  prefix = value === undefined || value.trim() === "" ? DEFAULT_PREFIX : value.trim();
}

/** `words` as a command line under the current prefix, for example `cli("task ls")`. */
export function cli(words: string): string {
  return named(`beachbar ${words}`);
}

/**
 * Rewrites `beachbar <command>` mentions for the current prefix. Under a host prefix, board
 * management (`beachbar board create`) loses its `board` word, `board saved` is the host's `ls`,
 * `login` is the host's `server add`, and `completion` is the host's own.
 */
export function named(text: string): string {
  if (prefix === DEFAULT_PREFIX) return text;

  const runner = prefix.startsWith("beachside ")
    ? `bunx @beachside/cli ${prefix.slice("beachside ".length)} `
    : "bunx @beachside/beachbar ";

  return text
    .replaceAll("bunx @beachside/beachbar ", runner)
    .replace(MENTION, (_match, tail: string) => {
      if (tail.startsWith("board saved")) return `${prefix} ls`;

      if (tail === "board ") return `${prefix} `;

      if (tail === "board") return prefix;

      if (tail === "login") return `${prefix} server add <name>`;

      // Completion belongs to the host's own command, not to its board subcommand.
      if (tail === "completion") return `${prefix.split(" ")[0]} completion`;

      return `${prefix} `;
    });
}
