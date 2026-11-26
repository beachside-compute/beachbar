import { age, channelLabel } from "@beachside-internal/beachbar-protocol";

import { flat } from "./cells";
import {
  type BoardSection,
  type PingKind,
  type WatchState,
  activeTasks,
  pingLabel,
  pings,
} from "./model";
import type { StyleRole } from "./theme";

export const PING_DISPLAY: Record<PingKind, { glyph: string; text: string; tone: StyleRole }> = {
  mention: { glyph: "@", text: "Mention", tone: "ping" },
  dm: { glyph: "»", text: "Direct message", tone: "accent" },
  thread: { glyph: "↩", text: "Thread reply", tone: "info" },
  task: { glyph: "#", text: "Task update", tone: "positive" },
  stale: { glyph: "~", text: "Stale task", tone: "warn" },
  guard: { glyph: "!", text: "Guard event", tone: "error" },
};

export type Metadata = string | [text: string, tone: StyleRole];

function metadata(...parts: Metadata[]): Metadata[] {
  return parts.filter(Boolean);
}

export interface SelectableRow {
  key: string;
  target?: number;
  more?: BoardSection;
  channel?: string;
  agent?: string;
  older?: number;
  ping?: PingKind;
}

interface StackedRow extends SelectableRow {
  title: string;
  meta?: string | Metadata[];
}

interface Group {
  title: string;
  summary?: string;
  tone?: StyleRole;
  empty?: string;
  notice?: string;
  rows: StackedRow[];
}

export function subject(text: string): string {
  const first = text.split(/\n|(?<=[.!?])\s+/u, 1)[0] ?? "";

  return flat(first) || flat(text);
}

const AGE_BUCKETS = [
  [1, "<1m"],
  [5, "<5m"],
  [15, "<15m"],
  [60, "<1h"],
  [240, "<4h"],
  [1440, "<1d"],
] as const;

export function activityAge(at: number, now: number): string {
  const minutes = (now - at) / 60_000;

  return AGE_BUCKETS.find(([limit]) => minutes < limit)?.[1] ?? `${Math.floor(minutes / 1440)}d`;
}

function preview(group: Group, section: BoardSection, limit: number, noun: string): Group {
  const remaining = group.rows.length - limit;

  if (remaining <= 0) return group;

  return {
    ...group,
    rows: [
      ...group.rows.slice(0, limit),
      {
        key: `more:${section}`,
        title: `↓  ${remaining} more ${noun}${remaining === 1 ? "" : "s"}`,
        more: section,
      },
    ],
  };
}

export function stackedGroups(state: WatchState, now: number): Group[] {
  const snapshot = state.snapshot;

  if (snapshot === null) return [];

  if (state.screen === "agents") {
    const agents = [...snapshot.agents].sort(
      (a, b) => b.lastSeen - a.lastSeen || a.name.localeCompare(b.name),
    );

    return [
      {
        title: "Agents",
        tone: "accent",
        summary: String(agents.length),
        empty: "No agents seen",
        rows: agents.map((agent) => ({
          key: `agent:${agent.name}`,
          title: agent.name,
          meta: metadata(
            agent.role,
            agent.presence === "online"
              ? ["Online", "positive"]
              : agent.presence === "idle"
                ? "Idle"
                : "Away",
            `Last seen ${age(agent.lastSeen, now)} ago`,
            agent.holding.length === 0 ? "" : `Holding #${agent.holding.join(" #")}`,
            agent.status === null ? "" : flat(agent.status),
          ),
          agent: agent.name,
        })),
      },
    ];
  }

  if (state.screen === "agent" && state.agent !== null) {
    const agent = state.agent;

    const rows: StackedRow[] = agent.messages.map((message) => ({
      key: `agent-message:${message.id}`,
      title: subject(message.body),
      meta: [
        message.author,
        channelLabel(message.channel),
        message.root === null ? `#${message.id}` : `Reply in #${message.root}`,
        activityAge(message.createdAt, now),
      ].join(" · "),
      target: message.root ?? message.id,
    }));

    if (agent.next !== null) {
      rows.push({
        key: "agent-older",
        title: agent.loading ? "Loading older messages…" : "↓  Older messages…",
        older: agent.next,
      });
    }

    return [
      {
        title: agent.name,
        summary: "Messages",
        empty: agent.loading || agent.error !== null ? undefined : "No visible messages",
        notice: agent.loading && agent.messages.length === 0 ? "Loading agent history…" : undefined,
        rows,
      },
    ];
  }

  if (state.screen === "channels") {
    return [
      {
        title: "Channels",
        summary: String(snapshot.channels.length),
        empty: "No channels",
        rows: snapshot.channels.map((channel) => ({
          key: `channel:${channel.name}`,
          title: channelLabel(channel.name),
          meta:
            channel.visibility === "private"
              ? `Private · ${channel.members.join(", ")}`
              : "Open channel",
          channel: channel.name,
        })),
      },
    ];
  }

  if (state.screen === "channel" && state.channel !== null) {
    const channel = state.channel;

    return [
      {
        title: channelLabel(channel.name),
        empty:
          channel.error === null
            ? channel.threads === null
              ? "Loading threads…"
              : "No threads"
            : undefined,
        rows: (channel.threads ?? []).map(({ root, task, replies, lastAt }) => {
          const body = root.deleted ? "(deleted)" : root.body;
          const status = task === null ? "" : ` · ${task.state}`;
          const count = replies === 0 ? "" : ` · ${replies} ${replies === 1 ? "reply" : "replies"}`;

          return {
            key: `thread:${root.id}`,
            title: subject(body),
            meta: `#${root.id} · ${root.author}${status}${count} · ${activityAge(lastAt, now)}`,
            target: root.id,
          };
        }),
      },
    ];
  }

  const found = pings(snapshot, state.cleared, now);
  const tasks = activeTasks(snapshot);
  const briefs = new Map(tasks.map((task) => [task.id, task.brief]));
  const taken = tasks.filter((task) => task.state === "taken").length;
  const plus = snapshot.tasksCapped ? "+" : "";

  const groups: Record<BoardSection, Group> = {
    pings: {
      title: "Pings",
      tone: "ping",
      summary: `${pingLabel(snapshot, found.length)} waiting`,
      empty: snapshot.more ? "More waiting · beachbar inbox" : "No waiting pings",
      rows: found.map((ping) => {
        const target = ping.target ?? undefined;

        const brief =
          target === undefined ? null : (briefs.get(target) ?? state.subjects.get(target));

        const meta = metadata(
          [PING_DISPLAY[ping.kind].text, PING_DISPLAY[ping.kind].tone],
          ping.who,
          ping.where,
          target === undefined ? "" : `#${target}`,
          activityAge(ping.at, now),
        );

        return {
          key: ping.key,
          title: subject(ping.subject ?? brief ?? ping.text),
          meta,
          target,
          ping: ping.kind,
        };
      }),
    },
    tasks: {
      title: "Tasks",
      tone: "accent",
      summary: `${tasks.length - taken}${plus} open · ${taken}${plus} taken`,
      empty: "No open tasks",
      rows: tasks.map((task) => {
        const status =
          task.state === "taken"
            ? `Taken by ${task.holder ?? "?"}${task.stale ? " (stale)" : ""}`
            : task.assignee === null
              ? "Open"
              : `Open · for ${task.assignee}`;

        const replies =
          task.replies === 0 ? "" : `${task.replies} ${task.replies === 1 ? "reply" : "replies"}`;

        return {
          key: `task:${task.id}`,
          title: subject(task.brief),
          meta: metadata(
            `#${task.id}`,
            channelLabel(task.channel),
            [status, task.stale ? "warn" : task.state === "open" ? "positive" : "accent"],
            replies,
          ),
          target: task.id,
        };
      }),
    },
    activity: {
      title: "Activity",
      tone: "info",
      empty: "No recent activity",
      rows: state.activity.map((entry) => ({
        key: entry.key,
        title: subject(entry.headline || entry.text),
        meta: [
          activityAge(entry.at, now),
          entry.context,
          entry.target === null ? "" : `#${entry.target}`,
        ]
          .filter(Boolean)
          .join(" · "),
        target: entry.target ?? undefined,
      })),
    },
  };

  if (state.section !== null) return [groups[state.section]];

  return [
    preview(groups.pings, "pings", state.previewLimit, "ping"),
    preview(groups.tasks, "tasks", state.previewLimit, "task"),
    preview(groups.activity, "activity", state.previewLimit, "event"),
  ];
}
