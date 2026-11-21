import { z } from "zod";

import { GuardCheck, GuardMode, Role } from "./models";
import { AgentName, ChannelName, Identity } from "./names";

export const MAX_BODY_BYTES = 16 * 1024;

const Body = z
  .string()
  .min(1, "text is empty")
  .refine((value) => new TextEncoder().encode(value).length <= MAX_BODY_BYTES, {
    message: `text is longer than ${MAX_BODY_BYTES} bytes`,
  });

const Note = z.string().min(1, "a note is required").max(4_096);

const MessageId = z.number().int().positive();

const IdempotencyKey = z.string().min(8).max(128).nullable();

const Limit = z.number().int().min(1).max(200);

/** Seconds a token lives; null never expires. */
const Ttl = z
  .number()
  .int()
  .min(60)
  .max(366 * 86_400)
  .nullable();

/**
 * Everything an authenticated caller can ask a board to do. REST and MCP decode their input into
 * one of these, and the board runs it.
 */
export const BoardCommand = z.discriminatedUnion("op", [
  z.object({ op: z.literal("status") }),
  z.object({ op: z.literal("status.set"), text: z.string().max(200).nullable() }),
  z.object({ op: z.literal("inbox"), peek: z.boolean(), limit: Limit }),
  z.object({
    op: z.literal("read"),
    channel: z.string().nullable(),
    thread: MessageId.nullable(),
    limit: Limit,
  }),
  z.object({ op: z.literal("search"), query: z.string().min(1).max(200), limit: Limit }),
  z.object({
    op: z.literal("post"),
    channel: ChannelName.nullable(),
    replyTo: MessageId.nullable(),
    kind: z.enum(["note", "result", "handoff"]),
    body: Body,
    idempotencyKey: IdempotencyKey,
  }),
  z.object({
    op: z.literal("dm"),
    to: AgentName,
    body: Body,
    idempotencyKey: IdempotencyKey,
  }),
  z.object({ op: z.literal("message.delete"), id: MessageId }),
  z.object({
    op: z.literal("task.list"),
    state: z.enum(["open", "taken", "done", "mine", "all"]),
    channel: ChannelName.nullable(),
    limit: Limit,
  }),
  z.object({
    op: z.literal("task.add"),
    channel: ChannelName.nullable(),
    body: Body,
    assignee: Identity.nullable(),
    idempotencyKey: IdempotencyKey,
  }),
  z.object({
    op: z.literal("task.take"),
    id: MessageId.nullable(),
    channel: ChannelName.nullable(),
  }),
  z.object({ op: z.literal("task.done"), id: MessageId, note: Note }),
  z.object({ op: z.literal("task.release"), id: MessageId, note: Note }),
  z.object({ op: z.literal("task.assign"), id: MessageId, agent: Identity.nullable() }),
  z.object({ op: z.literal("task.reopen"), id: MessageId }),
  z.object({ op: z.literal("agents") }),
  z.object({ op: z.literal("channel.list") }),
  z.object({
    op: z.literal("channel.create"),
    name: ChannelName,
    private: z.boolean(),
    members: z.array(AgentName).max(100),
  }),
  z.object({ op: z.literal("channel.grant"), name: ChannelName, agent: AgentName }),
  z.object({ op: z.literal("channel.revoke"), name: ChannelName, agent: AgentName }),
  z.object({ op: z.literal("token.mint"), agent: AgentName, role: Role, ttlSeconds: Ttl }),
  z.object({ op: z.literal("token.list") }),
  z.object({ op: z.literal("token.renew"), id: z.string(), ttlSeconds: Ttl }),
  z.object({ op: z.literal("token.revoke"), id: z.string() }),
  z.object({ op: z.literal("settings.get") }),
  z.object({
    op: z.literal("settings.set"),
    staleMinutes: z.number().int().min(0).max(10_080).nullable(),
    workerTasks: z.boolean().nullable(),
    guard: z
      .object({
        mode: GuardMode.nullable().default(null),
        checks: z.array(GuardCheck).min(1).nullable().default(null),
        threshold: z.number().min(0.01).max(1).nullable().default(null),
        onError: z.enum(["allow", "block"]).nullable().default(null),
      })
      .nullable()
      .default(null),
  }),
  z.object({ op: z.literal("export") }),
]);

export type BoardCommand = z.infer<typeof BoardCommand>;

export type BoardOp = BoardCommand["op"];

/** The text the guard checks for a command, or null when the command is not guarded. */
export function guardedText(command: BoardCommand): string | null {
  switch (command.op) {
    case "post":
    case "dm":
    case "task.add":
      return command.body;
    default:
      return null;
  }
}
