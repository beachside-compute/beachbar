import { channelLabel } from "@beachside-internal/beachbar-protocol";

import { cells, clip } from "../cells";
import { span, type Span } from "../frame";
import { pingLabel, pings, type WatchState } from "../model";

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
  const channel = channelLabel(state.thread?.root.channel ?? state.channel?.name ?? "general");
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

  const tail = badge === "" ? [dot] : [span(badge, "badge"), span(" "), dot];
  const available = width - cells(badge) - (badge === "" ? 1 : 2);

  if (available < 2) return tail;

  if (screen === "sidebar") {
    return [span(` ← ${clip(board, Math.max(0, available - 4))} `, "heading"), ...tail];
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
    span(clip(path, placeWidth), "heading"),
    span(" "),
    ...tail,
  ];
}
