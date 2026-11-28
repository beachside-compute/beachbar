import { TextAttributes, type CapturedFrame, type RGBA } from "@opentui/core";

import { STYLE_ROLES, type ColorSpec, type StyleRole, type Theme } from "../src/watch/theme";

function namesFor(theme: Theme, channel: "fg" | "bg"): Map<ColorSpec, StyleRole | "bg"> {
  const names = new Map<ColorSpec, StyleRole | "bg">();

  if (channel === "bg") names.set(theme.styles.text.bg, "bg");

  // Some roles share colours. Use the first equivalent role so each channel has a stable name.
  for (const role of STYLE_ROLES) {
    const value = theme.styles[role][channel];

    if (!names.has(value)) names.set(value, role);
  }

  return names;
}

function colorName(color: RGBA, names: Map<ColorSpec, StyleRole | "bg">, padding = false): string {
  const [red, green, blue, alpha] = color.toInts();

  if (alpha === 0) return "transparent";

  if (color.intent === "default") return "default";

  if (color.intent === "indexed") return names.get(color.slot) ?? `ansi${color.slot}`;

  const bytes = alpha === 255 ? [red, green, blue] : [red, green, blue, alpha];
  const hex = `#${bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;

  return names.get(hex) ?? (padding && hex === "#ffffff" ? "default" : hex);
}

function attributeNames(attributes: number): string {
  const names: string[] = [];
  let known = 0;

  for (const [name, bit] of Object.entries(TextAttributes)) {
    if ((attributes & bit) === 0) continue;

    names.push(name.toLowerCase());
    known |= bit;
  }

  const unknown = (attributes & ~known) >>> 0;

  if (unknown !== 0) names.push(`0x${unknown.toString(16)}`);

  return names.join("+") || "-";
}

interface StyleRun {
  col: number;
  length: number;
  style: string;
}

export function galleryFrame(characters: string, frame: CapturedFrame, theme: Theme): string {
  const foreground = namesFor(theme, "fg");
  const background = namesFor(theme, "bg");

  const rows = frame.lines.map(({ spans }, row) => {
    const runs: StyleRun[] = [];
    let col = 0;

    for (const span of spans) {
      if (span.width === 0) continue;

      const fg = colorName(span.fg, foreground, span.attributes === 0 && span.text.trim() === "");
      const bg = colorName(span.bg, background);
      const style = `${fg}/${bg}/${attributeNames(span.attributes)}`;
      const previous = runs.at(-1);

      if (previous?.style === style) previous.length += span.width;
      else runs.push({ col, length: span.width, style });

      col += span.width;
    }

    return `${row} ${runs.map(({ col, length, style }) => `${col}:${length} ${style}`).join("  ")}`.trimEnd();
  });

  // The style runs keep the full cell width, including the unprinted right padding of the text.
  const text = characters.replace(/[ \t]+$/gm, "").replace(/\n$/, "");

  return `${text}\n--- styles (zero-based row and column) ---\n${rows.join("\n")}\n`;
}
