import {
  type Agent,
  type BoardEvent,
  type Channel,
  type GuardDetail,
  type Message,
  type Status,
  type Task,
  type Thread,
  type ThreadSummary,
  baseOf,
  channelLabel,
  directChannel,
  guardDetail,
  guardFindings,
  isDirectChannel,
} from "@beachside-internal/beachbar-protocol";

import { flat } from "./cells";
import { type ActionPanel, writable } from "./management";

/** How long a holder can be silent before the watch marks its task stale when takeover is off. */
const STALE_HINT_MS = 15 * 60_000;

const ACTIVITY_LIMIT = 50;

/** The most inbox events one read returns; the board caps reads here. */
export const INBOX_LIMIT = 200;

/** The most tasks one read of a state returns. */
export const TASK_LIMIT = 100;

/** What the watch last fetched from the board. */
export interface Snapshot {
  status: Status;
  tasks: Task[];
  /** A task read came back full, so there may be more tasks than the watch shows. */
  tasksCapped: boolean;
  agents: Agent[];
  channels: Channel[];
  /** The viewer's inbox, read without advancing it. */
  pending: BoardEvent[];
  /** The inbox has more events than one read returns. */
  more: boolean;
}

export type PingKind = "mention" | "dm" | "thread" | "task" | "stale" | "guard";

/** Something that wants the viewer's attention. */
export interface Ping {
  key: string;
  kind: PingKind;
  /** The thread Enter opens, if the ping has one. */
  target: number | null;
  at: number;
  who: string;
  /** Where it happened, such as `#general` or `dm lead + worker-1`. */
  where: string;
  text: string;
  subject: string | null;
  channel?: string | null;
  event?: BoardEvent;
}

export interface Activity {
  key: string;
  at: number;
  target: number | null;
  text: string;
  context?: string;
  headline?: string;
  channel?: string | null;
  event?: BoardEvent;
  lastAt?: number;
}

export type BoardSection = "pings" | "tasks" | "activity";

export type Screen =
  | "board"
  | "sidebar"
  | "pings"
  | "tasks"
  | "thread"
  | "agents"
  | "agent"
  | "channels"
  | "channel";

export type Focus = "sidebar" | "feed" | "thread";

export const TASK_FILTERS = ["active", "done", "all"] as const;

export type TaskFilter = (typeof TASK_FILTERS)[number];

export interface ChannelView {
  name: string;
  threads: ThreadSummary[] | null;
  error: string | null;
  /** Root selected in this feed. Null follows the latest thread. */
  selected: number | null;
  landing?: boolean;
  newCount: number;
  scroll: number;
}

export type SidebarRow =
  | { kind: "jump" | "pings" | "tasks"; key: string; label: string }
  | { kind: "channel" | "direct"; key: string; label: string; channel: Channel }
  | { kind: "agent"; key: string; label: string; agent: Agent };

export interface JumpResult {
  group: "Recent" | "Needs you" | "Tasks" | "Channels" | "Direct" | "Agents" | "Messages";
  key: string;
  label: string;
  target: { kind: "thread"; id: number; task?: Task } | { kind: "channel" | "agent"; name: string };
}

export interface Jump {
  query: string;
  results: JumpResult[];
  index: number;
  resultsFocused: boolean;
}

export interface Confirmation {
  label: string;
  action: "take" | "reopen" | "assign" | "delete";
  id: number;
  assignee?: string | null;
}

export interface AgentView {
  name: string;
  messages: Message[];
  loading: boolean;
  error: string | null;
}

export type AgentRow =
  | { kind: "holding" | "assigned"; key: string; target: number; task: Task | undefined }
  | { kind: "message"; key: string; target: number; message: Message }
  | { kind: "sub-agent"; key: string; agent: string; profile: Agent };

export const AGENT_RECENT_LIMIT = 10;

/** `signed-out` is final: the token was refused, and the watch stops reading the board. */
export type Connection = "connecting" | "live" | "reconnecting" | "signed-out";

export interface WatchState {
  screen: Screen;
  compact: boolean;
  focus: Focus;
  taskFilter: TaskFilter;
  doneStatus: "idle" | "loading" | "ready" | "error";
  sidebarIndex: number;
  sidebarPlace?: string;
  threadIndex: number;
  threadId: number | null;
  threadFrom: Screen | null;
  threadError: string | null;
  jump: Jump | null;
  drafts: Map<string, string>;
  confirmation: Confirmation | null;
  assign: { id: number; index: number } | null;
  section: BoardSection | null;
  channel: ChannelView | null;
  agent: AgentView | null;
  previewLimit: number;
  subjects: Map<number, string>;
  /** The help overlay's scroll offset, or null when it is closed. */
  helpScroll: number | null;
  action: ActionPanel | null;
  actionBusy: boolean;
  actionError: string | null;
  notice: string | null;
  snapshot: Snapshot | null;
  /** Pings the viewer dismissed in this watch. */
  cleared: Set<string>;
  activity: Activity[];
  /** The selected board row, by key, so the cursor stays on it when rows come and go. */
  selected: string | null;
  /** Where the selected row was, so the cursor moves to a neighbour when its row goes away. */
  selectedIndex: number;
  thread: Thread | null;
  /** The thread being opened, shown as loading until it arrives. */
  opening: number | null;
  scroll: number;
  connection: Connection;
  error: string | null;
}

export function initialState(compact: boolean): WatchState {
  return {
    screen: compact ? "board" : "channel",
    compact,
    focus: "feed",
    taskFilter: "active",
    doneStatus: "idle",
    sidebarIndex: 0,
    threadIndex: 0,
    threadId: null,
    threadFrom: null,
    threadError: null,
    jump: null,
    drafts: new Map(),
    confirmation: null,
    assign: null,
    section: null,
    channel: null,
    agent: null,
    previewLimit: 2,
    subjects: new Map(),
    helpScroll: null,
    action: null,
    actionBusy: false,
    actionError: null,
    notice: null,
    snapshot: null,
    cleared: new Set(),
    activity: [],
    selected: null,
    selectedIndex: 0,
    thread: null,
    opening: null,
    scroll: 0,
    connection: "connecting",
    error: null,
  };
}

function threadOf(event: BoardEvent): number | null {
  return event.message?.root ?? event.message?.id ?? event.task?.id ?? null;
}

export function canShowWatchEvent(event: BoardEvent, role: Status["me"]["role"]): boolean {
  return (
    role === "owner" || (event.type !== "task.take_refused" && !event.type.startsWith("guard."))
  );
}

function pingKind(event: BoardEvent): PingKind | null {
  if (event.type === "task.take_refused") return null;

  if (event.type.startsWith("guard.")) return "guard";

  switch (event.reason) {
    case "mention":
    case "dm":
    case "thread":
    case "task":
      return event.reason;
    default:
      return null;
  }
}

function body(message: BoardEvent["message"]): string {
  if (message === null) return "";

  return message.deleted ? "(deleted)" : flat(message.body);
}

function pingText(event: BoardEvent, kind: PingKind): string {
  if (kind === "guard") {
    const findings = flat(guardFindings(event));

    const verb =
      event.type === "guard.blocked"
        ? "blocked"
        : event.type === "guard.flagged"
          ? "flagged"
          : "unchecked";

    return `guard ${verb}${findings === "" ? "" : ` (${findings})`}`;
  }

  if (event.type.startsWith("task.")) {
    const verb = event.type.slice("task.".length);

    return `task #${event.task?.id ?? "?"} ${verb}: ${flat(event.task?.brief ?? "")}`;
  }

  return event.message === null ? flat(event.type) : body(event.message);
}

/** The viewer's pings: inbox events that name them, guard events, and stale tasks. */
export function pings(
  snapshot: Snapshot,
  cleared: ReadonlySet<string>,
  now: number,
  compact = false,
): Ping[] {
  const found: Ping[] = [];

  for (const event of snapshot.pending) {
    if (!canShowWatchEvent(event, snapshot.status.me.role)) continue;

    const kind = pingKind(event);
    const key = `ping:e${event.seq}`;

    if (kind === null || cleared.has(key)) continue;

    found.push({
      key,
      kind,
      target: threadOf(event),
      at: event.ts,
      who: flat(event.actor),
      where: event.channel === null ? "" : flat(channelLabel(event.channel)),
      text: pingText(event, kind),
      subject: event.task?.brief ?? null,
      channel: event.channel,
      event,
    });
  }

  const staleMinutes = snapshot.status.board.settings.staleMinutes;

  // Interactive Watch includes stale tasks with either takeover setting. Compact Watch only
  // hints at quiet holders when takeover is off and nobody can take over their tasks.
  if (!compact || staleMinutes === 0) {
    for (const task of snapshot.tasks) {
      if (task.state !== "taken" || task.holder === null) continue;

      const last = holderSeen(task, snapshot) ?? now;
      const key = `ping:stale:${task.id}:${task.holder}:${last}`;

      const stale =
        staleMinutes === 0 ? now - last >= STALE_HINT_MS : staleByTime(task, snapshot, now);

      if (!stale || cleared.has(key)) continue;

      found.push({
        key,
        kind: "stale",
        target: task.id,
        at: last,
        who: flat(task.holder),
        where: flat(channelLabel(task.channel)),
        text: `task #${task.id} has had no activity: ${flat(task.brief)}`,
        subject: task.brief,
        channel: task.channel,
      });
    }
  }

  return found.sort((left, right) => right.at - left.at);
}

/** The ping count as the viewer reads it: `200+` when the inbox holds more than one read. */
export function pingLabel(snapshot: Snapshot, count: number): string {
  return snapshot.more ? `${count}+` : String(count);
}

/** Open and taken tasks: the viewer's own first, then taken, then open, oldest first. */
export function activeTasks(snapshot: Snapshot): Task[] {
  const me = snapshot.status.me.name;

  const rank = (task: Task): number => {
    if (task.holder === me || task.assignee === me || task.assignee === baseOf(me)) return 0;

    return task.state === "taken" ? 1 : 2;
  };

  return snapshot.tasks
    .flatMap((task) => (task.state === "done" ? [] : [task]))
    .sort((left, right) => rank(left) - rank(right) || left.id - right.id);
}

export function holderSeen(task: Task, snapshot: Snapshot): number | null {
  return snapshot.agents.find((agent) => agent.name === task.holder)?.lastSeen ?? task.takenAt;
}

export function staleByTime(task: Task, snapshot: Snapshot, now: number): boolean {
  if (task.state !== "taken") return false;

  const minutes = snapshot.status.board.settings.staleMinutes;
  const seen = holderSeen(task, snapshot);

  return task.stale || (minutes > 0 && seen !== null && now - seen >= minutes * 60_000);
}

export function needsYou(task: Task, snapshot: Snapshot, now: number): boolean {
  const viewer = snapshot.status.me.name;

  return (
    staleByTime(task, snapshot, now) ||
    (task.state === "open" &&
      (task.assignee === null || task.assignee === viewer || task.assignee === baseOf(viewer)))
  );
}

type TaskGroup = "Needs you" | "Taken" | "Open" | "Done";

export function taskGroup(task: Task, snapshot: Snapshot, now: number): TaskGroup {
  if (needsYou(task, snapshot, now)) return "Needs you";

  if (task.state === "taken") return "Taken";

  return task.state === "open" ? "Open" : "Done";
}

export function taskRows(snapshot: Snapshot, now: number, filter: TaskFilter = "active"): Task[] {
  const order: Record<TaskGroup, number> = { "Needs you": 0, Taken: 1, Open: 2, Done: 3 };

  const active = activeTasks(snapshot).sort(
    (left, right) => order[taskGroup(left, snapshot, now)] - order[taskGroup(right, snapshot, now)],
  );

  if (filter === "active") return active;

  const completed = snapshot.tasks
    .filter((task) => task.state === "done")
    .sort((left, right) => (right.settledAt ?? 0) - (left.settledAt ?? 0) || right.id - left.id);

  return filter === "done" ? completed : [...active, ...completed];
}

export function agentProfile(state: WatchState): Agent | undefined {
  return state.snapshot?.agents.find(({ name }) => name === state.agent?.name);
}

export function agentRows(state: WatchState): AgentRow[] {
  const agent = state.agent;
  const snapshot = state.snapshot;

  if (agent === null || snapshot === null) return [];

  const holding = agentProfile(state)?.holding ?? [];
  const held = new Set(holding);
  const tasks = new Map(snapshot.tasks.map((task) => [task.id, task]));

  const assigned = snapshot.tasks.filter(
    (task) => task.state === "open" && task.assignee === agent.name && !held.has(task.id),
  );

  const children = orderedAgents(snapshot.agents).filter(
    (entry) => entry.name !== agent.name && baseOf(entry.name) === agent.name,
  );

  return [
    ...holding.map((id): AgentRow => ({
      kind: "holding",
      key: `agent-task:${id}`,
      target: id,
      task: tasks.get(id),
    })),
    ...assigned.map((task): AgentRow => ({
      kind: "assigned",
      key: `agent-task:${task.id}`,
      target: task.id,
      task,
    })),
    ...agent.messages.map((message): AgentRow => ({
      kind: "message",
      key: `agent-message:${message.id}`,
      target: message.root ?? message.id,
      message,
    })),
    ...children.map((profile): AgentRow => ({
      kind: "sub-agent",
      key: `agent:${profile.name}`,
      agent: profile.name,
      profile,
    })),
  ];
}

export function agentRecipient(state: WatchState): string | null {
  const status = state.snapshot?.status;
  const name = agentProfile(state)?.name;

  if (!writable(status) || status === undefined || name === undefined) return null;

  const recipient = baseOf(name);

  return recipient === baseOf(status.me.name) ? null : recipient;
}

export function directRecipient(channel: string, me: string): string | null {
  if (!isDirectChannel(channel)) return null;

  const [, left, right] = channel.split(":");
  const viewer = baseOf(me);
  const other = left === viewer ? right : right === viewer ? left : undefined;

  return other && other !== viewer && directChannel(viewer, other) === channel ? other : null;
}

export function directLabel(channel: string, me: string): string {
  return directRecipient(channel, me) ?? channel.split(":").slice(1).join(" + ");
}

export function watchChannelLabel(channel: string, viewer: string): string {
  return isDirectChannel(channel) ? `» ${directLabel(channel, viewer)}` : channelLabel(channel);
}

function presenceOrder(agent: Agent): number {
  return agent.presence === "online" ? 0 : 1;
}

export function orderedAgents(agents: readonly Agent[], viewer?: string): Agent[] {
  const sorted = [...agents].sort(
    (left, right) =>
      presenceOrder(left) - presenceOrder(right) || left.name.localeCompare(right.name),
  );

  const names = new Set(sorted.map(({ name }) => name));
  const children = new Map<string, Agent[]>();

  for (const agent of sorted) {
    const base = baseOf(agent.name);

    if (agent.name === base || !names.has(base)) continue;

    const siblings = children.get(base) ?? [];
    siblings.push(agent);
    children.set(base, siblings);
  }

  const nested = sorted.flatMap((agent) => {
    const base = baseOf(agent.name);

    if (base !== agent.name) return names.has(base) ? [] : [agent];

    return [agent, ...(children.get(base) ?? [])];
  });

  const viewerIndex = nested.findIndex(({ name }) => name === viewer);

  if (viewerIndex < 0 || viewerIndex === nested.length - 1) return nested;

  const own = nested.splice(viewerIndex, 1);
  nested.push(...own);

  return nested;
}

export function pendingFeedTargets(
  snapshot: Snapshot,
  cleared: ReadonlySet<string>,
  now: number,
  channel: string,
): Set<number> {
  return new Set(
    pings(snapshot, cleared, now).flatMap((ping) =>
      ping.event !== undefined && ping.channel === channel && ping.target !== null
        ? [ping.target]
        : [],
    ),
  );
}

export function activeSidebarKey(state: WatchState): string | undefined {
  if (state.screen === "sidebar") return state.sidebarPlace;

  const display = state.screen === "thread" ? (state.threadFrom ?? "channel") : state.screen;

  switch (display) {
    case "pings":
    case "tasks":
      return display;
    case "agent":
      return state.agent === null ? undefined : `agent:${state.agent.name}`;
    case "channel": {
      const channel = state.channel?.name ?? state.thread?.root.channel;

      return channel === undefined ? undefined : `channel:${channel}`;
    }

    default:
      return undefined;
  }
}

export function sidebarRows(state: WatchState): SidebarRow[] {
  const snapshot = state.snapshot;

  if (snapshot === null) return [];

  const channels = snapshot.channels
    .filter(({ name }) => !isDirectChannel(name))
    .sort((left, right) => {
      const order = Number(right.name === "general") - Number(left.name === "general");

      return order || left.name.localeCompare(right.name);
    });

  const last = new Map<string, number>();
  const role = snapshot.status.me.role;

  for (const entry of state.activity) {
    if (entry.event !== undefined && !canShowWatchEvent(entry.event, role)) continue;

    if (entry.channel != null)
      last.set(entry.channel, Math.max(entry.lastAt ?? entry.at, last.get(entry.channel) ?? 0));
  }

  for (const entry of snapshot.pending) {
    if (!canShowWatchEvent(entry, role)) continue;

    if (entry.channel !== null)
      last.set(entry.channel, Math.max(entry.ts, last.get(entry.channel) ?? 0));
  }

  const directs = snapshot.channels
    .filter(({ name }) => isDirectChannel(name))
    .sort(
      (left, right) =>
        (last.get(right.name) ?? 0) - (last.get(left.name) ?? 0) ||
        left.name.localeCompare(right.name),
    );

  return [
    { kind: "jump", key: "jump", label: "Jump to…" },
    { kind: "pings", key: "pings", label: "Pings" },
    { kind: "tasks", key: "tasks", label: "Tasks" },
    ...channels.map((channel): SidebarRow => ({
      kind: "channel",
      key: `channel:${channel.name}`,
      label: channelLabel(channel.name),
      channel,
    })),
    ...directs.map((channel): SidebarRow => ({
      kind: "direct",
      key: `channel:${channel.name}`,
      label: directLabel(channel.name, snapshot.status.me.name),
      channel,
    })),
    ...orderedAgents(snapshot.agents, snapshot.status.me.name).map((agent): SidebarRow => ({
      kind: "agent",
      key: `agent:${agent.name}`,
      label: agent.name,
      agent,
    })),
  ];
}

const GUARD_OPERATIONS: Record<GuardDetail["op"], string> = {
  post: "post",
  dm: "direct message",
  "task.add": "task brief",
  "task.done": "task result",
  "task.release": "handoff note",
  "status.set": "status update",
};

function describe(event: BoardEvent): string {
  const actor = flat(event.actor);
  const where = event.channel === null ? "" : ` ${flat(channelLabel(event.channel))}`;
  const id = event.task?.id ?? "?";
  const detail = event.detail === null ? null : flat(event.detail);

  switch (event.type) {
    case "message.posted":
      return `${actor}${where}: ${body(event.message)}`;
    case "task.created":
      return `${actor} added #${id}: ${flat(event.task?.brief ?? "")}`;
    case "task.taken":
      return `${actor} took #${id}${detail === null ? "" : ` (${detail})`}`;
    case "task.take_refused":
      return `${actor} tried #${id} → held by ${detail || "someone"}`;
    case "task.done":
      return `${actor} finished #${id}: ${body(event.message)}`;
    case "task.released":
      return `${actor} released #${id}`;
    case "task.assigned":
      return `#${id} assigned to ${detail ?? "anyone"}`;
    case "task.reopened":
      return `${actor} reopened #${id}`;
    case "guard.blocked":
    case "guard.flagged":
    case "guard.unavailable": {
      const verb =
        event.type === "guard.unavailable" ? "unchecked" : event.type.slice("guard.".length);

      const checked = guardDetail(event);
      const checks = checked?.findings.map(({ check }) => check).join(", ") ?? "";
      const operation = GUARD_OPERATIONS[checked?.op ?? "post"];

      const findings = checks === "" ? "" : ` · ${checks}`;

      const blocked =
        event.type === "guard.blocked" || checked?.outcome === "blocked" ? " · nothing stored" : "";

      return `guard ${verb} a ${operation} by ${actor}${findings}${blocked}`;
    }

    default:
      return `${flat(event.type)} by ${actor}`;
  }
}

export function activityFrom(event: BoardEvent): Activity {
  return {
    key: `activity:e${event.seq}`,
    at: event.ts,
    target: threadOf(event),
    channel: event.channel,
    event,
    text: describe(event),
    headline: event.type === "message.posted" ? body(event.message) : undefined,
    context:
      event.channel === null ? event.actor : `${event.actor} · ${channelLabel(event.channel)}`,
  };
}

/** Seeds recent activity from the latest threads, before any live event arrives. */
export function seedActivity(threads: ThreadSummary[]): Activity[] {
  return threads.map((thread) => ({
    key: `activity:t${thread.root.id}`,
    at: thread.root.createdAt,
    lastAt: thread.lastAt,
    target: thread.root.id,
    channel: thread.root.channel,
    headline: thread.root.deleted ? "(deleted)" : thread.root.body,
    context: `${thread.root.author} · ${channelLabel(thread.root.channel)}`,
    text: `${flat(thread.root.author)} ${flat(channelLabel(thread.root.channel))}: ${thread.root.deleted ? "(deleted)" : flat(thread.root.body)}`,
  }));
}

/** Adds live events to the activity list, newest first, without repeats. */
export function addActivity(
  current: Activity[],
  events: BoardEvent[],
  compact = false,
): Activity[] {
  const fresh = events.flatMap((event) =>
    event.type.startsWith("token.") ||
    (compact && (event.type === "task.take_refused" || event.type.startsWith("guard."))) ||
    event.type === "board.settings"
      ? []
      : [activityFrom(event)],
  );

  const known = new Set(fresh.map((entry) => entry.key));
  const kept = current.flatMap((entry) => (known.has(entry.key) ? [] : [entry]));

  return [...fresh.reverse(), ...kept].slice(0, ACTIVITY_LIMIT);
}

/** Pings, tasks and activity as one list; this is what the cursor moves over. */
export interface Row {
  section: BoardSection;
  ping?: PingKind;
  key: string;
  target: number | null;
}

export function rows(state: WatchState, now: number): Row[] {
  const snapshot = state.snapshot;

  if (snapshot === null) return [];

  return [
    ...pings(snapshot, state.cleared, now, state.compact).map((ping) => ({
      section: "pings" as const,
      ping: ping.kind,
      key: ping.key,
      target: ping.target,
    })),
    ...activeTasks(snapshot).map((task) => ({
      section: "tasks" as const,
      key: `task:${task.id}`,
      target: task.id,
    })),
    ...state.activity.map((entry) => ({
      section: "activity" as const,
      key: entry.key,
      target: entry.target,
    })),
  ];
}

/**
 * The selected row's index: the row with the selected key, or, when that row went away, the row
 * now where it was. -1 when there are no rows.
 */
export function selectedIndex(state: WatchState, list: readonly { key: string }[]): number {
  if (list.length === 0) return -1;

  const found = state.selected === null ? -1 : list.findIndex((row) => row.key === state.selected);

  return found >= 0 ? found : Math.max(0, Math.min(state.selectedIndex, list.length - 1));
}

/** The number of pings, for the tab status. */
export function pingCount(state: WatchState, now: number): number {
  return state.snapshot === null
    ? 0
    : pings(state.snapshot, state.cleared, now, state.compact).length;
}
