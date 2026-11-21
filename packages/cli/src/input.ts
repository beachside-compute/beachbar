import { readFileSync } from "node:fs";

import { BoardError } from "@beachside-internal/beachbar-protocol";

export function usage(message: string, next: string[] = []): BoardError {
  return new BoardError("INVALID", "usage", message, next);
}

function unitSeconds(unit: string): number {
  switch (unit) {
    case "m":
      return 60;
    case "h":
      return 3_600;
    case "d":
      return 86_400;
    default:
      return 1;
  }
}

/** Parses `90`, `100s`, `5m`, `2h` or `7d` into seconds. */
export function parseDuration(value: string, flag: string): number {
  const match = /^(\d+)([smhd]?)$/.exec(value.trim());

  if (match === null) throw usage(`${flag} takes a duration such as 100s, 5m, 2h or 7d`);

  return Number(match[1]) * unitSeconds(match[2]);
}

/** Seconds a token lives, or null for `never`. */
export function parseTtl(value: string | undefined, fallback: number | null): number | null {
  if (value === undefined) return fallback;

  if (value === "never") return null;

  return parseDuration(value, "--ttl");
}

/** Accepts `#42` or `42`. */
export function parseId(value: string | undefined, what = "a message or task number"): number {
  if (value === undefined) throw usage(`expected ${what}, such as #42`);

  const match = /^#?(\d+)$/.exec(value);

  if (match === null) throw usage(`expected ${what}, such as #42, not ${value}`);

  return Number(match[1]);
}

export function looksLikeId(value: string): boolean {
  return /^#?\d+$/.test(value);
}

export interface TextSource {
  /** Reads all of stdin. */
  stdin(): Promise<string>;
}

/** Message text from an argument, `-` for stdin, or `--file`. */
export async function readText(
  parts: string[],
  file: string | undefined,
  source: TextSource,
  what: string,
): Promise<string> {
  if (file !== undefined) {
    if (parts.length > 0) throw usage(`give the ${what} as text or --file, not both`);

    try {
      return readFileSync(file, "utf8");
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);

      throw usage(`cannot read --file ${file}: ${reason}`, ["check the path and try again"]);
    }
  }

  if (parts.length === 1 && parts[0] === "-") return await source.stdin();

  const text = parts.join(" ");

  if (text.trim() === "")
    throw usage(`the ${what} is empty`, ["pass text, - for stdin, or --file <path>"]);

  return text;
}

/**
 * Splits `[channel] <text | ->` arguments. With `--file` the text comes from the file, so a lone
 * argument is the channel; without it a lone argument is the text.
 */
export function splitChannel(args: readonly string[], hasFile: boolean): [string | null, string[]] {
  const [first, ...rest] = args;
  const leads = hasFile ? args.length === 1 : args.length > 1 && first !== "-";

  if (first === undefined || !leads) return [null, [...args]];

  return [first, rest];
}
