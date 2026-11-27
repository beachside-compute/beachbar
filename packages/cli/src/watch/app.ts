import type { CliRenderer, RGBA, TextareaRenderable, TextChunk } from "@opentui/core";

import { cells, clip, safeText } from "./cells";
import type { KeyResult, WatchController } from "./controller";
import type { StatusReporter } from "./program-status";
import type { ColorSpec, Style, Theme } from "./theme";
import type { Frame, Line } from "./view";

/** OpenTUI, loaded only when `beachbar watch` runs. */
export type OpenTui = typeof import("@opentui/core");

type InputGeometry = NonNullable<Frame["input"]>;

interface Editor {
  key: string;
  kind: InputGeometry["kind"];
  widget: TextareaRenderable;
}

function color(tui: OpenTui, spec: ColorSpec, background = false): RGBA {
  if (spec === "default") {
    return background ? tui.RGBA.defaultBackground() : tui.RGBA.defaultForeground();
  }

  const value = String(spec);

  return value.startsWith("#") ? tui.RGBA.fromHex(value) : tui.RGBA.fromIndex(Number(value));
}

/** Spans as OpenTUI chunks, preserving the cell positions used to lay out the frame. */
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

    if (style.underline) attributes |= tui.TextAttributes.UNDERLINE;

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

      const safe = safeText(span.text).replace(/\n/g, " ");
      const allocated = Math.min(width - used, cells(safe));
      const text = clip(safe, allocated, measure);
      const style = theme.styles[span.role];
      const background = entry.selected ? "selected" : span.background;

      const preserveBackground =
        span.role === "badge" ||
        (background === "surface" &&
          (span.role === "chip" || span.role === "code" || span.role === "mention"));

      const backdrop = background && !preserveBackground ? theme.styles[background] : style;
      const padding = " ".repeat(Math.max(0, allocated - measure(text)));

      // OpenTUI's width can differ for symbols such as ↩. Restore the measured cell budget
      // before drawing any following separators or overlay edges.
      chunks.push(
        chunk(text + padding, {
          ...style,
          bg: backdrop.bg,
          dim: span.dim ?? style.dim,
          reverse: style.reverse || backdrop.reverse,
          underline: span.underline ?? style.underline,
        }),
      );
      used += allocated;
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

  const text = new tui.TextRenderable(renderer, {
    id: "beachbar-watch",
    width: "100%",
    height: "100%",
    wrapMode: "none",
  });

  renderer.root.add(text);

  let closed = false;
  let editor: Editor | null = null;

  const handleKeyResult = (result: KeyResult): void => {
    if (result === "quit") {
      closed = true;
      onQuit();
    } else if (result === "redraw") {
      redraw();
    }
  };

  const syncEditor = (input: Frame["input"], columns: number, rows: number): void => {
    if (input === undefined || editor?.key !== input.key || editor.kind !== input.kind) {
      editor?.widget.destroy();
      editor = null;
    }

    if (input === undefined) return;

    const { top, left, kind } = input;
    const width = Math.min(input.width, columns - left);
    const height = Math.min(input.height, rows - top);

    if (width < 1 || height < 1) {
      editor?.widget.destroy();
      editor = null;

      return;
    }

    if (editor === null) {
      const bg = color(tui, theme.styles.text.bg, true);
      const fg = color(tui, theme.styles.text.fg);

      const options = {
        position: "absolute" as const,
        top,
        left,
        width,
        zIndex: 1,
        backgroundColor: bg,
        focusedBackgroundColor: bg,
        textColor: fg,
        focusedTextColor: fg,
        placeholderColor: color(tui, theme.styles.muted.fg),
        placeholder: safeText(input.placeholder),
        selectable: false,
      };

      const value = input.value;

      const widget =
        kind === "jump"
          ? new tui.InputRenderable(renderer, { ...options, id: "watch-jump", value })
          : new tui.TextareaRenderable(renderer, {
              ...options,
              id: "watch-composer",
              height,
              wrapMode: "word",
              initialValue: value,
              keyBindings: [
                { name: "return", shift: true, action: "newline" },
                { name: "kpenter", shift: true, action: "newline" },
              ],
            });

      widget.onContentChange = () => {
        controller.updateInput(widget.plainText);

        if (kind === "jump") redraw();
      };

      editor = { key: input.key, kind, widget };
      renderer.root.add(widget);
      widget.gotoBufferEnd();
      widget.focus();

      return;
    }

    const { widget } = editor;

    widget.top = top;
    widget.left = left;
    widget.width = width;
    widget.height = height;
    widget.placeholder = safeText(input.placeholder);
  };

  const redraw = (): void => {
    if (closed) return;

    const width = Math.max(1, renderer.terminalWidth);
    const height = Math.max(1, renderer.terminalHeight);
    const frame = controller.frame(width, height);

    const measure = (value: string): number =>
      tui.measureEditText(value, { widthMethod: renderer.widthMethod });

    text.content = new tui.StyledText(toChunks(tui, frame.lines, theme, width, measure));
    syncEditor(frame.input, width, height);

    const tab = controller.tabStatus();

    status?.(tab.state, tab.message, tab.board, tab.title);
  };

  renderer.keyInput.on("keypress", (key) => {
    if (closed) return;

    let name = key.sequence === "?" || (key.name === "/" && key.shift) ? "?" : key.name;

    if (name === "enter" || name === "kpenter") name = "return";

    if (key.shift && !key.ctrl && /^[a-z]$/.test(name)) name = name.toUpperCase();

    if (editor !== null) {
      const common = name === "escape" || name === "tab" || (key.ctrl && name === "c");

      const jumpKey =
        editor.kind === "jump" &&
        (name === "up" ||
          name === "down" ||
          name === "pageup" ||
          name === "pagedown" ||
          name === "return" ||
          (name === "t" &&
            !key.ctrl &&
            !key.shift &&
            !key.meta &&
            controller.state.jump?.resultsFocused));

      const send = editor.kind === "composer" && name === "return" && !key.shift;

      if (!common && !jumpKey && !send) return;

      key.preventDefault();

      if (send) {
        void controller.submit(editor.widget.plainText).then(handleKeyResult);

        return;
      }
    }

    void controller.key(name, key.ctrl, key.shift).then(handleKeyResult);
  });

  controller.onChange = redraw;
  renderer.on("resize", redraw);
  redraw();

  return { redraw };
}
