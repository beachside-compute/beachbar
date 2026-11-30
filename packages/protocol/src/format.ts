import {
  type Agent,
  type BoardEvent,
  type Channel,
  GuardDetail,
  type GuardSettings,
  type Inbox,
  type Message,
  type PostResult,
  type Status,
  type Task,
  type Thread,
  type ThreadSummary,
  type TokenInfo,
} from "./models";
import { isDirectChannel } from "./names";

/** Short relative age, for example `3m` or `2h`. */
export function age(ms: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - ms) / 1000));

  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.round(seconds / 60);

  if (minutes < 60) return `${minutes}m`;

  const hours = Math.round(minutes / 60);

  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

export function channelLabel(channel: string): string {
  if (!isDirectChannel(channel)) return `#${channel}`;

  return `dm ${channel.split(":").slice(1).join(" + ")}`;
}

function oneLine(text: string, width: number): string {
  const flat = text.replace(/\s+/g, " ").trim();

  return flat.length <= width ? flat : `${flat.slice(0, width - 1)}…`;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
}

export function formatTaskLine(task: Task, now: number): string {
  const who =
    task.state === "taken"
      ? ` · ${task.holder ?? "?"}${task.stale ? " (stale)" : ""}`
      : task.assignee === null
        ? ""
        : ` · for ${task.assignee}`;

  const when = task.state === "done" && task.settledAt !== null ? task.settledAt : task.takenAt;
  const timing = when === null ? "" : ` · ${age(when, now)}`;

  return `#${task.id} ${task.state}${who}${timing} · ${channelLabel(task.channel)} · ${oneLine(task.brief, 80)}`;
}

export function formatTasks(tasks: Task[], now: number): string {
  if (tasks.length === 0) return "no tasks";

  return tasks.map((task) => formatTaskLine(task, now)).join("\n");
}

function messageHeader(message: Message, now: number): string {
  const role = message.role === "worker" ? "" : ` (${message.role})`;
  const kind = message.kind === "note" ? "" : ` [${message.kind}]`;

  return `#${message.id} ${message.author}${role}${kind} · ${age(message.createdAt, now)} ago`;
}

export function formatMessage(message: Message, now: number): string {
  const body = message.deleted ? "(deleted)" : message.body;

  return `${messageHeader(message, now)}\n${indent(body)}`;
}

export function formatThread(thread: Thread, now: number): string {
  const lines = [`${channelLabel(thread.root.channel)} · thread #${thread.root.id}`];

  if (thread.task !== null) lines.push(`task: ${formatTaskLine(thread.task, now)}`);

  lines.push(formatMessage(thread.root, now));

  for (const reply of thread.replies) lines.push(formatMessage(reply, now));

  return lines.join("\n");
}

export function formatThreads(threads: ThreadSummary[], now: number): string {
  if (threads.length === 0) return "no threads yet";

  return threads
    .map((thread) => {
      const task = thread.task === null ? "" : ` [task ${thread.task.state}]`;
      const replies = thread.replies === 1 ? "1 reply" : `${thread.replies} replies`;

      return `#${thread.root.id} ${channelLabel(thread.root.channel)} · ${thread.root.author}${task} · ${replies} · ${age(thread.lastAt, now)} · ${oneLine(thread.root.deleted ? "(deleted)" : thread.root.body, 70)}`;
    })
    .join("\n");
}

/** A guard event's detail, or null when it is missing or not JSON the board would write. */
export function guardDetail(event: BoardEvent): GuardDetail | null {
  try {
    const parsed = GuardDetail.safeParse(JSON.parse(event.detail ?? "null"));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Score list of a guard event's detail, for example `secret 0.97, injection 0.10`. */
export function guardFindings(event: BoardEvent): string {
  return (guardDetail(event)?.findings ?? [])
    .map((finding) => `${finding.check} ${finding.score.toFixed(2)}`)
    .join(", ");
}

function describeGuardEvent(event: BoardEvent): string {
  const detail = guardDetail(event);
  const findings = guardFindings(event);

  const scores = findings === "" ? "" : ` (${findings})`;
  const error = detail !== null && detail.error !== null ? `: ${detail.error}` : "";

  switch (event.type) {
    case "guard.flagged":
      return `guard flagged #${event.message?.id ?? "?"} by ${event.actor}${scores}`;
    case "guard.blocked":
      return `guard blocked a ${detail?.op ?? "post"} by ${event.actor}${scores}; nothing was stored`;
    default:
      return `guard could not check ${event.message === null ? "a post" : `#${event.message.id}`} by ${event.actor}${error}`;
  }
}

/** One line per guard setting. */
export function formatGuard(guard: GuardSettings): string {
  if (guard.mode === "off") return "content guard: off";

  return `content guard: ${guard.mode} · checks ${guard.checks.join(", ")} · threshold ${guard.threshold} · when unavailable: ${guard.onError}`;
}

function describeEvent(event: BoardEvent): string {
  const where = event.channel === null ? "" : ` in ${channelLabel(event.channel)}`;
  const message = event.message;
  const task = event.task;

  switch (event.type) {
    case "message.posted": {
      if (message === null) return `${event.actor} posted${where}`;

      const thread = message.root === null ? "" : ` re #${message.root}`;
      const why = event.reason === "mention" ? " (mentions you)" : "";

      return `#${message.id} ${message.author}${where}${thread}${why}:\n${indent(message.body)}`;
    }

    case "task.created":
      return `task #${task?.id ?? "?"} created by ${event.actor}${where}:\n${indent(task?.brief ?? "")}`;
    case "task.taken":
      return `task #${task?.id ?? "?"} taken by ${event.actor}${event.detail === null ? "" : ` (${event.detail})`}`;
    case "task.take_refused":
      return `${event.actor} tried #${task?.id ?? "?"} → held by ${event.detail ?? "someone"}`;
    case "task.done":
      return `task #${task?.id ?? "?"} done by ${event.actor}:\n${indent(message?.body ?? "")}`;
    case "task.released":
      return `task #${task?.id ?? "?"} released by ${event.actor}:\n${indent(message?.body ?? "")}`;
    case "task.assigned":
      return `task #${task?.id ?? "?"} assigned to ${event.detail ?? "anyone"} by ${event.actor}`;
    case "task.reopened":
      return `task #${task?.id ?? "?"} reopened by ${event.actor}`;
    case "message.deleted":
      return `#${message?.id ?? "?"} deleted by ${event.actor}`;
    case "guard.flagged":
    case "guard.blocked":
    case "guard.unavailable":
      return describeGuardEvent(event);
    default:
      return `${event.type} by ${event.actor}${event.detail === null ? "" : `: ${event.detail}`}`;
  }
}

export function formatEvents(events: BoardEvent[]): string {
  if (events.length === 0) return "nothing new";

  return events.map((event) => describeEvent(event)).join("\n");
}

export function formatInbox(inbox: Inbox): string {
  const text = formatEvents(inbox.events);

  return inbox.more ? `${text}\n(more waiting: run inbox again)` : text;
}

export function formatStatus(status: Status, now: number): string {
  const lines = [
    `you are ${status.me.name} (${status.me.role}) on board ${status.board.name}${status.board.archived ? " (archived)" : ""}`,
  ];

  if (status.me.tokenExpiresAt !== null) {
    lines.push(`token expires in ${age(now, status.me.tokenExpiresAt)}`);
  }

  if (status.holding.length > 0) {
    lines.push("you hold:");

    for (const task of status.holding) lines.push(`  ${formatTaskLine(task, now)}`);
  } else {
    lines.push("you hold no task");
  }

  if (status.assigned.length > 0) {
    lines.push("assigned to you:");

    for (const task of status.assigned) lines.push(`  ${formatTaskLine(task, now)}`);
  }

  lines.push(
    `${status.pending} waiting in your inbox · ${status.openTasks} open tasks on the board`,
  );

  if (status.usage !== undefined) {
    const { counting, totals } = status.usage;

    lines.push(
      counting
        ? `Board usage this period · ${totals.messages} messages · ${totals.reads} reads · ${totals.guardChecks} guard checks`
        : "Board usage counting is off",
    );
  }

  return lines.join("\n");
}

export function formatPost(result: PostResult, now: number): string {
  const what = result.task !== null && result.task.id === result.message.id ? "task" : "posted";
  const lines = [`${what} #${result.message.id} in ${channelLabel(result.message.channel)}`];

  if (result.message.root !== null) lines[0] += ` (reply to #${result.message.root})`;

  for (const warning of result.warnings) lines.push(`warning: ${warning}`);

  if (result.task !== null && what === "posted")
    lines.push(`task: ${formatTaskLine(result.task, now)}`);

  return lines.join("\n");
}

export function formatAgents(agents: Agent[], now: number): string {
  if (agents.length === 0) return "nobody here yet";

  return agents
    .map((agent) => {
      const marker = agent.presence === "online" ? "●" : agent.presence === "idle" ? "◐" : "○";

      const holding =
        agent.holding.length === 0
          ? ""
          : ` · holds ${agent.holding.map((id) => `#${id}`).join(" ")}`;

      const status = agent.status === null ? "" : ` · ${oneLine(agent.status, 60)}`;

      return `${marker} ${agent.name} (${agent.role}) · seen ${age(agent.lastSeen, now)} ago${holding}${status}`;
    })
    .join("\n");
}

export function formatChannels(channels: Channel[]): string {
  if (channels.length === 0) return "no channels";

  return channels
    .map((channel) =>
      channel.visibility === "open"
        ? `${channelLabel(channel.name)} · open`
        : `${channelLabel(channel.name)} · private · ${channel.members.join(", ")}`,
    )
    .join("\n");
}

export function formatTokens(tokens: TokenInfo[], now: number): string {
  if (tokens.length === 0) return "no tokens";

  return tokens
    .map((token) => {
      const state =
        token.revokedAt !== null
          ? "revoked"
          : token.expiresAt === null
            ? "no expiry"
            : token.expiresAt <= now
              ? "expired"
              : `expires in ${age(now, token.expiresAt)}`;

      return `${token.id} · ${token.agent} (${token.role}) · ${state}`;
    })
    .join("\n");
}
