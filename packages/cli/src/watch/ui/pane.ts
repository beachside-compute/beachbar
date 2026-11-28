import type {
  BoxRenderable,
  CliRenderer,
  MouseEvent,
  RGBA,
  RenderContext,
  Renderable,
  ScrollBoxRenderable,
  TextRenderable,
} from "@opentui/core";

import type { PaneContent } from "../content";
import { cells, safeText } from "../cells";
import { fit, span, type Line, type Span } from "../frame";
import type { StyleRole, Theme } from "../theme";
import { bindClick, constrainPaneSelections, type SelectionScope } from "./pointer";
import { mutedForeground, styled, themeColor, type OpenTui } from "./styled";

export interface WatchPanePointer {
  onFocus?: () => void;
  onItem?: (key: string, replyLink: boolean) => void;
  onScroll?: (visibleKeys: readonly string[], scrollTop: number) => void;
  onShortcut?: (shortcut: NonNullable<Span["shortcut"]>, item?: string) => void;
}

type Hit = { kind: "reply" } | { kind: "shortcut"; shortcut: NonNullable<Span["shortcut"]> };

export interface WatchPaneOptions {
  content: PaneContent;
  width: number;
  theme: Theme;
  dimmed?: boolean;
  header?: readonly Line[];
  background?: StyleRole;
  selectedKey?: string | null;
  scrollTop?: number;
  stickyBottom?: boolean;
  cursorFill?: boolean;
  revealSelection?: boolean;
}

interface Paint {
  theme: Theme;
  dimmed: boolean;
  background: StyleRole;
  cursorFill: boolean;
}

interface Group {
  key: string;
  start: number;
  lines: Line[];
}

interface RowNode {
  node: BoxRenderable | TextRenderable;
  kind: "rule" | "labeled-rule" | "actions" | "text";
  signature: string;
  theme: Theme;
  hits: Map<Renderable, Hit>;
}

function isStroke(part: Span): boolean {
  return (part.role === "rule" || part.role === "ping") && /^─+$/u.test(part.text);
}

function rowKind(line: Line): RowNode["kind"] {
  if (line.spans.some(isStroke)) return line.spans.length === 1 ? "rule" : "labeled-rule";

  return line.spans.some(hitFor) ? "actions" : "text";
}

function hitFor(part: Span): Hit | undefined {
  if (part.shortcut !== undefined) return { kind: "shortcut", shortcut: part.shortcut };

  if (part.underline && /^\d+ repl(?:y|ies)$/u.test(part.text.trim())) return { kind: "reply" };

  return undefined;
}

function startsSection(line: Line): boolean {
  const first = line.spans[0];

  return (
    line.spans.some(isStroke) ||
    (!line.selected &&
      line.bar === undefined &&
      line.spans.length === 1 &&
      (first?.text === "" || first?.role === "heading"))
  );
}

function groups(content: PaneContent): Group[] {
  const starts = new Map([...content.anchors].map(([key, at]) => [at, key]));
  const result: Group[] = [];
  let current: Group | undefined;

  for (const [index, line] of content.lines.entries()) {
    const anchor = starts.get(index);

    if (anchor === undefined && (current === undefined || startsSection(line))) {
      result.push({ key: `layout:${index}`, start: index, lines: [line] });
      current = undefined;
    } else if (anchor !== undefined) {
      current = { key: anchor, start: index, lines: [line] };
      result.push(current);
    } else {
      current?.lines.push(line);
    }
  }

  return result;
}

function fill(tui: OpenTui, box: BoxRenderable, paint: Paint): void {
  const bg = themeColor(tui, paint.theme.styles[paint.background].bg, true);

  if (!bg.equals(box.backgroundColor)) box.backgroundColor = bg;
}

/** A retained column of native text rows and horizontal rules. */
class Rows {
  private readonly views: RowNode[] = [];

  constructor(
    private readonly tui: OpenTui,
    private readonly renderer: RenderContext,
    private readonly box: BoxRenderable,
    private readonly id: string,
  ) {}

  update(lines: readonly Line[], paint: Paint, selectable: boolean, width: number): void {
    for (const [index, source] of lines.entries()) {
      const kind = rowKind(source);
      const line = kind === "text" || kind === "actions" ? fit(source, width) : source;
      const signature = JSON.stringify([line.spans, paint.dimmed, paint.background]);
      const current = this.views[index];

      if (current?.kind === kind) {
        if (current.signature === signature && current.theme === paint.theme) continue;

        if (kind === "rule" && current.node instanceof this.tui.BoxRenderable) {
          current.node.borderColor = this.ruleColor(paint);
        } else if (current.node instanceof this.tui.TextRenderable) {
          current.node.content = styled(
            this.tui,
            line.spans,
            paint.theme,
            paint.dimmed,
            paint.background,
          );
          current.node.selectionBg = this.selectionBackground(paint);
        }

        if (kind === "text" || kind === "rule") {
          current.signature = signature;
          current.theme = paint.theme;
          continue;
        }
      }

      current?.node.destroyRecursively();
      const id = `${this.id}:${index}`;
      const hits = new Map<Renderable, Hit>();

      const node =
        kind === "rule"
          ? new this.tui.BoxRenderable(this.renderer, {
              id: `${id}:rule`,
              width: "100%",
              height: 1,
              flexShrink: 0,
              border: ["bottom"],
              borderColor: this.ruleColor(paint),
            })
          : kind === "labeled-rule"
            ? this.labeledRule(id, line, paint)
            : kind === "actions"
              ? this.actionRow(id, line, paint, hits, selectable)
              : new this.tui.TextRenderable(this.renderer, {
                  id: `${id}:text`,
                  width: "100%",
                  height: 1,
                  flexShrink: 0,
                  selectable,
                  selectionBg: this.selectionBackground(paint),
                  wrapMode: "none",
                  content: styled(
                    this.tui,
                    line.spans,
                    paint.theme,
                    paint.dimmed,
                    paint.background,
                  ),
                });

      this.views[index] = { node, kind, signature, theme: paint.theme, hits };
      this.box.add(node, index);
    }

    for (const old of this.views.splice(lines.length)) old.node.destroyRecursively();
  }

  hitAt(event: MouseEvent): Hit | undefined {
    if (event.target === null) return undefined;

    for (const row of this.views) {
      const hit = row.hits.get(event.target);

      if (hit !== undefined) return hit;
    }

    return undefined;
  }

  private actionRow(
    id: string,
    line: Line,
    paint: Paint,
    hits: Map<Renderable, Hit>,
    selectable: boolean,
  ): BoxRenderable {
    const row = new this.tui.BoxRenderable(this.renderer, {
      id: `${id}:actions`,
      width: "100%",
      height: 1,
      flexShrink: 0,
      flexDirection: "row",
      overflow: "hidden",
    });

    for (const [index, part] of line.spans.entries()) {
      const hit = hitFor(part);

      const width = this.tui.measureEditText(safeText(part.text), {
        widthMethod: this.renderer.widthMethod,
      });

      if (width === 0) continue;

      const node = new this.tui.TextRenderable(this.renderer, {
        id: `${id}:part:${index}`,
        width,
        minWidth: 0,
        height: 1,
        flexShrink: part.text.trim() === "" && width > 1 ? 1 : 0,
        selectable: selectable && hit === undefined,
        selectionBg: this.selectionBackground(paint),
        wrapMode: "none",
        content: styled(this.tui, [part], paint.theme, paint.dimmed, paint.background),
      });

      row.add(node);

      if (hit !== undefined) hits.set(node, hit);
    }

    return row;
  }

  private selectionBackground(paint: Paint): RGBA {
    const style = paint.theme.styles.selected;

    return themeColor(this.tui, style.reverse ? style.fg : style.bg, !style.reverse);
  }

  private labeledRule(id: string, line: Line, paint: Paint): BoxRenderable {
    const box = new this.tui.BoxRenderable(this.renderer, {
      id: `${id}:rule`,
      width: "100%",
      height: 1,
      flexShrink: 0,
      flexDirection: "row",
      overflow: "hidden",
    });

    for (const [index, part] of line.spans.entries()) {
      if (part.text === "") continue;

      const piece = `${id}:${index}`;

      if (isStroke(part)) {
        box.add(
          new this.tui.BoxRenderable(this.renderer, {
            id: piece,
            height: 1,
            minWidth: 0,
            flexBasis: 0,
            flexGrow: 1,
            border: ["bottom"],
            borderColor: this.ruleColor(paint, part.role),
          }),
        );
      } else {
        box.add(
          new this.tui.TextRenderable(this.renderer, {
            id: piece,
            width: cells(part.text),
            height: 1,
            flexShrink: 0,
            selectable: false,
            wrapMode: "none",
            content: styled(this.tui, [part], paint.theme, paint.dimmed, paint.background),
          }),
        );
      }
    }

    return box;
  }

  private ruleColor(paint: Paint, role: StyleRole = "rule"): RGBA {
    const ink = paint.dimmed ? mutedForeground(paint.theme) : paint.theme.styles[role].fg;

    return themeColor(this.tui, ink);
  }
}

function withoutInset(line: Line): Span[] {
  const [first, ...rest] = line.spans;

  if (line.bar !== undefined || first?.text.startsWith(" ") !== true) return line.spans;

  return first.text === " " ? rest : [{ ...first, text: first.text.slice(1) }, ...rest];
}

class Item {
  readonly box: BoxRenderable;
  private readonly bar: TextRenderable;
  private readonly rows: Rows;
  private theme: Theme | undefined;
  private barSignature = "";

  constructor(
    tui: OpenTui,
    renderer: RenderContext,
    id: string,
    onClick?: (hit: Hit | undefined) => void,
    selectionScope?: SelectionScope,
  ) {
    this.box = new tui.BoxRenderable(renderer, {
      id,
      width: "100%",
      flexDirection: "row",
      flexShrink: 0,
      paddingRight: 1,
      overflow: "hidden",
    });

    this.bar = new tui.TextRenderable(renderer, {
      id: `${id}:bar`,
      width: 1,
      flexShrink: 0,
      wrapMode: "none",
      selectable: false,
    });

    const body = new tui.BoxRenderable(renderer, {
      id: `${id}:content`,
      flexDirection: "column",
      flexGrow: 1,
      flexBasis: 0,
      minWidth: 0,
      overflow: "hidden",
    });

    this.rows = new Rows(tui, renderer, body, `${id}:line`);
    this.box.add(this.bar);
    this.box.add(body);

    if (onClick !== undefined) {
      bindClick(
        tui,
        renderer,
        this.box,
        (event) => onClick(this.rows.hitAt(event)),
        selectionScope,
      );
    }
  }

  update(
    tui: OpenTui,
    lines: readonly Line[],
    paint: Paint,
    selectable: boolean,
    width: number,
  ): void {
    const selected = lines.some((entry) => entry.selected);
    const colored = paint.theme.styles.text.bg !== "default" && !paint.theme.styles.cursor.reverse;
    const cursor = selected && paint.cursorFill && colored && !paint.dimmed;
    const itemPaint = cursor ? { ...paint, background: "cursor" as const } : paint;
    const roles = lines.map(({ bar }) => bar);
    const signature = JSON.stringify([roles, itemPaint.background, paint.dimmed]);

    if (this.barSignature !== signature || this.theme !== paint.theme) {
      const parts = roles.flatMap((role, index) => [
        ...(index === 0 ? [] : [span("\n")]),
        role === undefined ? span(" ") : span("▌", role),
      ]);

      this.bar.content = styled(tui, parts, paint.theme, paint.dimmed, itemPaint.background);
      this.barSignature = signature;
      this.theme = paint.theme;
    }

    fill(tui, this.box, itemPaint);

    this.box.height = lines.length;
    this.bar.height = lines.length;

    this.rows.update(
      lines.map((entry, index) => {
        const parts = withoutInset(entry);
        const bold = selected && !colored && index === 0;

        return { ...entry, spans: bold ? parts.map((part) => ({ ...part, bold: true })) : parts };
      }),
      itemPaint,
      selectable,
      width,
    );
  }
}

/** Native pane chrome, one scrolled item box per anchor, and a footer above any composer. */
export class WatchPane {
  readonly box: BoxRenderable;
  readonly scroll: ScrollBoxRenderable;
  private readonly header: Rows;
  private readonly pinned: Rows;
  private readonly footer: Rows;
  private readonly items = new Map<string, Item>();
  private selectedKey: string | null | undefined;
  private scrollTop: number | undefined;
  private landingLine: number | undefined;
  private revealingSelection = false;
  private width = 0;
  private visibleGroups: Group[] = [];
  private readonly selectionScope: SelectionScope;
  private readonly footerBox: BoxRenderable;

  constructor(
    private readonly tui: OpenTui,
    private readonly renderer: CliRenderer,
    private readonly id: string,
    private readonly pointer?: WatchPanePointer,
  ) {
    this.box = new tui.BoxRenderable(renderer, {
      id,
      width: 0,
      height: "100%",
      flexShrink: 0,
      flexDirection: "column",
      focusable: true,
      overflow: "hidden",
    });

    this.scroll = new tui.ScrollBoxRenderable(renderer, {
      id: `${id}:scroll`,
      width: "100%",
      minHeight: 0,
      flexBasis: 0,
      flexGrow: 1,
      scrollX: false,
      scrollY: true,
      stickyStart: "bottom",
      viewportCulling: true,
      focusable: false,
      verticalScrollbarOptions: { visible: false },
      horizontalScrollbarOptions: { visible: false },
      contentOptions: { flexDirection: "column", layoutMode: "list" },
    });

    this.selectionScope = {
      container: this.scroll,
      bounds: () => ({
        x: this.scroll.viewport.screenX,
        y: this.scroll.viewport.screenY,
        width: this.scroll.viewport.width,
        height: this.scroll.viewport.height,
      }),
    };

    if (pointer !== undefined) constrainPaneSelections(tui, renderer);

    const top = new tui.BoxRenderable(renderer, {
      id: `${id}:header`,
      width: "100%",
      flexShrink: 0,
      flexDirection: "column",
    });

    this.footerBox = new tui.BoxRenderable(renderer, {
      id: `${id}:footer`,
      width: "100%",
      flexShrink: 0,
      flexDirection: "column",
      paddingRight: 1,
    });

    const pinned = new tui.BoxRenderable(renderer, {
      id: `${id}:pinned`,
      width: "100%",
      flexShrink: 0,
      flexDirection: "column",
      paddingRight: 1,
    });

    this.header = new Rows(tui, renderer, top, `${id}:header`);
    this.pinned = new Rows(tui, renderer, pinned, `${id}:pinned`);
    this.footer = new Rows(tui, renderer, this.footerBox, `${id}:footer`);
    this.box.add(top);
    this.box.add(pinned);
    this.box.add(this.scroll);
    this.box.add(this.footerBox);

    if (pointer?.onFocus !== undefined || pointer?.onShortcut !== undefined) {
      bindClick(tui, renderer, this.box, (event) => {
        const hit =
          this.header.hitAt(event) ?? this.pinned.hitAt(event) ?? this.footer.hitAt(event);

        if (hit?.kind === "shortcut" && pointer.onShortcut !== undefined) {
          pointer.onShortcut(hit.shortcut);
        } else {
          pointer.onFocus?.();
        }
      });
    }

    if (pointer?.onScroll !== undefined) {
      this.scroll.onMouseScroll = () => {
        const before = this.scroll.scrollTop;

        this.scroll.afterLayout(() => {
          const offset = this.scroll.scrollTop;

          if (offset !== before) pointer.onScroll?.(this.visibleKeys(), offset);
        });
      };

      this.box.onMouseScroll = (event) => {
        if (this.overScroll(event.target)) return;

        event.stopPropagation();
        this.scroll.processMouseEvent(event);
      };
    }
  }

  update(options: WatchPaneOptions): void {
    const { content, theme } = options;

    const paint = {
      theme,
      dimmed: options.dimmed ?? false,
      background: options.background ?? "text",
      cursorFill: options.cursorFill ?? true,
    };

    this.box.width = options.width;
    this.width = options.width;
    fill(this.tui, this.box, paint);
    this.header.update(options.header ?? content.header, paint, false, options.width);
    this.footerBox.marginTop = content.footer?.length ? 1 : 0;
    this.footer.update(content.footer ?? [], paint, false, options.width - 1);

    const next = groups(content);
    const keys = new Set(next.map(({ key }) => key));
    this.visibleGroups = next.filter(({ key }) => content.anchors.has(key));

    for (const [key, item] of this.items) {
      if (keys.has(key)) continue;

      item.box.destroyRecursively();
      this.items.delete(key);
    }

    const ordered = this.scroll.getChildren();
    const previous = new Set(ordered);

    for (const [index, group] of next.entries()) {
      let item = this.items.get(group.key);

      if (item === undefined) {
        const { key } = group;
        const pointer = content.anchors.has(key) ? this.pointer : undefined;

        const onClick =
          pointer === undefined
            ? undefined
            : (hit: Hit | undefined) => {
                if (hit?.kind === "shortcut" && pointer.onShortcut !== undefined) {
                  pointer.onShortcut(hit.shortcut, key);
                } else {
                  pointer.onItem?.(key, hit?.kind === "reply");
                }
              };

        item = new Item(
          this.tui,
          this.renderer,
          `${this.id}:item:${key}`,
          onClick,
          this.selectionScope,
        );
        this.items.set(group.key, item);
      }

      // Existing children are moved only when an update changes their order.
      if (ordered[index] !== item.box) {
        this.scroll.add(item.box, index);

        if (previous.has(item.box)) ordered.splice(ordered.indexOf(item.box, index), 1);

        ordered.splice(index, 0, item.box);
      }

      item.update(
        this.tui,
        group.lines,
        paint,
        content.anchors.has(group.key),
        Math.max(0, options.width - 2),
      );
    }

    this.position(options, next);
  }

  setPinned(row: Line | undefined, theme: Theme, dimmed: boolean): void {
    this.pinned.update(
      row === undefined ? [] : [row],
      {
        theme,
        dimmed,
        background: "text",
        cursorFill: false,
      },
      false,
      this.width - 1,
    );
  }

  visibleKeys(): string[] {
    const top = this.scroll.scrollTop;
    const bottom = top + this.scroll.viewport.height;

    return this.visibleGroups.flatMap(({ key, start, lines }) =>
      start < bottom && start + lines.length > top ? [key] : [],
    );
  }

  private overScroll(target: Renderable | null): boolean {
    for (let node = target; node !== null; node = node.parent) {
      if (node === this.scroll) return true;

      if (node === this.box) break;
    }

    return false;
  }

  private position(options: WatchPaneOptions, groups: readonly Group[]): void {
    const landing = options.content.landingLine;
    const follow = options.stickyBottom === true && landing === undefined;
    const followChanged = this.scroll.stickyScroll !== follow;
    const selected = options.selectedKey;
    const offset = options.scrollTop;

    if (followChanged) this.scroll.stickyScroll = follow;

    if (landing !== undefined && landing !== this.landingLine) {
      this.scroll.afterLayout(() => {
        const height = this.scroll.viewport.height;
        const wanted = Math.max(0, landing - Math.floor(height / 3));
        const limit = Math.min(landing, Math.max(0, this.scroll.scrollHeight - height));
        const starts = options.content.starts ?? groups.map(({ start }) => start);
        const visible = starts.filter((at) => at <= limit);

        this.scroll.scrollTo(visible.find((at) => at >= wanted) ?? visible.at(-1) ?? 0);
      });
    } else if (followChanged && follow) {
      this.scroll.scrollTo(Infinity);
    } else if (
      offset !== undefined &&
      offset !== this.scrollTop &&
      offset !== this.scroll.scrollTop
    ) {
      this.scroll.scrollTo(offset);
    }

    if (!follow && landing === undefined && selected != null && selected !== this.selectedKey) {
      const item = this.items.get(selected);

      if (item !== undefined) this.scroll.scrollChildIntoView(item.box);
    }

    if (options.revealSelection && !this.revealingSelection && selected != null) {
      const item = groups.find(({ key }) => key === selected);

      if (item !== undefined) this.scroll.afterLayout(() => this.reveal(item));
    }

    this.revealingSelection = options.revealSelection === true;
    this.landingLine = landing;
    this.scrollTop = offset;
    this.selectedKey = selected;
  }

  private reveal({ start, lines }: Group): void {
    const top = this.scroll.scrollTop;
    const height = this.scroll.viewport.height;

    if (start < top || lines.length > height) this.scroll.scrollTo(start);
    else if (start + lines.length > top + height) {
      this.scroll.scrollTo(start + lines.length - height);
    }
  }
}
