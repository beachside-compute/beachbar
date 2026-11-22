import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { z } from "zod";

import { BoardError } from "@beachside-internal/beachbar-protocol";

import { type Environment, configPath } from "../config";

/**
 * A colour: `default` (the terminal's own foreground or background), an ANSI palette index from
 * 0 to 255 (so it follows the terminal's palette), or `#rrggbb`.
 */
export const ColorSpec = z.union([
  z.literal("default"),
  z.number().int().min(0).max(255),
  z.string().regex(/^#[0-9a-fA-F]{6}$/, "colours are default, 0-255 or #rrggbb"),
]);

export type ColorSpec = z.infer<typeof ColorSpec>;

export const STYLE_ROLES = [
  "text",
  "muted",
  "accent",
  "heading",
  "ping",
  "warn",
  "error",
  "selected",
] as const;

export type StyleRole = (typeof STYLE_ROLES)[number];

const Style = z.object({
  fg: ColorSpec.default("default"),
  bg: ColorSpec.default("default"),
  bold: z.boolean().default(false),
  dim: z.boolean().default(false),
  reverse: z.boolean().default(false),
});

export type Style = z.infer<typeof Style>;

/** A theme file's change to one style; unset fields keep the base theme's value. */
const StyleOverride = z
  .object({
    fg: ColorSpec.optional(),
    bg: ColorSpec.optional(),
    bold: z.boolean().optional(),
    dim: z.boolean().optional(),
    reverse: z.boolean().optional(),
  })
  .strict();

/** A theme is a few lines of JSON; anything bigger is not one. */
const MAX_THEME_BYTES = 64 * 1024;

export type Theme = { name: string; styles: Record<StyleRole, Style> };

type ThemeStyles = Readonly<Record<StyleRole, z.input<typeof Style>>>;

/** The default: ANSI palette slots and the terminal's own colours, so it matches any scheme. */
const terminal: ThemeStyles = {
  text: {},
  muted: { dim: true },
  accent: { fg: 4, bold: true },
  heading: { bold: true },
  ping: { fg: 3, bold: true },
  warn: { fg: 3 },
  error: { fg: 1, bold: true },
  selected: { reverse: true },
};

const BUILT_IN = new Map<string, ThemeStyles>(
  Object.entries({
    terminal,
    mono: {
      text: {},
      muted: { dim: true },
      accent: { bold: true },
      heading: { bold: true },
      ping: { bold: true },
      warn: { bold: true },
      error: { bold: true },
      selected: { reverse: true },
    },
    tide: {
      text: { fg: "#d8dee9", bg: "#14202b" },
      muted: { fg: "#7b8a99", bg: "#14202b" },
      accent: { fg: "#5ec4d6", bg: "#14202b", bold: true },
      heading: { fg: "#e9edf2", bg: "#14202b", bold: true },
      ping: { fg: "#f2b366", bg: "#14202b", bold: true },
      warn: { fg: "#f2b366", bg: "#14202b" },
      error: { fg: "#ef6f6c", bg: "#14202b", bold: true },
      selected: { fg: "#14202b", bg: "#5ec4d6" },
    },
    sand: {
      text: { fg: "#3b3226", bg: "#f6efe2" },
      muted: { fg: "#8a7d6b", bg: "#f6efe2" },
      accent: { fg: "#0f6e7a", bg: "#f6efe2", bold: true },
      heading: { fg: "#241d14", bg: "#f6efe2", bold: true },
      ping: { fg: "#a6520b", bg: "#f6efe2", bold: true },
      warn: { fg: "#a6520b", bg: "#f6efe2" },
      error: { fg: "#b3261e", bg: "#f6efe2", bold: true },
      selected: { fg: "#f6efe2", bg: "#0f6e7a" },
    },
  }),
);

export const BUILT_IN_THEMES = [...BUILT_IN.keys()];

const ThemeFile = z
  .object({
    /** A built-in theme to start from; `terminal` when absent. */
    extends: z.string().optional(),
    styles: z.partialRecord(z.enum(STYLE_ROLES), StyleOverride).default({}),
  })
  .strict();

/** Where a theme file is wrong, without echoing its contents back. */
function problem(error: z.ZodError): string {
  const issue = error.issues[0];

  if (issue === undefined) return "it is not a theme";

  const where = issue.path.length === 0 ? "the top level" : issue.path.join(".");

  return issue.code === "unrecognized_keys"
    ? `${where} has a key a theme does not use`
    : `${where} is not valid`;
}

function build(
  name: string,
  base: ThemeStyles,
  overrides: z.infer<typeof ThemeFile>["styles"],
): Theme {
  const styles = Object.fromEntries(
    STYLE_ROLES.map((role) => [role, Style.parse({ ...base[role], ...overrides[role] })]),
  );

  // SAFETY: built from STYLE_ROLES, so every role has a parsed style.
  return { name, styles: styles as Record<StyleRole, Style> };
}

function themeError(message: string): BoardError {
  return new BoardError("INVALID", "bad_theme", message, [
    `built-in themes: ${BUILT_IN_THEMES.join(", ")}`,
    'a theme file is JSON: { "extends": "terminal", "styles": { "accent": { "fg": "#5ec4d6" } } }',
  ]);
}

/**
 * Resolves `--theme` or the config entry: a built-in name, a name in
 * `<config dir>/themes/<name>.json`, or a path to a JSON theme file.
 */
export function loadTheme(spec: string | null, env: Environment): Theme {
  const name = spec ?? "terminal";
  const builtIn = BUILT_IN.get(name);

  if (builtIn !== undefined) return build(name, builtIn, {});

  const named = join(dirname(configPath(env)), "themes", `${name}.json`);
  const path = existsSync(named) ? named : name;

  if (!existsSync(path)) throw themeError(`No theme named ${name}, and no file at ${path}.`);

  const info = statSync(path);

  if (!info.isFile()) throw themeError(`The theme ${path} is not a regular file.`);

  if (info.size > MAX_THEME_BYTES) {
    throw themeError(`The theme ${path} is over ${MAX_THEME_BYTES / 1024} KiB.`);
  }

  let json: unknown;

  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw themeError(`The theme ${path} is not valid JSON.`);
  }

  const result = ThemeFile.safeParse(json);

  if (!result.success) throw themeError(`Cannot use the theme ${path}: ${problem(result.error)}.`);

  const parsed = result.data;

  const base = BUILT_IN.get(parsed.extends ?? "terminal");

  if (base === undefined)
    throw themeError(`${path} extends ${parsed.extends}, which is not a built-in theme.`);

  return build(name, base, parsed.styles);
}
