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
  type Json,
  type Subscription,
} from "./core/board";
import { type GuardRequest, GuardRejection, type GuardVerdict } from "./core/guard";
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

function send(socket: WebSocket, frame: SocketFrame): void {
  try {
    socket.send(JSON.stringify(frame));
  } catch {
    // The socket closed between selection and send; nothing to deliver to.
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
        const outcome = this.core.execute(caller, command, verdict ?? null);

        this.fanOut(outcome.events);
        reply = { ok: true, data: outcome.data };
      } else {
        reply = { guard: request };
      }
    } catch (cause) {
      if (cause instanceof GuardRejection) this.fanOut(cause.events);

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

      attachment = {
        mode: SubscriptionMode.parse(url.searchParams.get("mode") ?? "inbox"),
        identity: caller.name,
        role: caller.role,
        tokenId: caller.tokenId,
        thread: thread === null ? null : Number(thread),
        advance: url.searchParams.get("peek") !== "1",
        once: url.searchParams.get("once") === "1",
      };
    } catch (cause) {
      const result = failure(cause);
      const status = result.error.code === "UNAUTHORIZED" ? 401 : 400;

      return Response.json(result, { status });
    }

    const pair = new WebSocketPair();
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    const pending = this.core.pending(attachment);

    if (pending.events.length > 0) {
      send(server, { type: "events", events: pending.events, cursor: pending.cursor });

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

      send(socket, { type: "events", events, cursor: events[events.length - 1].seq });

      if (attachment.once) closeQuietly(socket, 1000, "delivered");
    }
  }
}
