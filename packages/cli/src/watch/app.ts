import type { CliRenderer, RGBA, TextChunk, TextRenderable } from "@opentui/core";

import { cells, safeText } from "./cells";
import type { WatchController } from "./controller";
import type { StatusReporter } from "./program-status";
import type { ColorSpec, Style, Theme } from "./theme";
import type { Line } from "./view";

/** OpenTUI, loaded only when `beachbar watch` runs. */
export type OpenTui = typeof import("@opentui/core");

/** Spans as OpenTUI chunks in the theme's colours. A selected line is padded to the full width. */
function toChunks(tui: OpenTui, lines: Line[], theme: Theme, width: number): TextChunk[] {
  const color = (spec: ColorSpec, background: boolean): RGBA => {
    if (spec === "default") {
      return background ? tui.RGBA.defaultBackground() : tui.RGBA.defaultForeground();
    }

    const value = String(spec);

    return value.startsWith("#") ? tui.RGBA.fromHex(value) : tui.RGBA.fromIndex(Number(value));
  };

  const chunk = (text: string, style: Style): TextChunk => {
    let attributes = tui.TextAttributes.NONE;

    if (style.bold) attributes |= tui.TextAttributes.BOLD;

    if (style.dim) attributes |= tui.TextAttributes.DIM;

    if (style.reverse) attributes |= tui.TextAttributes.INVERSE;

    return {
      __isChunk: true,
      text,
      fg: color(style.fg, false),
      bg: color(style.bg, true),
      attributes,
    };
  };

  const chunks: TextChunk[] = [];

  lines.forEach((entry, index) => {
    if (index > 0) chunks.push(chunk("\n", theme.styles.text));

    let used = 0;

    for (const span of entry.spans) {
      // Lines from `render` are already clean; this keeps any other caller from reaching the terminal raw.
      const part = { text: safeText(span.text).replace(/\n/g, " "), role: span.role };
      const style = entry.selected ? theme.styles.selected : theme.styles[part.role];

      chunks.push(
        chunk(
          part.text,
          entry.selected ? { ...style, bold: style.bold || theme.styles[part.role].bold } : style,
        ),
      );
      used += cells(part.text);
    }

    // Pad every line so a themed background fills the pane, and a selected line reads as a bar.
    if (used < width)
      chunks.push(
        chunk(" ".repeat(width - used), entry.selected ? theme.styles.selected : theme.styles.text),
      );
  });

  return chunks;
}

export interface Mounted {
  redraw(): void;
}

/** Puts the watch on a renderer: one text block redrawn on every change, keys to the controller. */
export function mount(
  tui: OpenTui,
  renderer: CliRenderer,
  controller: WatchController,
  theme: Theme,
  status: StatusReporter | null,
  onQuit: () => void,
): Mounted {
  const text: TextRenderable = new tui.TextRenderable(renderer, {
    id: "beachbar-watch",
    width: "100%",
    height: "100%",
    wrapMode: "none",
  });

  renderer.root.add(text);

  let closed = false;

  const redraw = (): void => {
    if (closed) return;

    const width = Math.max(1, renderer.terminalWidth);
    const height = Math.max(3, renderer.terminalHeight);
    const frame = controller.frame(width, height);

    text.content = new tui.StyledText(toChunks(tui, frame.lines, theme, width));

    const tab = controller.tabStatus();

    status?.(tab.state, tab.message, tab.board);
  };

  renderer.keyInput.on("keypress", (key) => {
    if (closed) return;

    void controller.key(key.name, key.ctrl).then((result) => {
      if (result === "quit") {
        closed = true;
        onQuit();
      } else if (result === "redraw") {
        redraw();
      }
    });
  });

  controller.onChange = redraw;
  renderer.on("resize", redraw);
  redraw();

  return { redraw };
}
