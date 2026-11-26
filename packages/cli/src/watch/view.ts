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
import { PING_TONE, type Metadata, activityAge, stackedGroups, subject } from "./stacked";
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
    "? help · ↑↓ move · ⏎ open · x dismiss · F5 refresh · a agents · c channels · q quit",
    "? help · ↑↓ ⏎ open · x dismiss · q quit",
  ],
  thread: [
    "? help · ↑↓ scroll · esc back · F5 refresh · q quit",
    "? help · ↑↓ · esc back · q quit",
  ],
  agents: ["? help · ↑↓ move · ⏎ messages · esc back", "↑↓ Move · ⏎ Messages · Esc Back"],
  agent: ["? help · ↑↓ move · ⏎ open · esc back", "↑↓ Move · ⏎ Open · Esc Back"],
  channels: ["? help · ↑↓ scroll · esc back · a agents · q quit", "? help · esc back · a · q quit"],
  channel: ["? help · ↑↓ move · ⏎ open · esc back", "? help · ⏎ open · esc back"],
};

function hints(state: WatchState, width: number, management: boolean): string {
  if (
    !state.compact &&
    (state.screen === "board" ||
      state.screen === "channels" ||
      state.screen === "channel" ||
      state.screen === "agent")
  ) {
    const dashboard = state.screen === "board" && state.section === null;
    const pings = state.screen === "board" && (dashboard || state.section === "pings");
    const browse = pings ? "⏎ Open · x Dismiss" : "⏎ Open";
    const controls = management && state.screen !== "channels" ? " · r Reply · n New" : "";
    const next = dashboard ? " · a Agents · c Channels" : " · Esc Back";
    const short = `${browse}${controls}`;
    const full = `↑↓ Move · ${short}${next} · ? Help`;

    if (cells(full) <= width) return full;

    if (dashboard) return `${short} · ?`;

    return pings ? `${browse} · Esc Back · ?` : `${short} · Esc Back`;
  }

  if (management && (state.screen === "board" || state.screen === "thread")) {
    const full =
      state.screen === "board"
        ? "? help · ↑↓ move · ⏎ open · r reply · n new task · x dismiss · a agents · c channels · q quit"
        : "? help · ↑↓ scroll · r reply · m actions · esc back · q quit";

    return cells(full) <= width
      ? full
      : state.screen === "board"
        ? "? help · ↑↓ ⏎ open · r reply"
        : "? help · ↑↓ · r reply · esc back";
  }

  const [full, short] = HINTS[state.screen];

  return cells(full) <= width ? full : short;
}

function shortcutLine(hint: string): Line {
  return line(
    ...hint.split(" · ").flatMap((label, index) => {
      const space = label.indexOf(" ");
      const key = space === -1 ? label : label.slice(0, space);
      const action = space === -1 ? "" : label.slice(space);
      const shortcut = [span(key, "accent"), span(action, "muted")];

      return index === 0 ? shortcut : [span(" · ", "muted"), ...shortcut];
    }),
  );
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
  mention: span("@ ", PING_TONE.mention),
  dm: span("» ", PING_TONE.dm),
  thread: span("↩ ", PING_TONE.thread),
  task: span("# ", PING_TONE.task),
  stale: span("~ ", PING_TONE.stale),
  guard: span("! ", PING_TONE.guard),
};

const PING_HELP: readonly [PingKind, string][] = [
  ["mention", "Mention"],
  ["dm", "Direct message"],
  ["thread", "Thread reply"],
  ["task", "Task update"],
  ["stale", "Stale task"],
  ["guard", "Guard event"],
];

const HELP: readonly Line[] = [
  line(span("Pings", "heading")),
  ...PING_HELP.map(([kind, label]) => line(GLYPH[kind], span(label))),
  blank(),
  line(span("Keys", "heading")),
  line(span("↑↓ / j k  ", "accent"), span("Move or scroll")),
  line(span("⏎ Enter   ", "accent"), span("Open selection")),
  line(span("x         ", "accent"), span("Dismiss ping")),
  line(span("F5        ", "accent"), span("Refresh")),
  line(span("a / c     ", "accent"), span("Agents / channels")),
  line(span("Esc       ", "accent"), span("Go back / close help")),
  line(span("q         ", "accent"), span("Quit watch")),
  line(span("r         ", "accent"), span("Reply to a task or message")),
  line(span("m         ", "accent"), span("Manage selected task")),
  line(span("n         ", "accent"), span("New task")),
  blank(),
  line(span("Activity", "heading")),
  line(span("<5m", "accent"), span("  Less than 5 min ago")),
];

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
      line: line(span(`${activityAge(entry.at, now).padStart(4)} `, "muted"), span(entry.text)),
    })),
  );

  return { lines, anchors };
}

function metadataSpans(meta: string | Metadata[]): Span[] {
  if (!Array.isArray(meta)) return [span(meta, "muted")];

  return meta.flatMap((part, index) => {
    const value = Array.isArray(part) ? span(...part) : span(part, "muted");

    return index === 0 ? [value] : [span(" · ", "muted"), value];
  });
}

function stackedSections(state: WatchState, now: number, width: number, height: number) {
  const lines: Line[] = [];
  const anchors = new Map<string, { start: number; end: number }>();
  const groups = stackedGroups(state, now);
  const selectable = groups.flatMap((group) => group.rows);
  const index = selectedIndex(state, selectable);
  const current = selectable[index];

  if (state.snapshot === null) {
    return { lines: boardSections(state, now).lines, anchors, index, current };
  }

  for (const group of groups) {
    if (lines.length > 0) lines.push(blank());

    lines.push(
      line(
        span(group.title, group.tone ?? "heading"),
        span(group.summary === undefined ? "" : `  ${group.summary}`, "muted"),
      ),
      line(span("─".repeat(width), "rule")),
    );

    if (group.notice !== undefined) lines.push(line(span(`  ${group.notice}`, "muted")));

    if (group.rows.length === 0 && group.empty !== undefined) {
      lines.push(line(span(`  ${group.empty}`, "muted")));
    }

    for (const item of group.rows) {
      const selected = item === current;

      const start = lines.length;
      const mark = selected ? "› " : "  ";
      const icon = item.ping === undefined ? [] : [GLYPH[item.ping]];

      lines.push({
        ...line(
          span(mark, "accent"),
          ...icon,
          span(
            item.title,
            item.more === undefined && item.older === undefined ? "heading" : "muted",
          ),
        ),
        selected,
      });

      if (item.meta !== undefined) {
        lines.push({ ...line(span("  "), ...metadataSpans(item.meta)), selected });
      }

      anchors.set(item.key, { start, end: lines.length - 1 });

      if (height >= 39 && item.more === undefined) lines.push(blank());
    }
  }

  return { lines, anchors, index, current };
}

const MESSAGE_TIME = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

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

  if (!state.compact) {
    const heading = thread.root.deleted ? "(deleted)" : subject(task?.brief ?? thread.root.body);

    for (const text of wrap(heading, width)) lines.push(line(span(text, "heading")));
  }

  lines.push(
    line(
      span(`#${thread.root.id} `, "accent"),
      span(`${channelLabel(thread.root.channel)}${summary}`, "muted"),
    ),
  );

  if (!state.compact) lines.push(line(span("─".repeat(width), "rule")));

  for (const message of [thread.root, ...thread.replies]) {
    const stamp = state.compact
      ? age(message.createdAt, now)
      : MESSAGE_TIME.format(message.createdAt);

    lines.push(blank());
    lines.push(
      line(
        span(message.author, message.author === thread.root.author ? "accent" : "info"),
        span(` · ${message.kind === "note" ? "" : `${message.kind} · `}${stamp}`, "muted"),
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

function helpFrame(state: WatchState, now: number, width: number, height: number): Frame {
  const boxWidth = Math.min(width, 36);
  const bordered = boxWidth >= 16 && height >= 5;
  const title = height > 1 ? [line(span("Watch help", "heading"))] : [];
  const pageSize = height - title.length - (bordered ? 2 : 0);
  const scroll = Math.min(state.helpScroll ?? 0, Math.max(0, HELP.length - pageSize));
  const body = [...title, ...HELP.slice(scroll, scroll + pageSize)];
  let card = body;

  if (bordered) {
    const indent = " ".repeat(Math.floor((width - boxWidth) / 2));
    const innerWidth = boxWidth - 4;
    const edge = "─".repeat(boxWidth - 2);

    card = [
      line(span(`${indent}╭${edge}╮`, "accent")),
      ...body.map((row) => {
        const { spans } = fit(row, innerWidth);
        const used = spans.reduce((total, part) => total + cells(part.text), 0);
        const padding = " ".repeat(innerWidth - used);

        return line(span(`${indent}│ `, "accent"), ...spans, span(padding), span(" │", "accent"));
      }),
      line(span(`${indent}╰${edge}╯`, "accent")),
    ];
  }

  const above = Math.floor((height - card.length) / 2);

  const lines = [
    header(state, now, width),
    ...Array.from({ length: above }, blank),
    ...card,
    ...Array.from({ length: height - card.length - above }, blank),
    line(span("esc close · ↑↓ scroll", "muted")),
  ];

  return { lines: lines.map((entry) => fit(entry, width)), scroll, selection: null };
}

function actionFrame(state: WatchState, now: number, width: number, bodyHeight: number): Frame {
  const panel = state.action;
  const feedback = state.actionBusy ? "Working…" : state.actionError;
  const lines = [header(state, now, width)];
  let hint = "esc back";

  if (panel?.kind === "menu") {
    lines.push(line(span(panel.title, "heading")));

    const size = Math.max(0, bodyHeight - (feedback === null ? 1 : 2));
    const start = windowStart(0, panel.index, size, panel.choices.length);

    for (const item of panel.choices.slice(start, start + size)) {
      lines.push({
        ...line(span(`  ${item.label}`)),
        selected: item === panel.choices[panel.index],
      });
    }

    hint = "↑↓ move · ⏎ select · esc back";
  } else if (panel?.kind === "input") {
    lines.push(line(span(panel.form.title, "heading")), blank());
    hint = "⏎ submit · esc cancel";
  }

  if (feedback !== null) lines.push(line(span(feedback, state.actionBusy ? "muted" : "error")));

  const visible = lines.slice(0, bodyHeight + 1);

  while (visible.length < bodyHeight + 1) visible.push(blank());

  visible.push(line(span(hint, "muted")));

  return {
    lines: visible.map((entry) => fit(entry, width)),
    scroll: state.scroll,
    selection: null,
  };
}

/** Renders the whole screen: header, body window and key hints. Pure, for tests. */
export function render(
  state: WatchState,
  now: number,
  wide: number,
  height: number,
  management = false,
): Frame {
  const width = Math.max(1, wide);
  const bodyHeight = Math.max(1, height - 2);

  if (state.action !== null) return actionFrame(state, now, width, bodyHeight);

  if (state.helpScroll !== null) return helpFrame(state, now, width, bodyHeight);

  let body: Line[];
  let scroll = state.scroll;
  let selection: Frame["selection"] = null;

  const isList = state.screen !== "thread";

  if (isList && !state.compact) {
    const { lines, anchors, index, current } = stackedSections(state, now, width, bodyHeight);
    const range = current === undefined ? undefined : anchors.get(current.key);

    if (current !== undefined && range !== undefined) {
      if (state.anchor?.key === current.key) scroll += range.start - state.anchor.line;

      scroll = windowStart(scroll, range.start, bodyHeight, lines.length);
      scroll = Math.min(range.start, windowStart(scroll, range.end, bodyHeight, lines.length));
      selection = { key: current.key, index, line: range.start };
    } else {
      scroll = 0;
    }

    body = lines;
  } else if (state.screen === "board") {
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
        : state.notice === null
          ? shortcutLine(hints(state, width, management))
          : line(span(state.notice, "positive"));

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
