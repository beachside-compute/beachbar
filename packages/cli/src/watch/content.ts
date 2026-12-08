import {
  type BoardEvent,
  GuardDetail,
  type Message,
  type Task,
  type ThreadSummary,
  age,
  baseOf,
  guardFindings,
  isDirectChannel,
} from "@beachside-internal/beachbar-protocol";

import { cli } from "../naming";
import type { WatchCommand } from "./commands";
import { cells, clip, flat } from "./cells";
import {
  author,
  authorLine,
  bodyLines,
  clock,
  dayChanged,
  dayName,
  messageBody,
  plainSummary,
  resultRole,
  rule,
} from "./content-format";
import { type Line, type Span, blank, fit, line, paneHeader, span } from "./frame";
import { deletableMessage, ownerActions, writable } from "./management";
import {
  type Activity,
  type Ping,
  type PingKind,
  type Snapshot,
  type WatchState,
  TASK_FILTERS,
  activityFrom,
  canShowWatchEvent,
  directRecipient,
  holderSeen,
  pendingFeedTargets,
  pingLabel,
  pings,
  selectedIndex,
  staleByTime,
  taskGroup,
  taskRows,
  watchChannelLabel,
} from "./model";
import { PING_DISPLAY } from "./stacked";
import type { StyleRole } from "./theme";

export interface PaneContent {
  header: Line[];
  lines: Line[];
  anchors: Map<string, number>;
  starts?: number[];
  footer?: Line[];
  end?: boolean;
  landingLine?: number;
}

function pane(title: string, width: number, context = "", meta?: Span): PaneContent {
  return {
    header: paneHeader(title, width, context, meta),
    lines: [],
    anchors: new Map(),
  };
}

function inset(text: string, role: StyleRole = "muted"): Line {
  return line(span(" "), span(text, role));
}

function endAligned(left: Line, right: Span, width: number): Line {
  const room = width - cells(right.text);

  if (room <= 2) return left;

  const fitted = fit(left, room - 2).spans;
  const used = fitted.reduce((sum, part) => sum + cells(part.text), 0);

  return line(...fitted, span(" ".repeat(room - used)), right);
}

function separate(content: PaneContent): void {
  if (content.lines.length > 0) content.lines.push(blank());
}

/** Conversation cards reserve one cell for an optional pending-ping marker. */
function card(
  content: PaneContent,
  lines: Line[],
  key: string,
  {
    selected,
    focused,
    pending = false,
  }: {
    selected: boolean;
    focused: boolean;
    pending?: boolean;
  },
): void {
  content.anchors.set(key, content.lines.length);

  const bar = pending ? "ping" : selected ? (focused ? "accent" : "muted") : undefined;

  for (const row of lines) {
    const entry = { ...row, selected: selected && focused };
    content.lines.push(
      bar === undefined ? { ...entry, spans: [span(" "), ...row.spans] } : { ...entry, bar },
    );
  }
}

function plural(count: number, noun: string, many = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : many}`;
}

function chip(text: string): Span {
  return span(` ${clip(flat(text), 22)} `, "chip");
}

function identityChip(label: string, name: string): Span {
  const base = baseOf(name);
  const suffix = name === base ? name : name.slice(base.length + 1);

  return chip(`${label}=${suffix}`);
}

function actionHint(key: string, label: string, action: WatchCommand): Span[] {
  return [
    { ...span(key), bold: true, action },
    { ...span(` ${label}`, "muted"), action },
  ];
}

function taskState(task: Task, snapshot: Snapshot, now: number): StyleRole {
  switch (task.state) {
    case "open":
      return "ping";
    case "done":
      return "info";
    case "taken":
      return staleByTime(task, snapshot, now) ? "warn" : "positive";
  }
}

function takeover(
  task: Task,
  snapshot: Snapshot,
  now: number,
  width: number,
  narrow: boolean,
): Line[] {
  const window = snapshot.status.board.settings.staleMinutes * 60_000;

  if (task.state !== "taken" || window <= 0) return [];

  const last = holderSeen(task, snapshot) ?? now;
  const remaining = window - (now - last);

  if (staleByTime(task, snapshot, now)) {
    const meta = line(span(`stale ${Math.max(0, Math.floor((now - last) / 60_000))}m`, "warn"));

    if (!ownerActions({ ...task, stale: true }, snapshot.status).includes("take")) return [meta];

    return [
      endAligned(
        meta,
        { ...span("t take over", "muted"), action: { kind: "task-action", action: "take" } },
        width,
      ),
    ];
  }

  const size = narrow ? 11 : 15;
  const filled = Math.max(0, Math.min(size, Math.round((remaining / window) * size)));
  const minutes = Math.ceil(remaining / 60_000);

  return [
    line(
      span("takeover ", "muted"),
      span("▰".repeat(filled), remaining < 180_000 ? "warn" : "positive"),
      span("▱".repeat(size - filled), "rule"),
      span(`  in ${minutes}m if quiet`, "muted"),
    ),
  ];
}

function taskChips(task: Task, snapshot: Snapshot, now: number, width: number): Line {
  const role = taskState(task, snapshot, now);
  const state = role === "warn" ? "stale" : task.state;
  const labels = [span(`◆ #${task.id} `, role), chip(`state=${state}`)];

  if (task.state === "taken" && task.holder !== null) {
    labels.push(span(" "), identityChip("holder", task.holder));
  }

  if (task.assignee !== null) labels.push(span(" "), identityChip("for", task.assignee));

  if (task.state !== "open" || !ownerActions(task, snapshot.status).includes("take"))
    return line(...labels);

  return endAligned(
    line(...labels),
    { ...span("t take", "muted"), action: { kind: "task-action", action: "take" } },
    width,
  );
}

export function taskDetails(
  task: Task,
  message: Message | null,
  snapshot: Snapshot,
  now: number,
  width: number,
  narrow: boolean,
): Line[] {
  const lines = [taskChips(task, snapshot, now, width)];
  const viewer = snapshot.status.me.name;

  if (message?.deleted) {
    lines.push(line(span("(deleted)", "muted")));
  } else {
    const brief = (message?.body ?? task.brief).trim();
    const done = /(?:^|\s)Done when:\s*/iu.exec(brief);

    lines.push(
      ...bodyLines(done === null ? brief : brief.slice(0, done.index).trimEnd(), viewer, width),
    );

    if (done !== null) {
      const condition = plainSummary(brief.slice(done.index + done[0].length));

      if (condition !== "") lines.push(line(span("done when  ", "muted"), span(condition, "code")));
    }
  }

  lines.push(...takeover(task, snapshot, now, width, narrow));

  if (task.state === "done" && task.note !== null && !message?.deleted) {
    const note = flat(task.note);

    lines.push(line(span("result  ", "muted"), span(note, resultRole(note))));
  }

  return lines;
}

const FEED_EVENTS = new Set<BoardEvent["type"]>([
  "task.taken",
  "task.take_refused",
  "task.released",
  "task.done",
  "task.reopened",
  "task.assigned",
  "guard.blocked",
  "guard.flagged",
  "guard.unavailable",
]);

function activityLines(entry: Activity, width: number): Line[] {
  const guard = entry.event?.type.startsWith("guard.");
  const symbol = guard ? "!" : "·";
  const role = guard ? "error" : "muted";
  const prefix = `${symbol} ${clock(entry.at)}  `;
  const prefixWidth = cells(prefix);
  const indent = " ".repeat(prefixWidth);

  return bodyLines(plainSummary(entry.text), "", Math.max(1, width - prefixWidth), role).map(
    (row, index) => line(span(" "), span(index === 0 ? prefix : indent, role), ...row.spans),
  );
}

function deletedLine(message: Message, now = message.createdAt): Line {
  return line(
    span(`· ${clock(message.createdAt, now)}  ${flat(message.author)} deleted a message`, "muted"),
  );
}

interface FeedItem {
  at: number;
  thread?: ThreadSummary;
  event?: Activity;
}

function feedItems(
  threads: ThreadSummary[],
  activity: Activity[],
  channel: string,
  snapshot: Snapshot,
): FeedItem[] {
  const entries: FeedItem[] = threads.map((thread) => ({ at: thread.lastAt, thread }));
  const shown = new Set<number>();
  const role = snapshot.status.me.role;

  for (const entry of activity) {
    const event = entry.event;

    if (event?.channel !== channel || !FEED_EVENTS.has(event.type)) continue;

    if (!canShowWatchEvent(event, role) || shown.has(event.seq)) continue;

    shown.add(event.seq);
    entries.push({ at: entry.at, event: entry });
  }

  if (role === "owner") {
    for (const event of snapshot.pending) {
      if (event.channel !== channel || shown.has(event.seq) || !blockedGuard(event)) continue;

      shown.add(event.seq);
      entries.push({ at: event.ts, event: activityFrom(event) });
    }
  }

  return entries.sort(
    (left, right) =>
      left.at - right.at ||
      (left.event?.event?.seq ?? 0) - (right.event?.event?.seq ?? 0) ||
      (left.thread?.root.id ?? 0) - (right.thread?.root.id ?? 0),
  );
}

export function feedContent(
  state: WatchState,
  now: number,
  width: number,
  narrow: boolean,
): PaneContent {
  const { channel, snapshot } = state;
  const name = channel?.name ?? "general";
  const viewer = snapshot?.status.me.name ?? "";
  const label = watchChannelLabel(name, viewer);
  const direct = isDirectChannel(name);
  const threads = channel?.threads ?? [];
  const tasks = threads.filter((thread) => thread.task !== null).length;

  const items =
    channel === null || channel.threads === null || snapshot === null
      ? []
      : feedItems(threads, state.activity, channel.name, snapshot);

  const counts =
    channel === null || channel.threads === null
      ? ""
      : `${plural(threads.length, "thread")} · ${plural(tasks, "task")}`;

  const recipient = direct ? directRecipient(name, viewer) : null;

  const presence =
    recipient === null
      ? ""
      : (snapshot?.agents.find((agent) => agent.name === recipient)?.presence ?? "");

  const privacy = snapshot?.channels.find((entry) => entry.name === name)?.visibility;
  const context = direct ? "direct message" : privacy === "private" ? "private" : "";
  const starts: number[] = [];

  const content = {
    ...pane(narrow ? "" : label, width, context, span(direct ? presence : counts, "muted")),
    starts,
  };

  if (narrow) content.header.shift();

  if (channel?.error) {
    content.lines.push(inset(channel.error, "error"));

    if (channel.threads === null) return content;
  }

  if (channel?.threads === null || channel === null || snapshot === null) {
    content.lines.push(inset("Loading threads…"));

    return content;
  }

  const pending = pendingFeedTargets(snapshot, state.cleared, now, channel.name);

  const newest = items.reduce<number | undefined>(
    (latest, item) => item.thread?.root.id ?? latest,
    undefined,
  );

  const selected = channel.selected ?? newest;
  const room = Math.max(1, width - 1);
  const focused = narrow || state.focus === "feed";
  let previous: number | null = null;
  let showedNew = false;

  for (const { thread, event, at } of items) {
    separate(content);
    starts.push(content.lines.length);

    const date = dayChanged(previous, at) ? dayName(at, now) : null;
    const showDate = date !== null && (previous !== null || date !== "Today");

    if (showDate) content.lines.push(rule(date, width));

    previous = at;

    if (event !== undefined) content.lines.push(...activityLines(event, room));

    if (thread === undefined) continue;

    const { root, task } = thread;
    // A thread can sit under the day of a newer reply. Only that section's date is redundant.
    const timestampReference = dayChanged(at, root.createdAt) ? now : at;
    const hasPending = pending.has(root.id) || (task !== null && pending.has(task.id));

    if (!showedNew && hasPending) {
      if (showDate) separate(content);

      if (channel.landing) content.landingLine = content.lines.length;

      const marker = rule("New", room, "ping", true);

      content.lines.push({ ...marker, spans: [span(" "), ...marker.spans] });
      showedNew = true;
    }

    const rows = root.deleted
      ? [deletedLine(root, timestampReference)]
      : [
          authorLine(root, viewer, room, timestampReference),
          ...(task === null
            ? messageBody(root, viewer, room)
            : taskDetails(task, root, snapshot, now, room, narrow)),
        ];

    if (thread.replies > 0) {
      rows.push(
        line(
          {
            ...span(plural(thread.replies, "reply", "replies"), "heading"),
            underline: true,
            action: { kind: "reply-link" },
          },
          span(`  Last reply ${age(thread.lastAt, now)} ago`, "muted"),
        ),
      );
    }

    card(content, rows, `thread:${root.id}`, {
      selected: selected === root.id,
      focused,
      pending: hasPending,
    });
  }

  if (items.length === 0) {
    content.lines.push(inset(`This is the very beginning of ${label}.`));
  }

  content.end = channel.selected === null;

  return content;
}

function threadFooter(
  task: Task | null,
  message: Message | undefined,
  snapshot: Snapshot,
  now: number,
): Line[] {
  if (!writable(snapshot.status)) return [];

  const actions =
    task === null
      ? []
      : ownerActions({ ...task, stale: staleByTime(task, snapshot, now) }, snapshot.status);

  const available: Span[][] = [];

  if (actions.includes("take"))
    available.push(
      actionHint("t", task?.state === "taken" ? "take over" : "take", {
        kind: "task-action",
        action: "take",
      }),
    );

  if (actions.includes("done"))
    available.push(actionHint("m", "done or release", { kind: "task-menu" }));

  if (actions.includes("reopen"))
    available.push(
      actionHint("o", task?.state === "taken" ? "clear hold" : "reopen", {
        kind: "task-action",
        action: "reopen",
      }),
    );

  if (actions.includes("assign"))
    available.push(actionHint("A", "reassign", { kind: "task-action", action: "assign" }));

  if (deletableMessage(message, task))
    available.push(actionHint("d", "delete", { kind: "delete-message" }));

  return available.length === 0
    ? []
    : [
        line(
          span(" as owner: ", "muted"),
          ...available.flatMap((parts, index) => (index === 0 ? parts : [span("  "), ...parts])),
        ),
      ];
}

export function threadContent(
  state: WatchState,
  now: number,
  width: number,
  narrow: boolean,
  inSidePane = !narrow,
): PaneContent {
  const { thread, threadId, snapshot } = state;
  const id = thread?.root.id ?? threadId ?? state.opening;
  const channel = thread?.root.channel ?? state.channel?.name;

  const location =
    channel === undefined ? "" : watchChannelLabel(channel, snapshot?.status.me.name ?? "");

  const label = id === null ? "" : `#${id}`;

  const title = narrow && location !== "" ? `Thread · ${location}` : "Thread";
  const context = narrow ? "" : [location, label].filter(Boolean).join(" · ");

  const content = pane(title, width, context, {
    ...span(inSidePane ? "×" : "esc", "muted"),
    action: { kind: "escape" },
  });

  if (state.threadError !== null) content.lines.push(inset(state.threadError, "error"));

  if (thread === null || snapshot === null) {
    if (state.threadError === null) content.lines.push(inset("Loading thread…"));

    return content;
  }

  const viewer = snapshot.status.me.name;
  const { root, task, replies } = thread;
  const room = Math.max(1, width - 1);

  const focused =
    state.focus === "thread" || (!inSidePane && (narrow || state.focus !== "sidebar"));

  const rootLines = root.deleted
    ? [deletedLine(root)]
    : [
        authorLine(root, viewer, room),
        ...(task === null
          ? messageBody(root, viewer, room)
          : taskDetails(task, root, snapshot, now, room, narrow)),
      ];

  if (dayChanged(root.createdAt, now))
    content.lines.push(rule(dayName(root.createdAt, now), width));

  card(content, rootLines, `message:${root.id}`, {
    selected: false,
    focused,
  });

  let previous = root.createdAt;

  for (const [index, reply] of replies.entries()) {
    separate(content);

    const day = dayChanged(previous, reply.createdAt) ? dayName(reply.createdAt, now) : null;

    if (index === 0) {
      const count = plural(replies.length, "reply", "replies");

      content.lines.push(rule(day === null ? count : `${count} · ${day}`, width));
    } else if (day !== null) {
      content.lines.push(rule(day, width));
    }

    previous = reply.createdAt;

    card(
      content,
      reply.deleted
        ? [deletedLine(reply)]
        : [authorLine(reply, viewer, room), ...messageBody(reply, viewer, room)],
      `message:${reply.id}`,
      { selected: state.threadIndex === index + 1, focused },
    );
  }

  const selected = state.threadIndex === 0 ? root : replies[state.threadIndex - 1];

  content.footer = threadFooter(task, selected, snapshot, now);

  return content;
}

const PING_TONES: Record<PingKind, StyleRole> = {
  mention: "ping",
  dm: "info",
  thread: "positive",
  task: "positive",
  stale: "warn",
  guard: "error",
};

function guardEventDetail(event: BoardEvent): GuardDetail | null {
  try {
    const parsed = GuardDetail.safeParse(JSON.parse(event.detail ?? "null"));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function blockedGuard(event: BoardEvent): boolean {
  return (
    event.type === "guard.blocked" ||
    (event.type === "guard.unavailable" && guardEventDetail(event)?.outcome === "blocked")
  );
}

/** Older events did not record the outcome or scope blocked posts to a channel. */
function guardAllowed(event: BoardEvent | undefined, snapshot: Snapshot): boolean {
  if (event !== undefined) {
    const detail = guardEventDetail(event);

    if (detail?.outcome !== undefined) return detail.outcome === "allowed";

    if (event.message !== null || event.task !== null || event.channel !== null) return true;

    if (detail !== null && detail.op !== "status.set") return false;
  }

  return snapshot.status.board.settings.guard.onError === "allow";
}

function guardPing(
  ping: Ping,
  snapshot: Snapshot,
  now: number,
  narrow: boolean,
): [Line, string, Span[]] {
  const event = ping.event;
  const since = age(ping.at, now);
  const tone = event?.type === "guard.unavailable" ? "warn" : "error";

  const verb =
    event?.type === "guard.flagged"
      ? "flagged"
      : event?.type === "guard.unavailable"
        ? "unchecked"
        : "blocked";

  const checks =
    event === undefined
      ? ""
      : narrow
        ? (guardEventDetail(event)
            ?.findings.map(({ check }) => check)
            .join(", ") ?? "")
        : guardFindings(event);

  const channel = ping.where === "" ? "" : `${ping.where} · `;

  const title = line(
    span(`! guard ${verb}`, tone),
    ...(checks === "" ? [] : [span(` · ${checks}`, "muted")]),
    span(" · "),
    ...author(ping.who, snapshot.status.me.name),
    span(` · ${since}`, "muted"),
  );

  if (verb === "blocked") {
    return [
      title,
      `${channel}Nothing was stored. ${ping.who} was told to remove it and post again.`,
      [],
    ];
  }

  if (verb === "flagged") {
    return [
      title,
      `${channel}Report mode: it was posted.`,
      ping.target === null ? [] : actionHint("⏎", "open it", { kind: "open" }),
    ];
  }

  const body = guardAllowed(event, snapshot)
    ? "The guard could not answer, so the board let it through (onError=allow)."
    : "The guard could not answer, so the board refused it (onError=block).";

  return [title, channel + body, []];
}

function pingRows(
  ping: Ping,
  snapshot: Snapshot,
  now: number,
  width: number,
  narrow: boolean,
  selected: boolean,
): Line[] {
  const since = age(ping.at, now);
  const viewer = snapshot.status.me.name;
  const id = ping.target === null ? "" : `#${ping.target}`;
  const glyph = span(`${PING_DISPLAY[ping.kind].glyph} `, PING_TONES[ping.kind]);
  const task = ping.event?.task ?? snapshot.tasks.find((entry) => entry.id === ping.target);
  let title: Line;
  let body: string;
  let hints: Span[] = [];

  switch (ping.kind) {
    case "guard":
      [title, body, hints] = guardPing(ping, snapshot, now, narrow);
      break;
    case "stale": {
      title = line(
        glyph,
        span(`${id} is stale`, "heading"),
        span(`  ${ping.who} · quiet ${since}`, "muted"),
      );
      body = ping.subject ?? ping.text;

      if (task !== undefined && task !== null) {
        const actions = ownerActions(
          { ...task, stale: staleByTime(task, snapshot, now) },
          snapshot.status,
        );

        if (actions.includes("take"))
          hints.push(...actionHint("t", "take over", { kind: "task-action", action: "take" }));

        if (actions.includes("reopen"))
          hints.push(
            span("  "),
            ...actionHint("o", "clear hold", { kind: "task-action", action: "reopen" }),
          );

        if (actions.includes("assign"))
          hints.push(
            span("  "),
            ...actionHint("A", "reassign", { kind: "task-action", action: "assign" }),
          );
      }

      break;
    }

    case "task": {
      const verb = ping.event?.type.startsWith("task.") ? ping.event.type.slice(5) : "updated";

      title = line(
        glyph,
        span(`${id} ${verb}`, "heading"),
        span(`  task update · ${ping.who} · ${since}`, "muted"),
      );
      body = task?.brief ?? ping.subject ?? ping.text;

      if (verb === "done" && task?.note) {
        const note = flat(task.note);

        hints = [span("→ ", "muted"), span(note, resultRole(note))];
      }

      break;
    }

    default: {
      const where = ping.kind === "mention" ? ping.where : "";
      const target = ping.kind === "dm" ? "" : id;
      const kind = PING_DISPLAY[ping.kind].text.toLowerCase();
      const meta = [kind, where, target, since].filter(Boolean).join(" · ");

      title = line(glyph, ...author(ping.who, viewer), span(`  ${meta}`, "muted"));
      body = ping.event?.message?.body ?? ping.text;

      if (ping.event?.message?.deleted) body = "(deleted)";
    }
  }

  const wrapped = bodyLines(
    body,
    viewer,
    width,
    body === "(deleted)" ? "muted" : "text",
    narrow ? 2 : 1,
  );

  const show = hints.length > 0 && (selected || hints.every((part) => part.action === undefined));

  return show ? [title, ...wrapped, line(...hints)] : [title, ...wrapped];
}

export function pingContent(
  state: WatchState,
  now: number,
  width: number,
  narrow: boolean,
): PaneContent {
  const { snapshot } = state;
  const found = snapshot === null ? [] : pings(snapshot, state.cleared, now);
  const meta = snapshot === null ? "" : `${pingLabel(snapshot, found.length)} waiting`;
  const content = pane(narrow ? "" : "Pings", width, "", span(meta, "muted"));

  if (snapshot === null) return content;

  if (found.length === 0) content.lines.push(inset("Nothing needs you."));

  const selected = selectedIndex(state, found);
  const room = Math.max(1, width - 1);
  const focused = narrow || state.focus === "feed";

  for (const [index, ping] of found.entries()) {
    separate(content);
    card(
      content,
      pingRows(ping, snapshot, now, room, narrow, focused && index === selected),
      ping.key,
      {
        selected: index === selected,
        focused,
      },
    );
  }

  if (snapshot.more) {
    separate(content);
    content.lines.push(inset(`more waiting: read them with ${cli("inbox")}`));
  }

  if (narrow && width >= 59) {
    content.footer = bodyLines(
      "@ mention » DM ↩ reply ◆ task ~ stale ! guard",
      "",
      room,
      "muted",
    ).map((row) => ({ ...row, spans: [span(" "), ...row.spans] }));
  }

  return content;
}

export function taskContent(
  state: WatchState,
  now: number,
  width: number,
  narrow: boolean,
): PaneContent {
  const { snapshot } = state;
  const content = pane(narrow ? "" : "Tasks", width);

  if (snapshot === null) return content;

  const tasks = taskRows(snapshot, now, state.taskFilter);
  const done = snapshot.tasks.filter((task) => task.state === "done").length;
  const active = snapshot.tasks.length - done;
  const doneKnown = state.doneStatus === "ready" || done > 0;
  const counts = { active, done: doneKnown ? done : null, all: doneKnown ? active + done : null };

  const filters = TASK_FILTERS.flatMap((filter, index) => {
    const selected = filter === state.taskFilter;
    const count = counts[filter];
    const label = count === null ? filter : `${filter} ${count}`;

    const entry: Span = {
      ...span(label, selected ? "heading" : "muted"),
      action: { kind: "filter", filter },
    };

    if (selected) {
      entry.bold = true;
      entry.underline = true;
    }

    return index === 0 ? [entry] : [span("  "), entry];
  });

  if (narrow) {
    content.header.push(
      endAligned(
        line(span(" "), ...filters),
        { ...span("f filter", "muted"), action: { kind: "filter" } },
        width,
      ),
      blank(),
    );
  } else {
    const room = Math.max(0, width - 2);
    const right = fit(line(...filters), room).spans;
    const rightWidth = right.reduce((sum, part) => sum + cells(part.text), 0);
    const title = clip("Tasks", Math.max(0, room - rightWidth - 1));
    const gap = Math.max(0, room - rightWidth - cells(title));
    content.header[0] = line(span(" "), span(title, "heading"), span(" ".repeat(gap)), ...right);
  }

  const keys = tasks.map((task) => ({ key: `task:${task.id}` }));
  const selected = selectedIndex(state, keys);
  const room = Math.max(1, width - 1);
  const focused = narrow || state.focus === "feed";
  let previous: ReturnType<typeof taskGroup> | undefined;

  if (tasks.length === 0) {
    const empty = taskEmpty(state, active, done, doneKnown);
    content.lines.push(
      ...bodyLines(empty, "", room, "muted").map((row) => line(span(" "), ...row.spans)),
    );
  }

  for (const [index, task] of tasks.entries()) {
    separate(content);

    const group = taskGroup(task, snapshot, now);

    if (state.taskFilter !== "done" && group !== previous)
      content.lines.push({ ...inset(group, "heading"), layout: "section" });

    previous = group;
    const details = taskDetails(task, null, snapshot, now, room, narrow);
    const first = details[0];

    if (
      first !== undefined &&
      task.state === "done" &&
      ownerActions(task, snapshot.status).includes("reopen")
    ) {
      details[0] = endAligned(
        first,
        { ...span("o reopen", "muted"), action: { kind: "task-action", action: "reopen" } },
        room,
      );
    }

    card(content, details, `task:${task.id}`, {
      selected: selected === index,
      focused,
    });
  }

  return content;
}

function taskEmpty(state: WatchState, active: number, done: number, doneKnown: boolean): string {
  if (state.taskFilter === "active") {
    return done === 0 ? "No active tasks." : `No active tasks. ${done} done: press f to show them.`;
  }

  if (!doneKnown) {
    return state.doneStatus === "error"
      ? "Completed tasks unavailable."
      : "Loading completed tasks…";
  }

  if (state.taskFilter === "all") return "No tasks.";

  return active === 0 ? "No done tasks." : `No done tasks. ${active} active: press f to show them.`;
}
