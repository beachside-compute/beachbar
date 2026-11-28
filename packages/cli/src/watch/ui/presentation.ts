import {
  age,
  baseOf,
  channelLabel,
  isDirectChannel,
  type Agent,
  type Task,
} from "@beachside-internal/beachbar-protocol";

import { cells, clip, flat, take } from "../cells";
import type { OverlayAction, WatchCommand } from "../commands";
import { SIGNED_OUT } from "../compact";
import { layoutFor, windowStart } from "../layout";
import { taskDetails, type PaneContent } from "../content";
import { author, clock, messageBody, plainSummary } from "../content-format";
import { blank, fit, line, paneHeader, span, wrap, type Line, type Span } from "../frame";
import { assignableAgents, draftKey, ownerActions, writable } from "../management";
import {
  activeSidebarKey,
  agentRecipient,
  agentProfile,
  agentRows,
  directLabel,
  holderSeen,
  needsYou,
  pingLabel,
  pings,
  selectedIndex,
  sidebarRows,
  staleByTime,
  taskRows,
  type JumpResult,
  type AgentRow,
  type Snapshot,
  type WatchState,
} from "../model";
import { PING_DISPLAY } from "../stacked";
import type { StyleRole } from "../theme";

export interface ThemePicker {
  names: readonly string[];
  active: string;
  index: number;
}

function sized(entry: Line, width: number, background?: StyleRole): Span[] {
  const { spans } = fit(entry, width);
  const used = spans.reduce((sum, part) => sum + cells(part.text), 0);
  const parts = [...spans, span(" ".repeat(width - used))];

  return background === undefined
    ? parts
    : parts.map((part) => ({ ...part, background: part.background ?? background }));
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

interface Hint {
  key: string;
  label: string;
  action?: WatchCommand;
  tone?: StyleRole;
}

function hintSpans(hints: readonly Hint[]): Span[] {
  return hints.flatMap(({ key, label, action, tone }, index) => [
    ...(index === 0 ? [] : [span("  ")]),
    { ...span(key, tone ?? "text"), bold: true, action },
    { ...span(` ${label}`, tone ?? "muted"), action },
  ]);
}

function hintsWidth(hints: readonly Hint[]): number {
  return hints.reduce(
    (total, { key, label }, index) => total + cells(key) + 1 + cells(label) + (index === 0 ? 0 : 2),
    0,
  );
}

const MOVE: Hint = { key: "↑↓", label: "move", action: { kind: "move", step: 1 } };
const OPEN: Hint = { key: "⏎", label: "open", action: { kind: "open" } };
const REPLY: Hint = { key: "r", label: "reply", action: { kind: "reply" } };
const NEW: Hint = { key: "n", label: "new", action: { kind: "compose" } };
const MESSAGE: Hint = { key: "n", label: "message", action: { kind: "compose" } };
const TASK: Hint = { key: "m", label: "task", action: { kind: "task-menu" } };
const JUMP: Hint = { key: "^K", label: "jump", action: { kind: "jump" } };
const FILTER: Hint = { key: "f", label: "filter", action: { kind: "filter" } };
const BACK: Hint = { key: "esc", label: "back", action: { kind: "escape" } };
const DISMISS: Hint = { key: "x", label: "dismiss", action: { kind: "dismiss-ping" } };
const CLOSE: Hint = { ...BACK, label: "close" };
const CANCEL: Hint = { ...BACK, label: "cancel" };
const HELP: Hint = { key: "?", label: "help", action: { kind: "help" } };
const MENU: Hint = { key: "h", label: "menu", action: { kind: "sidebar" } };
const FOCUS: Hint = { key: "tab", label: "focus", action: { kind: "focus", reverse: false } };

const CONTEXT_HINTS = {
  board: [],
  channel: [MOVE, OPEN, REPLY, NEW, JUMP],
  thread: [MOVE, REPLY, TASK, BACK, JUMP],
  pings: [MOVE, OPEN, REPLY, DISMISS, JUMP],
  tasks: [MOVE, OPEN, FILTER, TASK],
  sidebar: [MOVE, OPEN, JUMP],
  agent: [MOVE, OPEN, MESSAGE, JUMP],
} satisfies Record<string, Hint[]>;

function statusHints(state: WatchState, now: number, width: number, readOnly: boolean): Hint[] {
  const wide = layoutFor(width) !== "narrow";

  const context =
    (wide && state.focus === "sidebar") || state.screen === "agents" || state.screen === "channels"
      ? "sidebar"
      : state.screen === "thread" &&
          layoutFor(width) === "split" &&
          state.focus === "feed" &&
          state.threadFrom !== null
        ? state.threadFrom
        : state.screen;

  const hints: Hint[] = [
    ...(context === "agents" || context === "channels"
      ? CONTEXT_HINTS.sidebar
      : CONTEXT_HINTS[context]),
  ];

  const { snapshot } = state;
  const channel = state.channel?.name;

  if (context === "channel" && channel !== undefined && isDirectChannel(channel)) {
    hints.splice(hints.indexOf(NEW), 1);
  }

  if (context === "tasks" && snapshot !== null && !readOnly) {
    const rows = taskRows(snapshot, now, state.taskFilter);

    const task =
      rows[
        selectedIndex(
          state,
          rows.map(({ id }) => ({ key: `task:${id}` })),
        )
      ];

    if (task !== undefined) {
      const stale = staleByTime(task, snapshot, now);
      const actions = ownerActions({ ...task, stale }, snapshot.status);

      if (actions.includes("take")) {
        hints.splice(3, 0, {
          key: "t",
          label: stale ? "take over" : "take",
          action: { kind: "task-action", action: "take" },
        });
      } else if (task.state === "done" && actions.includes("reopen")) {
        hints.splice(3, 0, {
          key: "o",
          label: "reopen",
          action: { kind: "task-action", action: "reopen" },
        });
      }
    }
  }

  if (wide) hints.splice(2, 0, FOCUS);

  const canMessage = context !== "agent" || agentRecipient(state) !== null;

  const visible = hints
    .filter(
      (hint) =>
        (!readOnly ||
          !["reply", "compose", "task-action", "task-menu"].includes(hint.action?.kind ?? "")) &&
        (canMessage || hint !== MESSAGE),
    )
    .slice(0, 5);

  const count = context === "channel" ? (state.channel?.newCount ?? 0) : 0;

  if (count > 0)
    visible[visible.length - 1] = { ...MOVE, key: "↓", label: `${count} new`, tone: "ping" };

  return visible;
}

function narrowPriority(screen: WatchState["screen"], hint: Hint): boolean {
  switch (screen) {
    case "thread":
      return hint === REPLY || hint === BACK;
    case "pings":
      return hint === DISMISS;
    case "tasks":
      return hint.action?.kind === "task-action";
    default:
      return false;
  }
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

  const identity = status === undefined ? "" : ` ${status.me.name}`;
  const board = wide && status !== undefined ? ` on ${status.board.name}` : "";

  const mode = readOnly
    ? ` read-only (${status.board.archived ? "archived" : status.me.role})`
    : "";

  const connectionText = `${connection.dot} ${connection.label}`;
  const required = state.confirmation?.label ?? (readOnly ? "? help" : "");

  const gap = wide ? 1 : 2;

  const identityFits =
    required === "" ||
    cells(` ${connectionText}${identity}${board}${mode}${required}`) + gap <= width;

  const left = [
    span(" "),
    span(connectionText, connection.role),
    span(identity, "muted"),
    ...(identityFits ? [span(board, "muted")] : []),
    ...(readOnly ? [span(mode, "warn")] : []),
    ...(expiry !== null && expiry - now < 86_400_000
      ? [span(expiry <= now ? " · token expired" : ` · token ends in ${age(now, expiry)}`, "warn")]
      : []),
  ];

  const feedback = state.actionError ?? state.error;
  const notice = state.confirmation?.label ?? state.notice;
  const special = feedback ?? notice;

  const available = Math.max(
    0,
    width - left.reduce((sum, part) => sum + cells(part.text), 0) - gap,
  );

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
    return available < hintsWidth([CLOSE])
      ? line(...left)
      : splitLine(left, hintSpans([CLOSE]), width);
  }

  if (height < 24) return line(...left);

  const hints =
    form === undefined
      ? statusHints(state, now, width, readOnly)
      : [
          { key: "⏎", label: "send" },
          { key: "⇧⏎", label: "newline" },
          ...(form.action === "post" || form.action === "new"
            ? [{ key: "⇥", label: "task", action: { kind: "toggle-composer" } } satisfies Hint]
            : []),
          CANCEL,
        ];

  const help = form === undefined ? [HELP] : [];
  const visible: Hint[] = [];
  const narrow = !wide && form === undefined;
  const primary = narrow ? hints.filter((hint) => narrowPriority(state.screen, hint)) : [];

  const prioritized = narrow
    ? [...primary, MENU, ...hints.filter((hint) => !primary.includes(hint))]
    : hints;

  for (const hint of prioritized) {
    if (hintsWidth([...visible, hint, ...help]) > available) continue;

    if (visible.length + help.length >= 6) break;

    visible.push(hint);
  }

  if (form !== undefined && !visible.includes(CANCEL) && available >= hintsWidth([CANCEL])) {
    while (visible.length > 0 && hintsWidth([...visible, CANCEL]) > available) {
      visible.pop();
    }

    visible.push(CANCEL);
  }

  const order = narrow ? [...hints, MENU] : hints;
  const right = [...order.filter((hint) => visible.includes(hint)), ...help];

  return hintsWidth(right) > available ? line(...left) : splitLine(left, hintSpans(right), width);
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

  if (width < 22 || agent.name === snapshot.status.me.name) return meta;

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
        span(
          filter === undefined
            ? status?.board.archived
              ? "archived"
              : ""
            : String(entries.length),
          "muted",
        ),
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
      const field = splitLine([span("Jump to…", "muted")], [span("^K ", "muted")], width - 2);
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
          ...(slash < 0 ? [] : [span("└ ", "muted")]),
          span(dot, role),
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

export function agentContent(
  state: WatchState,
  now: number,
  width: number,
  narrow: boolean,
): PaneContent {
  const view = state.agent;
  const profile = agentProfile(state);
  const snapshot = state.snapshot;

  const content: PaneContent = {
    header: narrow ? [] : paneHeader(view === null ? "Agent" : `@${view.name}`, width),
    lines: [],
    anchors: new Map(),
  };

  if (profile !== undefined) {
    const identity = agentIdentity(profile, now, width, !narrow);

    if (narrow) content.lines.push(identity);
    else content.header[0] = identity;
  }

  const rows = agentRows(state);
  const selected = rows[selectedIndex(state, rows)]?.key;
  const focused = narrow || state.focus === "feed";
  const room = Math.max(1, width - 1);

  const sections = [
    ["holding", "Holding"],
    ["assigned", "Assigned"],
    ["message", "Recent"],
    ["sub-agent", "Sub-agents"],
  ] as const;

  for (const [kind, title] of sections) {
    const section = rows.filter((item) => item.kind === kind);

    if (section.length === 0 && kind !== "message") continue;

    if (content.lines.length > 0) content.lines.push(blank());

    content.lines.push({ ...line(span(` ${title}`, "heading")), layout: "section" });

    if (kind === "message") {
      if (view?.error) content.lines.push(line(span(` ${view.error}`, "error")));
      else if (view?.loading) content.lines.push(line(span(" Loading messages…", "muted")));
      else if (section.length === 0)
        content.lines.push(line(span(" No visible messages.", "muted")));
    }

    for (const [index, item] of section.entries()) {
      if (index > 0) content.lines.push(blank());

      const picked = item.key === selected;
      const bar = picked ? (focused ? "accent" : "muted") : undefined;
      const cards = agentCard(item, snapshot, now, room, narrow);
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
  }

  return content;
}

function agentIdentity(profile: Agent, now: number, width: number, showName: boolean): Line {
  const { dot, role } = AGENT_PRESENCE[profile.presence];

  const left = [
    span(` ${profile.role.toUpperCase()} `, "chip"),
    span(` ${dot}`, role),
    span(` ${profile.presence}`, "muted"),
  ];

  const right = [span(`seen ${age(profile.lastSeen, now)}`, "muted")];
  const metaWidth = [...left, ...right].reduce((total, part) => total + cells(part.text), 0);
  const name = clip(`@${profile.name}`, Math.max(0, width - metaWidth - 3));

  return splitLine(
    showName ? [span(" "), span(name, "heading"), span(" "), ...left] : left,
    right,
    width,
  );
}

function agentCard(
  item: AgentRow,
  snapshot: Snapshot | null,
  now: number,
  width: number,
  narrow: boolean,
): Line[] {
  switch (item.kind) {
    case "holding":
    case "assigned":
      return item.task === undefined || snapshot === null
        ? [line(span(`◆ #${item.target}`, "accent"))]
        : taskDetails(item.task, null, snapshot, now, width, narrow);
    case "message": {
      const { message } = item;
      const context = ` · #${item.target}  ${clock(message.createdAt, now)}`;
      const channel = clip(channelLabel(message.channel), Math.max(0, width - cells(context)));

      return [
        line(span(channel + context, "muted")),
        ...messageBody(message, snapshot?.status.me.name ?? "", width),
      ];
    }

    case "sub-agent": {
      const { profile } = item;
      const name = profile.name.slice(baseOf(profile.name).length + 1);
      const { dot, role } = AGENT_PRESENCE[profile.presence];
      const holding = profile.holding.map((id) => `#${id}`).join(" ");

      return [
        splitLine(
          [span("└ ", "muted"), span(`${dot} `, role), span(name, "heading")],
          holding === "" ? [] : [span(holding, "accent")],
          width,
        ),
      ];
    }
  }
}

type HelpEntry = readonly [key: string, label: string, tone?: StyleRole];

const HELP_MOVE: readonly HelpEntry[] = [
  ["↑↓ / j k", "Move or scroll"],
  ["PgUp / PgDn", "Move a page"],
  ["⏎", "Open the selection"],
  ["esc / ⌫", "Back or cancel"],
  ["tab / ⇧tab", "Cycle panes"],
  ["^K / /", "Jump anywhere"],
  ["space", "Next feed ping"],
  ["[ / ]", "Previous / next channel"],
  ["F5 / ^R", "Refresh"],
  ["q / ^C", "Quit"],
];

const HELP_ACT: readonly HelpEntry[] = [
  ["x", "Dismiss a ping"],
  ["y", "Copy selected message"],
  ["^T", "Switch theme"],
];

const OWNER_HELP: readonly HelpEntry[] = [
  ["r", "Reply to the selected message"],
  ["n / N", "Feed: new message / task"],
  ["n / d", "Agent: message / open DM"],
  ["C", "Create a channel"],
  ["t / m", "Take task / open task menu"],
  ["o / A", "Reopen or clear hold / reassign"],
  ["d", "Thread: delete selected message"],
  ["⇧⏎", "Composer newline"],
];

const HELP_SCREENS: readonly HelpEntry[] = [
  ["h", "Open sidebar"],
  ["p / T", "Pings / Tasks"],
  ["a / c", "Agents / Channels"],
  ["f / 1–3 / ←→", "Filter tasks"],
  ["?", "Toggle Help"],
];

function helpSection(title: string, entries: readonly HelpEntry[], width: number): Line[] {
  const widest = Math.max(...entries.map(([key]) => cells(key)));
  const keyColumn = Math.min(widest + 2, Math.max(1, Math.floor(width / 2)));

  return [
    ...wrap(title, width).map((text) => line(span(text, "heading"))),
    ...entries.flatMap(([key, label, tone = "accent"]) =>
      wrap(label, width - keyColumn).map((text, index) =>
        line(...sized(line(span(index === 0 ? key : "", tone)), keyColumn), span(text)),
      ),
    ),
  ];
}

export const HELP_COLUMN_GAP = 3;

function helpRows(state: WatchState, width: number, wide: boolean): OverlayRow[] {
  const status = state.snapshot?.status;
  const leftWidth = wide ? Math.floor((width - HELP_COLUMN_GAP) / 2) : width;
  const rightWidth = wide ? width - HELP_COLUMN_GAP - leftWidth : width;
  const actions = writable(status) ? [...HELP_ACT, ...OWNER_HELP] : HELP_ACT;

  const legend = Object.values(PING_DISPLAY).map(({ glyph, text, tone }): HelpEntry => [
    glyph,
    text,
    tone,
  ]);

  const left = [
    ...helpSection("Move and open", HELP_MOVE, leftWidth),
    blank(),
    ...helpSection("Act", actions, leftWidth),
  ];

  const right = [
    ...helpSection("Pings legend", legend, rightWidth),
    blank(),
    ...helpSection("Screens", HELP_SCREENS, rightWidth),
  ];

  const notice =
    status === undefined || status.me.role === "owner"
      ? []
      : [
          ...wrap("Use --board <name> to watch as yourself.", width).map((text) =>
            line(span(text, "warn")),
          ),
          blank(),
        ];

  const body = wide
    ? Array.from({ length: Math.max(left.length, right.length) }, (_, index) => ({
        line: left[index] ?? blank(),
        right: { leftWidth, line: right[index] ?? blank() },
      }))
    : [...left, blank(), ...right].map((line) => ({ line }));

  return [...notice.map((line) => ({ line })), ...body].map((row, index) => ({
    ...row,
    key: `help:${index}`,
  }));
}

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

function jumpMessageLabel(label: string, query: string, width: number): Span[] {
  const parts = highlighted(label, query);
  const length = parts.reduce((sum, part) => sum + cells(part.text), 0);

  if (length <= width) return parts;

  let room = width - cells("…");

  if (room < 0) return [];

  const visible: Span[] = [];

  for (const part of parts) {
    const [text, rest] = take(part.text, room);

    if (text !== "") visible.push({ ...part, text });

    if (rest !== "") break;

    room -= cells(text);
  }

  return [...visible, span("…")];
}

interface JumpColumns {
  total: number;
  id: number;
  status: number;
  person: number;
}

const JUMP_STATUS_WIDTH = 6;

function jumpPerson(task: Task): string {
  const name = (task.holder ?? task.assignee)?.split("/").at(-1);

  if (name === undefined) return "";

  return task.holder === null ? `for ${name}` : name;
}

function jumpColumns(results: readonly JumpResult[], total: number, narrow: boolean): JumpColumns {
  let id = 0;
  let person = 0;

  for (const { target } of results) {
    if (target.kind !== "thread" || target.task === undefined) continue;

    id = Math.max(id, cells(`#${target.task.id}`));

    if (!narrow) person = Math.max(person, cells(jumpPerson(target.task)));
  }

  // Reserve two cells each for the selection gutter and diamond, then two for the brief.
  const status = total >= id + 6 + JUMP_STATUS_WIDTH ? JUMP_STATUS_WIDTH : 0;

  return { total, id, status, person: Math.min(person, 16) };
}

function overlayChoice(entry: Line, selected: boolean): Line {
  return {
    ...entry,
    spans: [span(selected ? " " : "  "), ...entry.spans],
    selected,
    bar: selected ? "accent" : undefined,
  };
}

const JUMP_PLACEHOLDER = "#channel  @agent  #id  or words";

function jumpHints(width: number): Span[] {
  const hints: Hint[] = [];

  for (const hint of [MOVE, { ...FOCUS, key: "⇥", label: "group" }, OPEN]) {
    if (hintsWidth([...hints, hint, CLOSE]) <= width) hints.push(hint);
  }

  return hintSpans([...hints, CLOSE]);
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
    const { dot, role: tone } = AGENT_PRESENCE[agent?.presence ?? "away"];

    const role =
      agent?.role === "owner" || (agent?.role === "lead" && target.name !== "lead")
        ? agent.role.toUpperCase()
        : "";

    const name = label.flatMap((part, index) => {
      const parts = highlighted(part.text, query, part.role);

      return index === 0 ? parts.map((entry) => ({ ...entry, bold: true })) : [span(" "), ...parts];
    });

    const holding = agent?.holding[0];

    const details =
      holding === undefined ? [] : [span("holding ", "muted"), span(`#${holding}`, "accent")];

    const heading = [span(`${dot} `, tone), ...name];

    if (target.name === snapshot?.status.me.name) heading.push(span(" (you)", "muted"));

    if (role !== "") heading.push(span("  "), span(` ${role} `, "chip"));

    return overlayChoice(splitLine(heading, details, columns.total - 2), selected);
  }

  if (target.kind === "channel") {
    const direct = isDirectChannel(target.name);
    const channel = snapshot?.channels.find(({ name }) => name === target.name);

    const count =
      snapshot === null
        ? 0
        : pings(snapshot, state.cleared, now).filter(
            (ping) => ping.event !== undefined && ping.channel === target.name,
          ).length;

    const badge = count > 0 ? [span(` ${count} `, direct ? "muted" : "badge")] : [];

    const heading = [
      span(direct ? "» " : "# ", "muted"),
      ...highlighted(
        direct ? directLabel(target.name, snapshot?.status.me.name ?? "") : target.name,
        query,
      ),
      ...(direct || channel?.visibility !== "private" ? [] : [span(" private", "muted")]),
    ];

    return overlayChoice(splitLine(heading, badge, columns.total - 2), selected);
  }

  if (target.kind !== "thread" || target.task === undefined)
    return overlayChoice(line(...jumpMessageLabel(item.label, query, columns.total - 2)), selected);

  const task = target.task;
  const stale = snapshot === null ? task.stale : staleByTime(task, snapshot, now);
  const taskStatus = stale ? "stale" : task.state;

  const tone = stale
    ? "warn"
    : ({ open: "ping", taken: "positive", done: "info" } as const)[task.state];

  const id = `#${task.id}`;
  const personWidth = columns.person === 0 ? 0 : columns.person + 1;
  const briefWidth = columns.total - columns.status - personWidth - columns.id - 6;

  const label = [
    span("◆ ", tone),
    ...highlighted(id, query, "accent"),
    span(" ".repeat(columns.id - cells(id) + 1)),
    ...highlighted(clip(plainSummary(task.brief), Math.max(0, briefWidth)), query),
  ];

  const person = clip(jumpPerson(task), columns.person);

  const metadata =
    columns.status === 0
      ? []
      : [
          span(" ".repeat(columns.status - cells(taskStatus))),
          span(taskStatus, tone),
          span(" ".repeat(personWidth - cells(person)) + person, "muted"),
        ];

  return overlayChoice(splitLine(label, metadata, columns.total - 2), selected);
}

export interface OverlayRow {
  key: string;
  line: Line;
  action?: OverlayAction;
  right?: { leftWidth: number; line: Line };
}

export interface OverlayPresentation {
  title: string;
  width: number;
  top: number;
  rows: OverlayRow[];
  rowsHeight: number;
  scroll: number;
  footer: Line;
  input?: {
    kind: "composer" | "jump";
    key: string;
    label: string;
    placeholder: string;
    value: string;
  };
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

  const wide = layoutFor(width) !== "narrow";
  const panelWidth = jump !== null || help !== null ? (wide ? 88 : width) : 60;
  const size = width < 60 ? width : Math.min(width, picker === undefined ? panelWidth : 40);
  const top = Math.max(1, Math.floor(height * 0.15));
  const room = Math.max(0, height - top - 3);
  const inner = size - 4;
  const input = (jump !== null || create !== null) && room >= 2;
  const rows: OverlayRow[] = [];
  let title = "Watch help";
  let cursor = 0;
  let hints: Hint[] = [];

  if (picker !== undefined) {
    title = "Watch theme";
    hints = [MOVE, { key: "⏎", label: "apply" }, CLOSE];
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

    const columns = jumpColumns(jump.results, inner, !wide);
    let group = "";

    for (const [index, item] of jump.results.entries()) {
      if (item.group !== group) {
        group = item.group;
        rows.push(
          { key: `space:${group}`, line: blank() },
          { key: `group:${group}`, line: line(span(group, "muted")) },
        );
      }

      if (index === jump.index) cursor = rows.length;
      rows.push({
        key: item.key,
        action: { kind: "jump", key: item.key },
        line: jumpRow(item, state, jump.query, index === jump.index, now, columns),
      });
    }

    if (jump.query.trim() === "" && group === "Agents") {
      const shown = jump.results.filter((item) => item.group === "Agents").length;
      const others = (state.snapshot?.agents.length ?? 0) - shown;

      if (others > 0)
        rows.push({ key: "more:agents", line: line(span(`+${others} more`, "muted")) });
    }

    if (rows.length === 0) rows.push({ key: "empty", line: line(span("No matches", "muted")) });
  } else if (create !== null) {
    title = create.title;
    hints = [{ key: "⏎", label: "create" }, CANCEL];
  } else if (assign !== null) {
    title = `Reassign #${assign.id}`;
    hints = [MOVE, { key: "⏎", label: "select" }, CLOSE];
    const viewer = state.snapshot?.status.me.name ?? "";
    const agents = assignableAgents(state.snapshot?.agents ?? [], viewer);

    const task =
      state.snapshot?.tasks.find(({ id }) => id === assign.id) ??
      (state.thread?.task?.id === assign.id ? state.thread.task : null);

    rows.push({
      key: "anyone",
      action: { kind: "assignee", name: null },
      line: overlayChoice(line(span("anyone")), assign.index === 0),
    });

    for (const [index, { name }] of agents.entries()) {
      rows.push({
        key: `agent:${name}`,
        action: { kind: "assignee", name },
        line: overlayChoice(
          line(
            ...author(name, viewer),
            ...(name === viewer ? [span(" (you)", "muted")] : []),
            ...(name === task?.holder ? [span(" (holds it)", "muted")] : []),
          ),
          index + 1 === assign.index,
        ),
      });
    }

    cursor = assign.index;
  } else if (menu !== null) {
    title = plainSummary(menu.title);
    hints = [MOVE, { key: "⏎", label: "select" }, CLOSE];
    rows.push(
      ...menu.choices.map((choice, index) => ({
        key: `action:${choice.action}`,
        action: { kind: "task", action: choice.action, id: choice.id } as const,
        line: overlayChoice(line(span(choice.label)), index === menu.index),
      })),
    );
    cursor = menu.index;
  } else {
    rows.push(...helpRows(state, inner, wide));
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
    footer: line(
      ...(jump !== null
        ? jumpHints(inner)
        : help !== null
          ? hintSpans([{ ...MOVE, label: "scroll" }, CLOSE])
          : hintSpans(hints)),
    ),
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
