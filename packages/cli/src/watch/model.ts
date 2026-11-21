import {
  type Agent,
  type BoardEvent,
  type Channel,
  type Status,
  type Task,
  type Thread,
  type ThreadSummary,
  baseOf,
  channelLabel,
  guardFindings,
} from "@beachside-internal/beachbar-protocol";

/** How long a holder can be silent before the watch marks its task stale when takeover is off. */
export const STALE_HINT_MS = 15 * 60_000;

const ACTIVITY_LIMIT = 50;

/** What the watch last fetched from the board. */
export interface Snapshot {
  status: Status;
  tasks: Task[];
  agents: Agent[];
  channels: Channel[];
  threads: ThreadSummary[];
  /** The viewer's inbox, read without advancing it. */
  pending: BoardEvent[];
}

export type PingKind = "mention" | "dm" | "thread" | "task" | "stale" | "guard";

/** Something that wants the viewer's attention. */
export interface Ping {
  key: string;
  kind: PingKind;
  /** The thread Enter opens. */
  target: number | null;
  at: number;
  who: string;
  text: string;
}

export interface Activity {
  key: string;
  at: number;
  target: number | null;
  text: string;
}

export type Screen = "board" | "thread" | "agents" | "channels";

export type Connection = "connecting" | "live" | "reconnecting";

export interface WatchState {
  screen: Screen;
  snapshot: Snapshot | null;
  /** Pings the viewer opened; they stay hidden. */
  cleared: Set<string>;
  activity: Activity[];
  /** Index into the board screen's selectable rows. */
  selected: number;
  thread: Thread | null;
  scroll: number;
  connection: Connection;
  error: string | null;
}

export function initialState(): WatchState {
  return {
    screen: "board",
    snapshot: null,
    cleared: new Set(),
    activity: [],
    selected: 0,
    thread: null,
    scroll: 0,
    connection: "connecting",
    error: null,
  };
}

function flat(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function threadOf(event: BoardEvent): number | null {
  return event.message?.root ?? event.message?.id ?? event.task?.id ?? null;
}

function pingKind(event: BoardEvent): PingKind | null {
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

function pingText(event: BoardEvent, kind: PingKind): string {
  if (kind === "guard") {
    const findings = guardFindings(event);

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

  return flat(event.message?.body ?? event.type);
}

/** The viewer's pings: inbox events that name them, guard events, and stale tasks. */
export function pings(snapshot: Snapshot, cleared: ReadonlySet<string>, now: number): Ping[] {
  const found: Ping[] = [];

  for (const event of snapshot.pending) {
    const kind = pingKind(event);
    const key = `e${event.seq}`;

    if (kind === null || cleared.has(key)) continue;

    found.push({
      key,
      kind,
      target: threadOf(event),
      at: event.ts,
      who: event.actor,
      text: pingText(event, kind),
    });
  }

  // With takeover off nobody can pick up a silent holder's task, so a human should look.
  if (snapshot.status.board.settings.staleMinutes === 0) {
    const seen = new Map(snapshot.agents.map((agent) => [agent.name, agent.lastSeen]));

    for (const task of snapshot.tasks) {
      if (task.state !== "taken" || task.holder === null) continue;

      const last = seen.get(task.holder) ?? task.takenAt ?? now;
      const key = `stale${task.id}:${task.holder}:${last}`;

      if (now - last < STALE_HINT_MS || cleared.has(key)) continue;

      found.push({
        key,
        kind: "stale",
        target: task.id,
        at: last,
        who: task.holder,
        text: `task #${task.id} has had no activity: ${flat(task.brief)}`,
      });
    }
  }

  return found.sort((left, right) => right.at - left.at);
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

function describe(event: BoardEvent): string {
  const message = event.message;
  const where = event.channel === null ? "" : ` ${channelLabel(event.channel)}`;

  switch (event.type) {
    case "message.posted":
      return `${event.actor}${where}: ${flat(message?.body ?? "")}`;
    case "task.created":
      return `${event.actor} added #${event.task?.id ?? "?"}: ${flat(event.task?.brief ?? "")}`;
    case "task.taken":
      return `${event.actor} took #${event.task?.id ?? "?"}${event.detail === null ? "" : ` (${event.detail})`}`;
    case "task.done":
      return `${event.actor} finished #${event.task?.id ?? "?"}: ${flat(message?.body ?? "")}`;
    case "task.released":
      return `${event.actor} released #${event.task?.id ?? "?"}`;
    case "task.assigned":
      return `#${event.task?.id ?? "?"} assigned to ${event.detail ?? "anyone"}`;
    case "task.reopened":
      return `${event.actor} reopened #${event.task?.id ?? "?"}`;
    default:
      return `${event.type} by ${event.actor}`;
  }
}

/** Seeds recent activity from the latest threads, before any live event arrives. */
export function seedActivity(threads: ThreadSummary[]): Activity[] {
  return threads.map((thread) => ({
    key: `t${thread.root.id}`,
    at: thread.lastAt,
    target: thread.root.id,
    text: `${thread.root.author} ${channelLabel(thread.root.channel)}: ${flat(thread.root.deleted ? "(deleted)" : thread.root.body)}`,
  }));
}

/** Adds live events to the activity list, newest first, without repeats. */
export function addActivity(current: Activity[], events: BoardEvent[]): Activity[] {
  const fresh = events.flatMap((event) =>
    event.type.startsWith("token.") ||
    event.type.startsWith("guard.") ||
    event.type === "board.settings"
      ? []
      : [{ key: `e${event.seq}`, at: event.ts, target: threadOf(event), text: describe(event) }],
  );

  const known = new Set(fresh.map((entry) => entry.key));
  const kept = current.flatMap((entry) => (known.has(entry.key) ? [] : [entry]));

  return [...fresh.reverse(), ...kept].slice(0, ACTIVITY_LIMIT);
}

/** Pings, tasks and activity as one list; this is what the cursor moves over. */
export interface Row {
  section: "pings" | "tasks" | "activity";
  key: string;
  target: number | null;
}

export function rows(state: WatchState, now: number): Row[] {
  const snapshot = state.snapshot;

  if (snapshot === null) return [];

  return [
    ...pings(snapshot, state.cleared, now).map((ping) => ({
      section: "pings" as const,
      key: ping.key,
      target: ping.target,
    })),
    ...activeTasks(snapshot).map((task) => ({
      section: "tasks" as const,
      key: `task${task.id}`,
      target: task.id,
    })),
    ...state.activity.map((entry) => ({
      section: "activity" as const,
      key: entry.key,
      target: entry.target,
    })),
  ];
}

/** The number of pings, for the tab status. */
export function pingCount(state: WatchState, now: number): number {
  return state.snapshot === null ? 0 : pings(state.snapshot, state.cleared, now).length;
}
