import type { BoxRenderable, CliRenderer, TextareaRenderable, TextRenderable } from "@opentui/core";

import { cells, clip, safeText } from "../cells";
import { span } from "../frame";
import type { OpenTui } from "../app";
import type { Form } from "../management";
import { draftKey } from "../management";
import type { Theme } from "../theme";
import { styled, themeColor } from "./styled";

interface ComposerView {
  title: string;
  hint: string;
  form?: Form;
  value: string;
  width: number;
  height: number;
  dimmed: boolean;
  collapsed?: boolean;
  gap?: boolean;
  onFocus?: () => void;
  onTask?: () => void;
}

export class WatchComposer {
  readonly box: BoxRenderable;
  private readonly label: TextRenderable;
  private readonly hint: TextRenderable;
  private key: string | undefined;
  editor: TextareaRenderable | undefined;

  constructor(
    private readonly tui: OpenTui,
    private readonly renderer: CliRenderer,
    id: string,
    private readonly onInput: (value: string) => void,
  ) {
    this.box = new tui.BoxRenderable(renderer, {
      id,
      height: 3,
      width: "100%",
      flexShrink: 0,
      flexDirection: "row",
      paddingLeft: 1,
      paddingRight: 1,
      border: true,
      borderStyle: "rounded",
      titleAlignment: "left",
      overflow: "hidden",
    });

    this.label = new tui.TextRenderable(renderer, {
      id: `${id}-label`,
      height: 1,
      flexGrow: 1,
      minWidth: 0,
      wrapMode: "none",
    });

    this.hint = new tui.TextRenderable(renderer, {
      id: `${id}-hint`,
      height: 1,
      wrapMode: "none",
    });

    this.box.add(this.label);
    this.box.add(this.hint);
  }

  update(view: ComposerView | undefined, theme: Theme): void {
    const key = view?.form === undefined || view.dimmed ? undefined : draftKey(view.form);

    if (key !== this.key) {
      this.editor?.destroy();
      this.editor = undefined;
      this.key = key;
    }

    this.box.visible = view !== undefined;

    if (view === undefined) return;

    const { tui } = this;
    const active = key !== undefined;
    const border = themeColor(tui, theme.styles[active ? "accent" : "rule"].fg);
    const background = themeColor(tui, theme.styles.text.bg, true);
    const foreground = themeColor(tui, theme.styles.text.fg);
    const muted = themeColor(tui, theme.styles.muted.fg);
    const fieldHeight = active && view.height >= 12 ? 3 : 1;
    const collapsed = !active && view.collapsed === true;
    const title = safeText(view.title);
    const hint = safeText(view.hint);
    const hintVisible = !active && hint !== "" && cells(hint) <= view.width - 7;
    const labelWidth = Math.max(0, view.width - 4 - (hintVisible ? cells(hint) + 1 : 0));

    this.box.title = active ? clip(title, Math.max(0, view.width - 4)) : undefined;
    this.box.titleColor = foreground;
    this.box.border = collapsed ? ["left", "right"] : true;
    this.box.borderColor = border;
    this.box.backgroundColor = collapsed
      ? themeColor(tui, theme.styles.surface.bg, true)
      : background;
    this.box.height = collapsed ? 1 : fieldHeight + 2;
    this.box.marginTop = view.gap ? 1 : 0;
    this.label.visible = !active;
    this.hint.visible = hintVisible;
    this.box.onMouseDown =
      active || view.dimmed || view.onFocus === undefined
        ? undefined
        : (event) => {
            if (
              event.button !== 0 ||
              event.modifiers.shift ||
              event.modifiers.alt ||
              event.modifiers.ctrl
            )
              return;

            event.stopPropagation();
            view.onFocus?.();
          };

    this.hint.onMouseDown =
      !hintVisible || view.dimmed || view.onTask === undefined
        ? undefined
        : (event) => {
            if (
              event.button !== 0 ||
              event.modifiers.shift ||
              event.modifiers.alt ||
              event.modifiers.ctrl
            )
              return;

            event.stopPropagation();
            view.onTask?.();
          };

    this.label.content = styled(
      tui,
      [span(clip(title, labelWidth), "muted")],
      theme,
      view.dimmed,
      collapsed ? "surface" : "text",
    );
    this.hint.content = styled(tui, [span(hint, "muted")], theme, view.dimmed);

    if (!active || view.form === undefined) return;

    const placeholder = safeText(placeholderFor(view.form));

    if (this.editor === undefined) {
      const editor = new tui.TextareaRenderable(this.renderer, {
        id: `${this.box.id}-editor`,
        height: fieldHeight,
        flexGrow: 1,
        minWidth: 0,
        wrapMode: "word",
        initialValue: view.value,
        placeholder,
        backgroundColor: background,
        focusedBackgroundColor: background,
        textColor: foreground,
        focusedTextColor: foreground,
        placeholderColor: muted,
        cursorColor: themeColor(tui, theme.styles.ping.fg),
        cursorStyle: { style: "line", blinking: false },
        keyBindings: [
          { name: "return", shift: true, action: "newline" },
          { name: "kpenter", shift: true, action: "newline" },
        ],
      });

      editor.onContentChange = () => this.onInput(editor.plainText);
      this.box.add(editor);
      editor.gotoBufferEnd();
      this.editor = editor;
    } else {
      this.editor.placeholder = placeholder;
      this.editor.height = fieldHeight;
    }
  }
}

function placeholderFor(form: Form): string {
  switch (form.action) {
    case "new":
      return "What should be done, and how we know it is done";
    case "reply":
      return "Write a reply…";
    case "post":
    case "dm":
      return "Write a message…";
    default:
      return "What changed, and where";
  }
}
