import { DurableObject } from "cloudflare:workers";
import { z } from "zod";

import {
  type BoardCommand,
  BoardError,
  type ErrorBody,
  type MintedToken,
  Role,
  type SocketFrame,
  SubscriptionMode,
  WS_PROTOCOL,
} from "@beachside-internal/beachbar-protocol";

import {
  type AuthInput,
  BoardCore,
  type BoardSummary,
  EventRejection,
  type Json,
  type Subscription,
} from "./core/board";
import { type GuardRequest, GuardVerdict } from "./core/guard";
import { systemClock } from "./core/store";
import { DurableStore } from "./durable-store";
import type { Env } from "./env";

export interface Failure {
  ok: false;
  error: ErrorBody;
}

export type Result<T> = { ok: true; data: T } | Failure;

/** Internal header the Worker sets on WebSocket upgrades after stripping client headers. */
export const AUTH_HEADER = "x-beachbar-auth";

export const PROTOCOL_HEADER = "x-beachbar-protocol";

/** Open WebSockets per board, and per token. */
const MAX_SOCKETS = 256;

const MAX_SOCKETS_PER_TOKEN = 8;

const ThreadParam = z
  .string()
  .regex(/^\d{1,15}$/, "thread is a message number")
  .transform(Number);

const InternalAuth = z.object({
  tokenHash: z.string(),
  sub: z.string().nullable(),
  client: z.string(),
});

const Attachment = z.object({
  mode: SubscriptionMode,
  identity: z.string(),
  role: Role,
  tokenId: z.string(),
  thread: z.number().int().nullable(),
  advance: z.boolean(),
  taskRefusals: z.boolean().optional(),
  once: z.boolean(),
});

type Attachment = z.infer<typeof Attachment>;

export function failure(cause: unknown): Failure {
  if (cause instanceof BoardError) return { ok: false, error: cause.toBody() };

  console.error("beachbar board error", cause);

  return {
    ok: false,
    error: { code: "INTERNAL", reason: "internal", message: "Internal error.", next: [] },
  };
}

/** Sends one frame; false when the socket closed in between, so nothing may be marked read. */
function send(socket: WebSocket, frame: SocketFrame): boolean {
  try {
    socket.send(JSON.stringify(frame));

    return true;
  } catch {
    return false;
  }
}

function closeQuietly(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Already closed.
  }
}

/**
 * One board: a SQLite database and the WebSockets of its readers. It hibernates between calls,
 * sets no alarms and makes no outbound requests.
 */
export class BoardObject extends DurableObject<Env> {
  private readonly core: BoardCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new BoardCore(new DurableStore(ctx.storage), systemClock);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async create(id: string, name: string, owner: string): Promise<Result<MintedToken>> {
    try {
      return { ok: true, data: this.core.init(id, name, owner) };
    } catch (cause) {
      return failure(cause);
    }
  }

  async summary(): Promise<Result<BoardSummary>> {
    try {
      return { ok: true, data: this.core.info() };
    } catch (cause) {
      return failure(cause);
    }
  }

  async archive(): Promise<Result<BoardSummary>> {
    try {
      this.core.archive();

      return { ok: true, data: this.core.info() };
    } catch (cause) {
      return failure(cause);
    }
  }

  async destroy(): Promise<Result<null>> {
    for (const socket of this.ctx.getWebSockets()) closeQuietly(socket, 1001, "board deleted");

    await this.ctx.storage.deleteAll();

    return { ok: true, data: null };
  }

  /** Checks a token, with the same lockout as every other call. Serialized like `run`. */
  async verify(auth: AuthInput): Promise<string> {
    try {
      this.core.authenticate(auth);

      return JSON.stringify({ ok: true, data: null });
    } catch (cause) {
      return JSON.stringify(failure(cause));
    }
  }

  /**
   * Runs one command. The reply is the serialized envelope, so the Worker can pass it through.
   * When the content guard applies and no verdict came with the command, the reply is
   * `{ guard: { text, guard } }` instead, and nothing ran: the Worker checks the text (the board
   * makes no outbound calls) and sends the command again with the verdict.
   */
  async run(auth: AuthInput, command: BoardCommand, verdict?: GuardVerdict): Promise<string> {
    let reply: Result<Json> | { guard: GuardRequest };

    try {
      const caller = this.core.authenticate(auth);
      const request = verdict === undefined ? this.core.guardFor(caller, command) : null;

      if (request === null) {
        // The verdict crosses an RPC boundary: parse it rather than trust its type.
        const checked = verdict === undefined ? null : GuardVerdict.parse(verdict);
        const outcome = this.core.execute(caller, command, checked);

        this.fanOut(outcome.events);
        reply = { ok: true, data: outcome.data };
      } else {
        reply = { guard: request };
      }
    } catch (cause) {
      if (cause instanceof EventRejection) this.fanOut(cause.events);

      reply = failure(cause);
    }

    return JSON.stringify(reply);
  }

  /** WebSocket upgrades only; the Worker has already checked the request. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected a WebSocket upgrade", { status: 426 });
    }

    let attachment: Attachment;

    try {
      const auth = InternalAuth.parse(JSON.parse(request.headers.get(AUTH_HEADER) ?? "null"));
      const caller = this.core.authenticate(auth);
      const url = new URL(request.url);
      const thread = url.searchParams.get("thread");
      const mode = SubscriptionMode.parse(url.searchParams.get("mode") ?? "inbox");

      if ((mode === "thread") !== (thread !== null)) {
        throw new BoardError(
          "INVALID",
          "bad_thread",
          "A thread wait needs a thread id, and only a thread wait takes one.",
        );
      }

      const open = this.ctx.getWebSockets();

      if (
        open.length >= MAX_SOCKETS ||
        this.ctx.getWebSockets(caller.tokenId).length >= MAX_SOCKETS_PER_TOKEN
      ) {
        throw new BoardError("RATE_LIMITED", "too_many_sockets", "Too many open waits.", [
          "close other waits or watches on this token",
        ]);
      }

      attachment = {
        mode,
        identity: caller.name,
        role: caller.role,
        tokenId: caller.tokenId,
        thread: thread === null ? null : ThreadParam.parse(thread),
        advance: url.searchParams.get("peek") !== "1",
        taskRefusals: url.searchParams.get("taskRefusals") === "1",
        once: url.searchParams.get("once") === "1",
      };
    } catch (cause) {
      const result = failure(cause);

      const status =
        result.error.code === "UNAUTHORIZED"
          ? 401
          : result.error.code === "RATE_LIMITED"
            ? 429
            : 400;

      return Response.json(result, { status });
    }

    const pair = new WebSocketPair();
    const server = pair[1];

    // Tagged with the token, so the per-token cap can count its sockets.
    this.ctx.acceptWebSocket(server, [attachment.tokenId]);
    server.serializeAttachment(attachment);

    const pending = this.core.pending(attachment);

    if (pending.events.length > 0) {
      if (send(server, { type: "events", events: pending.events, cursor: pending.cursor })) {
        this.core.acknowledge(attachment, pending.cursor);
      }

      if (attachment.once) closeQuietly(server, 1000, "delivered");
    } else {
      send(server, { type: "ready", cursor: pending.cursor });
    }

    const headers = new Headers();

    if (request.headers.get(PROTOCOL_HEADER) === "1") {
      headers.set("Sec-WebSocket-Protocol", WS_PROTOCOL);
    }

    return new Response(null, { status: 101, webSocket: pair[0], headers });
  }

  async webSocketMessage(): Promise<void> {
    // Readers only listen. Keepalive pings are answered by the auto-response without waking us.
  }

  async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    closeQuietly(socket, code === 1005 ? 1000 : code, "closed");
  }

  private fanOut(seqs: number[]): void {
    if (seqs.length === 0) return;

    for (const socket of this.ctx.getWebSockets()) {
      const parsed = Attachment.safeParse(socket.deserializeAttachment());

      if (!parsed.success) {
        closeQuietly(socket, 1011, "bad state");
        continue;
      }

      const attachment = parsed.data;

      if (!this.core.tokenActive(attachment.tokenId)) {
        send(socket, { type: "closing", reason: "token revoked or expired" });
        closeQuietly(socket, 4001, "token revoked or expired");
        continue;
      }

      const subscription: Subscription = attachment;
      const events = this.core.deliver(subscription, seqs);

      if (events.length === 0) continue;

      const last = events[events.length - 1].seq;

      if (send(socket, { type: "events", events, cursor: last }))
        this.core.acknowledge(subscription, last);

      if (attachment.once) closeQuietly(socket, 1000, "delivered");
    }
  }
}
