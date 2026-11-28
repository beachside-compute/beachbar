import type { RGBA, StyledText, TextChunk } from "@opentui/core";

import { safeText } from "../cells";
import type { Span } from "../frame";
import type { ColorSpec, StyleRole, Theme } from "../theme";

export type OpenTui = typeof import("@opentui/core");

export function themeColor(tui: OpenTui, spec: ColorSpec, background = false): RGBA {
  if (spec === "default") {
    return background ? tui.RGBA.defaultBackground() : tui.RGBA.defaultForeground();
  }

  return Number.isInteger(spec) ? tui.RGBA.fromIndex(Number(spec)) : tui.RGBA.fromHex(String(spec));
}

function independent(role: StyleRole): boolean {
  return role === "badge" || role === "chip" || role === "code" || role === "mention";
}

export function mutedForeground(theme: Theme): ColorSpec {
  const muted = theme.styles.muted.fg;
  const hasColor = theme.styles.accent.fg !== "default" || theme.styles.ping.fg !== "default";

  return muted === "default" && hasColor ? 8 : muted;
}

/** Resolve spans into OpenTUI chunks without allocating padding or breaking text. */
export function styled(
  tui: OpenTui,
  spans: readonly Span[],
  theme: Theme,
  dimmed = false,
  background?: StyleRole,
): StyledText {
  const dimColor = mutedForeground(theme);

  const chunks: TextChunk[] = spans.map((part) => {
    const style = theme.styles[part.role];

    // Sidebar Jump opts into a chip fill when its selection is inactive.
    const explicit =
      part.background === "cursor" && (dimmed || theme.styles.text.bg === "default")
        ? "chip"
        : part.background;

    const fill = explicit ?? background;
    const backdrop = fill === undefined || independent(part.role) ? style : theme.styles[fill];
    const reverse = style.reverse || backdrop.reverse;
    const dim = dimmed || part.dim === true;
    let attributes = tui.TextAttributes.NONE;

    if (!dim && (part.bold ?? style.bold)) attributes |= tui.TextAttributes.BOLD;

    if (dim ? dimColor === "default" : style.dim) attributes |= tui.TextAttributes.DIM;

    if (reverse) attributes |= tui.TextAttributes.INVERSE;

    if (part.underline ?? style.underline) attributes |= tui.TextAttributes.UNDERLINE;

    return {
      __isChunk: true,
      text: safeText(part.text),
      fg: themeColor(tui, dim && !reverse ? dimColor : style.fg),
      // Inverse cells swap displayed ink and fill; keep the fill unchanged while dimming.
      bg: themeColor(tui, dim && reverse ? dimColor : backdrop.bg, true),
      attributes,
    };
  });

  return new tui.StyledText(chunks);
}
