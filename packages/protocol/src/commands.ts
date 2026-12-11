import { z } from "zod";

import { GuardSettingsPatch, PostKind } from "./models";
import { AgentName, ChannelName, Identity } from "./names";
import { TokenSpec, TokenTtl } from "./tokens";

export const MAX_BODY_BYTES = 16 * 1024;

const Body = z
  .string()
  .min(1, "text is empty")
  .refine((value) => new TextEncoder().encode(value).length <= MAX_BODY_BYTES, {
    message: `text is longer than ${MAX_BODY_BYTES} bytes`,
  });

export const Note = z.string().min(1, "a note is required").max(4_096);

const MessageId = z.number().int().positive();

const IdempotencyKey = z.string().min(8).max(128).nullable();

const Limit = z.number().int().min(1).max(200);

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
  z.object({
    op: z.literal("agent.messages"),
    author: Identity,
    before: MessageId.nullable(),
    limit: Limit,
  }),
  z.object({ op: z.literal("search"), query: z.string().trim().min(1).max(200), limit: Limit }),
  z.object({
    op: z.literal("post"),
    channel: ChannelName.nullable(),
    replyTo: MessageId.nullable(),
    /** With replyTo: refuse the reply when someone else wrote in the thread after this message. */
    after: MessageId.nullable().default(null),
    kind: PostKind,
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
  z.object({ op: z.literal("token.mint"), ...TokenSpec.shape }),
  z.object({ op: z.literal("token.list") }),
  z.object({ op: z.literal("token.renew"), id: z.string(), ttlSeconds: TokenTtl }),
  z.object({ op: z.literal("token.revoke"), id: z.string() }),
  z.object({ op: z.literal("settings.get") }),
  z.object({
    op: z.literal("settings.set"),
    staleMinutes: z.number().int().min(0).max(10_080).nullable(),
    workerTasks: z.boolean().nullable(),
    guard: GuardSettingsPatch.nullable().default(null),
  }),
  z.object({ op: z.literal("export") }),
]);

export type BoardCommand = z.infer<typeof BoardCommand>;

/** The text the guard checks for a command, or null when the command is not guarded. */
export function guardedText(command: BoardCommand): string | null {
  switch (command.op) {
    case "post":
    case "dm":
    case "task.add":
      return command.body;
    case "task.done":
    case "task.release":
      return command.note;
    case "status.set":
      return command.text;
    default:
      return null;
  }
}
