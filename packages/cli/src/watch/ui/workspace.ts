import type { BoxRenderable, CliRenderer, Renderable, TextareaRenderable } from "@opentui/core";
import { channelLabel, isDirectChannel } from "@beachside-internal/beachbar-protocol";

import type { OpenTui } from "../app";
import { feedContent, pingContent, taskContent, threadContent, type PaneContent } from "../content";
import type { WatchController, WatchIntent } from "../controller";
import { layoutFor, SIDEBAR_WIDTH, THREAD_WIDTH } from "../layout";
import { draftKey, writable, type Form } from "../management";
import { agentRecipient, directRecipient, type Focus, type Screen } from "../model";
import type { Theme } from "../theme";
import { narrowTopBar, WatchChrome } from "./chrome";
import { WatchComposer } from "./composer";
import { offscreenPings } from "./feed-nav";
import { WatchOverlay } from "./overlay";
import { WatchPane } from "./pane";
import { agentContent, sidebarContent, statusBar, type ThemePicker } from "./presentation";
import { themeColor } from "./styled";

type Editor = { widget: TextareaRenderable; kind: "composer" | "jump" };

export class WatchWorkspace {
  readonly root: BoxRenderable;
  private readonly top: BoxRenderable;
  private readonly topText: WatchChrome;
  private readonly bottom: BoxRenderable;
  private readonly bottomText: WatchChrome;
  private readonly sidebarRule: BoxRenderable;
  private readonly threadRule: BoxRenderable;
  private readonly sidebar: WatchPane;
  private readonly main: WatchPane;
  private readonly thread: WatchPane;
  private readonly mainComposer: WatchComposer;
  private readonly threadComposer: WatchComposer;
  private readonly overlay: WatchOverlay;
  private refreshPinned: (() => void) | undefined;
  editor: Editor | undefined;

  constructor(
    private readonly tui: OpenTui,
    private readonly renderer: CliRenderer,
    private readonly controller: WatchController,
    onInput: (value: string) => void,
    private readonly onIntent: (intent: WatchIntent) => void,
  ) {
    const box = (options: ConstructorParameters<OpenTui["BoxRenderable"]>[1]) =>
      new tui.BoxRenderable(renderer, options);

    const chrome = (id: string) =>
      new WatchChrome(tui, renderer, id, (shortcut) => onIntent({ kind: "shortcut", ...shortcut }));

    const pointer = (pane: () => Focus) =>
      renderer.useMouse
        ? {
            onFocus: () => onIntent({ kind: "pane-focus", pane: pane() }),
            onItem: (key: string, open: boolean) =>
              onIntent({ kind: "item-click", pane: pane(), key, open }),
            onScroll: (visible: readonly string[], scroll: number) => {
              const focus = pane();

              if (focus === "feed") this.refreshPinned?.();

              onIntent({ kind: "pane-scroll", pane: focus, visible, scroll });
            },
            onShortcut: (
              shortcut: { key: string; ctrl?: boolean; shift?: boolean },
              item?: string,
            ) => onIntent({ kind: "shortcut", pane: pane(), item, ...shortcut }),
          }
        : undefined;

    this.root = box({
      id: "beachbar-watch",
      width: "100%",
      height: "100%",
      flexDirection: "column",
      overflow: "hidden",
    });
    this.top = box({
      id: "watch-top",
      height: 2,
      flexShrink: 0,
      border: ["bottom"],
      width: "100%",
    });
    this.topText = chrome("watch-top-text");
    this.top.add(this.topText.box);

    const body = box({
      id: "watch-body",
      minHeight: 0,
      flexGrow: 1,
      width: "100%",
      flexDirection: "row",
      overflow: "hidden",
    });

    this.sidebar = new WatchPane(
      tui,
      renderer,
      "watch-sidebar",
      pointer(() => "sidebar"),
    );
    this.main = new WatchPane(
      tui,
      renderer,
      "watch-main",
      pointer(() => (controller.state.screen === "sidebar" ? "sidebar" : "feed")),
    );
    this.thread = new WatchPane(
      tui,
      renderer,
      "watch-thread",
      pointer(() => "thread"),
    );
    this.sidebarRule = box({
      id: "watch-sidebar-rule",
      width: 1,
      height: "100%",
      flexShrink: 0,
      border: ["left"],
    });
    this.threadRule = box({
      id: "watch-thread-rule",
      width: 1,
      height: "100%",
      flexShrink: 0,
      border: ["left"],
    });
    this.mainComposer = new WatchComposer(tui, renderer, "watch-main-composer", onInput);
    this.threadComposer = new WatchComposer(tui, renderer, "watch-thread-composer", onInput);
    this.main.box.add(this.mainComposer.box);
    this.thread.box.add(this.threadComposer.box);

    body.add(this.sidebar.box);
    body.add(this.sidebarRule);
    body.add(this.main.box);
    body.add(this.threadRule);
    body.add(this.thread.box);

    this.bottom = box({ id: "watch-status", width: "100%", height: 1, flexShrink: 0 });
    this.bottomText = chrome("watch-status-text");
    this.bottom.add(this.bottomText.box);

    this.overlay = new WatchOverlay(tui, renderer, onInput, onIntent);

    this.root.add(this.top);
    this.root.add(body);
    this.root.add(this.bottom);
    this.root.add(this.overlay.root);
    renderer.root.add(this.root);
  }

  update(theme: Theme, picker?: ThemePicker): void {
    const { controller, renderer, tui } = this;
    const width = Math.max(1, renderer.terminalWidth);
    const height = Math.max(1, renderer.terminalHeight);

    controller.resize(width);

    const { state } = controller;
    const now = controller.now();
    const layout = layoutFor(width);
    const wide = layout !== "narrow";
    const hasThread = state.threadId !== null || state.opening !== null || state.thread !== null;
    const split = layout === "split" && hasThread;
    const soloThread = state.screen === "thread" && !split;

    const mainWidth = Math.max(
      1,
      width - (wide ? SIDEBAR_WIDTH + 1 : 0) - (split ? THREAD_WIDTH + 1 : 0),
    );

    const color = themeColor(tui, theme.styles.rule.fg);
    const surface = themeColor(tui, theme.styles.surface.bg, true);
    const display = state.screen === "thread" ? (state.threadFrom ?? "channel") : state.screen;

    this.overlay.update(state, theme, picker, now, width, height);
    controller.syncViewport({ helpScroll: this.overlay.helpScroll });

    const dimmed = this.overlay.active;
    const focus = controller.activeFocus();

    this.root.backgroundColor = themeColor(tui, theme.styles.text.bg, true);
    this.top.visible = !wide && height > 2;
    this.top.backgroundColor = surface;
    this.top.borderColor = color;
    this.topText.update(narrowTopBar(state, now, width), theme, dimmed);
    this.bottom.backgroundColor = surface;
    this.bottomText.update(statusBar(state, now, width, height, wide, picker).spans, theme);

    this.sidebar.box.visible = wide;
    this.sidebarRule.visible = wide;
    this.sidebarRule.borderColor = color;
    this.threadRule.visible = split;
    this.threadRule.borderColor = color;

    if (wide) {
      const content = sidebarContent(state, now, SIDEBAR_WIDTH - 1);
      this.sidebar.update({
        content,
        width: SIDEBAR_WIDTH,
        theme,
        dimmed,
        background: "surface",
        selectedKey: [...content.anchors.keys()][state.sidebarIndex] ?? null,
      });
    }

    this.main.box.visible = !soloThread;

    if (!soloThread) {
      this.updateMain(display, mainWidth, height, theme, now, !wide, split, dimmed);
    } else {
      this.refreshPinned = undefined;
      this.mainComposer.update(undefined, theme);
    }

    this.thread.box.visible = hasThread && (soloThread || split);

    if (this.thread.box.visible) {
      this.updateThread(split ? THREAD_WIDTH : mainWidth, height, theme, now, !wide, split, dimmed);
    } else {
      this.threadComposer.update(undefined, theme);
    }

    const overlayEditor = this.overlay.editor;
    const editor = overlayEditor ?? this.mainComposer.editor ?? this.threadComposer.editor;

    this.editor =
      editor === undefined
        ? undefined
        : {
            widget: editor,
            kind: (overlayEditor === undefined ? "composer" : this.overlay.kind) ?? "composer",
          };

    const pane =
      soloThread || focus === "thread"
        ? this.thread
        : focus === "sidebar" && wide
          ? this.sidebar
          : this.main;

    const target: Renderable = editor ?? (dimmed ? this.overlay.root : pane.box);

    if (renderer.currentFocusedRenderable !== target) target.focus();
  }

  private updateMain(
    display: Screen,
    width: number,
    height: number,
    theme: Theme,
    now: number,
    narrow: boolean,
    split: boolean,
    dimmed: boolean,
  ): void {
    const { controller } = this;
    const { state } = controller;
    const form = state.action?.kind === "input" ? state.action.form : undefined;
    const reply = form !== undefined && "id" in form && !split ? form : undefined;
    const viewer = state.snapshot?.status.me.name;
    const channel = state.channel?.name ?? "general";
    const recipient = viewer === undefined ? null : directRecipient(channel, viewer);
    const paneWidth = Math.max(1, width - 1);
    const input = form !== undefined && "channel" in form ? form : reply;
    let content: PaneContent;
    let selectedKey: string | undefined | null;
    let composer = input?.title ?? "";
    let hint = "";

    switch (display) {
      case "sidebar":
      case "channels":
      case "agents":
        content = sidebarContent(
          state,
          now,
          paneWidth,
          display === "sidebar" ? undefined : display,
          narrow,
        );
        selectedKey = [...content.anchors.keys()][
          display === "sidebar" ? state.sidebarIndex : state.selectedIndex
        ];
        break;
      case "agent": {
        content = agentContent(state, now, paneWidth, narrow);
        const agent = agentRecipient(state);

        if (agent !== null) composer ||= `Message ${agent}`;

        break;
      }

      case "pings":
        content = pingContent(state, now, paneWidth, narrow);
        break;
      case "tasks":
        content = taskContent(state, now, paneWidth, narrow);
        break;
      default:
        content = feedContent(state, now, paneWidth, narrow);
        selectedKey = state.channel?.selected == null ? null : `thread:${state.channel.selected}`;

        if (!isDirectChannel(channel) || recipient !== null) {
          composer ||= `Message ${recipient ?? channelLabel(channel)}`;

          if (!isDirectChannel(channel)) hint = "⇥ post as task";
        }
    }

    if (selectedKey === undefined)
      selectedKey = state.selected ?? [...content.anchors.keys()][state.selectedIndex];

    const compact = display === "sidebar" || display === "channels" || display === "agents";

    this.main.update({
      content,
      width,
      theme,
      dimmed,
      header: narrow ? (display === "tasks" ? content.header.slice(3) : []) : undefined,
      background: compact ? "surface" : undefined,
      selectedKey:
        selectedKey ?? (input === undefined ? null : [...content.anchors.keys()].at(-1)) ?? null,
      scrollTop:
        display === "channel"
          ? state.channel?.scroll
          : state.focus === "feed"
            ? state.scroll
            : undefined,
      stickyBottom: display === "channel" && content.end === true,
      cursorFill: input === undefined,
      revealSelection: input !== undefined && !dimmed,
    });

    this.showComposer(
      this.mainComposer,
      "feed",
      compact ? "" : composer,
      hint,
      input,
      width,
      height,
      theme,
      dimmed,
      split && state.focus !== "feed",
      !content.footer?.length,
    );

    if (display === "channel") {
      const ordered = [...content.anchors.keys()];

      const refresh = () =>
        this.main.setPinned(
          offscreenPings(state, now, ordered, this.main.visibleKeys()),
          theme,
          dimmed,
        );

      this.refreshPinned = refresh;
      this.main.scroll.afterLayout(() => {
        if (this.refreshPinned !== refresh) return;

        refresh();

        if (!dimmed) controller.syncViewport({ channelScroll: this.main.scroll.scrollTop });
      });

      return;
    }

    this.refreshPinned = undefined;
    this.main.setPinned(undefined, theme, dimmed);

    if (!dimmed && !compact && controller.activeFocus() === "feed") {
      this.main.scroll.afterLayout(() =>
        controller.syncViewport({ scroll: this.main.scroll.scrollTop }),
      );
    }
  }

  private updateThread(
    width: number,
    height: number,
    theme: Theme,
    now: number,
    narrow: boolean,
    split: boolean,
    dimmed: boolean,
  ): void {
    const { controller } = this;
    const { state } = controller;
    const content = threadContent(state, now, Math.max(1, width - 1), narrow, split);

    const selected =
      state.threadIndex === 0 ? state.thread?.root : state.thread?.replies[state.threadIndex - 1];

    const active = state.action?.kind === "input" ? state.action.form : undefined;
    const form = active !== undefined && "id" in active ? active : undefined;
    const title = form?.title ?? `Reply as ${state.snapshot?.status.me.name ?? ""}`;

    this.thread.update({
      content,
      width,
      theme,
      dimmed,
      header: narrow
        ? []
        : content.header.map((row) => ({
            ...row,
            spans: row.spans.map((part) =>
              part.text === "×" || part.text === "esc"
                ? { ...part, shortcut: { key: "escape" } }
                : part,
            ),
          })),
      selectedKey: selected === undefined ? null : `message:${selected.id}`,
      scrollTop: controller.activeFocus() === "thread" ? state.scroll : undefined,
      cursorFill: form === undefined,
      revealSelection: form !== undefined && !dimmed,
    });
    this.showComposer(
      this.threadComposer,
      "thread",
      title,
      "",
      form,
      width,
      height,
      theme,
      dimmed,
      split && state.focus !== "thread",
      !content.footer?.length,
    );

    if (!dimmed && controller.activeFocus() === "thread") {
      this.thread.scroll.afterLayout(() =>
        controller.syncViewport({ scroll: this.thread.scroll.scrollTop }),
      );
    }
  }

  private showComposer(
    composer: WatchComposer,
    pane: "feed" | "thread",
    title: string,
    hint: string,
    form: Form | undefined,
    width: number,
    height: number,
    theme: Theme,
    dimmed: boolean,
    collapsed: boolean,
    gap: boolean,
  ): void {
    const { state } = this.controller;
    const visible = title !== "" && width >= 9 && height >= 8 && writable(state.snapshot?.status);
    const click = this.renderer.useMouse;

    composer.update(
      visible
        ? {
            title,
            hint,
            form,
            value: form === undefined ? "" : (state.drafts.get(draftKey(form)) ?? ""),
            width,
            height,
            dimmed,
            collapsed,
            gap,
            onFocus: click
              ? () => this.onIntent({ kind: "shortcut", pane, key: pane === "thread" ? "r" : "n" })
              : undefined,
            onTask:
              click && hint !== ""
                ? () => this.onIntent({ kind: "shortcut", pane, key: "N" })
                : undefined,
          }
        : undefined,
      theme,
    );
  }
}
