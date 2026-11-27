import { age, channelLabel, isDirectChannel } from "@beachside-internal/beachbar-protocol";

import { cells, clip, flat, safeText, take } from "./cells";
import { renderCompact, SIGNED_OUT, windowStart } from "./compact";
import { feedContent, pingContent, taskContent, threadContent, type PaneContent } from "./content";
import { author } from "./content-format";
import { blank, fit, line, span, wrap, type Line, type Span } from "./frame";
import { draftKey, writable, type Form } from "./management";
import {
  directRecipient,
  pingLabel,
  pings,
  sidebarRows,
  staleByTime,
  type JumpResult,
  type WatchState,
} from "./model";
import { PING_DISPLAY } from "./stacked";
import type { StyleRole } from "./theme";

export { wrap } from "./frame";

export type { Line, Span } from "./frame";

export interface Frame {
  lines: Line[];
  scroll: number;
  channelScroll?: number;
  selection: { key: string; index: number; line: number } | null;
  input?: {
    top: number;
    left: number;
    width: number;
    height: number;
    placeholder: string;
    label: string;
    kind: "composer" | "jump";
    key: string;
    value: string;
  };
}

type Input = NonNullable<Frame["input"]>;

interface Dock {
  lines: Line[];
  input?: Input;
}

interface Pane extends Dock {
  scroll: number;
}

const SIDEBAR_WIDTH = 30;
const THREAD_WIDTH = 56;

function sized(entry: Line, width: number, background?: StyleRole): Span[] {
  const bar = entry.bar;
  const marker = bar === undefined ? [] : [span("▌", bar)];
  const source = fit({ ...entry, spans: [...marker, ...entry.spans] }, width);
  const used = source.spans.reduce((sum, part) => sum + cells(part.text), 0);
  const parts = [...source.spans, span(" ".repeat(width - used))];
  const tone = entry.selected ? "selected" : background;

  return parts.map((part) =>
    part.background !== undefined || tone === undefined ? part : { ...part, background: tone },
  );
}

function composeColumns(
  columns: { lines: Line[]; width: number; background?: StyleRole }[],
  height: number,
): Line[] {
  return Array.from({ length: height }, (_, row) =>
    line(
      ...columns.flatMap((pane, index) => [
        ...(index === 0 ? [] : [span("│", "rule")]),
        ...sized(pane.lines[row] ?? blank(), pane.width, pane.background),
      ]),
    ),
  );
}

function sliceSpans(parts: Span[], start: number, width: number): Span[] {
  const result: Span[] = [];
  let offset = 0;

  for (const part of parts) {
    const end = offset + cells(part.text);
    const left = Math.max(0, start - offset);
    const right = Math.min(end, start + width) - offset;

    if (right > left) {
      const [prefix] = take(part.text, left);
      const missing = left - cells(prefix);

      const [, rest] =
        missing === 0 ? [prefix, part.text.slice(prefix.length)] : take(part.text, left + 1);

      const pad = Math.min(missing, right - left);
      const [text] = take(rest, right - left - pad);
      result.push({
        ...part,
        text: " ".repeat(pad) + text.padEnd(text.length + right - left - pad - cells(text)),
      });
    }

    offset = end;
  }

  return result;
}

function overlay(
  base: Line[],
  box: Line[],
  top: number,
  left: number,
  width: number,
  full: number,
): void {
  for (const [index, row] of box.entries()) {
    const at = top + index;
    const current = base[at];

    if (current === undefined) break;

    base[at] = line(
      ...sliceSpans(current.spans, 0, left),
      ...sized(row, width, "surface"),
      ...sliceSpans(current.spans, left + width, full - left - width),
    );
  }
}

function splitLine(left: Span[], right: Span[], width: number): Line {
  const rightWidth = right.reduce((sum, part) => sum + cells(part.text), 0);

  if (rightWidth === 0) return line(...left);

  if (rightWidth >= width || left.length === 0) return line(...right);

  const shown = sized(line(...left), Math.max(0, width - rightWidth - 1));

  return line(...shown, span(" "), ...right);
}

const CONNECTION: Record<
  WatchState["connection"],
  { dot: string; label: string; role: StyleRole }
> = {
  connecting: { dot: "○", label: "connecting", role: "muted" },
  live: { dot: "●", label: "live", role: "positive" },
  reconnecting: { dot: "○", label: "reconnecting", role: "warn" },
  "signed-out": { dot: "×", label: "signed out", role: "error" },
};

function placeName(state: WatchState): string {
  switch (state.screen) {
    case "sidebar":
      return "Sidebar";
    case "pings":
      return "Pings";
    case "tasks":
      return "Tasks";
    case "agents":
      return "Agents";
    case "agent":
      return state.agent?.name ?? "Agents";
    case "channels":
      return "Channels";
    case "thread":
      return `#${state.threadId ?? state.opening ?? "?"}`;
    default:
      return channelLabel(state.channel?.name ?? "general");
  }
}

function topBar(state: WatchState, now: number, width: number): Line {
  const snapshot = state.snapshot;
  const count = snapshot === null ? 0 : pings(snapshot, state.cleared, now).length;
  const connection = CONNECTION[state.connection];
  const place = `  ${placeName(state)}${state.screen === "sidebar" ? "" : "▾"}`;
  const archived = snapshot?.status.board.archived ? " archived " : "";
  const board = snapshot?.status.board.name ?? "beachbar";

  const right = [
    ...(snapshot !== null && (count > 0 || snapshot.more)
      ? [span(` ${pingLabel(snapshot, count)} pings `, "badge"), span(" ")]
      : []),
    span(connection.dot, connection.role),
  ];

  const room = width - cells(place + archived) - cells(right.map(({ text }) => text).join("")) - 1;
  const title = state.screen === "sidebar" ? clip(board, Math.max(0, room)) : board;

  return splitLine(
    [
      span(title, "heading"),
      span(place, "accent"),
      ...(archived === "" ? [] : [span(archived, "chip")]),
    ],
    right,
    width,
  );
}

function statusBar(
  state: WatchState,
  now: number,
  width: number,
  height: number,
  wide: boolean,
): Line {
  const snapshot = state.snapshot;
  const status = snapshot?.status;
  const connection = CONNECTION[state.connection];

  if (state.connection === "signed-out") {
    return line(span(cells(SIGNED_OUT[0]) <= width ? SIGNED_OUT[0] : SIGNED_OUT[1], "error"));
  }

  const readOnly = status !== undefined && !writable(status);
  const expiry = status?.me.tokenExpiresAt ?? null;

  const left = [
    span(wide ? `${connection.dot} ${connection.label}` : connection.dot, connection.role),
    ...(status === undefined
      ? []
      : readOnly
        ? [
            span(
              `${wide ? "   " : " "}read-only (${status.board.archived ? "archived" : status.me.role})`,
              "warn",
            ),
          ]
        : [
            span(
              wide
                ? `   ${status.me.name} (${status.me.role}) on ${status.board.name}`
                : ` ${status.me.name}`,
              "muted",
            ),
          ]),
    ...(expiry !== null && expiry - now < 86_400_000
      ? [span(expiry <= now ? " · token expired" : ` · token ends in ${age(now, expiry)}`, "warn")]
      : []),
  ];

  const feedback = state.actionError ?? state.error;
  const notice = state.confirmation?.label ?? state.notice;

  const special = feedback ?? notice;

  if (special !== null) {
    return line(
      span(`${connection.dot} `, connection.role),
      span(
        special,
        feedback !== null ? "error" : state.confirmation !== null ? "warn" : "positive",
      ),
    );
  }

  if (height < 24 || state.jump !== null) return line(...left);

  const count = state.channel?.newCount ?? 0;

  const hints =
    state.action?.kind === "input"
      ? ["⏎ send", "⇧⏎ newline", "esc cancel"]
      : [
          ...(count > 0 ? [`↓ ${count} new`] : []),
          "↑↓ move",
          "⏎ open",
          ...(wide ? ["tab focus"] : state.screen === "sidebar" ? [] : ["h sidebar"]),
          "p Pings",
          "T Tasks",
          ...(status !== undefined && !readOnly ? ["r reply", "n message", "m task"] : []),
          "^K jump",
        ];

  const available = Math.max(0, width - left.reduce((sum, part) => sum + cells(part.text), 0) - 1);
  const visible: string[] = [];

  for (const hint of hints) {
    if (cells([...visible, hint, "?"].join(" · ")) <= available) visible.push(hint);
  }

  return available === 0
    ? line(...left)
    : splitLine(left, [span([...visible, "?"].join(" · "), "muted")], width);
}

function sidebar(
  state: WatchState,
  now: number,
  width: number,
  height: number,
  filter?: "agents" | "channels",
  back = false,
): Pane {
  const status = state.snapshot?.status;
  const all = sidebarRows(state);

  const entries =
    filter === "agents"
      ? all.filter((row) => row.kind === "agent")
      : filter === "channels"
        ? all.filter((row) => row.kind === "channel" || row.kind === "direct")
        : all;

  const found = state.snapshot === null ? [] : pings(state.snapshot, state.cleared, now);
  const kinds = new Map<string, number>();

  for (const ping of found) kinds.set(ping.kind, (kinds.get(ping.kind) ?? 0) + 1);

  const title =
    filter === "agents"
      ? "Agents"
      : filter === "channels"
        ? "Channels"
        : (status?.board.name ?? "beachbar");

  const heading = [
    back
      ? line(span("← esc", "muted"))
      : line(
          span(title, "heading"),
          ...(status?.board.archived ? [span(" archived ", "chip")] : []),
        ),
    ...(filter === undefined && status !== undefined
      ? [
          line(
            span(`${CONNECTION[state.connection].dot} `, CONNECTION[state.connection].role),
            span(`${status.me.name} · ${status.me.role}`, "muted"),
          ),
          blank(),
        ]
      : []),
  ];

  const body: Line[] = [];
  const headings = { channel: "Channels", direct: "Direct", agent: "Agents" };
  let previous = "";
  let selectedLine = 0;

  for (const [index, row] of entries.entries()) {
    if (
      filter === undefined &&
      row.kind !== previous &&
      (row.kind === "channel" || row.kind === "direct" || row.kind === "agent")
    ) {
      body.push(blank(), line(span(headings[row.kind], "muted")));
    }

    previous = row.kind;
    const selected = index === (filter === undefined ? state.sidebarIndex : state.selectedIndex);
    const lead = selected ? "› " : "  ";

    const here =
      (row.kind === "channel" || row.kind === "direct") && row.channel.name === state.channel?.name;

    if (selected) selectedLine = body.length;

    let entry = line(span(`${lead}${row.label}`));

    if (row.kind === "jump")
      entry = splitLine([span(" Jump to… ", "chip")], [span(" ^K ", "chip")], width);

    if (row.kind === "pings" || row.kind === "tasks") {
      const count =
        row.kind === "pings"
          ? found.length
          : (state.snapshot?.tasks.filter(
              (task) =>
                task.state === "open" &&
                (task.assignee === null || task.assignee === status?.me.name),
            ).length ?? 0);

      const show = row.kind === "pings" && state.snapshot !== null && state.snapshot.more;
      const badge = show ? `${count}+` : String(count);
      entry = splitLine(
        [span(`${lead}${row.kind === "pings" ? "@" : "◆"} ${row.label}`, "heading")],
        count > 0 || show ? [span(` ${badge} `, "badge")] : [],
        width,
      );
    }

    if (row.kind === "channel" || row.kind === "direct") {
      const count = found.filter((ping) => ping.channel === row.channel.name).length;

      const privacy =
        row.kind === "channel" && row.channel.visibility === "private" ? " private" : "";

      entry = splitLine(
        [
          span(`${lead}${row.kind === "direct" ? "» " : "# "}${row.label.replace(/^#/, "")}`),
          span(privacy, "muted"),
        ],
        count > 0 ? [span(` ${count} `, row.kind === "direct" ? "muted" : "badge")] : [],
        width,
      );
    }

    if (row.kind === "agent") {
      const agent = row.agent;
      const slash = agent.name.indexOf("/");
      const online = agent.presence === "online";
      const quiet = now - agent.lastSeen >= 15 * 60_000 && agent.holding.length > 0;
      const dot = quiet ? "◐" : online ? "●" : "○";
      const holding = agent.holding.map((id) => `#${id}`).join(" ");
      entry = splitLine(
        [
          span(lead),
          span(dot, quiet ? "warn" : online ? "positive" : "muted"),
          span(slash < 0 ? ` ${agent.name}` : `   └ ${agent.name.slice(slash + 1)}`),
        ],
        holding === ""
          ? agent.role === "lead"
            ? [span("LEAD", "chip")]
            : []
          : [
              span(holding, quiet ? "warn" : "accent"),
              ...(quiet ? [span(` ${age(agent.lastSeen, now)}`, "warn")] : []),
            ],
        width,
      );
    }

    body.push({
      ...entry,
      selected:
        here ||
        (selected &&
          (state.focus === "sidebar" || filter !== undefined || state.screen === "sidebar")),
    });

    if (row.kind === "pings" && found.length > 0) {
      body.push(
        line(
          span("    "),
          ...Object.entries(PING_DISPLAY).flatMap(([kind, display]) => {
            const count = kinds.get(kind) ?? 0;

            return count === 0 ? [] : [span(`${display.glyph}${count} `, display.tone)];
          }),
        ),
      );
    }
  }

  const room = Math.max(0, height - heading.length);
  const scroll = windowStart(0, selectedLine, room, body.length);

  return { lines: [...heading, ...body.slice(scroll, scroll + room)].slice(0, height), scroll };
}

function boxRow(entry: Line, width: number, tone: StyleRole): Line {
  return line(span("│ ", tone), ...sized(entry, width - 4, "surface"), span(" │", tone));
}

function boxEdge(width: number, title: string, bottom: boolean, tone: StyleRole): Line {
  const label = title === "" ? "" : ` ${clip(title, Math.max(0, width - 6))} `;

  return line(
    span(bottom ? "╰" : "╭", tone),
    span(label, "heading"),
    span("─".repeat(Math.max(0, width - 2 - cells(label))), tone),
    span(bottom ? "╯" : "╮", tone),
  );
}

function composer(
  state: WatchState,
  width: number,
  height: number,
  kind: "channel" | "thread",
  form: Form | undefined,
  barrier: boolean,
): Dock {
  const status = state.snapshot?.status;

  if (!writable(status) || width < 9 || height < 6 || barrier) return { lines: [] };

  const channel = state.channel?.name ?? "general";
  const recipient = status === undefined ? null : directRecipient(channel, status.me.name);

  const title =
    form?.title ??
    (kind === "thread"
      ? `Reply as ${status?.me.name}`
      : `Message ${recipient ?? channelLabel(channel)}`);

  const active = form !== undefined;
  const tone = active ? "ping" : "rule";
  const inputHeight = active && height >= 12 ? 3 : 1;
  const hint = kind === "channel" && !isDirectChannel(channel) ? "⇥ post as task" : "";
  const filler = Array.from({ length: inputHeight }, () => blank());

  if (!active) {
    filler[0] = splitLine(
      [span(title, "muted")],
      hint === "" ? [] : [span(hint, "muted")],
      width - 4,
    );
  }

  const lines = [
    boxEdge(width, active ? title : "", false, tone),
    ...filler.map((entry) => boxRow(entry, width, tone)),
    boxEdge(width, "", true, tone),
  ];

  if (form === undefined) return { lines };

  const key = draftKey(form);

  const placeholder =
    form.action === "new" && "channel" in form
      ? `New task in ${channelLabel(form.channel)}: what, and how we know it is done`
      : title;

  return {
    lines,
    input: {
      top: height - lines.length + 1,
      left: 2,
      width: width - 4,
      height: inputHeight,
      kind: "composer",
      key,
      label: title,
      placeholder,
      value: state.drafts.get(key) ?? "",
    },
  };
}

function contentPane(
  content: PaneContent,
  state: WatchState,
  height: number,
  selection: string | null,
  dock?: Dock,
  previousScroll = state.scroll,
): Pane {
  const footer = content.footer ?? [];
  const composerLines = dock?.lines ?? [];
  const room = Math.max(0, height - content.header.length - footer.length - composerLines.length);
  const end = Math.max(0, content.lines.length - room);
  const anchor = selection === null ? undefined : content.anchors.get(selection);
  const offset = content.end ? end : Math.min(end, previousScroll);

  const scroll =
    anchor === undefined || content.end
      ? offset
      : windowStart(offset, anchor, room, content.lines.length);

  const visible = content.lines.slice(scroll, scroll + room);

  while (visible.length < room) visible.push(blank());

  const pane: Pane = {
    lines: [...content.header, ...visible, ...footer, ...composerLines].slice(0, height),
    scroll,
  };

  if (dock?.input !== undefined) pane.input = dock.input;

  return pane;
}

function activeKey(content: PaneContent, state: WatchState): string | null {
  return state.selected ?? Array.from(content.anchors.keys())[state.selectedIndex] ?? null;
}

function agentPane(state: WatchState, now: number, width: number, height: number): Pane {
  const view = state.agent;

  const lines = (view?.messages ?? []).flatMap((message) => [
    line(span(`#${message.root ?? message.id} `, "accent"), span(flat(message.body))),
    line(span(`${channelLabel(message.channel)} · ${age(message.createdAt, now)} ago`, "muted")),
  ]);

  if (view?.error) lines.unshift(line(span(view.error, "error")));

  if (view?.loading) lines.push(line(span("Loading messages…", "muted")));
  else if (lines.length === 0) lines.push(line(span("No visible messages.", "muted")));
  else if (view?.next !== null) lines.push(line(span("More messages · ⏎ load", "muted")));

  const room = Math.max(0, height - 2);
  const scroll = windowStart(state.scroll, state.selectedIndex * 2, room, lines.length);
  const selected = state.selectedIndex * 2;

  return {
    lines: [
      line(span(view?.name ?? "Agent", "heading")),
      line(span("─".repeat(width), "rule")),
      ...lines.slice(scroll, scroll + room).map((row, index) => ({
        ...row,
        selected: index + scroll === selected || index + scroll === selected + 1,
      })),
    ].slice(0, height),
    scroll,
  };
}

const HELP: readonly [string, string][] = [
  ["↑↓ / j k", "Move or scroll"],
  ["PgUp / PgDn", "Move a page"],
  ["⏎", "Open the selection"],
  ["esc / ⌫", "Back or cancel"],
  ["tab / ⇧tab", "Cycle panes"],
  ["^K / /", "Jump to a channel, task, agent or message"],
  ["h", "Open the narrow sidebar"],
  ["p / T", "Pings / Tasks"],
  ["a / c", "Agents / Channels"],
  ["x", "Dismiss a ping"],
  ["F5 / ^R", "Refresh"],
  ["q / ^C", "Quit"],
  ["r / n / N", "Reply / new message / new task"],
  ["t / m", "Take task / open task menu"],
  ["o / A / d", "Reopen task / reassign task / delete message"],
  ["⇧⏎", "Insert a composer newline"],
];

function highlighted(label: string, query: string, role: StyleRole = "text"): Span[] {
  const text = flat(label);
  const needle = flat(query).replace(/^[#@]/, "").toLowerCase();
  const at = needle === "" ? -1 : text.toLowerCase().indexOf(needle);

  if (at < 0) return [span(text, role)];

  return [
    span(text.slice(0, at), role),
    { ...span(text.slice(at, at + needle.length), "heading"), underline: true },
    span(text.slice(at + needle.length), role),
  ];
}

function jumpRow(
  item: JumpResult,
  state: WatchState,
  query: string,
  selected: boolean,
  now: number,
  width: number,
): Line {
  const { target } = item;
  const snapshot = state.snapshot;
  const lead = span(selected ? "› " : "  ", "accent");

  if (target.kind === "agent") {
    const label = author(target.name, snapshot?.status.me.name ?? "");

    const name = label.flatMap((part, index) => [
      ...(index === 0 ? [] : [span(" ")]),
      ...highlighted(part.text, query, part.role),
    ]);

    return { ...line(lead, ...name), selected };
  }

  const label = highlighted(item.label, query);

  if (target.kind !== "thread" || target.task === undefined)
    return { ...line(lead, ...label), selected };

  const task = target.task;
  const stale = snapshot === null ? task.stale : staleByTime(task, snapshot, now);
  const taskStatus = stale ? "stale" : task.state;

  const tone = stale
    ? "warn"
    : ({ open: "ping", taken: "positive", done: "info" } as const)[task.state];

  const keep = cells(`› ◆ #${task.id}`) + 4;
  const room = Math.max(0, width - keep - cells(taskStatus));
  const metadata = width - keep < cells(taskStatus) ? [] : [span(taskStatus, tone)];
  const person = (task.holder ?? task.assignee)?.split("/").at(-1);
  const relation = task.holder === null ? " · for " : " · ";
  const personRoom = room - cells(relation);

  if (metadata.length > 0 && person !== undefined && personRoom >= 2) {
    metadata.push(span(relation + clip(person, personRoom), "muted"));
  }

  return {
    ...splitLine([lead, span("◆ ", tone), ...label], metadata, width),
    selected,
  };
}

function popover(
  frame: Frame,
  state: WatchState,
  now: number,
  width: number,
  height: number,
): Frame {
  const jump = state.jump;
  const menu = state.action?.kind === "menu" ? state.action : null;
  const help = state.helpScroll;
  const assign = state.assign;

  if (jump === null && menu === null && help === null && assign === null) return frame;

  const result = { ...frame };
  delete result.input;

  if (width < 6 || height < 5) return result;

  if (jump !== null) {
    result.lines = frame.lines.map((entry) => ({
      ...entry,
      spans: entry.spans.map((part) => ({ ...part, dim: true })),
    }));
  }

  const size = Math.min(width, jump !== null ? 88 : 60);
  const left = Math.floor((width - size) / 2);
  const top = Math.max(1, Math.floor(height * 0.15));
  const room = Math.max(0, height - top - 3);
  const inner = size - 4;
  const rows: Line[] = [];
  let title = "Watch help";
  let cursor = 0;
  let scroll = 0;
  let hints = "esc close · ↑↓ scroll";

  if (jump !== null) {
    title = "Jump to";
    hints = "↑↓ move · tab group · ⏎ open · esc";
    let group = "";

    for (const [index, item] of jump.results.entries()) {
      if (item.group !== group) {
        group = item.group;
        rows.push(line(span(group, "muted")));
      }

      if (index === jump.index) cursor = rows.length;
      rows.push(jumpRow(item, state, jump.query, index === jump.index, now, inner));
    }

    if (rows.length === 0) rows.push(line(span("No matches", "muted")));
  } else if (assign !== null) {
    title = `Reassign #${assign.id}`;
    hints = "↑↓ move · ⏎ select · esc";

    const names = [
      "anyone",
      ...sidebarRows(state).flatMap((row) => (row.kind === "agent" ? [row.agent.name] : [])),
    ];

    rows.push(
      ...names.map((name, index) => ({
        ...line(span(`${index === assign.index ? "› " : "  "}${name}`)),
        selected: index === assign.index,
      })),
    );
    cursor = assign.index;
  } else if (menu !== null) {
    title = menu.title;
    hints = "↑↓ move · ⏎ select · esc";
    rows.push(
      ...menu.choices.map((choice, index) => ({
        ...line(span(`${index === menu.index ? "› " : "  "}${choice.label}`)),
        selected: index === menu.index,
      })),
    );
    cursor = menu.index;
  } else {
    const status = state.snapshot?.status;
    const writableHelp = writable(status);

    if (status !== undefined && status.me.role !== "owner") {
      rows.push(
        ...wrap("Use --board <name> to watch as yourself.", inner).map((text) =>
          line(span(text, "warn")),
        ),
        blank(),
      );
    }

    rows.push(
      ...HELP.slice(0, writableHelp ? HELP.length : 12).map(([key, label]) =>
        line(span(key.padEnd(13), "accent"), span(label)),
      ),
    );
    rows.push(blank(), line(span("Pings", "heading")));
    rows.push(
      ...Object.values(PING_DISPLAY).map((entry) =>
        line(span(`${entry.glyph} `, entry.tone), span(entry.text)),
      ),
    );
  }

  const bodyRoom = Math.max(0, room - (jump === null ? 1 : 2));
  scroll =
    help === null
      ? windowStart(0, cursor, bodyRoom, rows.length)
      : Math.min(help, Math.max(0, rows.length - bodyRoom));

  const body = [
    ...(jump !== null ? [boxRow(blank(), size, "rule")] : []),
    ...rows.slice(scroll, scroll + bodyRoom).map((row) => boxRow(row, size, "rule")),
    ...(room > 0 ? [boxRow(line(span(hints, "muted")), size, "rule")] : []),
  ];

  overlay(
    result.lines,
    [boxEdge(size, title, false, "rule"), ...body, boxEdge(size, "", true, "rule")],
    top,
    left,
    size,
    width,
  );

  if (help !== null) result.scroll = scroll;

  if (jump !== null && room >= 2) {
    result.input = {
      top: top + 1,
      left: left + 2,
      width: inner,
      height: 1,
      kind: "jump",
      key: "jump",
      label: "Jump to",
      placeholder: "#channel, @agent, #id, or words",
      value: jump.query,
    };
  }

  return result;
}

export function render(state: WatchState, now: number, wide: number, tall: number): Frame {
  const width = Math.max(1, wide);
  const height = Math.max(1, tall);

  if (state.compact) return renderCompact(state, now, width, height);

  const isWide = width >= 100;
  const top = isWide || height <= 1 ? 0 : 1;
  const room = Math.max(0, height - top - 1);
  const sidebarWidth = isWide ? SIDEBAR_WIDTH + 1 : 0;
  const hasThread = state.threadId !== null || state.opening !== null || state.thread !== null;
  const split = isWide && width >= 150 && hasThread;
  const feedWidth = width - sidebarWidth - (split ? THREAD_WIDTH + 1 : 0);
  const form = state.action?.kind === "input" ? state.action.form : undefined;
  const feedForm = form !== undefined && "channel" in form ? form : undefined;
  const replyForm = form !== undefined && "id" in form ? form : undefined;

  const blocked =
    state.helpScroll !== null ||
    state.assign !== null ||
    state.action?.kind === "menu" ||
    state.connection === "signed-out";

  const channel = state.channel?.name ?? "general";
  const viewer = state.snapshot?.status.me.name;

  const thirdPartyDm =
    isDirectChannel(channel) && (viewer === undefined || directRecipient(channel, viewer) === null);

  let feed: Pane;
  let thread: Pane | undefined;
  let channelScroll: number | undefined;

  const showingThread = state.screen === "thread" && !split;

  if (showingThread || split) {
    const threadWidth = split ? THREAD_WIDTH : feedWidth;
    const content = threadContent(state, now, threadWidth, !isWide, split);

    const selected =
      state.threadIndex === 0 ? state.thread?.root : state.thread?.replies[state.threadIndex - 1];

    const key = selected === undefined ? null : `message:${selected.id}`;
    thread = contentPane(
      content,
      state,
      room,
      key,
      composer(state, threadWidth, room, "thread", replyForm, blocked),
    );
  }

  const display = state.screen === "thread" ? (state.threadFrom ?? "channel") : state.screen;

  if (showingThread && thread !== undefined) {
    feed = thread;
  } else if (display === "sidebar" || display === "agents" || display === "channels") {
    feed = sidebar(
      state,
      now,
      feedWidth,
      room,
      display === "sidebar" ? undefined : display,
      display === "sidebar",
    );
  } else if (display === "agent") {
    feed = agentPane(state, now, feedWidth, room);
  } else if (display === "pings" || display === "tasks") {
    const content =
      display === "pings"
        ? pingContent(state, now, feedWidth, !isWide)
        : taskContent(state, now, feedWidth, !isWide);

    feed = contentPane(
      content,
      state,
      room,
      activeKey(content, state),
      replyForm === undefined
        ? undefined
        : composer(state, feedWidth, room, "thread", replyForm, blocked),
    );
  } else {
    const content = feedContent(state, now, feedWidth, !isWide);
    const key = state.channel?.selected == null ? null : `thread:${state.channel.selected}`;

    const compose =
      replyForm !== undefined && !split
        ? composer(state, feedWidth, room, "thread", replyForm, blocked)
        : composer(state, feedWidth, room, "channel", feedForm, blocked || thirdPartyDm);

    feed = contentPane(content, state, room, key, compose, state.channel?.scroll ?? 0);
    channelScroll = feed.scroll;
  }

  const columns = [
    ...(isWide
      ? [
          {
            lines: sidebar(state, now, SIDEBAR_WIDTH, room).lines,
            width: SIDEBAR_WIDTH,
            background: "surface" as const,
          },
        ]
      : []),
    { lines: feed.lines, width: feedWidth },
    ...(split && thread !== undefined ? [{ lines: thread.lines, width: THREAD_WIDTH }] : []),
  ];

  const editor = split && thread?.input !== undefined ? thread.input : feed.input;

  const editorOffset =
    split && thread?.input !== undefined ? sidebarWidth + feedWidth + 1 : sidebarWidth;

  const lines = [
    ...(top === 0 ? [] : [line(...sized(topBar(state, now, width), width, "surface"))]),
    ...composeColumns(columns, room),
    line(...sized(statusBar(state, now, width, height, isWide), width, "surface")),
  ];

  const frame: Frame = {
    lines,
    scroll: split && state.focus === "thread" ? (thread?.scroll ?? feed.scroll) : feed.scroll,
    selection: null,
  };

  if (channelScroll !== undefined) frame.channelScroll = channelScroll;

  if (editor !== undefined) {
    frame.input = { ...editor, top: editor.top + top, left: editor.left + editorOffset };
  }

  return popover(frame, state, now, width, height);
}

/** Plain text of a frame, for tests and for `--once`. */
export function frameText(frame: Frame): string {
  return frame.lines
    .map((entry) =>
      entry.spans
        .map((part) => safeText(part.text))
        .join("")
        .replace(/\n/g, " ")
        .trimEnd(),
    )
    .join("\n");
}
