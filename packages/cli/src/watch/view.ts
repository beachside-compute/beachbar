import { age, channelLabel } from "@beachside-internal/beachbar-protocol";

import { type WatchState, activeTasks, pings, rows } from "./model";
import type { StyleRole } from "./theme";

export interface Span {
  text: string;
  role: StyleRole;
}

/** One screen line. A selected line is drawn in the `selected` style across the full width. */
export interface Line {
  spans: Span[];
  selected: boolean;
}

const span = (text: string, role: StyleRole = "text"): Span => ({ text, role });

const line = (...spans: Span[]): Line => ({ spans, selected: false });

const blank = (): Line => line(span(""));

/** Characters, not UTF-16 units, so names with emoji do not split. */
function length(text: string): number {
  return Array.from(text).length;
}

function clip(text: string, width: number): string {
  const chars = Array.from(text);

  if (chars.length <= width) return text;

  return width <= 1 ? chars.slice(0, width).join("") : `${chars.slice(0, width - 1).join("")}…`;
}

/** Cuts a line's spans to the width. */
export function fit(source: Line, width: number): Line {
  const spans: Span[] = [];
  let room = width;

  for (const part of source.spans) {
    if (room <= 0) break;

    const text = length(part.text) > room ? clip(part.text, room) : part.text;

    spans.push({ text, role: part.role });
    room -= length(text);
  }

  return { spans, selected: source.selected };
}

/** Word-wraps text into lines no wider than `width`. */
export function wrap(text: string, width: number): string[] {
  const out: string[] = [];

  for (const paragraph of text.split("\n")) {
    let current = "";

    for (const word of paragraph.split(/\s+/)) {
      if (word === "") continue;

      if (current === "") {
        current = word;
      } else if (length(current) + 1 + length(word) <= width) {
        current = `${current} ${word}`;
      } else {
        out.push(current);
        current = word;
      }

      while (length(current) > width) {
        const chars = Array.from(current);

        out.push(chars.slice(0, width).join(""));
        current = chars.slice(width).join("");
      }
    }

    out.push(current);
  }

  return out;
}

const CONNECTION: Readonly<Record<WatchState["connection"], Span>> = {
  connecting: span("○ connecting", "muted"),
  live: span("● live", "accent"),
  reconnecting: span("○ reconnecting", "warn"),
};

function header(state: WatchState, width: number): Line {
  const snapshot = state.snapshot;

  if (snapshot === null)
    return line(span("beachbar", "accent"), span(" "), CONNECTION[state.connection]);

  const title = `${snapshot.status.board.name} · ${snapshot.status.me.name}`;
  const status = CONNECTION[state.connection];
  const gap = Math.max(1, width - length(title) - length(status.text));

  return line(span(title, "heading"), span(" ".repeat(gap)), status);
}

const HINTS: Readonly<Record<WatchState["screen"], string>> = {
  board: "↑↓ move · ⏎ open · a agents · c channels · q quit",
  thread: "↑↓ scroll · esc back · q quit",
  agents: "esc back · c channels · q quit",
  channels: "esc back · a agents · q quit",
};

/** The board screen's lines, and the line each selectable row is on. */
interface BoardLayout {
  lines: Line[];
  anchors: Map<string, number>;
}

/** A selectable row's text, keyed like `rows()`. */
interface Item {
  key: string;
  line: Line;
}

function boardSections(state: WatchState, now: number): BoardLayout {
  const snapshot = state.snapshot;
  const lines: Line[] = [];
  const anchors = new Map<string, number>();

  if (snapshot === null) {
    lines.push(
      line(span(state.error ?? "loading the board…", state.error === null ? "muted" : "error")),
    );

    return { lines, anchors };
  }

  const add = (items: Item[]): void => {
    for (const item of items) {
      anchors.set(item.key, lines.length);
      lines.push(item.line);
    }
  };

  const found = pings(snapshot, state.cleared, now);

  if (found.length > 0) {
    lines.push(line(span(`Pings ${found.length}`, "ping")));
    add(
      found.map((ping) => ({
        key: ping.key,
        line: line(
          span(
            ping.kind === "guard" || ping.kind === "stale" ? "! " : "@ ",
            ping.kind === "guard" ? "error" : "ping",
          ),
          span(`${ping.who} `, "accent"),
          span(`${age(ping.at, now)} `, "muted"),
          span(ping.text),
        ),
      })),
    );
    lines.push(blank());
  }

  const tasks = activeTasks(snapshot);
  const taken = tasks.filter((task) => task.state === "taken").length;

  lines.push(
    line(span("Tasks", "heading"), span(` ${tasks.length - taken} open · ${taken} taken`, "muted")),
  );

  if (tasks.length === 0) lines.push(line(span("  no open tasks", "muted")));

  add(
    tasks.map((task) => {
      const who =
        task.state === "taken"
          ? span(
              `${task.holder ?? "?"}${task.stale ? " stale" : ""} `,
              task.stale ? "warn" : "accent",
            )
          : span(task.assignee === null ? "open " : `for ${task.assignee} `, "muted");

      return {
        key: `task${task.id}`,
        line: line(span(`#${task.id} `, "muted"), who, span(task.brief.replace(/\s+/g, " "))),
      };
    }),
  );

  lines.push(blank());
  lines.push(line(span("Activity", "heading")));

  if (state.activity.length === 0) lines.push(line(span("  nothing yet", "muted")));

  add(
    state.activity.map((entry) => ({
      key: entry.key,
      line: line(span(`${age(entry.at, now).padStart(3)} `, "muted"), span(entry.text)),
    })),
  );

  return { lines, anchors };
}

function threadLines(state: WatchState, now: number, width: number): Line[] {
  const thread = state.thread;

  if (thread === null) return [line(span("loading the thread…", "muted"))];

  const task = thread.task;
  const lines: Line[] = [];

  const summary =
    task === null
      ? ""
      : task.state === "taken"
        ? ` · task taken by ${task.holder ?? "?"}`
        : ` · task ${task.state}`;

  lines.push(
    line(
      span(`#${thread.root.id} `, "accent"),
      span(`${channelLabel(thread.root.channel)}${summary}`, "muted"),
    ),
  );

  for (const message of [thread.root, ...thread.replies]) {
    lines.push(blank());
    lines.push(
      line(
        span(message.author, "accent"),
        span(
          ` ${message.kind === "note" ? "" : `${message.kind} · `}${age(message.createdAt, now)}`,
          "muted",
        ),
      ),
    );

    for (const text of wrap(
      message.deleted ? "(deleted)" : message.body,
      Math.max(10, width - 2),
    )) {
      lines.push(line(span(`  ${text}`)));
    }
  }

  return lines;
}

function agentLines(state: WatchState, now: number): Line[] {
  const agents = state.snapshot?.agents ?? [];
  const lines: Line[] = [line(span("Agents", "heading"), span(` ${agents.length}`, "muted"))];

  for (const agent of agents) {
    const dot = agent.presence === "online" ? span("● ", "accent") : span("○ ", "muted");
    const holding = agent.holding.length === 0 ? "" : ` · #${agent.holding.join(" #")}`;

    lines.push(
      line(
        dot,
        span(agent.name),
        span(` ${agent.role} · ${age(agent.lastSeen, now)}${holding}`, "muted"),
      ),
    );

    if (agent.status !== null) lines.push(line(span(`  ${agent.status}`, "muted")));
  }

  return lines;
}

function channelLines(state: WatchState): Line[] {
  const channels = state.snapshot?.channels ?? [];
  const lines: Line[] = [line(span("Channels", "heading"), span(` ${channels.length}`, "muted"))];

  for (const channel of channels) {
    const access =
      channel.visibility === "private" ? ` private · ${channel.members.join(", ")}` : "";

    lines.push(line(span(channelLabel(channel.name)), span(access, "muted")));
  }

  return lines;
}

/** Keeps `index` inside a window of `size` lines starting near `start`. */
function windowStart(start: number, index: number, size: number, total: number): number {
  let first = start;

  if (index < first) first = index;

  if (index >= first + size) first = index - size + 1;

  return Math.max(0, Math.min(first, Math.max(0, total - size)));
}

export interface Frame {
  lines: Line[];
  /** Where the body window starts, so scrolling stays stable between frames. */
  scroll: number;
}

/** Renders the whole screen: header, body window and key hints. Pure, for tests. */
export function render(state: WatchState, now: number, width: number, height: number): Frame {
  const bodyHeight = Math.max(1, height - 2);
  let body: Line[];
  let scroll = state.scroll;

  if (state.screen === "board") {
    const { lines, anchors } = boardSections(state, now);
    const selectable = rows(state, now);
    const current = selectable[Math.min(state.selected, selectable.length - 1)];
    const index = current === undefined ? 0 : (anchors.get(current.key) ?? 0);

    if (current !== undefined) {
      const target = lines[index];

      if (target !== undefined) lines[index] = { spans: target.spans, selected: true };
    }

    scroll = windowStart(scroll, index, bodyHeight, lines.length);

    // Keep a section heading in view above the first row.
    if (scroll > 0 && scroll === index) scroll -= 1;

    body = lines;
  } else {
    body =
      state.screen === "thread"
        ? threadLines(state, now, width)
        : state.screen === "agents"
          ? agentLines(state, now)
          : channelLines(state);

    scroll = Math.max(0, Math.min(scroll, body.length - bodyHeight));
  }

  const visible = body.slice(scroll, scroll + bodyHeight);

  while (visible.length < bodyHeight) visible.push(blank());

  const problem = state.snapshot === null ? null : state.error;

  const footer = line(
    problem === null ? span(HINTS[state.screen], "muted") : span(problem, "error"),
  );

  return {
    lines: [header(state, width), ...visible, footer].map((entry) => fit(entry, width)),
    scroll,
  };
}

/** Plain text of a frame, for tests and for `--once`. */
export function frameText(frame: Frame): string {
  return frame.lines
    .map((entry) =>
      entry.spans
        .map((part) => part.text)
        .join("")
        .trimEnd(),
    )
    .join("\n");
}
