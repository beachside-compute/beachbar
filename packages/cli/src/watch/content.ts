import {
  type BoardEvent,
  GuardDetail,
  type Message,
  type Task,
  type ThreadSummary,
  age,
  channelLabel,
  guardFindings,
} from "@beachside-internal/beachbar-protocol";

import { cells, flat } from "./cells";
import {
  author,
  authorLine,
  bodyLines,
  clock,
  dayChanged,
  dayName,
  messageBody,
  resultRole,
  rule,
} from "./content-format";
import { type Line, type Span, blank, fit, line, span } from "./frame";
import { ownerActions, writable } from "./management";
import {
  type Activity,
  type Ping,
  type PingKind,
  type Snapshot,
  type WatchState,
  needsYou,
  holderSeen,
  pingLabel,
  pings,
  selectedIndex,
  staleByTime,
  taskRows,
} from "./model";
import { PING_DISPLAY } from "./stacked";
import type { StyleRole } from "./theme";

export interface PaneContent {
  header: Line[];
  lines: Line[];
  anchors: Map<string, number>;
  footer?: Line[];
  end?: boolean;
}

function pane(title: Line, width: number): PaneContent {
  return {
    header: [title, line(span("─".repeat(width), "rule"))],
    lines: [],
    anchors: new Map(),
  };
}

function endAligned(left: Line, right: string, width: number): Line {
  const room = width - cells(right);

  if (room <= 2) return left;

  const fitted = fit(left, room - 2).spans;
  const used = fitted.reduce((sum, part) => sum + cells(part.text), 0);

  return line(...fitted, span(" ".repeat(room - used)), span(right, "muted"));
}

/** All conversation cards have one cell of gutter for their selection or unread marker. */
function card(content: PaneContent, lines: Line[], key: string, barred: boolean): void {
  if (content.lines.length > 0) content.lines.push(blank());

  content.anchors.set(key, content.lines.length);

  for (const row of lines) {
    content.lines.push(
      barred ? { ...row, bar: "mention" } : { ...row, spans: [span(" "), ...row.spans] },
    );
  }
}

function plural(count: number, noun: string, many = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : many}`;
}

function chip(text: string): Span {
  return span(` ${flat(text)} `, "chip");
}

function actionHint(key: string, label: string): Span[] {
  return [span(key, "heading"), span(` ${label}`, "muted")];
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

function takeover(task: Task, snapshot: Snapshot, now: number, narrow: boolean): Line[] {
  const window = snapshot.status.board.settings.staleMinutes * 60_000;

  if (task.state !== "taken" || window <= 0) return [];

  const last = holderSeen(task, snapshot) ?? now;
  const remaining = window - (now - last);

  if (staleByTime(task, snapshot, now)) {
    return [line(span(`stale ${Math.max(0, Math.floor((now - last) / 60_000))}m`, "warn"))];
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
  const labels = [span(`◆ #${task.id}  `, role), chip(`state=${state}`)];

  if (task.state === "taken" && task.holder !== null) {
    labels.push(span(" "), chip(`holder=${task.holder}`));
  }

  if (task.assignee !== null) labels.push(span(" "), chip(`for=${task.assignee}`));

  if (task.state === "done") labels.push(span(" "), chip("result"));

  const eligible = task.assignee === null || task.assignee === snapshot.status.me.name;

  if (task.state !== "open" || !eligible || !ownerActions(task, snapshot.status).includes("take")) {
    return line(...labels);
  }

  return endAligned(line(...labels), "t take", width);
}

function taskDetails(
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
      const condition = flat(brief.slice(done.index + done[0].length));

      if (condition !== "") lines.push(line(span("done when  ", "muted"), span(condition, "code")));
    }
  }

  lines.push(...takeover(task, snapshot, now, narrow));

  if (task.state === "done" && task.note !== null && !message?.deleted) {
    const note = flat(task.note);

    lines.push(line(span("result  ", "muted"), span(note, resultRole(note))));
  }

  return lines;
}

const FEED_EVENTS = new Set<BoardEvent["type"]>([
  "task.taken",
  "task.released",
  "task.done",
  "task.reopened",
  "task.assigned",
  "guard.blocked",
  "guard.flagged",
  "guard.unavailable",
]);

function isFeedEvent(entry: Activity, channel: string): boolean {
  return (
    entry.channel === channel &&
    (entry.event === undefined
      ? !entry.key.startsWith("activity:t")
      : FEED_EVENTS.has(entry.event.type))
  );
}

function guardEventText(event: BoardEvent): string {
  const actor = flat(event.actor);

  const checks = guardFindings(event)
    .split(", ")
    .flatMap((finding) => (finding === "" ? [] : [finding.split(" ")[0]]))
    .join(", ");

  const findings = checks === "" ? "" : ` · ${checks}`;

  switch (event.type) {
    case "guard.blocked":
      return `guard blocked a post by ${actor}${findings} · nothing stored`;
    case "guard.flagged":
      return `guard flagged a post by ${actor}${findings}`;
    default:
      return `guard unchecked a post by ${actor}`;
  }
}

function activityLine(entry: Activity): Line {
  if (entry.event?.type.startsWith("guard.")) {
    return line(span(` ! ${clock(entry.at)}  ${guardEventText(entry.event)}`, "error"));
  }

  return line(span(` · ${clock(entry.at)}  ${flat(entry.text)}`, "muted"));
}

interface FeedItem {
  at: number;
  thread?: ThreadSummary;
  event?: Activity;
}

function feedItems(threads: ThreadSummary[], activity: Activity[], channel: string): FeedItem[] {
  const entries: FeedItem[] = threads.map((thread) => ({ at: thread.root.createdAt, thread }));

  for (const event of activity) {
    if (isFeedEvent(event, channel)) entries.push({ at: event.at, event });
  }

  return entries.sort(
    (left, right) =>
      left.at - right.at || (left.thread?.root.id ?? 0) - (right.thread?.root.id ?? 0),
  );
}

export function feedContent(
  state: WatchState,
  now: number,
  width: number,
  narrow: boolean,
): PaneContent {
  const { channel, snapshot } = state;
  const label = channelLabel(channel?.name ?? "general");
  const threads = channel?.threads ?? [];
  const tasks = threads.filter((thread) => thread.task !== null).length;

  const title = endAligned(
    line(span(` ${label}`, "heading")),
    `${plural(threads.length, "thread")} · ${plural(tasks, "task")} `,
    width,
  );

  const content = pane(title, width);

  if (channel?.error) {
    content.lines.push(line(span(channel.error, "error")));

    if (channel.threads === null) return content;
  }

  if (channel?.threads === null || channel === null || snapshot === null) {
    content.lines.push(line(span("Loading threads…", "muted")));

    return content;
  }

  const viewer = snapshot.status.me.name;

  const pending = new Set(
    pings(snapshot, state.cleared, now).flatMap((ping) =>
      ping.event !== undefined && ping.channel === channel.name && ping.target !== null
        ? [ping.target]
        : [],
    ),
  );

  const items = feedItems(threads, state.activity, channel.name);

  const newest = items.reduce<number | undefined>(
    (latest, item) => item.thread?.root.id ?? latest,
    undefined,
  );

  const selected = channel.selected ?? newest;
  const room = Math.max(1, width - 1);
  let previous: number | null = null;
  let unread = false;

  for (const { thread, event, at } of items) {
    if (dayChanged(previous, at)) content.lines.push(rule(dayName(at, now), width));

    previous = at;

    if (event !== undefined) content.lines.push(activityLine(event));

    if (thread === undefined) continue;

    const { root, task } = thread;
    const hasPending = pending.has(root.id) || (task !== null && pending.has(task.id));

    if (!unread && hasPending) {
      content.lines.push(rule("New", width, "mention", true));
      unread = true;
    }

    const rows = [
      authorLine(root, viewer, room),
      ...(task === null
        ? messageBody(root, viewer, room)
        : taskDetails(task, root, snapshot, now, room, narrow)),
    ];

    if (thread.replies > 0) {
      rows.push(
        line(
          { ...span(plural(thread.replies, "reply", "replies"), "heading"), underline: true },
          span(`  Last reply ${age(thread.lastAt, now)} ago`, "muted"),
        ),
      );
    }

    const unseen = unread && (hasPending || !state.seenFeed.has(root.id));

    card(content, rows, `thread:${root.id}`, unseen || selected === root.id);
  }

  if (items.length === 0) {
    content.lines.push(line(span(`This is the very beginning of ${label}.`, "muted")));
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

  if (actions.includes("take")) available.push(actionHint("t", "take"));

  if (actions.includes("done")) available.push(actionHint("m", "done or release"));

  if (actions.includes("reopen")) available.push(actionHint("o", "reopen"));

  if (actions.includes("assign")) available.push(actionHint("A", "reassign"));

  if (message !== undefined && !message.deleted) available.push(actionHint("d", "delete"));

  return available.length === 0
    ? []
    : [line(...available.flatMap((parts) => [span("  "), ...parts]))];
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
  const location = channel === undefined ? "" : channelLabel(channel);
  const label = id === null ? "" : `#${id}`;

  const title = inSidePane
    ? endAligned(
        line(span(" Thread", "heading"), span(`  ${location} · ${label}`, "muted")),
        "× ",
        width,
      )
    : line(span(" ← esc  ", "muted"), span(label, "heading"), span(`  ${location}`, "muted"));

  const content = pane(title, width);

  if (state.threadError !== null) content.lines.push(line(span(state.threadError, "error")));

  if (thread === null || snapshot === null) {
    if (state.threadError === null) content.lines.push(line(span("Loading thread…", "muted")));

    return content;
  }

  const viewer = snapshot.status.me.name;
  const { root, task, replies } = thread;
  const room = Math.max(1, width - 1);

  const rootLines = [
    authorLine(root, viewer, room),
    ...(task === null
      ? messageBody(root, viewer, room)
      : taskDetails(task, root, snapshot, now, room, narrow)),
  ];

  card(
    content,
    rootLines,
    `message:${root.id}`,
    state.focus === "thread" && state.threadIndex === 0,
  );

  if (replies.length > 0) {
    content.lines.push(blank(), rule(plural(replies.length, "reply", "replies"), width));
  }

  let previous = root.createdAt;

  for (const [index, reply] of replies.entries()) {
    if (dayChanged(previous, reply.createdAt)) {
      content.lines.push(rule(dayName(reply.createdAt, now), width));
    }

    previous = reply.createdAt;

    card(
      content,
      [authorLine(reply, viewer, room), ...messageBody(reply, viewer, room)],
      `message:${reply.id}`,
      state.focus === "thread" && state.threadIndex === index + 1,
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

/** Blocked posts have no channel, message or task. An allowed status edit has no target either. */
function guardAllowed(event: BoardEvent | undefined, snapshot: Snapshot): boolean {
  if (event !== undefined) {
    if (event.message !== null || event.task !== null || event.channel !== null) return true;

    try {
      const detail = GuardDetail.safeParse(JSON.parse(event.detail ?? "null"));

      if (detail.success && detail.data.op !== "status.set") return false;
    } catch {
      // Older or incomplete events can lack command details.
    }
  }

  return snapshot.status.board.settings.guard.onError === "allow";
}

function guardPing(ping: Ping, snapshot: Snapshot, now: number): [Line, string, Span[]] {
  const event = ping.event;
  const since = age(ping.at, now);
  const tone = event?.type === "guard.unavailable" ? "warn" : "error";

  const verb =
    event?.type === "guard.flagged"
      ? "flagged"
      : event?.type === "guard.unavailable"
        ? "unchecked"
        : "blocked";

  const checks = event === undefined ? "" : guardFindings(event);
  const meta = [ping.where, checks, since].filter(Boolean).join(" · ");

  const title = line(
    span(`! guard ${verb}`, tone),
    span(verb === "blocked" ? " a post by " : " "),
    ...author(ping.who, snapshot.status.me.name),
    span(verb === "blocked" ? "" : "'s post"),
    span(`  ${meta}`, "muted"),
  );

  if (verb === "blocked") {
    return [title, `Nothing was stored. ${ping.who} was told to remove it and post again.`, []];
  }

  if (verb === "flagged") {
    return [
      title,
      "Report mode: it was posted.",
      ping.target === null ? [] : actionHint("⏎", "open it"),
    ];
  }

  const body = guardAllowed(event, snapshot)
    ? "The guard could not answer, so the board let it through (onError=allow)."
    : "The guard could not answer, so the board refused it (onError=block).";

  return [title, body, []];
}

function pingRows(
  ping: Ping,
  snapshot: Snapshot,
  now: number,
  width: number,
  narrow: boolean,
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
      [title, body, hints] = guardPing(ping, snapshot, now);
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

        if (actions.includes("take")) hints.push(...actionHint("t", "take over"));

        if (actions.includes("reopen")) hints.push(span("  "), ...actionHint("o", "reopen"));

        if (actions.includes("assign")) hints.push(span("  "), ...actionHint("A", "reassign"));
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

  return hints.length === 0 ? [title, ...wrapped] : [title, ...wrapped, line(...hints)];
}

export function pingContent(
  state: WatchState,
  now: number,
  width: number,
  narrow: boolean,
): PaneContent {
  const { snapshot } = state;
  const found = snapshot === null ? [] : pings(snapshot, state.cleared, now);
  const count = snapshot === null ? "0" : pingLabel(snapshot, found.length);

  const content = pane(
    line(
      span(narrow ? " ← esc  " : " ", "muted"),
      span("Pings", "heading"),
      span(`  ${count} waiting`, "muted"),
    ),
    width,
  );

  if (snapshot === null) return content;

  if (found.length === 0) content.lines.push(line(span("Nothing needs you.", "muted")));

  const selected = selectedIndex(state, found);
  const room = Math.max(1, width - 1);

  for (const [index, ping] of found.entries()) {
    card(content, pingRows(ping, snapshot, now, room, narrow), ping.key, index === selected);
  }

  if (snapshot.more) {
    content.lines.push(blank(), line(span("more waiting: read them with beachbar inbox", "muted")));
  }

  if (narrow) {
    content.footer = bodyLines("@ mention » DM ↩ reply # task ~ stale ! guard", "", width, "muted");
  }

  return content;
}

export function taskContent(
  state: WatchState,
  now: number,
  width: number,
  narrow: boolean,
): PaneContent {
  const content = pane(
    line(span(narrow ? " ← esc  " : " ", "muted"), span("Tasks", "heading")),
    width,
  );

  const { snapshot } = state;

  if (snapshot === null) return content;

  const tasks = taskRows(snapshot, now);
  const keys = tasks.map((task) => ({ key: `task:${task.id}` }));
  const selected = selectedIndex(state, keys);
  const room = Math.max(1, width - 1);
  let needsLabel = false;
  let otherLabel = false;

  if (tasks.length === 0) content.lines.push(line(span("No open tasks.", "muted")));

  for (const [index, task] of tasks.entries()) {
    if (!needsLabel && needsYou(task, snapshot, now)) {
      content.lines.push(line(span(" Needs you", "heading")));
      needsLabel = true;
    }

    if (needsLabel && !otherLabel && !needsYou(task, snapshot, now)) {
      content.lines.push(blank(), line(span(" Other tasks", "heading")));
      otherLabel = true;
    }

    card(
      content,
      taskDetails(task, null, snapshot, now, room, narrow),
      `task:${task.id}`,
      selected === index,
    );
  }

  return content;
}
