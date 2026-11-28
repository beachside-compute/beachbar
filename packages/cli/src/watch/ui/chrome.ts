import type { BoxRenderable, CliRenderer, TextRenderable } from "@opentui/core";

import type { OpenTui } from "../app";
import { cells, clip } from "../cells";
import { span, type Span } from "../frame";
import { pingLabel, pings, watchChannelLabel, type WatchState } from "../model";
import type { Theme } from "../theme";
import { styled } from "./styled";

const CONNECTION = {
  live: "positive",
  connecting: "muted",
  reconnecting: "warn",
  "signed-out": "error",
} as const;

const SCREEN_TITLE = {
  agent: "Agent",
  agents: "Agents",
  board: "Board",
  channels: "Channels",
  pings: "Pings",
  tasks: "Tasks",
} as const;

export function narrowTopBar(state: WatchState, now: number, width: number): Span[] {
  const { screen, snapshot } = state;
  const board = snapshot?.status.board.name ?? "beachbar";

  const channel = watchChannelLabel(
    state.thread?.root.channel ?? state.channel?.name ?? "general",
    snapshot?.status.me.name ?? "",
  );

  const id = state.threadId ?? state.opening;
  const count = snapshot === null ? 0 : pings(snapshot, state.cleared, now).length;

  const badge =
    snapshot !== null && (count > 0 || snapshot.more)
      ? ` ${pingLabel(snapshot, count)} ${count === 1 && !snapshot.more ? "ping" : "pings"} `
      : "";

  const dot = span(
    state.connection === "signed-out" ? "×" : state.connection === "live" ? "●" : "○",
    CONNECTION[state.connection],
  );

  const tail =
    badge === "" ? [dot] : [{ ...span(badge, "badge"), shortcut: { key: "p" } }, span(" "), dot];

  const available = width - cells(badge) - (badge === "" ? 1 : 2);

  if (available < 2) return tail;

  if (screen === "sidebar") {
    return [
      {
        ...span(` ← ${clip(board, Math.max(0, available - 4))} `, "heading"),
        shortcut: { key: "escape" },
      },
      ...tail,
    ];
  }

  const place =
    screen === "thread"
      ? id === null
        ? channel
        : `${channel} › #${id}`
      : screen === "channel"
        ? channel
        : screen === "agent" && state.agent !== null
          ? `@${state.agent.name}`
          : SCREEN_TITLE[screen];

  const room = Math.max(0, available - 4);
  const title = clip(board, Math.max(0, room - cells(place)));
  const placeWidth = room - cells(title);

  const path = screen === "thread" && id !== null && cells(place) > placeWidth ? `› #${id}` : place;

  return [
    span(" "),
    span(title, "muted"),
    span("  "),
    { ...span(clip(path, placeWidth), "heading"), shortcut: { key: "h" } },
    span(" "),
    ...tail,
  ];
}

type Shortcut = NonNullable<Span["shortcut"]>;

export class WatchChrome {
  readonly box: BoxRenderable;
  private readonly text: TextRenderable[] = [];

  constructor(
    private readonly tui: OpenTui,
    private readonly renderer: CliRenderer,
    id: string,
    private readonly onShortcut: (shortcut: Shortcut) => void,
  ) {
    this.box = new tui.BoxRenderable(renderer, {
      id,
      height: 1,
      width: "100%",
      flexDirection: "row",
      overflow: "hidden",
    });
  }

  update(spans: readonly Span[], theme: Theme, dimmed = false): void {
    const parts = spans.filter(({ text }) => text !== "");

    for (const [index, part] of parts.entries()) {
      let node = this.text[index];

      if (node === undefined) {
        node = new this.tui.TextRenderable(this.renderer, {
          id: `${this.box.id}-${index}`,
          height: 1,
          wrapMode: "none",
          flexShrink: 0,
          selectable: false,
        });

        this.text[index] = node;
        this.box.add(node);
      }

      node.width = cells(part.text);
      node.content = styled(this.tui, [part], theme, dimmed, "surface");
      const action = dimmed ? undefined : part.shortcut;

      node.onMouseDown =
        action === undefined || !this.renderer.useMouse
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
              this.onShortcut(action);
            };
    }

    for (const removed of this.text.splice(parts.length)) removed.destroy();
  }
}
