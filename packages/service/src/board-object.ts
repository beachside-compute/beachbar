import { DurableObject } from "cloudflare:workers";
import { z } from "zod";

import {
  type BoardActivity,
  BillingPeriod,
  type BoardCommand,
  BoardError,
  type BoardUsage,
  type ErrorBody,
  PlatformTokenSpec,
  type TokenInfo,
  type MintedToken,
  Plan,
  Role,
  type SocketFrame,
  SubscriptionMode,
  TokenSpec,
  WS_PROTOCOL,
} from "@beachside-internal/beachbar-protocol";

import { AllowanceGrant, MeteringPolicy } from "./core/allowance";
import { billingPeriod } from "./core/billing-period";
import {
  type AuthInput,
  BoardCore,
  type BoardSummary,
  EventRejection,
  type Json,
  MeteredRunOptions,
  type Subscription,
} from "./core/board";
import { systemClock } from "./core/store";
import { DurableStore } from "./durable-store";
import { type Env, boardObjectScope } from "./env";
import { defaultTenant } from "./tenants/identity";
import { initializationExpired, initializing } from "./tenants/lifecycle";

export interface Failure {
  ok: false;
  error: ErrorBody;
}

export type Result<T> = { ok: true; data: T } | Failure;

/** Internal header the Worker sets on WebSocket upgrades after stripping client headers. */
export const AUTH_HEADER = "x-beachbar-auth";

export const METERING_HEADER = "x-beachbar-metering";

export const ALLOWANCE_HEADER = "x-beachbar-allowance";

export const INTERNAL_WAIT_HEADER = "x-beachbar-internal-wait";

export const PROTOCOL_HEADER = "x-beachbar-protocol";

/** Open WebSockets per board, and per token. */
const MAX_SOCKETS = 256;

/** The cleanup alarm fires at most this often. */
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

const MAX_SOCKETS_PER_TOKEN = 8;

const ThreadParam = z
  .string()
  .regex(/^\d{1,15}$/, "thread is a message number")
  .transform(Number);

const InternalAuth = z.union([
  z.object({ tokenHash: z.string(), sub: z.string().nullable(), client: z.string() }),
  z.object({
    actor: z.object({ name: z.string(), role: Role }),
    sub: z.null(),
    client: z.string(),
  }),
]);

const MeteredUpgrade = z.object({
  policy: MeteringPolicy,
  grant: AllowanceGrant.optional(),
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
  meterLive: z.boolean().default(true),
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
 * One board: a SQLite database and the WebSockets of its readers. It hibernates between calls and
 * makes no outbound requests. Its one alarm is the daily cleanup, set only while something will
 * expire (see `scheduleCleanup`).
 */
export class BoardObject extends DurableObject<Env> {
  private readonly core: BoardCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new BoardCore(new DurableStore(ctx.storage), systemClock);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async create(
    id: string,
    name: string,
    owner: string,
    initializeUntil?: number,
  ): Promise<Result<MintedToken | null>> {
    try {
      const scope = boardObjectScope(this.ctx.id.name);

      if (scope?.boardId !== id) {
        throw new BoardError(
          "INVALID",
          "invalid_board_target",
          "Board initialization target is invalid.",
        );
      }

      if (
        scope.tenant !== defaultTenant &&
        (initializeUntil === undefined || systemClock.now() >= initializeUntil)
      ) {
        throw initializationExpired();
      }

      return { ok: true, data: this.core.init(id, name, owner, scope.tenant) };
    } catch (cause) {
      return failure(cause);
    }
  }

  async activity(): Promise<Result<BoardActivity>> {
    try {
      return { ok: true, data: this.core.activity() };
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

  async mintToken(
    input: TokenSpec | PlatformTokenSpec,
    source: "admin" | "platform",
    rawPolicy: MeteringPolicy,
  ): Promise<Result<MintedToken>> {
    try {
      const policy = MeteringPolicy.parse(rawPolicy);

      const spec =
        source === "platform"
          ? PlatformTokenSpec.parse(input)
          : { ...TokenSpec.parse(input), sandboxId: null };

      const minted = this.core.mintTrusted(spec, source);

      this.fanOut([minted.seq], policy);
      await this.scheduleCleanup(policy);

      return { ok: true, data: minted.token };
    } catch (cause) {
      return failure(cause);
    }
  }

  listTokens(): Result<TokenInfo[]> {
    try {
      return { ok: true, data: this.core.platformTokens() };
    } catch (cause) {
      return failure(cause);
    }
  }

  async revokeToken(tokenId: string, rawPolicy: MeteringPolicy): Promise<Result<TokenInfo>> {
    try {
      const policy = MeteringPolicy.parse(rawPolicy);
      const revoked = this.core.revokeTrusted(z.string().max(64).parse(tokenId));

      this.fanOut(revoked.events, policy);
      await this.scheduleCleanup(policy);

      return { ok: true, data: revoked.token };
    } catch (cause) {
      return failure(cause);
    }
  }

  /**
   * Sets the cleanup alarm when none is set and something will expire: a message under the plan's
   * retention, or a revoked or expired token. It fires at most once a day, near the earliest
   * deadline, and does not set itself again once nothing is left, so idle boards never wake.
   */
  private async scheduleCleanup(policy: MeteringPolicy): Promise<void> {
    try {
      this.core.noteRetention(policy);

      const due = this.core.cleanupDueAt();

      if (due === null) return;

      // An alarm set far ahead, such as for a long-lived token, must not hold back retention.
      const target = Math.max(Date.now() + CLEANUP_INTERVAL_MS, due);
      const existing = await this.ctx.storage.getAlarm();

      if (existing === null || target < existing) await this.ctx.storage.setAlarm(target);
    } catch {
      // Scheduling cleanup never fails the command that wrote; the next write tries again.
    }
  }

  async alarm(): Promise<void> {
    const due = this.core.cleanup();

    if (due !== null)
      await this.ctx.storage.setAlarm(Math.max(Date.now() + CLEANUP_INTERVAL_MS, due));
  }

  /** A hosted board takes its tenant's new plan now rather than at its next allowance refill. */
  applyPlan(plan: Plan | null, revision: number): Result<null> {
    try {
      this.core.applyPlan(plan === null ? null : Plan.parse(plan), z.int().parse(revision));

      return { ok: true, data: null };
    } catch (cause) {
      return failure(cause);
    }
  }

  /** Closes every open WebSocket, for example when the tenant is suspended. */
  disconnectAll(reason: string): Result<null> {
    for (const socket of this.ctx.getWebSockets()) {
      send(socket, { type: "closing", reason });
      closeQuietly(socket, 4001, reason.slice(0, 120));
    }

    return { ok: true, data: null };
  }

  async destroy(initializeUntil?: number): Promise<Result<null>> {
    // Like create, evaluate the lease on the target object before touching storage.
    if (!this.deletionReady(initializeUntil)) return failure(initializing());

    for (const socket of this.ctx.getWebSockets()) closeQuietly(socket, 1001, "board deleted");

    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();

    return { ok: true, data: null };
  }

  usageSnapshot(policy: MeteringPolicy, period: BillingPeriod): Result<BoardUsage> {
    try {
      const usage = this.core.usageReport(
        MeteringPolicy.parse(policy),
        BillingPeriod.parse(period),
      );

      return { ok: true, data: usage };
    } catch (cause) {
      return failure(cause);
    }
  }

  freezeForDeletion(
    policy: MeteringPolicy,
    cycleAnchor: number,
    initializeUntil?: number,
  ): Result<BoardUsage | null> {
    if (!this.deletionReady(initializeUntil)) return failure(initializing());

    try {
      const checkedPolicy = MeteringPolicy.parse(policy);
      const anchor = Plan.shape.cycleAnchor.parse(cycleAnchor);

      const frozenAt = this.core.freezeForDeletion();

      if (frozenAt === null) return { ok: true, data: null };

      for (const socket of this.ctx.getWebSockets()) closeQuietly(socket, 1001, "board deleted");

      const period = billingPeriod(anchor, frozenAt);

      return { ok: true, data: this.core.usageReport(checkedPolicy, period) };
    } catch (cause) {
      return failure(cause);
    }
  }

  private deletionReady(initializeUntil: number | undefined): boolean {
    const tenant = this.core.tenant() ?? boardObjectScope(this.ctx.id.name)?.tenant;

    return (
      tenant === defaultTenant ||
      (initializeUntil !== undefined && systemClock.now() >= initializeUntil)
    );
  }

  trimHostedHistory(retentionDays: number | null): void {
    try {
      this.core.trimHostedHistory(Plan.shape.retentionDays.parse(retentionDays));
    } catch (cause) {
      failure(cause);
    }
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

  /** Returns the command result or asks the Worker for its next guard or allowance input. */
  async run(auth: AuthInput, command: BoardCommand, raw: MeteredRunOptions): Promise<string> {
    const options = MeteredRunOptions.parse(raw);

    try {
      const caller = this.core.authenticate(auth);
      const sockets = this.ctx.getWebSockets().length;
      const outcome = this.core.runMetered(caller, command, options, sockets);

      if (!("data" in outcome)) return JSON.stringify(outcome);

      if (outcome.readLimit === undefined) this.fanOut(outcome.events, options.policy);
      else this.closeForReadLimit(outcome.readLimit);

      if (outcome.events.length > 0) await this.scheduleCleanup(options.policy);

      return this.commandResult({ ok: true, data: outcome.data }, outcome.events, options.policy);
    } catch (cause) {
      const events = cause instanceof EventRejection ? cause.events : [];

      if (events.length > 0) this.fanOut(events, options.policy);

      return this.commandResult(failure(cause), events, options.policy);
    }
  }

  private commandResult(result: Result<Json>, events: number[], policy: MeteringPolicy): string {
    if (policy.kind === "hosted" && events.some((seq) => seq % 200 === 0)) {
      return JSON.stringify({ result, trimHosted: true });
    }

    return JSON.stringify(result);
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
      const meterLive = request.headers.get(INTERNAL_WAIT_HEADER) !== "1";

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
        meterLive,
      };

      if (meterLive) {
        const upgrade = MeteredUpgrade.parse(
          JSON.parse(request.headers.get(METERING_HEADER) ?? "null"),
        );

        const allowance = this.core.meterSocketCatchUp(upgrade.policy, upgrade.grant ?? null);

        if (allowance !== null) {
          return Response.json(
            { allowance },
            { status: 409, headers: { [ALLOWANCE_HEADER]: "1" } },
          );
        }
      }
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

  /** Out of reads: every open socket is told why and closed rather than fed for free. */
  private closeForReadLimit(limit: BoardError): void {
    const retryAt = limit.retryAt ?? Date.now();

    for (const socket of this.ctx.getWebSockets()) {
      send(socket, { type: "rate_limited", reason: "read_limit", message: limit.message, retryAt });
      closeQuietly(socket, 4029, "read limit reached");
    }
  }

  private fanOut(seqs: number[], policy: MeteringPolicy): void {
    if (seqs.length === 0) return;

    let reads = 0;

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

      if (send(socket, { type: "events", events, cursor: last })) {
        this.core.acknowledge(subscription, last);

        if (attachment.meterLive) reads += events.length;
      }

      if (attachment.once) closeQuietly(socket, 1000, "delivered");
    }

    this.core.meterSocketDelivery(policy, reads);
  }
}
