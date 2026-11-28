import {
  age,
  channelLabel,
  isDirectChannel,
  type Task,
} from "@beachside-internal/beachbar-protocol";

import { cells, clip, flat, safeText, take } from "./cells";
import { renderCompact, SIGNED_OUT, windowStart } from "./compact";
import { feedContent, pingContent, taskContent, threadContent, type PaneContent } from "./content";
import { author } from "./content-format";
import { blank, fit, line, paneHeader, span, wrap, type Line, type Span } from "./frame";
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

export interface ThemePicker {
  names: readonly string[];
  active: string;
  index: number;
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

  const partsAfterMarker =
    entry.cursor && bar === undefined && entry.spans[0]?.text === " "
      ? entry.spans.slice(1)
      : entry.spans;

  if (entry.cursor) marker.push(span("›", "accent"));

  const source = fit({ ...entry, spans: [...marker, ...partsAfterMarker] }, width);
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
  const sidebar = state.screen === "sidebar";
  const place = sidebar ? "← Sidebar" : placeName(state);
  const archived = snapshot?.status.board.archived ? " archived " : "";
  const board = snapshot?.status.board.name ?? "beachbar";

  const badge =
    snapshot !== null && (count > 0 || snapshot.more)
      ? ` ${pingLabel(snapshot, count)} ${count === 1 && !snapshot.more ? "ping" : "pings"} `
      : "";

  const tail =
    badge === ""
      ? [span(connection.dot, connection.role)]
      : [span(badge, "badge"), span(" "), span(connection.dot, connection.role)];

  const tailWidth = tail.reduce((sum, part) => sum + cells(part.text), 0);
  const indicator = sidebar ? "" : "▾";
  const inner = width - tailWidth - 4;

  if (inner <= 0) return line(...tail);

  const title = clip(board, Math.max(0, inner - cells(place + archived + indicator)));
  const placeWidth = Math.max(0, inner - cells(title + archived + indicator));

  return line(
    span(" "),
    span(title, "heading"),
    span("  "),
    span(clip(place, placeWidth), "heading"),
    span(indicator, "muted"),
    ...(archived === "" ? [] : [span(archived, "chip")]),
    span(" "),
    ...tail,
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
  const me = status?.me;
  const identity = me === undefined || me.name === me.role ? me?.name : `${me.name} (${me.role})`;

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
        : [span(wide ? `   ${identity} on ${status.board.name}` : ` ${status.me.name}`, "muted")]),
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
          "^T theme",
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
  topHasTitle = false,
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

  const identity =
    status?.me.name === status?.me.role
      ? status?.me.name
      : `${status?.me.name} · ${status?.me.role}`;

  const heading = paneHeader(
    topHasTitle ? "" : title,
    width,
    topHasTitle && filter === undefined ? (identity ?? "") : "",
    filter === undefined ? (status?.board.archived ? "archived" : "") : String(entries.length),
  );

  if (!topHasTitle && filter === undefined && status !== undefined) {
    heading.push(
      line(
        span(` ${CONNECTION[state.connection].dot} `, CONNECTION[state.connection].role),
        span(identity ?? "", "muted"),
      ),
      blank(),
    );
  }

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
      body.push(blank(), line(span(` ${headings[row.kind]}`, "muted")));
    }

    previous = row.kind;
    const selected = index === (filter === undefined ? state.sidebarIndex : state.selectedIndex);

    const cursor =
      selected && (state.focus === "sidebar" || filter !== undefined || state.screen === "sidebar");

    const lead = cursor ? "› " : "  ";

    const here =
      (row.kind === "channel" || row.kind === "direct") && row.channel.name === state.channel?.name;

    if (selected) selectedLine = body.length;

    let entry = line(span(`${lead}${row.label}`));

    if (row.kind === "jump" && width >= 5) {
      const field = splitLine([span(" Jump to…", "muted")], [span("^K ", "muted")], width - 2);
      entry = line(
        span(cursor ? "›" : " ", "accent"),
        ...sized(field, width - 2, cursor ? "selected" : "chip"),
      );
    }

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
          ...(slash < 0 ? [] : [span("└ ", "muted")]),
          span(dot, quiet ? "warn" : online ? "positive" : "muted"),
          span(slash < 0 ? ` ${agent.name}` : ` ${agent.name.slice(slash + 1)}`),
          ...(agent.name === status?.me.name ? [span(" (you)", "muted")] : []),
        ],
        holding === ""
          ? agent.role === "lead" && agent.name !== agent.role
            ? [span("LEAD", "chip")]
            : []
          : [
              span(holding, quiet ? "warn" : "accent"),
              ...(quiet ? [span(` ${age(agent.lastSeen, now)}`, "warn")] : []),
            ],
        width - 1,
      );
    }

    body.push({ ...entry, selected: here || cursor });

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

function boxRow(entry: Line, width: number, tone: StyleRole, fill: StyleRole = "surface"): Line {
  return line(span("│ ", tone), ...sized(entry, width - 4, fill), span(" │", tone));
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

  const hint =
    kind === "channel" && !isDirectChannel(channel)
      ? width < 55
        ? "⇥ task"
        : "⇥ post as task"
      : "";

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
    ...filler.map((entry) => line(span("│ ", tone), ...sized(entry, width - 4), span(" │", tone))),
    boxEdge(width, "", true, tone),
  ];

  if (form === undefined) return { lines };

  const key = draftKey(form);

  const placeholder =
    form.action === "new" && "channel" in form
      ? `New task in ${channelLabel(form.channel)}: what, and how we know it is done`
      : form.action === "reply"
        ? "Write a reply…"
        : form.action === "post" || form.action === "dm"
          ? "Write a message…"
          : "Write a note…";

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

  const gap =
    composerLines.length > 0 &&
    height > content.header.length + footer.length + composerLines.length
      ? [blank()]
      : [];

  const room = Math.max(
    0,
    height - content.header.length - footer.length - composerLines.length - gap.length,
  );

  const end = Math.max(0, content.lines.length - room);
  const anchor = selection === null ? undefined : content.anchors.get(selection);
  const offset = content.end ? end : Math.min(end, previousScroll);

  const start =
    anchor === undefined || content.end
      ? offset
      : windowStart(offset, anchor, room, content.lines.length);

  const whole = content.starts?.find((item) => item >= start) ?? content.starts?.at(-1);

  const scroll =
    start > 0 && whole !== undefined && (anchor === undefined || whole <= anchor) ? whole : start;

  const visible = content.lines.slice(scroll, scroll + room);

  while (visible.length < room) visible.push(blank());

  const pane: Pane = {
    lines: [...content.header, ...visible, ...footer, ...gap, ...composerLines].slice(0, height),
    scroll,
  };

  if (dock?.input !== undefined) pane.input = dock.input;

  return pane;
}

function activeKey(content: PaneContent, state: WatchState): string | null {
  return state.selected ?? Array.from(content.anchors.keys())[state.selectedIndex] ?? null;
}

function agentPane(
  state: WatchState,
  now: number,
  width: number,
  height: number,
  narrow: boolean,
): Pane {
  const view = state.agent;
  const header = paneHeader(narrow ? "" : (view?.name ?? "Agent"), width);

  const lines = (view?.messages ?? []).flatMap((message) => [
    line(span(" "), span(`#${message.root ?? message.id} `, "accent"), span(flat(message.body))),
    line(span(` ${channelLabel(message.channel)} · ${age(message.createdAt, now)} ago`, "muted")),
  ]);

  if (view?.error) lines.unshift(line(span(` ${view.error}`, "error")));

  if (view?.loading) lines.push(line(span(" Loading messages…", "muted")));
  else if (lines.length === 0) lines.push(line(span(" No visible messages.", "muted")));
  else if (view?.next !== null) lines.push(line(span(" More messages · ⏎ load", "muted")));

  const room = Math.max(0, height - header.length);
  const selected = Math.min(lines.length - 1, state.selectedIndex * 2 + (view?.error ? 1 : 0));
  const scroll = windowStart(state.scroll, Math.max(0, selected), room, lines.length);

  return {
    lines: [
      ...header,
      ...lines.slice(scroll, scroll + room).map((row, index) => ({
        ...row,
        cursor: index + scroll === selected && (view?.messages.length ?? 0) > 0,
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
  ["^T", "Switch theme"],
  ["r / n / N", "Reply / new message / new task"],
  ["t / m", "Take task / open task menu"],
  ["o / A / d", "Reopen / reassign / delete"],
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

interface JumpColumns {
  total: number;
  status: number;
  person: number;
}

function jumpPerson(task: Task): string {
  const name = (task.holder ?? task.assignee)?.split("/").at(-1);

  if (name === undefined) return "";

  return task.holder === null ? ` · for ${name}` : ` · ${name}`;
}

function jumpColumns(results: readonly JumpResult[], total: number): JumpColumns {
  let brief = 0;
  let person = 0;

  for (const { target } of results) {
    if (target.kind !== "thread" || target.task === undefined) continue;

    brief = Math.max(brief, cells(`› ◆ #${target.task.id}`) + 4);
    person = Math.max(person, cells(jumpPerson(target.task)));
  }

  const status = cells("taken");
  const room = total - brief - status;

  if (brief === 0 || room < 0) return { total, status: 0, person: 0 };

  return { total, status, person: Math.min(person, Math.floor(total / 3), room) };
}

function jumpRow(
  item: JumpResult,
  state: WatchState,
  query: string,
  selected: boolean,
  now: number,
  columns: JumpColumns,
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

  if (target.kind !== "thread" || target.task === undefined)
    return { ...line(lead, ...highlighted(item.label, query)), selected };

  const task = target.task;
  const stale = snapshot === null ? task.stale : staleByTime(task, snapshot, now);
  const taskStatus = stale ? "stale" : task.state;

  const tone = stale
    ? "warn"
    : ({ open: "ping", taken: "positive", done: "info" } as const)[task.state];

  const detailsWidth = columns.status + columns.person;
  const diamond = span("◆ ", tone);
  const briefWidth = columns.total - detailsWidth - cells(lead.text + diamond.text);

  const label = [
    lead,
    diamond,
    ...highlighted(clip(flat(item.label), Math.max(0, briefWidth - 1)), query),
  ];

  const person = clip(jumpPerson(task), columns.person);

  const metadata =
    columns.status === 0
      ? []
      : [
          span(" ".repeat(columns.status - cells(taskStatus))),
          span(taskStatus, tone),
          span(" ".repeat(columns.person - cells(person)) + person, "muted"),
        ];

  return {
    ...splitLine(label, metadata, columns.total),
    selected,
  };
}

function popover(
  frame: Frame,
  state: WatchState,
  now: number,
  width: number,
  height: number,
  picker?: ThemePicker,
): Frame {
  const jump = picker === undefined ? state.jump : null;
  const menu = picker === undefined && state.action?.kind === "menu" ? state.action : null;
  const help = picker === undefined ? state.helpScroll : null;
  const assign = picker === undefined ? state.assign : null;

  if (picker === undefined && jump === null && menu === null && help === null && assign === null) {
    return frame;
  }

  const result = { ...frame };
  delete result.input;

  if (width < 6 || height < 5) return result;

  result.lines = frame.lines.map((entry) => ({
    ...entry,
    spans: entry.spans.map((part) => ({ ...part, dim: true })),
  }));

  const size = Math.min(width, picker !== undefined ? 40 : jump !== null ? 88 : 60);
  const left = Math.floor((width - size) / 2);
  const top = Math.max(1, Math.floor(height * 0.15));
  const room = Math.max(0, height - top - 3);
  const inner = size - 4;
  const rows: Line[] = [];
  let title = "Watch help";
  let cursor = 0;
  let scroll = 0;
  let hints = "esc close · ↑↓ scroll";

  if (picker !== undefined) {
    title = "Watch theme";
    hints = "↑↓ move · ⏎ apply · esc";
    cursor = picker.index;
    rows.push(
      ...picker.names.map((name, index) => ({
        ...line(
          span(index === cursor ? "› " : "  ", "accent"),
          span(name),
          ...(name === picker.active ? [span("  ✓", "positive")] : []),
        ),
        selected: index === cursor,
      })),
    );
  } else if (jump !== null) {
    title = "Jump to";
    hints = "↑↓ move · tab group · ⏎ open · esc";

    const columns = jumpColumns(jump.results, inner);
    let group = "";

    for (const [index, item] of jump.results.entries()) {
      if (item.group !== group) {
        group = item.group;
        rows.push(line(span(group, "muted")));
      }

      if (index === jump.index) cursor = rows.length;
      rows.push(jumpRow(item, state, jump.query, index === jump.index, now, columns));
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
      ...HELP.slice(0, writableHelp ? HELP.length : 13).map(([key, label]) =>
        line(...sized(line(span(key, "accent")), 13), span(label)),
      ),
    );
    rows.push(blank(), line(span("Pings", "heading")));
    rows.push(
      ...Object.values(PING_DISPLAY).map((entry) =>
        line(...sized(line(span(entry.glyph, entry.tone)), 3), span(entry.text)),
      ),
    );
  }

  const bodyRoom = Math.max(0, room - (jump === null ? 1 : 2));
  scroll =
    help === null
      ? windowStart(0, cursor, bodyRoom, rows.length)
      : Math.min(help, Math.max(0, rows.length - bodyRoom));

  const body = [
    ...(jump !== null ? [boxRow(blank(), size, "rule", "chip")] : []),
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

export function render(
  state: WatchState,
  now: number,
  wide: number,
  tall: number,
  picker?: ThemePicker,
): Frame {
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

  const blocked = state.connection === "signed-out";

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
      !isWide,
    );
  } else if (display === "agent") {
    feed = agentPane(state, now, feedWidth, room, !isWide);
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

  return popover(frame, state, now, width, height, picker);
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
