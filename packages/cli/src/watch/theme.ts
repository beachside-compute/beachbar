import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { z } from "zod";

import { BoardError } from "@beachside-internal/beachbar-protocol";

import { type Environment, configPath } from "../config";

/**
 * A colour: `default` (the terminal's own foreground or background), an ANSI palette index from
 * 0 to 255 (so it follows the terminal's palette), or `#rrggbb`.
 */
const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "colours are default, 0-255 or #rrggbb");

export const ColorSpec = z.union([
  z.literal("default"),
  z.number().int().min(0).max(255),
  HexColor,
]);

export type ColorSpec = z.infer<typeof ColorSpec>;

export const STYLE_ROLES = [
  "text",
  "muted",
  "accent",
  "heading",
  "ping",
  "positive",
  "info",
  "rule",
  "warn",
  "error",
  "selected",
  "cursor",
  "surface",
  "badge",
  "chip",
  "code",
  "mention",
] as const;

export type StyleRole = (typeof STYLE_ROLES)[number];

const Style = z.object({
  fg: ColorSpec.default("default"),
  bg: ColorSpec.default("default"),
  bold: z.boolean().default(false),
  dim: z.boolean().default(false),
  reverse: z.boolean().default(false),
  underline: z.boolean().optional(),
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
    underline: z.boolean().optional(),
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
  positive: { fg: 2, bold: true },
  info: { fg: 5, bold: true },
  rule: { dim: true },
  warn: { fg: 3 },
  error: { fg: 1, bold: true },
  selected: { reverse: true },
  cursor: { bg: 237 },
  surface: {},
  badge: { fg: 3, reverse: true, bold: true },
  chip: { reverse: true },
  code: { reverse: true },
  mention: { fg: 3, bold: true, reverse: true },
};

interface Palette {
  background: string;
  surface?: string;
  text: string;
  muted: string;
  accent: string;
  heading: string;
  ping: string;
  positive: string;
  info: string;
  error: string;
  warn?: string;
  rule: string;
  selection: string;
}

function colorTheme(palette: Palette): ThemeStyles {
  const ink = (fg: string, bold = false) => ({ fg, bg: palette.background, bold });
  const surface = palette.surface ?? palette.background;

  return {
    text: ink(palette.text),
    muted: ink(palette.muted),
    accent: ink(palette.accent, true),
    heading: ink(palette.heading, true),
    ping: ink(palette.ping, true),
    positive: ink(palette.positive, true),
    info: ink(palette.info, true),
    rule: ink(palette.rule),
    warn: ink(palette.warn ?? palette.ping),
    error: ink(palette.error, true),
    selected: { fg: palette.heading, bg: palette.selection },
    cursor: { fg: palette.text, bg: mixColor(surface, palette.text, 0.05) },
    surface: { fg: palette.text, bg: surface },
    badge: { fg: palette.background, bg: palette.ping, bold: true },
    chip: { fg: palette.text, bg: palette.selection },
    code: { fg: palette.heading, bg: palette.selection },
    mention: { fg: palette.ping, bg: palette.selection, bold: true },
  };
}

function mixColor(background: string, foreground: string, weight: number): string {
  const channels = [1, 3, 5].map((offset) => {
    const base = Number.parseInt(background.slice(offset, offset + 2), 16);
    const ink = Number.parseInt(foreground.slice(offset, offset + 2), 16);

    return Math.round(base + weight * (ink - base))
      .toString(16)
      .padStart(2, "0");
  });

  return `#${channels.join("")}`;
}

/** Resolve Watch's surfaces from the terminal's colors, when it answers palette queries. */
export function terminalTheme(colors: {
  defaultBackground: string | null;
  defaultForeground: string | null;
  palette: readonly (string | null)[];
}): Theme | null {
  const background = HexColor.safeParse(colors.defaultBackground).data;
  const text = HexColor.safeParse(colors.defaultForeground).data;

  if (
    background === undefined ||
    text === undefined ||
    background.toLowerCase() === text.toLowerCase()
  )
    return null;

  const slot = (index: number): string => {
    const value = HexColor.safeParse(colors.palette[index]).data;

    return value === undefined || value.toLowerCase() === background.toLowerCase() ? text : value;
  };

  return build(
    "terminal",
    colorTheme({
      background,
      text,
      heading: text,
      surface: mixColor(background, text, 0.035),
      selection: mixColor(background, text, 0.16),
      muted: mixColor(background, text, 0.68),
      rule: mixColor(background, text, 0.28),
      accent: slot(4),
      ping: slot(3),
      positive: slot(2),
      info: slot(5),
      error: slot(1),
    }),
    {},
  );
}

const BUILT_IN = new Map<string, ThemeStyles>(
  Object.entries({
    terminal,
    mono: {
      text: {},
      muted: { dim: true },
      accent: { bold: true },
      heading: { bold: true },
      ping: { bold: true },
      positive: { bold: true },
      info: { bold: true },
      rule: { dim: true },
      warn: { bold: true },
      error: { bold: true },
      selected: { reverse: true },
      cursor: { reverse: true },
      surface: {},
      badge: { reverse: true, bold: true },
      chip: { reverse: true },
      code: { reverse: true },
      mention: { reverse: true, bold: true },
    },
    beachbar: colorTheme({
      background: "#1e0f24",
      surface: "#251329",
      text: "#fff0d6",
      muted: "#b99cc4",
      accent: "#3fd3df",
      heading: "#fff0d6",
      ping: "#ff5a8a",
      positive: "#3fd3df",
      info: "#c9b3ff",
      error: "#ff5a4a",
      warn: "#ffc93c",
      rule: "#4a2c55",
      selection: "#351c3d",
    }),
    ocean: colorTheme({
      background: "#0f1528",
      surface: "#0b1020",
      text: "#f4ede3",
      muted: "#a3a8c3",
      accent: "#4fe0cf",
      heading: "#f4ede3",
      ping: "#ef4f91",
      positive: "#4fe0cf",
      info: "#bdb2ff",
      error: "#ff6b6b",
      warn: "#ffb38a",
      rule: "#26304f",
      selection: "#1e2950",
    }),
    tide: colorTheme({
      background: "#14202b",
      text: "#d8dee9",
      muted: "#a3b4c4",
      accent: "#5ec4d6",
      heading: "#e9edf2",
      ping: "#f2b366",
      positive: "#8fcea7",
      info: "#c5b5ef",
      error: "#ef6f6c",
      rule: "#43596b",
      selection: "#2b4256",
    }),
    sand: colorTheme({
      background: "#f6efe2",
      text: "#3b3226",
      muted: "#695e50",
      accent: "#0f6e7a",
      heading: "#241d14",
      ping: "#a6520b",
      positive: "#356838",
      info: "#714790",
      error: "#b3261e",
      rule: "#b1a490",
      selection: "#e3dbcc",
    }),
    "catppuccin-mocha": colorTheme({
      background: "#1e1e2e",
      text: "#cdd6f4",
      muted: "#a6adc8",
      accent: "#89b4fa",
      heading: "#cdd6f4",
      ping: "#f9e2af",
      positive: "#a6e3a1",
      info: "#cba6f7",
      error: "#f38ba8",
      rule: "#585b70",
      selection: "#313244",
    }),
    "catppuccin-latte": colorTheme({
      background: "#eff1f5",
      text: "#4c4f69",
      muted: "#5c5f77",
      accent: "#2059ba",
      heading: "#4c4f69",
      ping: "#8a5200",
      positive: "#2f6e1f",
      info: "#7837c5",
      error: "#d20f39",
      rule: "#9ca0b0",
      selection: "#dce0e8",
    }),
    "tokyo-night": colorTheme({
      background: "#1a1b26",
      text: "#c0caf5",
      muted: "#a0a9cc",
      accent: "#7aa2f7",
      heading: "#c0caf5",
      ping: "#e0af68",
      positive: "#9ece6a",
      info: "#bb9af7",
      error: "#f7768e",
      rule: "#444b6a",
      selection: "#292e42",
    }),
    "gruvbox-dark": colorTheme({
      background: "#282828",
      text: "#ebdbb2",
      muted: "#bdae93",
      accent: "#83a598",
      heading: "#fbf1c7",
      ping: "#fabd2f",
      positive: "#b8bb26",
      info: "#d3869b",
      error: "#fb6554",
      rule: "#665c54",
      selection: "#3c3836",
    }),
    nord: colorTheme({
      background: "#2e3440",
      text: "#d8dee9",
      muted: "#bbc5d8",
      accent: "#88c0d0",
      heading: "#eceff4",
      ping: "#ebcb8b",
      positive: "#a3be8c",
      info: "#c3a0bd",
      error: "#e5a2a7",
      rule: "#59657b",
      selection: "#434c5e",
    }),
    dracula: colorTheme({
      background: "#282a36",
      text: "#f8f8f2",
      muted: "#acb6d8",
      accent: "#8be9fd",
      heading: "#f8f8f2",
      ping: "#ffb86c",
      positive: "#50fa7b",
      info: "#bd93f9",
      error: "#ff6e6e",
      rule: "#6272a4",
      selection: "#44475a",
    }),
    "one-dark": colorTheme({
      background: "#282c34",
      text: "#abb2bf",
      muted: "#a1a9b7",
      accent: "#61afef",
      heading: "#d7dae0",
      ping: "#e5c07b",
      positive: "#98c379",
      info: "#c678dd",
      error: "#e8848e",
      rule: "#5c6370",
      selection: "#3e4451",
    }),
    "solarized-dark": colorTheme({
      background: "#002b36",
      text: "#a9b7b7",
      muted: "#93a1a1",
      accent: "#64b5db",
      heading: "#eee8d5",
      ping: "#dbb359",
      positive: "#afbd57",
      info: "#aaaceb",
      error: "#ee8b84",
      rule: "#41646e",
      selection: "#073642",
    }),
    "solarized-light": colorTheme({
      background: "#fdf6e3",
      text: "#455c65",
      muted: "#516970",
      accent: "#17638a",
      heading: "#193841",
      ping: "#805c00",
      positive: "#4d6500",
      info: "#5d53a0",
      error: "#a82f2b",
      rule: "#a2a9a0",
      selection: "#eee8d5",
    }),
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
