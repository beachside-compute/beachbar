import { type Message, type Task, channelLabel } from "@beachside-internal/beachbar-protocol";

import { author, plainSummary } from "./content-format";
import {
  type ChannelView,
  type Jump,
  type JumpResult,
  type SidebarRow,
  type Snapshot,
  type WatchState,
  needsYou,
  sidebarRows,
} from "./model";

const RESULT_LIMIT = 5;

export type JumpQuery =
  | { kind: "empty" }
  | { kind: "id"; id: number }
  | { kind: "channel"; term: string }
  | { kind: "agent"; term: string }
  | { kind: "words"; term: string; search: string | null };

interface RecentPlace {
  entry: JumpResult;
  channel: string | null;
}

export function parseJumpQuery(query: string): JumpQuery {
  const words = query.trim();
  const term = words.toLowerCase();

  if (term === "") return { kind: "empty" };

  if (term.startsWith("@")) return { kind: "agent", term: term.slice(1) };

  if (term.startsWith("#")) {
    const channel = term.slice(1);

    return /^\d+$/u.test(channel)
      ? { kind: "id", id: Number(channel) }
      : { kind: "channel", term: channel };
  }

  return { kind: "words", term, search: words.length >= 3 ? words : null };
}

export class JumpPalette {
  private recent: RecentPlace[] = [];

  remember(target: JumpResult["target"], label: string, channel: string | null): void {
    const id = target.kind === "thread" ? target.id : target.name;
    const key = `recent:${target.kind}:${id}`;
    const entry: JumpResult = { group: "Recent", key, label, target };

    this.recent = [
      { entry, channel },
      ...this.recent.filter((place) => place.entry.key !== key),
    ].slice(0, RESULT_LIMIT);
  }

  results(
    query: JumpQuery,
    state: WatchState,
    channels: Iterable<ChannelView>,
    now: number,
  ): JumpResult[] {
    const { snapshot } = state;

    if (snapshot === null) return [];

    if (query.kind === "id")
      return exactResult(query.id, knownTasks(state, channels), state.subjects);

    const places = sidebarRows(state);

    if (query.kind === "channel") return channelResults(places, query.term);

    if (query.kind === "agent") return agentResults(places, query.term);

    const tasks = knownTasks(state, channels);

    if (query.kind === "empty") {
      const needs = [...tasks.values()]
        .filter((task) => needsYou(task, snapshot, now))
        .sort((left, right) => right.id - left.id)
        .slice(0, RESULT_LIMIT)
        .map((task) => taskResult(task, "Needs you"));

      return [
        ...this.recentResults(snapshot, tasks),
        ...needs,
        ...channelResults(places, ""),
        ...agentResults(places, ""),
      ];
    }

    return [
      ...taskResults(tasks, query.term, snapshot, now),
      ...channelResults(places, query.term),
      ...agentResults(places, query.term),
    ];
  }

  private recentResults(snapshot: Snapshot, tasks: ReadonlyMap<number, Task>): JumpResult[] {
    return this.recent.flatMap(({ entry, channel }): JumpResult[] => {
      const { target } = entry;

      if (channel !== null && !snapshot.channels.some(({ name }) => name === channel)) return [];

      if (target.kind === "agent" && !snapshot.agents.some(({ name }) => name === target.name))
        return [];

      if (target.kind !== "thread") return [entry];

      const task = tasks.get(target.id) ?? target.task;

      if (task?.state === "done") return [];

      return task === undefined
        ? [entry]
        : [{ ...entry, label: `#${task.id} ${task.brief}`, target: { ...target, task } }];
    });
  }
}

function knownTasks(state: WatchState, channels: Iterable<ChannelView>): Map<number, Task> {
  const { snapshot, thread } = state;
  const tasks = new Map<number, Task>();

  for (const channel of channels) {
    for (const { task } of channel.threads ?? []) {
      if (task !== null) tasks.set(task.id, task);
    }
  }

  for (const task of snapshot?.tasks ?? []) tasks.set(task.id, task);

  if (thread?.task != null) tasks.set(thread.task.id, thread.task);

  return tasks;
}

function taskResult(task: Task, group: "Tasks" | "Needs you" = "Tasks"): JumpResult {
  return {
    group,
    key: `task:${task.id}`,
    label: `#${task.id} ${task.brief}`,
    target: { kind: "thread", id: task.id, task },
  };
}

function exactResult(
  id: number,
  tasks: ReadonlyMap<number, Task>,
  subjects: ReadonlyMap<number, string>,
): JumpResult[] {
  if (!Number.isSafeInteger(id) || id < 1) return [];

  const task = tasks.get(id);

  if (task !== undefined) return [taskResult(task)];

  return [
    {
      group: "Messages",
      key: `thread:${id}`,
      label: `#${id} ${subjects.get(id) ?? "Thread"}`,
      target: { kind: "thread", id },
    },
  ];
}

function taskResults(
  tasks: ReadonlyMap<number, Task>,
  term: string,
  snapshot: Snapshot,
  now: number,
): JumpResult[] {
  const rank = { open: 1, taken: 2, done: 3 };
  const taskRank = (task: Task): number => (needsYou(task, snapshot, now) ? 0 : rank[task.state]);

  return [...tasks.values()]
    .filter(({ brief, id }) => brief.toLowerCase().includes(term) || String(id).includes(term))
    .sort((left, right) => {
      const order = taskRank(left) - taskRank(right);

      if (order !== 0) return order;

      if (left.state === "done") {
        return (right.settledAt ?? 0) - (left.settledAt ?? 0) || right.id - left.id;
      }

      return right.id - left.id;
    })
    .slice(0, RESULT_LIMIT)
    .map((task) => taskResult(task));
}

function channelResults(places: readonly SidebarRow[], term: string): JumpResult[] {
  return places
    .flatMap((row): JumpResult[] => {
      if (row.kind !== "channel" && row.kind !== "direct") return [];

      if (!row.label.toLowerCase().includes(term) && !row.channel.name.includes(term)) return [];

      return [
        {
          group: row.kind === "direct" ? "Direct" : "Channels",
          key: row.key,
          label: row.label,
          target: { kind: "channel", name: row.channel.name },
        },
      ];
    })
    .slice(0, RESULT_LIMIT);
}

function agentResults(places: readonly SidebarRow[], term: string): JumpResult[] {
  return places
    .filter((row) => row.kind === "agent")
    .filter(({ agent }) => agent.name.toLowerCase().includes(term))
    .sort(
      (left, right) =>
        Number(right.agent.presence === "online") - Number(left.agent.presence === "online") ||
        left.agent.name.localeCompare(right.agent.name),
    )
    .slice(0, RESULT_LIMIT)
    .map((row) => ({
      group: "Agents",
      key: row.key,
      label: row.label,
      target: { kind: "agent", name: row.agent.name },
    }));
}

export function messageResults(messages: Message[], viewer: string): JumpResult[] {
  return messages
    .filter(({ deleted }) => !deleted)
    .slice(0, RESULT_LIMIT)
    .map((entry) => {
      const sender = author(entry.author, viewer)
        .map(({ text }) => text)
        .join("");

      return {
        group: "Messages",
        key: `message:${entry.id}`,
        label: `${sender} ${channelLabel(entry.channel)} · ${plainSummary(entry.body)}`,
        target: { kind: "thread", id: entry.root ?? entry.id },
      };
    });
}

export function replaceJumpResults(jump: Jump, results: JumpResult[]): void {
  const selected = jump.results[jump.index]?.key;

  jump.results = results;
  jump.index = Math.max(
    0,
    results.findIndex(({ key }) => key === selected),
  );
}

export function jumpGroupIndex(jump: Jump, reverse: boolean): number {
  const first = jump.results.flatMap((result, index) =>
    result.group === jump.results[index - 1]?.group ? [] : [index],
  );

  if (first.length === 0) return jump.index;

  const group = jump.results[jump.index]?.group;
  const index = first.findIndex((at) => jump.results[at]?.group === group);

  return first[(index + (reverse ? first.length - 1 : 1)) % first.length] ?? 0;
}
