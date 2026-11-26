import type { CliRenderer, InputRenderable, RGBA, TextChunk, TextRenderable } from "@opentui/core";

import { clip, safeText } from "./cells";
import type { KeyResult, WatchController } from "./controller";
import type { Form } from "./management";
import type { StatusReporter } from "./program-status";
import type { ColorSpec, Style, Theme } from "./theme";
import type { Line } from "./view";

/** OpenTUI, loaded only when `beachbar watch` runs. */
export type OpenTui = typeof import("@opentui/core");

function color(tui: OpenTui, spec: ColorSpec, background = false): RGBA {
  if (spec === "default") {
    return background ? tui.RGBA.defaultBackground() : tui.RGBA.defaultForeground();
  }

  const value = String(spec);

  return value.startsWith("#") ? tui.RGBA.fromHex(value) : tui.RGBA.fromIndex(Number(value));
}

/** Spans as OpenTUI chunks in the theme's colours. A selected line is padded to the full width. */
function toChunks(
  tui: OpenTui,
  lines: Line[],
  theme: Theme,
  width: number,
  measure: (text: string) => number,
): TextChunk[] {
  const chunk = (text: string, style: Style): TextChunk => {
    let attributes = tui.TextAttributes.NONE;

    if (style.bold) attributes |= tui.TextAttributes.BOLD;

    if (style.dim) attributes |= tui.TextAttributes.DIM;

    if (style.reverse) attributes |= tui.TextAttributes.INVERSE;

    return {
      __isChunk: true,
      text,
      fg: color(tui, style.fg),
      bg: color(tui, style.bg, true),
      attributes,
    };
  };

  const chunks: TextChunk[] = [];

  lines.forEach((entry, index) => {
    if (index > 0) chunks.push(chunk("\n", theme.styles.text));

    let used = 0;

    for (const span of entry.spans) {
      if (used >= width) break;

      // Fit again using the renderer's cell widths, which can differ for symbols such as ↩.
      const text = clip(safeText(span.text).replace(/\n/g, " "), width - used, measure);
      const part = { text, role: span.role };
      const style = entry.selected ? theme.styles.selected : theme.styles[part.role];

      chunks.push(
        chunk(
          part.text,
          entry.selected ? { ...style, bold: style.bold || theme.styles[part.role].bold } : style,
        ),
      );
      used += measure(part.text);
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
  if (theme.styles.text.bg !== "default") {
    renderer.setBackgroundColor(color(tui, theme.styles.text.bg, true));
  }

  const text: TextRenderable = new tui.TextRenderable(renderer, {
    id: "beachbar-watch",
    width: "100%",
    height: "100%",
    wrapMode: "none",
  });

  renderer.root.add(text);

  let closed = false;
  let editor: InputRenderable | null = null;
  let form: Form | null = null;

  const handleKeyResult = (result: KeyResult): void => {
    if (result === "quit") {
      closed = true;
      onQuit();
    } else if (result === "redraw") {
      redraw();
    }
  };

  const syncEditor = (width: number): void => {
    const action = controller.state.action;
    const next = action?.kind === "input" ? action.form : null;

    if (next !== form) {
      editor?.destroy();
      editor = null;
      form = next;

      if (form !== null) {
        const input = new tui.InputRenderable(renderer, {
          id: "beachbar-task-input",
          position: "absolute",
          top: 2,
          left: 0,
          zIndex: 1,
          width,
          maxLength: form.action === "done" || form.action === "release" ? 4096 : 16_384,
          placeholder: "Type here…",
        });

        input.on(tui.InputRenderableEvents.ENTER, () => {
          void controller.submit(input.value).then(handleKeyResult);
        });
        renderer.root.add(input);
        input.focus();
        editor = input;
      }
    }

    if (editor !== null) editor.width = width;
  };

  const redraw = (): void => {
    if (closed) return;

    const width = Math.max(1, renderer.terminalWidth);
    const height = Math.max(3, renderer.terminalHeight);
    const frame = controller.frame(width, height);

    const measure = (value: string): number =>
      tui.measureEditText(value, { widthMethod: renderer.widthMethod });

    text.content = new tui.StyledText(toChunks(tui, frame.lines, theme, width, measure));
    syncEditor(width);

    const tab = controller.tabStatus();

    status?.(tab.state, tab.message, tab.board, tab.title);
  };

  renderer.keyInput.on("keypress", (key) => {
    if (closed) return;

    const name = key.sequence === "?" || (key.name === "/" && key.shift) ? "?" : key.name;

    if (editor !== null) {
      if (name !== "escape" && !(key.ctrl && name === "c")) return;

      key.preventDefault();
    }

    void controller.key(name, key.ctrl).then(handleKeyResult);
  });

  controller.onChange = redraw;
  renderer.on("resize", redraw);
  redraw();

  return { redraw };
}
