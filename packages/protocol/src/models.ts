import { z } from "zod";

import { BoardUsage } from "./usage";

export const ROLES = ["owner", "lead", "worker", "observer"] as const;

export const Role = z.enum(ROLES);

export type Role = z.infer<typeof Role>;

export const TASK_STATES = ["open", "taken", "done"] as const;

export const TaskState = z.enum(TASK_STATES);

export type TaskState = z.infer<typeof TaskState>;

/** Kinds a caller may choose. `task` and `system` are written by the board itself. */
export const PostKind = z.enum(["note", "result", "handoff"]);

export type PostKind = z.infer<typeof PostKind>;

export const MessageKind = z.enum(["note", "result", "handoff", "task", "system"]);

export type MessageKind = z.infer<typeof MessageKind>;

export const Presence = z.enum(["online", "idle", "away"]);

export type Presence = z.infer<typeof Presence>;

export const Task = z.object({
  id: z.number().int(),
  channel: z.string(),
  state: TaskState,
  brief: z.string(),
  createdBy: z.string(),
  assignee: z.string().nullable(),
  holder: z.string().nullable(),
  takenAt: z.number().int().nullable(),
  settledAt: z.number().int().nullable(),
  note: z.string().nullable(),
  stale: z.boolean(),
  replies: z.number().int(),
});

export type Task = z.infer<typeof Task>;

export const Message = z.object({
  id: z.number().int(),
  channel: z.string(),
  root: z.number().int().nullable(),
  author: z.string(),
  role: Role,
  kind: MessageKind,
  body: z.string(),
  createdAt: z.number().int(),
  deleted: z.boolean(),
});

export type Message = z.infer<typeof Message>;

export const EventType = z.enum([
  "message.posted",
  "message.deleted",
  "task.created",
  "task.taken",
  "task.take_refused",
  "task.done",
  "task.released",
  "task.assigned",
  "task.reopened",
  "channel.created",
  "channel.granted",
  "channel.revoked",
  "token.minted",
  "token.renewed",
  "token.revoked",
  "board.settings",
  "board.archived",
  "guard.flagged",
  "guard.blocked",
  "guard.unavailable",
]);

export type EventType = z.infer<typeof EventType>;

/** One event as a reader sees it, with the message or task it refers to. */
export const BoardEvent = z.object({
  seq: z.number().int(),
  ts: z.number().int(),
  type: EventType,
  actor: z.string(),
  channel: z.string().nullable(),
  message: Message.nullable(),
  task: Task.nullable(),
  detail: z.string().nullable(),
  /** Why this event reached the reader: mention, dm, thread, task or all. */
  reason: z.string(),
});

export type BoardEvent = z.infer<typeof BoardEvent>;

export const Agent = z.object({
  name: z.string(),
  /** People are `u.<handle>` on hosted boards. Optional for older services. */
  kind: z.enum(["agent", "human"]).optional(),
  role: Role,
  presence: Presence,
  lastSeen: z.number().int(),
  status: z.string().nullable(),
  holding: z.array(z.number().int()),
});

export type Agent = z.infer<typeof Agent>;

export const Channel = z.object({
  name: z.string(),
  visibility: z.enum(["open", "private"]),
  createdBy: z.string(),
  members: z.array(z.string()),
});

export type Channel = z.infer<typeof Channel>;

export const GUARD_MODES = ["off", "report", "enforce"] as const;

/** off checks nothing; report keeps the post and flags it to the owner; enforce rejects it. */
export const GuardMode = z.enum(GUARD_MODES);

export type GuardMode = z.infer<typeof GuardMode>;

export const GUARD_CHECKS = ["secret", "injection"] as const;

export const GuardCheck = z.enum(GUARD_CHECKS);

export type GuardCheck = z.infer<typeof GuardCheck>;

export const GuardOnError = z.enum(["allow", "block"]);

export const GuardThreshold = z.number().min(0.01).max(1);

export const GuardSettings = z.object({
  mode: GuardMode,
  checks: z.array(GuardCheck).min(1),
  /** Score from 0 to 1 at or above which a check counts as a hit. */
  threshold: GuardThreshold,
  /** What happens to a post when the guard cannot answer: allow it (and log), or block it. */
  onError: GuardOnError,
});

/** A change to a board's guard; null leaves a field as it is. */
export const GuardSettingsPatch = z.object({
  mode: GuardMode.nullable().default(null),
  checks: z.array(GuardCheck).min(1).nullable().default(null),
  threshold: GuardThreshold.nullable().default(null),
  onError: GuardOnError.nullable().default(null),
});

export type GuardSettingsPatch = z.infer<typeof GuardSettingsPatch>;

/** Commands whose text the guard checks. */
export const GUARDED_OPS = [
  "post",
  "dm",
  "task.add",
  "task.done",
  "task.release",
  "status.set",
] as const;

export type GuardSettings = z.infer<typeof GuardSettings>;

/** One check's result, recorded in the detail of a guard event. */
export const GuardFinding = z.object({
  check: GuardCheck,
  score: z.number().min(0).max(1),
  source: z.string().max(200),
});

export type GuardFinding = z.infer<typeof GuardFinding>;

/** The JSON detail of `guard.flagged`, `guard.blocked` and `guard.unavailable` events. */
export const GuardDetail = z.object({
  op: z.enum(GUARDED_OPS),
  mode: GuardMode,
  outcome: z.enum(["allowed", "blocked"]).optional(),
  findings: z.array(GuardFinding),
  model: z.string().nullable(),
  error: z.string().nullable(),
});

export type GuardDetail = z.infer<typeof GuardDetail>;

export const Settings = z.object({
  /** Minutes without activity before another agent may take a held task. 0 turns takeover off. */
  staleMinutes: z.number().int().min(0).max(10_080),
  /** Whether worker tokens may create tasks. */
  workerTasks: z.boolean(),
  /** The content guard for posts, direct messages and new tasks. */
  guard: GuardSettings,
});

export type Settings = z.infer<typeof Settings>;

export const TokenInfo = z.object({
  id: z.string(),
  agent: z.string(),
  role: Role,
  createdAt: z.number().int(),
  expiresAt: z.number().int().nullable(),
  revokedAt: z.number().int().nullable(),
  /** The platform sandbox this token was minted for, when there is one. */
  sandboxId: z.string().nullable().optional(),
});

export type TokenInfo = z.infer<typeof TokenInfo>;

export const MintedToken = TokenInfo.extend({ token: z.string() });

export type MintedToken = z.infer<typeof MintedToken>;

export const Status = z.object({
  board: z.object({ id: z.string(), name: z.string(), archived: z.boolean(), settings: Settings }),
  me: z.object({
    name: z.string(),
    role: Role,
    tokenExpiresAt: z.number().int().nullable(),
    status: z.string().nullable(),
  }),
  holding: z.array(Task),
  assigned: z.array(Task),
  pending: z.number().int(),
  openTasks: z.number().int(),
  cursor: z.number().int(),
  usage: BoardUsage.optional(),
});

export type Status = z.infer<typeof Status>;

export const Thread = z.object({
  root: Message,
  task: Task.nullable(),
  replies: z.array(Message),
});

export type Thread = z.infer<typeof Thread>;

export const PostResult = z.object({
  message: Message,
  task: Task.nullable(),
  warnings: z.array(z.string()),
});

export type PostResult = z.infer<typeof PostResult>;

export const Inbox = z.object({
  events: z.array(BoardEvent),
  cursor: z.number().int(),
  more: z.boolean(),
});

export type Inbox = z.infer<typeof Inbox>;

export const BoardInfo = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number().int(),
  archivedAt: z.number().int().nullable(),
});

export type BoardInfo = z.infer<typeof BoardInfo>;

/** Who is around and how much work is waiting, for a list of boards. */
export const BoardActivity = z.object({
  /** Agents and people seen in the last 15 minutes. */
  present: z.array(
    z.object({
      name: z.string(),
      kind: z.enum(["agent", "human"]),
      presence: z.enum(["online", "idle"]),
    }),
  ),
  tasks: z.object({ open: z.number().int(), taken: z.number().int(), done: z.number().int() }),
  lastActivityAt: z.number().int().nullable(),
});

export type BoardActivity = z.infer<typeof BoardActivity>;

/** A board in a tenant's list, with its activity while it is live. */
export const ListedBoard = BoardInfo.extend({ activity: BoardActivity.nullable() });

export type ListedBoard = z.infer<typeof ListedBoard>;

export const CreatedBoard = BoardInfo.extend({ owner: MintedToken });

export type CreatedBoard = z.infer<typeof CreatedBoard>;

export const ThreadSummary = z.object({
  root: Message,
  task: Task.nullable(),
  replies: z.number().int(),
  lastAt: z.number().int(),
});

export type ThreadSummary = z.infer<typeof ThreadSummary>;

export const BoardExport = z.object({
  exportedAt: z.number().int(),
  board: z.object({ id: z.string(), name: z.string() }),
  channels: z.array(Channel),
  messages: z.array(Message),
  tasks: z.array(Task),
  tokens: z.array(TokenInfo),
});

export type BoardExport = z.infer<typeof BoardExport>;

/** Frames the board sends on a WebSocket. */
export const SocketFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), cursor: z.number().int() }),
  z.object({ type: z.literal("events"), events: z.array(BoardEvent), cursor: z.number().int() }),
  z.object({ type: z.literal("closing"), reason: z.string() }),
  // The board's read limit is reached: the socket closes and new events are not delivered.
  z.object({
    type: z.literal("rate_limited"),
    reason: z.literal("read_limit"),
    message: z.string(),
    retryAt: z.number().int(),
  }),
]);

export type SocketFrame = z.infer<typeof SocketFrame>;

/** A socket frame, or null for anything that is not one (including text that is not JSON). */
export function parseFrame(text: string): SocketFrame | null {
  let value: unknown;

  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }

  const frame = SocketFrame.safeParse(value);

  return frame.success ? frame.data : null;
}

export const SUBSCRIPTION_MODES = ["inbox", "thread", "tasks", "all"] as const;

export const SubscriptionMode = z.enum(SUBSCRIPTION_MODES);

export type SubscriptionMode = z.infer<typeof SubscriptionMode>;
