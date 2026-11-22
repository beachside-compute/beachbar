import { age, channelLabel } from "@beachside-internal/beachbar-protocol";

import { cells, clip, flat, safeText, take } from "./cells";
import {
  type PingKind,
  type WatchState,
  activeTasks,
  pingLabel,
  pings,
  rows,
  selectedIndex,
} from "./model";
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

/** Cuts a line's spans to `width` terminal cells, removing control characters on the way. */
function fit(source: Line, width: number): Line {
  const spans: Span[] = [];
  let room = width;

  for (const part of source.spans) {
    if (room <= 0) break;

    const safe = safeText(part.text).replace(/\n/g, " ");
    const text = cells(safe) > room ? clip(safe, room) : safe;

    spans.push({ text, role: part.role });
    room -= cells(text);
  }

  return { spans, selected: source.selected };
}

/**
 * Word-wraps text into lines no wider than `width` cells. A line's leading spaces carry over to
 * the lines it wraps onto, so indented code and lists keep their shape.
 */
export function wrap(text: string, width: number): string[] {
  const out: string[] = [];

  for (const paragraph of safeText(text).split("\n")) {
    const indent = (/^ */.exec(paragraph)?.[0] ?? "").slice(0, Math.max(0, Math.floor(width / 2)));
    const room = Math.max(1, width - cells(indent));
    const lines: string[] = [];
    let current = "";

    for (const word of paragraph.split(/\s+/)) {
      if (word === "") continue;

      if (current === "") {
        current = word;
      } else if (cells(current) + 1 + cells(word) <= room) {
        current = `${current} ${word}`;
      } else {
        lines.push(current);
        current = word;
      }

      while (cells(current) > room) {
        const [head, rest] = take(current, room);

        // A grapheme wider than the room still has to go somewhere.
        if (head === "") {
          const [one, after] = take(current, 2);

          lines.push(one);
          current = after;
        } else {
          lines.push(head);
          current = rest;
        }
      }
    }

    lines.push(current);
    out.push(...lines.map((entry) => (entry === "" ? "" : `${indent}${entry}`)));
  }

  return out;
}

const CONNECTION: Readonly<Record<WatchState["connection"], Span>> = {
  connecting: span("○ connecting", "muted"),
  live: span("● live", "accent"),
  reconnecting: span("○ reconnecting", "warn"),
  "signed-out": span("× signed out", "error"),
};

/** The board's state worth a glance: archived, or a token that expires within a day. */
function boardFlags(state: WatchState, now: number): string {
  const snapshot = state.snapshot;

  if (snapshot === null) return "";

  const flags: string[] = [];

  if (snapshot.status.board.archived) flags.push("archived");

  const expires = snapshot.status.me.tokenExpiresAt;

  if (expires !== null && expires - now < 24 * 3_600_000) {
    flags.push(expires <= now ? "token expired" : `token ends in ${age(now, expires)}`);
  }

  return flags.length === 0 ? "" : ` · ${flags.join(" · ")}`;
}

function header(state: WatchState, now: number, width: number): Line {
  const snapshot = state.snapshot;
  const status = CONNECTION[state.connection];

  const title =
    snapshot === null
      ? "beachbar"
      : `${snapshot.status.board.name} · ${snapshot.status.me.name}${boardFlags(state, now)}`;

  const room = width - cells(status.text) - 1;

  if (room < 4) return line(span(clip(title, width), "heading"));

  const shown = clip(title, room);

  return line(
    span(shown, snapshot === null ? "accent" : "heading"),
    span(" ".repeat(Math.max(1, width - cells(shown) - cells(status.text)))),
    status,
  );
}

/** Key hints: the full set when there is room, a short set at 40 columns. */
const HINTS: Readonly<Record<WatchState["screen"], readonly [string, string]>> = {
  board: [
    "↑↓ move · ⏎ open · x dismiss · r refresh · a agents · c channels · q quit",
    "↑↓ ⏎ open · x dismiss · r a c · q quit",
  ],
  thread: ["↑↓ scroll · esc back · r refresh · q quit", "↑↓ · esc back · r · q quit"],
  agents: ["↑↓ scroll · esc back · c channels · q quit", "esc back · c · q quit"],
  channels: ["↑↓ scroll · esc back · a agents · q quit", "esc back · a · q quit"],
};

function hints(state: WatchState, width: number): string {
  const [full, short] = HINTS[state.screen];

  return cells(full) <= width ? full : short;
}

const SIGNED_OUT: readonly [string, string] = [
  "token refused · renew it with beachbar token renew, then restart the watch",
  "token refused · renew it, then restart",
];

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

const GLYPH: Readonly<Record<PingKind, Span>> = {
  mention: span("@ ", "ping"),
  dm: span("» ", "ping"),
  thread: span("↩ ", "ping"),
  task: span("# ", "ping"),
  stale: span("~ ", "warn"),
  guard: span("! ", "error"),
};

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

  if (found.length > 0 || snapshot.more) {
    lines.push(line(span(`Pings ${pingLabel(snapshot, found.length)}`, "ping")));
    add(
      found.map((ping) => ({
        key: ping.key,
        line: line(
          GLYPH[ping.kind],
          span(`${ping.who} `, "accent"),
          span(`${age(ping.at, now)} `, "muted"),
          span(ping.where === "" ? "" : `${ping.where} `, "muted"),
          span(ping.text),
        ),
      })),
    );

    if (snapshot.more) {
      lines.push(line(span("  more waiting: read them with beachbar inbox", "muted")));
    }

    lines.push(blank());
  }

  const tasks = activeTasks(snapshot);
  const taken = tasks.filter((task) => task.state === "taken").length;
  const plus = snapshot.tasksCapped ? "+" : "";

  lines.push(
    line(
      span("Tasks", "heading"),
      span(` ${tasks.length - taken}${plus} open · ${taken}${plus} taken`, "muted"),
    ),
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
        key: `task:${task.id}`,
        line: line(span(`#${task.id} `, "muted"), who, span(flat(task.brief))),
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

  if (thread === null) {
    return [
      line(
        span(
          state.opening === null ? "loading the thread…" : `loading #${state.opening}…`,
          "muted",
        ),
      ),
    ];
  }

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

    for (const text of wrap(message.deleted ? "(deleted)" : message.body, Math.max(8, width - 2))) {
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

    if (agent.status !== null) lines.push(line(span(`  ${flat(agent.status)}`, "muted")));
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
  /** The selected board row as drawn: its key, its index in `rows()` and its line. */
  selection: { key: string; index: number; line: number } | null;
}

/** Renders the whole screen: header, body window and key hints. Pure, for tests. */
export function render(state: WatchState, now: number, wide: number, height: number): Frame {
  const width = Math.max(1, wide);
  const bodyHeight = Math.max(1, height - 2);
  let body: Line[];
  let scroll = state.scroll;
  let selection: Frame["selection"] = null;

  if (state.screen === "board") {
    const { lines, anchors } = boardSections(state, now);
    const selectable = rows(state, now);
    const index = selectedIndex(state, selectable);
    const current = selectable[index];
    const at = current === undefined ? 0 : (anchors.get(current.key) ?? 0);

    if (current !== undefined) {
      const target = lines[at];

      if (target !== undefined) lines[at] = { spans: target.spans, selected: true };

      // Rows added above the selected one push it down; move the window with it.
      if (state.anchor !== null && state.anchor.key === current.key) {
        scroll += at - state.anchor.line;
      }

      selection = { key: current.key, index, line: at };
    }

    scroll = windowStart(scroll, at, bodyHeight, lines.length);

    // Keep a section heading in view above the first row.
    if (scroll > 0 && scroll === at) scroll -= 1;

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

  const footer =
    state.connection === "signed-out"
      ? line(span(cells(SIGNED_OUT[0]) <= width ? SIGNED_OUT[0] : SIGNED_OUT[1], "error"))
      : state.snapshot !== null && state.error !== null
        ? line(span(state.error, "error"))
        : line(span(hints(state, width), "muted"));

  return {
    lines: [header(state, now, width), ...visible, footer].map((entry) => fit(entry, width)),
    scroll,
    selection,
  };
}

/** Plain text of a frame, for tests and for `--once`. */
export function frameText(frame: Frame): string {
  return frame.lines
    .map((entry) =>
      safeText(entry.spans.map((part) => part.text).join(""))
        .replace(/\n/g, " ")
        .trimEnd(),
    )
    .join("\n");
}
