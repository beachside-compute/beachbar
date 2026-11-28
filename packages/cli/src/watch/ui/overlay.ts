import type {
  BoxRenderable,
  CliRenderer,
  InputRenderable,
  MouseEvent,
  ScrollBoxRenderable,
  TextRenderable,
} from "@opentui/core";

import { cells, clip, safeText } from "../cells";
import { windowStart } from "../layout";
import type { WatchIntent } from "../controller";
import { fit, span } from "../frame";
import type { WatchState } from "../model";
import type { Theme } from "../theme";
import {
  HELP_COLUMN_GAP,
  presentOverlay,
  type OverlayPresentation,
  type OverlayRow,
  type ThemePicker,
} from "./presentation";
import { type OpenTui, styled, themeColor } from "./styled";

type Editor = NonNullable<OverlayPresentation["input"]>;

interface Row {
  box: BoxRenderable;
  text: TextRenderable;
  right?: TextRenderable;
}

function contains(box: BoxRenderable, { x, y }: MouseEvent): boolean {
  return x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height;
}

export class WatchOverlay {
  readonly root: BoxRenderable;

  private readonly panel: BoxRenderable;
  private readonly scroller: ScrollBoxRenderable;
  private readonly field: BoxRenderable;
  private readonly underlay: TextRenderable;
  private readonly footer: TextRenderable;
  private readonly rows = new Map<string, Row>();
  private editorKey: string | undefined;
  private editorTheme: Theme | undefined;
  private syncingInput = false;
  private pendingScroll = false;
  private scroll = 0;
  private scrollAnchor: string | undefined;
  private jumpKeys = new Set<string>();
  private jumpViewport: { query: string; keys: (string | null)[]; selected: number } | undefined;

  editor: InputRenderable | undefined;
  kind: Editor["kind"] | undefined;
  helpScroll: number | undefined;

  constructor(
    private readonly tui: OpenTui,
    private readonly renderer: CliRenderer,
    private readonly onInput: (value: string) => void,
    private readonly onIntent?: (intent: WatchIntent) => void,
  ) {
    this.root = new tui.BoxRenderable(renderer, {
      id: "watch-overlay",
      position: "absolute",
      top: 0,
      left: 0,
      width: "100%",
      height: "100%",
      visible: false,
      focusable: true,
      shouldFill: false,
      zIndex: 9,
    });

    this.panel = new tui.BoxRenderable(renderer, {
      id: "watch-overlay-panel",
      position: "absolute",
      flexDirection: "column",
      border: true,
      borderStyle: "rounded",
      paddingLeft: 1,
      paddingRight: 1,
      overflow: "hidden",
      zIndex: 10,
    });

    this.field = new tui.BoxRenderable(renderer, {
      id: "watch-overlay-field",
      width: "100%",
      height: 1,
      flexShrink: 0,
      overflow: "hidden",
    });

    this.underlay = this.text("watch-overlay-field-underlay");
    this.underlay.position = "absolute";
    this.underlay.left = 0;
    this.underlay.top = 0;
    this.field.add(this.underlay);

    this.scroller = new tui.ScrollBoxRenderable(renderer, {
      id: "watch-overlay-results",
      width: "100%",
      minHeight: 0,
      flexShrink: 0,
      focusable: false,
      scrollX: false,
      viewportCulling: true,
    });
    this.scroller.verticalScrollBar.visible = false;
    this.scroller.horizontalScrollBar.visible = false;
    this.footer = this.text("watch-overlay-footer");

    this.panel.add(this.field);
    this.panel.add(this.scroller);
    this.panel.add(this.footer);
    this.root.add(this.panel);

    if (renderer.useMouse && onIntent !== undefined) {
      this.root.onMouseDown = (event) => {
        event.stopPropagation();

        if (this.isClick(event) && !contains(this.panel, event)) {
          event.preventDefault();
          onIntent({ kind: "overlay-dismiss" });
        }
      };

      this.root.onMouseScroll = (event) => {
        event.stopPropagation();

        if (!this.scroller.visible || !contains(this.scroller, event)) return;

        const top = this.scroller.scrollTop;

        if (this.helpScroll === undefined) this.scrollJump(top);
        else if (this.helpScroll !== top) {
          this.helpScroll = top;
          onIntent({ kind: "help-scroll", top });
        }
      };
    }
  }

  get active(): boolean {
    return this.root.visible;
  }

  update(
    state: WatchState,
    theme: Theme,
    picker: ThemePicker | undefined,
    now: number,
    width: number,
    height: number,
  ): void {
    const view = presentOverlay(state, now, width, height, picker);

    this.root.visible = view !== null;
    this.kind = view?.input?.kind;
    this.helpScroll = picker === undefined && state.helpScroll !== null ? view?.scroll : undefined;

    if (view === null) {
      this.releaseEditor();
      this.scrollAnchor = undefined;
      this.jumpViewport = undefined;

      return;
    }

    const bodyWidth = view.width - 4;
    const { tui } = this;

    this.panel.width = view.width;
    this.panel.height = view.rowsHeight + (view.input === undefined ? 3 : 4);
    this.panel.top = view.top;
    this.panel.left = Math.floor((width - view.width) / 2);
    this.panel.title = ` ${clip(safeText(view.title), Math.max(0, view.width - 6))} `;
    this.panel.titleColor = themeColor(tui, theme.styles.heading.fg);
    this.panel.borderColor = themeColor(tui, theme.styles.rule.fg);
    this.panel.backgroundColor = themeColor(tui, theme.styles.surface.bg, true);

    this.field.visible = view.input !== undefined;

    if (view.input === undefined) this.releaseEditor();
    else this.updateEditor(view.input, theme, bodyWidth);

    this.scroller.height = view.rowsHeight;
    this.scroller.visible = view.rowsHeight > 0;
    const jump = picker === undefined ? state.jump : null;
    this.jumpKeys = new Set(jump?.results.map(({ key }) => key));
    this.updateRows(view.rows, theme, bodyWidth);
    this.footer.content = styled(tui, fit(view.footer, bodyWidth).spans, theme, false, "surface");

    const selected = view.rows.findIndex(({ line }) => line.selected);
    const sameJumpQuery = jump !== null && this.jumpViewport?.query === jump.query;
    this.jumpViewport =
      jump === null
        ? undefined
        : {
            query: jump.query,
            keys: view.rows.map(({ key }) => (this.jumpKeys.has(key) ? key : null)),
            selected,
          };

    const anchor = JSON.stringify([
      view.title,
      view.rowsHeight,
      view.rows[selected]?.key,
      selected,
      jump?.query,
      view.scroll,
    ]);

    if (this.scrollAnchor === anchor) return;

    // A wheel-driven selection is already in view. For keyboard movement, reveal it with
    // the smallest possible change to the native viewport.
    this.scroll =
      sameJumpQuery && selected >= 0
        ? windowStart(this.scroller.scrollTop, selected, view.rowsHeight, view.rows.length)
        : view.scroll;
    this.scrollAnchor = anchor;

    if (this.scroller.visible && !this.pendingScroll) {
      this.pendingScroll = true;
      this.scroller.afterLayout(() => {
        this.pendingScroll = false;

        if (this.active) this.scroller.scrollTop = this.scroll;
      });
    }
  }

  destroy(): void {
    this.root.destroyRecursively();
  }

  private isClick(event: MouseEvent): boolean {
    const { shift, alt, ctrl } = event.modifiers;

    return this.active && event.button === this.tui.MouseButton.LEFT && !shift && !alt && !ctrl;
  }

  private scrollJump(top: number): void {
    const jump = this.jumpViewport;
    const end = top + this.scroller.height;

    if (jump === undefined || jump.selected < 0 || (jump.selected >= top && jump.selected < end))
      return;

    const visible = jump.keys.slice(top, end).filter((key) => key !== null);
    const key = jump.selected < top ? visible[0] : visible.at(-1);

    if (key === undefined) return;

    jump.selected = jump.keys.indexOf(key, top);
    this.onIntent?.({ kind: "jump-scroll", key });
  }

  private text(id: string): TextRenderable {
    return new this.tui.TextRenderable(this.renderer, {
      id,
      width: "100%",
      height: 1,
      flexShrink: 0,
      wrapMode: "none",
      selectable: false,
    });
  }

  private updateRows(rows: OverlayPresentation["rows"], theme: Theme, width: number): void {
    const keys = new Set(rows.map(({ key }) => key));

    for (const [key, row] of this.rows) {
      if (!keys.has(key)) {
        row.box.destroyRecursively();
        this.rows.delete(key);
      }
    }

    for (const [index, entry] of rows.entries()) {
      const { key } = entry;
      let row = this.rows.get(key);

      if (row === undefined) {
        const id = `watch-overlay-row:${key}`;

        const box = new this.tui.BoxRenderable(this.renderer, {
          id,
          width: "100%",
          height: 1,
          flexShrink: 0,
          flexDirection: "row",
          columnGap: HELP_COLUMN_GAP,
        });

        const text = this.text(`${id}-text`);

        if (this.renderer.useMouse && this.onIntent !== undefined) {
          box.onMouseDown = (event) => this.clickRow(event, key);
        }

        box.add(text);
        row = { box, text };
        this.rows.set(key, row);
      }

      const current = this.scroller.getChildren()[index];

      if (current !== row.box) this.scroller.insertBefore(row.box, current);

      this.paintRow(row, entry, theme, width);
    }
  }

  private clickRow(event: MouseEvent, key: string): void {
    if (!this.isClick(event)) return;

    const kind = this.jumpKeys.has(key) ? "jump-open" : "overlay-item";

    if (
      kind === "overlay-item" &&
      !key.startsWith("action:") &&
      !key.startsWith("agent:") &&
      key !== "anyone"
    )
      return;

    event.stopPropagation();
    event.preventDefault();
    this.onIntent?.({ kind, key });
  }

  private paintRow(
    row: Row,
    { line: entry, right }: OverlayRow,
    theme: Theme,
    width: number,
  ): void {
    const { tui } = this;
    const background = entry.selected ? "cursor" : "surface";
    const marker = entry.bar === undefined ? [] : [span("▌", entry.bar)];

    row.box.backgroundColor = themeColor(tui, theme.styles[background].bg, true);
    row.text.width = right?.leftWidth ?? "100%";
    const first = fit({ ...entry, spans: [...marker, ...entry.spans] }, right?.leftWidth ?? width);

    row.text.content = styled(tui, first.spans, theme, false, background);

    if (right !== undefined) {
      if (row.right === undefined) {
        const column = this.text(`${row.box.id}-right`);
        column.width = "auto";
        column.minWidth = 0;
        column.flexGrow = 1;
        row.box.add(column);
        row.right = column;
      }

      row.right.visible = true;
      const second = fit(right.line, width - right.leftWidth - HELP_COLUMN_GAP);

      row.right.content = styled(tui, second.spans, theme, false, background);
    } else if (row.right !== undefined) {
      row.right.visible = false;
    }
  }

  private releaseEditor(): void {
    this.editor?.destroy();
    this.editor = undefined;
    this.editorKey = undefined;
    this.editorTheme = undefined;
  }

  private updateEditor(input: Editor, theme: Theme, width: number): void {
    const { tui } = this;
    const jump = input.kind === "jump";
    const field = theme.styles[jump ? "chip" : "text"];
    const foreground = themeColor(tui, field.fg);
    const background = themeColor(tui, field.bg, true);
    const muted = themeColor(tui, theme.styles.muted.fg);

    if (this.editorKey !== input.key || this.editorTheme !== theme) this.releaseEditor();

    // A real inverse span preserves default terminal colors for the field, whereas assigning
    // default foreground to the editor's background would select the terminal background.
    const placeholder = safeText(input.placeholder);
    const shown = jump && input.value === "" ? clip(placeholder, width) : "";
    const fill = jump ? "chip" : "text";

    this.underlay.content = styled(
      tui,
      [span(shown + " ".repeat(Math.max(0, width - cells(shown))), fill)],
      theme,
    );

    if (this.editor === undefined) {
      const editor = new tui.InputRenderable(this.renderer, {
        id: jump ? "watch-jump" : "watch-channel-name",
        width: "100%",
        value: input.value,
        placeholder: jump ? "" : placeholder,
        textColor: foreground,
        focusedTextColor: foreground,
        backgroundColor: jump ? "transparent" : background,
        focusedBackgroundColor: jump ? "transparent" : background,
        attributes: jump && field.reverse ? tui.TextAttributes.INVERSE : tui.TextAttributes.NONE,
        placeholderColor: muted,
        selectable: false,
        showCursor: true,
        cursorColor: field.reverse ? background : themeColor(tui, theme.styles.ping.fg),
        cursorStyle: { style: "line", blinking: false },
        zIndex: 1,
      });

      editor.onContentChange = () => {
        if (!this.syncingInput) this.onInput(editor.value);
      };

      this.field.add(editor);
      editor.gotoBufferEnd();
      this.editor = editor;
      this.editorKey = input.key;
      this.editorTheme = theme;
    } else if (this.editor.value !== input.value) {
      this.syncingInput = true;

      try {
        this.editor.value = input.value;
      } finally {
        this.syncingInput = false;
      }
    }
  }
}
