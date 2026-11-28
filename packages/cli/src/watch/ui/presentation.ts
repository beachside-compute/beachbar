import {
  age,
  channelLabel,
  isDirectChannel,
  type Agent,
  type Task,
} from "@beachside-internal/beachbar-protocol";

import { cells, clip, flat, take } from "../cells";
import { renderCompact, SIGNED_OUT, windowStart } from "../compact";
import { feedContent, pingContent, taskContent, threadContent, type PaneContent } from "../content";
import { author } from "../content-format";
import { blank, fit, line, paneHeader, span, wrap, type Line, type Span } from "../frame";
import { draftKey, writable, type Form } from "../management";
import {
  activeSidebarKey,
  agentProfile,
  agentRows,
  directRecipient,
  holderSeen,
  needsYou,
  orderedAgents,
  pingLabel,
  pings,
  selectedIndex,
  sidebarRows,
  staleByTime,
  type JumpResult,
  type Snapshot,
  type WatchState,
} from "../model";
import { PING_DISPLAY } from "../stacked";
import type { StyleRole } from "../theme";

export { wrap } from "../frame";

export type { Line, Span } from "../frame";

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

  const source = fit({ ...entry, spans: [...marker, ...entry.spans] }, width);
  const used = source.spans.reduce((sum, part) => sum + cells(part.text), 0);
  const parts = [...source.spans, span(" ".repeat(width - used))];
  const tone = entry.selected ? "cursor" : background;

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
  const indicator = sidebar || state.screen === "thread" ? "" : "▾";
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

function hintSpans(hints: readonly string[]): Span[] {
  return hints.flatMap((hint, index) => {
    const [key = "", ...label] = hint.split(" ");
    const scroll = key === "↓";

    const shortcut =
      key === "↑↓"
        ? { key: "down" }
        : key === "⏎"
          ? { key: "return" }
          : key === "⇧⏎"
            ? { key: "return", shift: true }
            : key === "⇥"
              ? { key: "tab" }
              : key === "^K"
                ? { key: "k", ctrl: true }
                : key === "esc"
                  ? { key: "escape" }
                  : scroll
                    ? { key: "down" }
                    : { key };

    return [
      ...(index === 0 ? [] : [span("  ")]),
      { ...span(key, scroll ? "ping" : "text"), bold: true, shortcut },
      ...(label.length === 0
        ? []
        : [{ ...span(` ${label.join(" ")}`, scroll ? "ping" : "muted"), shortcut }]),
    ];
  });
}

const CONTEXT_HINTS = {
  board: [],
  channel: ["↑↓ move", "⏎ open", "r reply", "n new", "^K jump"],
  thread: ["↑↓ move", "r reply", "m task", "esc back", "^K jump"],
  pings: ["↑↓ move", "⏎ open", "r reply", "x dismiss", "^K jump"],
  tasks: ["↑↓ move", "⏎ open", "t take", "m task", "f filter"],
  sidebar: ["↑↓ move", "⏎ open", "^K jump"],
  agent: ["↑↓ move", "⏎ open", "n message", "^K jump"],
} as const;

function statusHints(state: WatchState, width: number, readOnly: boolean): string[] {
  const wide = width >= 100;

  const context =
    (wide && state.focus === "sidebar") || state.screen === "agents" || state.screen === "channels"
      ? "sidebar"
      : state.screen === "thread" &&
          width >= 150 &&
          state.focus === "feed" &&
          state.threadFrom !== null
        ? state.threadFrom
        : state.screen;

  const hints: string[] = [
    ...(context === "agents" || context === "channels"
      ? CONTEXT_HINTS.sidebar
      : CONTEXT_HINTS[context]),
  ];

  if (wide) {
    hints.splice(2, 0, "tab focus");
  } else {
    if (hints[0] === "↑↓ move") hints[0] = "↑↓";

    if (state.screen !== "thread" && state.screen !== "sidebar") hints[hints.length - 1] = "h menu";
  }

  const visible = (readOnly ? hints.filter((hint) => !/^(r|n|t|m) /.test(hint)) : hints).slice(
    0,
    5,
  );

  const count = context === "channel" ? (state.channel?.newCount ?? 0) : 0;

  if (count > 0) visible[visible.length - 1] = `↓ ${count} new`;

  return visible;
}

export function statusBar(
  state: WatchState,
  now: number,
  width: number,
  height: number,
  wide: boolean,
  picker?: ThemePicker,
): Line {
  const status = state.snapshot?.status;
  const connection = CONNECTION[state.connection];

  if (state.connection === "signed-out") {
    return line(span(cells(SIGNED_OUT[0]) <= width ? SIGNED_OUT[0] : SIGNED_OUT[1], "error"));
  }

  const readOnly = status !== undefined && !writable(status);
  const expiry = status?.me.tokenExpiresAt ?? null;

  const identity =
    status === undefined
      ? ""
      : wide
        ? ` ${status.me.name} on ${status.board.name}`
        : ` ${status.me.name}`;

  const left = [
    span(" "),
    span(wide ? `${connection.dot} ${connection.label}` : connection.dot, connection.role),
    span(identity, "muted"),
    ...(readOnly
      ? [span(` read-only (${status.board.archived ? "archived" : status.me.role})`, "warn")]
      : []),
    ...(expiry !== null && expiry - now < 86_400_000
      ? [span(expiry <= now ? " · token expired" : ` · token ends in ${age(now, expiry)}`, "warn")]
      : []),
  ];

  const feedback = state.actionError ?? state.error;
  const notice = state.confirmation?.label ?? state.notice;
  const special = feedback ?? notice;
  const available = Math.max(0, width - left.reduce((sum, part) => sum + cells(part.text), 0) - 1);
  const form = state.action?.kind === "input" ? state.action.form : undefined;

  if (special !== null) {
    const tone = feedback !== null ? "error" : state.confirmation !== null ? "warn" : "positive";

    return splitLine(left, [span(clip(special, available), tone)], width);
  }

  const overlayOpen =
    picker !== undefined ||
    state.jump !== null ||
    state.helpScroll !== null ||
    state.assign !== null ||
    state.action?.kind === "menu" ||
    form?.action === "createChannel";

  if (overlayOpen) {
    return available < cells("esc close")
      ? line(...left)
      : splitLine(left, hintSpans(["esc close"]), width);
  }

  if (height < 24) return line(...left);

  const hints =
    form === undefined
      ? statusHints(state, width, readOnly)
      : [
          "⏎ send",
          "⇧⏎ newline",
          ...(form.action === "post" || form.action === "new" ? ["⇥ task"] : []),
          "esc cancel",
        ];

  const help = form === undefined ? ["? help"] : [];
  const visible: string[] = [];

  for (const hint of hints) {
    if (cells([...visible, hint, ...help].join("  ")) > available) break;

    visible.push(hint);
  }

  if (form !== undefined && !visible.includes("esc cancel") && available >= cells("esc cancel")) {
    while (visible.length > 0 && cells([...visible, "esc cancel"].join("  ")) > available) {
      visible.pop();
    }

    visible.push("esc cancel");
  }

  const right = [...visible, ...help];

  return cells(right.join("  ")) > available
    ? line(...left)
    : splitLine(left, hintSpans(right), width);
}

const AGENT_PRESENCE: Record<Agent["presence"], { dot: string; role: StyleRole }> = {
  online: { dot: "●", role: "positive" },
  idle: { dot: "◐", role: "warn" },
  away: { dot: "○", role: "muted" },
};

function sidebarAgentMeta(agent: Agent, snapshot: Snapshot, now: number, width: number): Span[] {
  const tag =
    agent.role === "owner" ? "OWNER" : agent.role === "lead" && agent.name !== "lead" ? "LEAD" : "";

  const meta = tag === "" ? [] : [span(tag, "chip")];
  const holding = agent.holding[0];

  if (holding === undefined) return meta;

  if (meta.length > 0) meta.push(span(" "));

  meta.push(span(`#${holding}`, "accent"));

  if (width < 22) return meta;

  const task = snapshot.tasks.find((entry) => entry.id === holding);
  const window = snapshot.status.board.settings.staleMinutes * 60_000;
  const seen = task === undefined ? null : holderSeen(task, snapshot);

  const warn =
    task?.state === "taken" &&
    (staleByTime(task, snapshot, now) ||
      (window > 0 && seen !== null && window - (now - seen) <= 180_000));

  meta.push(span(` ${age(agent.lastSeen, now)}`, warn ? "warn" : "muted"));

  return meta;
}

export function sidebarContent(
  state: WatchState,
  now: number,
  width: number,
  filter?: "agents" | "channels",
  topHasTitle = false,
): PaneContent {
  const snapshot = state.snapshot;
  const status = snapshot?.status;
  const active = activeSidebarKey(state);
  const all = sidebarRows(state);

  const entries =
    filter === "agents"
      ? all.filter((row) => row.kind === "agent")
      : filter === "channels"
        ? all.filter((row) => row.kind === "channel" || row.kind === "direct")
        : all;

  const found = snapshot === null ? [] : pings(snapshot, state.cleared, now);
  const pending = new Map<string, number>();

  for (const ping of found) {
    if (ping.event !== undefined && ping.channel != null) {
      pending.set(ping.channel, (pending.get(ping.channel) ?? 0) + 1);
    }
  }

  const tasks = snapshot?.tasks.filter((task) => needsYou(task, snapshot, now)).length ?? 0;

  const title =
    filter === "agents"
      ? "Agents"
      : filter === "channels"
        ? "Channels"
        : (status?.board.name ?? "beachbar");

  const heading = topHasTitle
    ? []
    : paneHeader(
        title,
        width,
        "",
        filter === undefined ? (status?.board.archived ? "archived" : "") : String(entries.length),
      );

  const body: Line[] = [];
  const anchors = new Map<string, number>();
  const headings = { channel: "Channels", direct: "Direct", agent: "Agents" };
  let previous = "";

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

    const focused =
      filter === undefined
        ? state.focus === "sidebar" || state.screen === "sidebar"
        : state.focus !== "sidebar" || topHasTitle;

    const cursor = selected && focused;
    const bar = cursor ? "accent" : row.key === active ? "muted" : undefined;
    const lead = bar === undefined ? " " : "";
    const rowWidth = width - (bar === undefined ? 0 : 1);

    let entry = line(span(`${lead}${row.label}`));

    if (row.kind === "jump" && width >= 5) {
      const field = splitLine([span(" Jump to…", "muted")], [span("^K ", "muted")], width - 2);
      entry = line(...(bar === undefined ? [span(" ")] : []), ...sized(field, width - 2, "chip"));
    }

    if (row.kind === "pings" || row.kind === "tasks") {
      const count = row.kind === "pings" ? found.length : tasks;

      const show = row.kind === "pings" && snapshot?.more;

      const badge =
        row.kind === "pings" && snapshot !== null ? pingLabel(snapshot, count) : String(count);

      entry = splitLine(
        [span(`${lead}${row.kind === "pings" ? "@" : "◆"} ${row.label}`, "heading")],
        count > 0 || show ? [span(` ${badge} `, "badge")] : [],
        rowWidth,
      );
    }

    if (row.kind === "channel" || row.kind === "direct") {
      const count = pending.get(row.channel.name) ?? 0;

      const privacy =
        row.kind === "channel" && row.channel.visibility === "private" ? " private" : "";

      entry = splitLine(
        [
          span(`${lead}${row.kind === "direct" ? "» " : "# "}${row.label.replace(/^#/, "")}`),
          span(privacy, "muted"),
        ],
        count > 0 ? [span(` ${count} `, row.kind === "direct" ? "muted" : "badge")] : [],
        rowWidth,
      );
    }

    if (row.kind === "agent" && snapshot !== null) {
      const agent = row.agent;
      const slash = agent.name.indexOf("/");
      const { dot, role } = AGENT_PRESENCE[agent.presence];
      const self = agent.name === status?.me.name;

      entry = splitLine(
        [
          span(lead),
          span(dot, role),
          ...(slash < 0 ? [] : [span(" └", "muted")]),
          span(slash < 0 ? ` ${agent.name}` : ` ${agent.name.slice(slash + 1)}`),
          ...(self ? [span(" (you)", "muted")] : []),
        ],
        sidebarAgentMeta(agent, snapshot, now, rowWidth),
        rowWidth,
      );
    }

    anchors.set(row.key, body.length);
    body.push({ ...entry, selected: cursor, bar });
  }

  return { header: heading, lines: body, anchors };
}

function sidebar(
  state: WatchState,
  now: number,
  width: number,
  height: number,
  filter?: "agents" | "channels",
  topHasTitle = false,
): Pane {
  const content = sidebarContent(state, now, width, filter, topHasTitle);
  const index = filter === undefined ? state.sidebarIndex : state.selectedIndex;
  const key = [...content.anchors.keys()][index];
  const selectedLine = key === undefined ? 0 : (content.anchors.get(key) ?? 0);
  const room = Math.max(0, height - content.header.length);
  const scroll = windowStart(0, selectedLine, room, content.lines.length);

  return {
    lines: [...content.header, ...content.lines.slice(scroll, scroll + room)].slice(0, height),
    scroll,
  };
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

  const initialScroll =
    content.landingLine === undefined
      ? previousScroll
      : Math.max(0, content.landingLine - Math.floor(room / 3));

  const offset = content.end ? end : Math.min(end, initialScroll);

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

export function agentContent(
  state: WatchState,
  now: number,
  width: number,
  narrow: boolean,
): PaneContent {
  const view = state.agent;
  const profile = agentProfile(state);

  const detail =
    profile === undefined
      ? ""
      : `${profile.presence} · last seen ${age(profile.lastSeen, now)} ago`;

  const content: PaneContent = {
    header: paneHeader(narrow ? "" : (view?.name ?? "Agent"), width, detail),
    lines: [],
    anchors: new Map(),
  };

  if (view?.error) content.lines.push(line(span(` ${view.error}`, "error")));

  const rows = agentRows(state);
  const selected = selectedIndex(state, rows);
  const focused = narrow || state.focus === "feed";
  let section = "";

  for (const [index, item] of rows.entries()) {
    const nextSection = item.kind === "holding" ? "Holding" : "Activity";

    if (section !== nextSection) {
      content.lines.push(line(span(` ${nextSection}`, "heading")));
      section = nextSection;
    }

    const picked = index === selected;
    const bar = picked ? (focused ? "accent" : "muted") : undefined;
    let cards: Line[];

    if (item.kind === "holding") {
      cards = [
        line(span(`◆ #${item.target} `, "positive"), span(flat(item.task?.brief ?? "Held task"))),
      ];
    } else if (item.kind === "message") {
      const { message } = item;

      cards = [
        line(span(`#${item.target} `, "accent"), span(flat(message.body))),
        line(
          span(`${channelLabel(message.channel)} · ${age(message.createdAt, now)} ago`, "muted"),
        ),
      ];
    } else {
      cards = [line(span(view?.loading ? "Loading messages…" : "More messages · ⏎ load", "muted"))];
    }

    content.anchors.set(item.key, content.lines.length);
    content.lines.push(
      ...cards.map((card): Line => ({
        ...card,
        spans: bar === undefined ? [span(" "), ...card.spans] : card.spans,
        bar,
        selected: picked && focused,
      })),
    );
  }

  if (view?.loading && view.next === null)
    content.lines.push(line(span(" Loading messages…", "muted")));
  else if ((view?.messages.length ?? 0) === 0)
    content.lines.push(line(span(" No visible messages.", "muted")));

  return content;
}

function agentPane(
  state: WatchState,
  now: number,
  width: number,
  height: number,
  narrow: boolean,
  dock?: Dock,
): Pane {
  const content = agentContent(state, now, width, narrow);
  const rows = Array.from(content.anchors.keys(), (key) => ({ key }));
  const selection = rows[selectedIndex(state, rows)]?.key ?? null;

  return contentPane(content, state, height, selection, dock);
}

const HELP: readonly [string, string][] = [
  ["↑↓ / j k", "Move or scroll"],
  ["PgUp / PgDn", "Move a page"],
  ["⏎", "Open the selection"],
  ["esc / ⌫", "Back or cancel"],
  ["tab / ⇧tab", "Cycle panes"],
  ["^K / /", "Jump to a result"],
  ["h", "Open sidebar"],
  ["p / T", "Pings / Tasks"],
  ["f / 1–3 / ←→", "Filter tasks"],
  ["space", "Next feed ping"],
  ["[ / ]", "Previous / next channel"],
  ["a / c", "Agents / Channels"],
  ["x", "Dismiss a ping"],
  ["F5 / ^R", "Refresh"],
  ["q / ^C", "Quit"],
  ["^T", "Switch theme"],
];

const OWNER_HELP: readonly [string, string][] = [
  ["r / n / N", "Reply / new message / new task"],
  ["n / d", "Message agent / open DM"],
  ["C", "Create a channel"],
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

  return task.holder === null ? `for ${name}` : name;
}

function jumpColumns(results: readonly JumpResult[], total: number, narrow: boolean): JumpColumns {
  let brief = 0;
  let person = 0;

  for (const { target } of results) {
    if (target.kind !== "thread" || target.task === undefined) continue;

    brief = Math.max(brief, cells(`▌ ◆ #${target.task.id}`) + 4);

    if (!narrow) person = Math.max(person, cells(jumpPerson(target.task)) + 2);
  }

  const status = cells("taken");
  const room = total - brief - status;

  if (brief === 0 || room < 0) return { total, status: 0, person: 0 };

  return { total, status, person: Math.min(person, Math.floor(total / 3), room) };
}

function overlayChoice(entry: Line, selected: boolean): Line {
  return {
    ...entry,
    spans: [span(selected ? " " : "  "), ...entry.spans],
    selected,
    bar: selected ? "accent" : undefined,
  };
}

function overlayBackdrop(parts: Span[], sidebarWidth: number): Span[] {
  let column = 0;

  return parts.map((part) => {
    const base = column < sidebarWidth ? "surface" : undefined;
    const background = part.background === "cursor" ? base : part.background;

    column += cells(part.text);

    return { ...part, background, dim: true };
  });
}

const JUMP_PLACEHOLDER = "#channel  @agent  #id  or words";

function jumpHints(width: number): Span[] {
  const close = "esc close";
  const hints: string[] = [];

  for (const hint of ["↑↓ move", "⇥ group", "⏎ open"]) {
    if (cells([...hints, hint, close].join("  ")) <= width) hints.push(hint);
  }

  return hintSpans([...hints, close]);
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

  if (target.kind === "agent") {
    const label = author(target.name, snapshot?.status.me.name ?? "");
    const agent = snapshot?.agents.find(({ name }) => name === target.name);

    const quiet =
      agent !== undefined && agent.holding.length > 0 && now - agent.lastSeen >= 15 * 60_000;

    const online = agent?.presence === "online";
    const dot = quiet ? "◐" : online ? "●" : "○";
    const tone = quiet ? "warn" : online ? "positive" : "muted";

    const role =
      agent?.role === "owner" || (agent?.role === "lead" && target.name !== "lead")
        ? agent.role.toUpperCase()
        : "";

    const name = label.flatMap((part, index) => [
      ...(index === 0 ? [] : [span(" ")]),
      ...highlighted(part.text, query, part.role),
    ]);

    const details = agent?.holding.length
      ? [
          span(
            clip(
              `holding ${agent.holding.map((id) => `#${id}`).join(" ")}`,
              Math.floor(columns.total / 2),
            ),
            quiet ? "warn" : "muted",
          ),
        ]
      : [];

    const heading = [span(`${dot} `, tone), ...name];

    if (role !== "") heading.push(span("  "), span(` ${role} `, "chip"));

    return overlayChoice(splitLine(heading, details, columns.total - 2), selected);
  }

  if (target.kind === "channel" && snapshot !== null) {
    const count = pings(snapshot, state.cleared, now).filter(
      ({ channel }) => channel === target.name,
    ).length;

    const badge = count > 0 ? [span(` ${count} `, "badge")] : [];

    return overlayChoice(
      splitLine(highlighted(item.label, query), badge, columns.total - 2),
      selected,
    );
  }

  if (target.kind !== "thread" || target.task === undefined)
    return overlayChoice(line(...highlighted(item.label, query)), selected);

  const task = target.task;
  const stale = snapshot === null ? task.stale : staleByTime(task, snapshot, now);
  const taskStatus = stale ? "stale" : task.state;

  const tone = stale
    ? "warn"
    : ({ open: "ping", taken: "positive", done: "info" } as const)[task.state];

  const detailsWidth = columns.status + columns.person;
  const diamond = span("◆ ", tone);
  const briefWidth = columns.total - detailsWidth - 2 - cells(diamond.text);

  const label = [
    diamond,
    ...highlighted(clip(flat(item.label), Math.max(0, briefWidth - 1)), query),
  ];

  const person = clip(jumpPerson(task), Math.max(0, columns.person - 2));

  const metadata =
    columns.status === 0
      ? []
      : [
          span(" ".repeat(columns.status - cells(taskStatus))),
          span(taskStatus, tone),
          span(" ".repeat(columns.person - cells(person)) + person, "muted"),
        ];

  return overlayChoice(splitLine(label, metadata, columns.total - 2), selected);
}

export interface OverlayRow {
  key: string;
  line: Line;
}

export interface OverlayPresentation {
  title: string;
  width: number;
  top: number;
  rows: OverlayRow[];
  rowsHeight: number;
  scroll: number;
  footer: Line;
  input?: Pick<Input, "kind" | "key" | "label" | "placeholder" | "value">;
}

/** Logical overlay content. OpenTUI supplies the box, viewport and editor geometry. */
export function presentOverlay(
  state: WatchState,
  now: number,
  width: number,
  height: number,
  picker?: ThemePicker,
): OverlayPresentation | null {
  const jump = picker === undefined ? state.jump : null;
  const menu = picker === undefined && state.action?.kind === "menu" ? state.action : null;
  const help = picker === undefined ? state.helpScroll : null;
  const assign = picker === undefined ? state.assign : null;

  const create =
    picker === undefined &&
    state.action?.kind === "input" &&
    state.action.form.action === "createChannel"
      ? state.action.form
      : null;

  if (
    picker === undefined &&
    jump === null &&
    menu === null &&
    help === null &&
    assign === null &&
    create === null
  ) {
    return null;
  }

  if (width < 6 || height < 5) return null;

  const size = Math.min(width, picker !== undefined ? 40 : jump !== null ? 88 : 60);
  const top = Math.max(1, Math.floor(height * 0.15));
  const room = Math.max(0, height - top - 3);
  const inner = size - 4;
  const input = (jump !== null || create !== null) && room >= 2;
  const rows: OverlayRow[] = [];
  let title = "Watch help";
  let cursor = 0;
  let hints = "esc close · ↑↓ scroll";

  if (picker !== undefined) {
    title = "Watch theme";
    hints = "↑↓ move · ⏎ apply · esc";
    cursor = picker.index;
    rows.push(
      ...picker.names.map((name, index) => ({
        key: `theme:${name}`,
        line: overlayChoice(
          line(span(name), ...(name === picker.active ? [span("  ✓", "positive")] : [])),
          index === cursor,
        ),
      })),
    );
  } else if (jump !== null) {
    title = "Jump to";

    const columns = jumpColumns(jump.results, inner, width < 100);
    let group = "";

    for (const [index, item] of jump.results.entries()) {
      if (item.group !== group) {
        group = item.group;
        rows.push({ key: `group:${group}`, line: line(span(group, "muted")) });
      }

      if (index === jump.index) cursor = rows.length;
      rows.push({
        key: item.key,
        line: jumpRow(item, state, jump.query, index === jump.index, now, columns),
      });
    }

    if (rows.length === 0) rows.push({ key: "empty", line: line(span("No matches", "muted")) });
  } else if (create !== null) {
    title = create.title;
    hints = "⏎ create · esc cancel";
  } else if (assign !== null) {
    title = `Reassign #${assign.id}`;
    hints = "↑↓ move · ⏎ select · esc";

    const names = [
      "anyone",
      ...orderedAgents(state.snapshot?.agents ?? []).map(({ name }) => name),
    ];

    rows.push(
      ...names.map((name, index) => ({
        key: index === 0 ? "anyone" : `agent:${name}`,
        line: overlayChoice(line(span(name)), index === assign.index),
      })),
    );
    cursor = assign.index;
  } else if (menu !== null) {
    title = menu.title;
    hints = "↑↓ move · ⏎ select · esc";
    rows.push(
      ...menu.choices.map((choice, index) => ({
        key: `action:${choice.action}`,
        line: overlayChoice(line(span(choice.label)), index === menu.index),
      })),
    );
    cursor = menu.index;
  } else {
    const status = state.snapshot?.status;
    const writableHelp = writable(status);
    const helpRows: Line[] = [];

    if (status !== undefined && status.me.role !== "owner") {
      helpRows.push(
        ...wrap("Use --board <name> to watch as yourself.", inner).map((text) =>
          line(span(text, "warn")),
        ),
        blank(),
      );
    }

    const keyWidth = Math.min(13, Math.max(1, Math.floor(inner / 3)));
    helpRows.push(
      ...(writableHelp ? [...HELP, ...OWNER_HELP] : HELP).flatMap(([key, label]) =>
        wrap(label, Math.max(1, inner - keyWidth)).map((text, index) =>
          line(...sized(line(span(index === 0 ? key : "", "accent")), keyWidth), span(text)),
        ),
      ),
    );
    helpRows.push(blank(), line(span("Pings", "heading")));
    helpRows.push(
      ...Object.values(PING_DISPLAY).map((entry) =>
        line(...sized(line(span(entry.glyph, entry.tone)), 3), span(entry.text)),
      ),
    );
    rows.push(...helpRows.map((entry, index) => ({ key: `help:${index}`, line: entry })));
  }

  const bodyRoom = Math.max(0, room - (input ? 2 : 1));

  const scroll =
    help === null
      ? windowStart(0, cursor, bodyRoom, rows.length)
      : Math.min(help, Math.max(0, rows.length - bodyRoom));

  const result: OverlayPresentation = {
    title,
    width: size,
    top,
    rows,
    rowsHeight: Math.min(rows.length, bodyRoom),
    scroll,
    footer: line(...(jump === null ? [span(hints, "muted")] : jumpHints(inner))),
  };

  if (jump !== null && input) {
    result.input = {
      kind: "jump",
      key: "jump",
      label: "Jump to",
      placeholder: JUMP_PLACEHOLDER,
      value: jump.query,
    };
  }

  if (create !== null && input) {
    const key = draftKey(create);
    result.input = {
      kind: "composer",
      key,
      label: title,
      placeholder: "Channel name",
      value: state.drafts.get(key) ?? "",
    };
  }

  return result;
}

function popover(
  frame: Frame,
  state: WatchState,
  now: number,
  width: number,
  height: number,
  picker?: ThemePicker,
): Frame {
  const card = presentOverlay(state, now, width, height, picker);

  if (card === null) return frame;

  const result = { ...frame };
  delete result.input;

  const sidebarWidth = width >= 100 ? SIDEBAR_WIDTH : 0;
  result.lines = frame.lines.map((entry, index) =>
    index === frame.lines.length - 1
      ? entry
      : { ...entry, spans: overlayBackdrop(entry.spans, sidebarWidth) },
  );

  const size = card.width;
  const left = Math.floor((width - size) / 2);
  const input = card.input;

  const body = card.rows
    .slice(card.scroll, card.scroll + card.rowsHeight)
    .map((item) => boxRow(item.line, size, "rule"));

  if (input !== undefined) {
    const jump = input.kind === "jump";
    const underlay = jump && input.value === "" ? line(span(input.placeholder, "chip")) : blank();

    body.unshift(boxRow(underlay, size, "rule", jump ? "chip" : "text"));
    result.input = { ...input, top: card.top + 1, left: left + 2, width: size - 4, height: 1 };
  }

  body.push(boxRow(card.footer, size, "rule"));
  overlay(
    result.lines,
    [boxEdge(size, card.title, false, "rule"), ...body, boxEdge(size, "", true, "rule")],
    card.top,
    left,
    size,
    width,
  );

  if (state.helpScroll !== null && picker === undefined) result.scroll = card.scroll;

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
    const threadWidth = Math.max(1, (split ? THREAD_WIDTH : feedWidth) - 1);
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
    const agentForm = form?.action === "dm" ? form : !split ? replyForm : undefined;

    feed = agentPane(
      state,
      now,
      feedWidth,
      room,
      !isWide,
      agentForm === undefined
        ? undefined
        : composer(state, feedWidth, room, "thread", agentForm, blocked),
    );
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
        : composer(
            state,
            feedWidth,
            room,
            "channel",
            feedForm,
            blocked || thirdPartyDm || (split && state.focus !== "feed" && feedForm === undefined),
          );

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
    line(...sized(statusBar(state, now, width, height, isWide, picker), width, "surface")),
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

export { frameText } from "../view";
