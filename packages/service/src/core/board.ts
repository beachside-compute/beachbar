import { z } from "zod";

import {
  type Agent,
  type BillingPeriod,
  type BoardCommand,
  BoardError,
  type BoardEvent,
  type BoardExport,
  type BoardActivity,
  type BoardUsage,
  type Channel,
  DEFAULT_CHANNEL,
  EventType,
  type Inbox,
  type Message,
  MessageKind,
  type MintedToken,
  GuardSettings,
  PostResult,
  type Presence,
  Role,
  type Settings,
  type Status,
  type SubscriptionMode,
  Task,
  TaskState,
  type Thread,
  type ThreadSummary,
  type TokenInfo,
  GUARDED_OPS,
  baseOf,
  directChannel,
  guardedText,
  isDirectChannel,
  AgentKind,
  isHumanName,
  isPersonName,
  kindOf,
  type Plan,
  type PlatformTokenSpec,
  joinIdentity,
} from "@beachside-internal/beachbar-protocol";

import {
  AllowanceGrant,
  type AllowanceRequest,
  BoardMeter,
  MeteringPolicy,
  type UsageCharge,
} from "./allowance";
import { hashSecret, newToken, randomId } from "./crypto";
import {
  DEFAULT_GUARD,
  type GuardNote,
  type GuardRequest,
  type GuardedOp,
  GuardVerdict,
  decide,
  guardChanged,
  matchesSecretPattern,
} from "./guard";
import { closeNames, parseMentions } from "./mentions";
import { expireMessages, removeSearchEntry } from "./retention";
import { isInitialized, migrate, migrateInitialized } from "./schema";
import { type Clock, type SqlValue, type Store, first } from "./store";
import { requireOrdinaryAgent } from "./token-names";

export type Json = z.core.util.JSONType;

/** Who is calling, derived from the token. A name is never a request parameter. */
export interface Caller {
  name: string;
  base: string;
  role: Role;
  tokenId: string;
  tokenExpiresAt: number | null;
}

/** A person the platform already verified, for example a signed-in Beachside Cloud member. */
export interface TrustedActor {
  name: string;
  role: Role;
}

export type AuthInput = {
  sub: string | null;
  /** A key for the caller's network origin, used for bad-token lockout. */
  client: string;
} & ({ tokenHash: string; actor?: undefined } | { actor: TrustedActor; tokenHash?: undefined });

/** Trusted actors hold no token. Their sockets carry this ID instead, so they are never revoked. */
export const ACTOR_TOKEN_PREFIX = "actor:";

/** A live reader: a WebSocket held by `wait`, `tail` or the HTTP wait bridge. */
export interface Subscription {
  mode: SubscriptionMode;
  identity: string;
  role: Role;
  tokenId: string;
  thread: number | null;
  /** Whether delivery advances the reader's inbox cursor. */
  advance: boolean;
  /** Whether a board-wide stream opted in to the task refusal event. */
  taskRefusals?: boolean;
}

export interface BoardSummary {
  id: string;
  name: string;
  archived: boolean;
  createdAt: number;
}

export interface Pending {
  events: BoardEvent[];
  cursor: number;
}

interface Minted {
  token: MintedToken;
  seq: number;
}

export interface Outcome {
  data: Json;
  /** Sequence numbers of events this command appended, for fan-out. */
  events: number[];
  /** Set when open sockets cannot all be paid for: they are told and closed instead of fed. */
  readLimit?: BoardError;
}

export const MeteredRunOptions = z.object({
  policy: MeteringPolicy,
  operatorModel: z.boolean(),
  resolveTenantModel: z.boolean().optional(),
  grant: AllowanceGrant.optional(),
  verdict: GuardVerdict.optional(),
});

export type MeteredRunOptions = z.infer<typeof MeteredRunOptions>;

export type MeteredOutcome =
  | Outcome
  | { allowance: AllowanceRequest }
  | { tenantGuard: true }
  | { guard: GuardRequest & { useOperatorModel: boolean } };

interface CommandDebit {
  dimension: "messages" | "reads";
  charge: UsageCharge;
}

interface CommandAccounting {
  policy: MeteringPolicy;
  debit: CommandDebit | null;
}

/** A failed command with committed events for fan-out. Its public error is unchanged. */
export class EventRejection extends BoardError {
  readonly events: number[];

  constructor(error: BoardError, events: number[]) {
    super(error.code, error.reason, error.message, error.next);
    this.events = events;
  }
}

interface MessageRow {
  id: number;
  channel: string;
  root: number | null;
  author: string;
  role: string;
  kind: string;
  body: string;
  created_at: number;
  deleted_at: number | null;
}

interface TaskRow {
  id: number;
  state: string;
  created_by: string;
  assignee: string | null;
  holder: string | null;
  taken_at: number | null;
  settled_at: number | null;
  note: string | null;
  channel: string;
  brief: string;
  replies: number;
  holder_seen: number | null;
}

class HeldTaskConflict extends BoardError {
  readonly task: TaskRow;

  constructor(task: TaskRow) {
    super("CONFLICT", "task_taken", `#${task.id} is held by ${task.holder ?? "someone"}.`, [
      "beachbar task take --next",
    ]);
    this.task = task;
  }
}

interface EventRow {
  seq: number;
  ts: number;
  type: string;
  actor: string;
  channel: string | null;
  msg: number | null;
  task: number | null;
  targets: string;
  detail: string | null;
}

interface TokenRow {
  id: string;
  agent: string;
  role: string;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  sandbox_id?: string | null;
}

export interface RevokedToken {
  token: TokenInfo;
  events: number[];
}

interface ChannelRow {
  name: string;
  visibility: string;
  created_by: string;
}

interface Bucket {
  tokens: number;
  at: number;
}

interface Failures {
  count: number;
  since: number;
}

interface Visibility {
  sql: string;
  bindings: SqlValue[];
}

const MINUTE = 60_000;

const DAY = 24 * 60 * MINUTE;

const EVENT_RETENTION_MS = 30 * DAY;

/** Revoked and expired tokens stay listed for a week, then the daily cleanup removes them. */
const TOKEN_PRUNE_AFTER_MS = 7 * DAY;

/** Batches of expired messages one cleanup removes; the rest wait for the next day. */
const CLEANUP_BATCHES = 40;

const WRITES_PER_MINUTE = 60;

const MAX_AGENTS = 500;

/** Subagent identities one sandbox may have at once. */
const MAX_SUBS_PER_SANDBOX = 32;

/** Mentions pinged per message, and unknown mentions that get name suggestions. */
const MAX_MENTIONS = 20;

const MAX_SUGGESTIONS = 3;

const MAX_CHANNELS = 200;

/** Replies one thread read returns: the newest ones. */
const MAX_THREAD_REPLIES = 500;

/** An identity unseen this long, holding nothing, makes room when a cap is reached. */
const IDLE_IDENTITY_MS = 24 * 60 * MINUTE;

const MAX_OPEN_TASKS = 1_000;

const LOCKOUT_FAILURES = 30;

const LOCKOUT_WINDOW_MS = 10 * MINUTE;

const MAX_TRACKED_CLIENTS = 1_000;

const SEEN_WRITE_INTERVAL_MS = 15_000;

const SCAN_LIMIT = 500;

const DEFAULT_SETTINGS: Settings = { staleMinutes: 15, workerTasks: false, guard: DEFAULT_GUARD };

/** Event types only the owner receives. */
const OWNER_EVENT_PREFIXES = ["token.", "guard."];

const READ_OPS = new Set<BoardCommand["op"]>([
  "status",
  "inbox",
  "read",
  "search",
  "agent.messages",
  "task.list",
  "agents",
  "channel.list",
  "token.list",
  "settings.get",
  "export",
]);

const METERED_READ_OPS = new Set<BoardCommand["op"]>([
  "inbox",
  "read",
  "search",
  "agent.messages",
  "task.list",
]);

const OWNER_OPS = new Set<BoardCommand["op"]>([
  "token.mint",
  "token.list",
  "token.renew",
  "token.revoke",
  "settings.set",
  "export",
]);

const TASK_WAKE_EVENTS = new Set([
  "task.created",
  "task.released",
  "task.assigned",
  "task.reopened",
]);

const TASK_SELECT = `
  SELECT t.id, t.state, t.created_by, t.assignee, t.holder, t.taken_at, t.settled_at, t.note,
         m.channel, m.body AS brief,
         (SELECT count(*) FROM messages r WHERE r.root = t.id AND r.deleted_at IS NULL) AS replies,
         a.last_seen AS holder_seen
    FROM tasks t
    JOIN messages m ON m.id = t.id
    LEFT JOIN agents a ON a.name = t.holder`;

const MESSAGE_COLUMNS = "id, channel, root, author, role, kind, body, created_at, deleted_at";

const denied = (): BoardError =>
  new BoardError("UNAUTHORIZED", "unauthorized", "The token is not valid for this board.", [
    "check BEACHBAR_URL and BEACHBAR_TOKEN, or ask the board owner for a new token",
  ]);

/** Whether a target list (`reason:who` entries) reaches an identity, and why. */
/**
 * The stored guard settings. Unreadable settings fail closed: enforce every check and block what
 * cannot be checked, rather than silently turning the guard off.
 */
function storedGuard(text: string): GuardSettings {
  const closed: GuardSettings = { ...DEFAULT_GUARD, mode: "enforce", onError: "block" };

  try {
    const parsed = GuardSettings.safeParse(JSON.parse(text));

    return parsed.success ? parsed.data : closed;
  } catch {
    return closed;
  }
}

function guardedOp(command: BoardCommand): GuardedOp {
  const op = GUARDED_OPS.find((entry) => entry === command.op);

  if (op === undefined) throw new Error(`${command.op} is not a guarded command`);

  return op;
}

function targetReason(targets: string, identity: string, role: Role, actor: string): string | null {
  const base = baseOf(identity);
  // A sandbox-wide target (`worker-1`) does not echo the sandbox's own activity to its subagents.
  const sameSandbox = baseOf(actor) === base;

  for (const entry of targets.split(" ")) {
    const colon = entry.indexOf(":");

    if (colon === -1) continue;

    const who = entry.slice(colon + 1);
    const reason = entry.slice(0, colon);

    if (who === identity || who === `@${role}` || who === "@all") return reason;

    if (!who.includes("/") && who === base && !sameSandbox) return reason;
  }

  return null;
}

/**
 * The board: one ordered log, channels, threads, tasks and tokens in one SQLite database. Every
 * command runs synchronously inside one transaction, so a take is atomic against every other take.
 */
export class BoardCore {
  private readonly buckets = new Map<string, Bucket>();

  private readonly failures = new Map<string, Failures>();

  private readonly meter: BoardMeter;
  // Set for the duration of one execute(): reads hide messages created before it.
  private readCutoff: number | null = null;

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
  ) {
    this.meter = new BoardMeter(store, clock);
  }

  /** Set once this object has brought an existing board's schema up to date. */
  private schemaReady = false;

  /** True once the board exists. The first check also upgrades an older board's schema. */
  initialized(): boolean {
    if (!isInitialized(this.store)) return false;

    if (!this.schemaReady) {
      migrateInitialized(this.store);
      this.schemaReady = true;
    }

    return true;
  }

  tenant(): string | null {
    return this.initialized() ? (this.meta("tenant") ?? "default") : null;
  }

  private get hostedIdentities(): boolean {
    return this.tenant() !== "default";
  }

  /**
   * Creates the board. A self-hosted board also gets its owner token. Hosted boards get none:
   * people reach them through the platform, which mints tokens as needed.
   */
  init(id: string, name: string, owner: string, tenant: string): MintedToken | null;
  init(id: string, name: string, owner: string): MintedToken;
  init(id: string, name: string, owner: string, tenant = "default"): MintedToken | null {
    if (this.initialized()) throw new BoardError("CONFLICT", "board_exists", "Board exists.");

    if (tenant === "default") requireOrdinaryAgent(owner);

    return this.store.transaction(() => {
      migrate(this.store);
      const now = this.clock.now();

      this.setMeta("board_id", id);
      this.setMeta("tenant", tenant);
      this.setMeta("name", name);
      this.setMeta("created_at", String(now));
      this.store.run(
        "INSERT INTO channels (name, visibility, created_by, created_at) VALUES (?, 'open', ?, ?)",
        DEFAULT_CHANNEL,
        owner,
        now,
      );

      return tenant === "default" ? this.mint(owner, "owner", null, owner).token : null;
    });
  }

  info(): BoardSummary {
    this.requireInitialized();

    return {
      id: this.meta("board_id") ?? "",
      name: this.meta("name") ?? "",
      archived: this.meta("archived_at") !== null,
      createdAt: Number(this.meta("created_at") ?? "0"),
    };
  }

  /** A short summary for board lists: who is around, task counts and the last event. */
  activity(): BoardActivity {
    this.requireInitialized();
    const now = this.clock.now();

    const present = this.store
      .all<{ name: string; kind: string; last_seen: number }>(
        "SELECT name, kind, last_seen FROM agents WHERE last_seen >= ? ORDER BY last_seen DESC",
        now - 15 * MINUTE,
      )
      .map((row) => ({
        name: row.name,
        kind: row.kind === "human" ? ("human" as const) : ("agent" as const),
        presence: now - row.last_seen < 2 * MINUTE ? ("online" as const) : ("idle" as const),
      }));

    const counts = this.store.all<{ state: string; n: number }>(
      "SELECT state, count(*) AS n FROM tasks GROUP BY state",
    );

    const count = (state: string) => counts.find((row) => row.state === state)?.n ?? 0;

    const last = first(
      this.store.all<{ ts: number | null }>("SELECT max(ts) AS ts FROM events"),
    )?.ts;

    return {
      present,
      tasks: { open: count("open"), taken: count("taken"), done: count("done") },
      lastActivityAt: last ?? null,
    };
  }

  archive(): void {
    this.requireInitialized();
    this.requireServing();

    this.store.transaction(() => {
      if (this.meta("archived_at") !== null) return;

      this.setMeta("archived_at", String(this.clock.now()));
      this.append("board.archived", "admin", null, null, null, ["board:@all"], null);
    });
  }

  authenticate(auth: AuthInput): Caller {
    const now = this.clock.now();

    if (auth.actor !== undefined) return this.authenticateActor(auth.actor, auth.sub, now);
    const failures = this.failures.get(auth.client);

    if (failures !== undefined && now - failures.since > LOCKOUT_WINDOW_MS) {
      this.failures.delete(auth.client);
    } else if (failures !== undefined && failures.count >= LOCKOUT_FAILURES) {
      throw new BoardError("RATE_LIMITED", "locked_out", "Too many bad tokens. Try again later.");
    }

    const token =
      this.initialized() &&
      first(
        this.store.all<TokenRow>(
          "SELECT id, agent, role, created_at, expires_at, revoked_at FROM tokens WHERE hash = ?",
          auth.tokenHash,
        ),
      );

    if (!token || token.revoked_at !== null) {
      this.recordFailure(auth.client, now);
      throw denied();
    }

    this.requireServing();

    if (token.expires_at !== null && token.expires_at <= now) {
      throw new BoardError("UNAUTHORIZED", "token_expired", "This board token has expired.", [
        "ask the board owner to run: beachbar token renew " + token.id,
      ]);
    }

    // A person's session has no subagents.
    if (auth.sub !== null && isHumanName(token.agent)) throw denied();

    const role = Role.parse(token.role);
    const name = joinIdentity(token.agent, auth.sub);

    this.touch(name, token.agent, role, now);

    return { name, base: token.agent, role, tokenId: token.id, tokenExpiresAt: token.expires_at };
  }

  /** A person the platform verified. Only the Worker's private platform entrypoint sets this. */
  private authenticateActor(actor: TrustedActor, sub: string | null, now: number): Caller {
    if (!this.initialized() || !isPersonName(actor.name) || sub !== null) throw denied();

    this.requireServing();

    const role = Role.parse(actor.role);

    this.touch(actor.name, actor.name, role, now);

    return {
      name: actor.name,
      base: actor.name,
      role,
      tokenId: ACTOR_TOKEN_PREFIX + actor.name,
      tokenExpiresAt: null,
    };
  }

  tokenActive(tokenId: string): boolean {
    if (tokenId.startsWith(ACTOR_TOKEN_PREFIX)) return true;

    const token = first(
      this.store.all<TokenRow>(
        "SELECT id, agent, role, created_at, expires_at, revoked_at, sandbox_id FROM tokens WHERE id = ?",
        tokenId,
      ),
    );

    return (
      token !== null &&
      token.revoked_at === null &&
      (token.expires_at === null || token.expires_at > this.clock.now())
    );
  }

  /**
   * What the Worker must check before this command runs, or null when the content guard does not
   * apply. It runs the checks that refuse a command before any text is sent out, and spends the
   * caller's write budget, so a refused caller costs no guard call and a call is never free.
   */
  guardFor(caller: Caller, command: BoardCommand): GuardRequest | null {
    const request = this.guardRequest(caller, command);

    if (request !== null) this.spend(caller);

    return request;
  }

  private guardRequest(caller: Caller, command: BoardCommand): GuardRequest | null {
    const text = guardedText(command);

    if (text === null) return null;

    this.requireInitialized();
    const guard = this.settings().guard;

    if (guard.mode === "off") return null;

    this.precheck(caller, command);

    // A retry of a write that already happened returns its first result: nothing to check.
    if (this.alreadyWritten(caller, command)) return null;

    this.preflight(caller, command);

    return { text, guard };
  }

  /** Runs the next synchronous phase without spending the write budget on allowance challenges. */
  /**
   * `sockets` is how many WebSockets are open: a write delivers its event to each, so it needs
   * that many reads before it commits.
   */
  runMetered(
    caller: Caller,
    command: BoardCommand,
    options: MeteredRunOptions,
    sockets = 0,
  ): MeteredOutcome {
    this.requireInitialized();
    // Checks before the write, such as the message a reply answers, see what reads would see,
    // so a reply to an expired message is refused before it costs a guard check.
    this.readCutoff = this.retentionCutoff(options.policy);

    try {
      return this.meteredPhase(caller, command, options, sockets);
    } finally {
      this.readCutoff = null;
    }
  }

  private meteredPhase(
    caller: Caller,
    command: BoardCommand,
    options: MeteredRunOptions,
    sockets: number,
  ): MeteredOutcome {
    this.precheck(caller, command);
    const { policy, grant = null, verdict = null } = options;

    if (grant !== null) this.meter.accept(policy, grant);

    const request = verdict === null ? this.guardRequest(caller, command) : null;
    const dimension = this.meteredDimension(caller, command);

    if (dimension !== "reads") {
      const settlement = this.meter.pendingReadSettlement(policy);

      if (settlement !== null) return { allowance: settlement };
    }

    let debit: CommandDebit | null = null;

    if (dimension !== null) {
      if (dimension === "messages" && request === null) this.preflight(caller, command);

      const gate = this.meter.check(policy, dimension, grant, caller.name);

      if ("allowance" in gate) return gate;

      if (gate.charge !== null) debit = { dimension, charge: gate.charge };
    }

    let readLimit: BoardError | undefined;

    if (dimension === "messages" && sockets > 0) {
      const delivery = this.socketReads(policy, grant, sockets);

      if (delivery instanceof BoardError) readLimit = delivery;
      else if (delivery !== null) return { allowance: delivery };
    }

    if (request !== null) return this.giveGuard(caller, request, options, grant);

    const outcome = this.execute(caller, command, verdict, { policy, debit });

    return readLimit === undefined ? outcome : { ...outcome, readLimit };
  }

  /** Null when the open sockets' reads are covered, or the read limit that stops them. */
  private socketReads(
    policy: MeteringPolicy,
    grant: AllowanceGrant | null,
    sockets: number,
  ): AllowanceRequest | BoardError | null {
    try {
      const gate = this.meter.check(policy, "reads", grant, null, sockets);

      return "allowance" in gate ? gate.allowance : null;
    } catch (cause) {
      if (cause instanceof BoardError && cause.reason === "read_limit") return cause;

      throw cause;
    }
  }

  private meteredDimension(
    caller: Caller,
    command: BoardCommand,
  ): CommandDebit["dimension"] | null {
    if (METERED_READ_OPS.has(command.op)) return "reads";

    if (command.op === "post" || command.op === "dm" || command.op === "task.add") {
      return this.alreadyWritten(caller, command) ? null : "messages";
    }

    return null;
  }

  private giveGuard(
    caller: Caller,
    request: GuardRequest,
    options: MeteredRunOptions,
    grant: AllowanceGrant | null,
  ): MeteredOutcome {
    const modelNeeded = !this.patternOnly(request);

    if (modelNeeded && options.policy.kind === "hosted" && options.resolveTenantModel) {
      return { tenantGuard: true };
    }

    if (modelNeeded && options.operatorModel) {
      const gate = this.meter.check(options.policy, "guardChecks", grant);

      if ("allowance" in gate) return gate;

      this.spend(caller);

      if (gate.charge !== null) {
        const charge = gate.charge;

        this.store.transaction(() => this.meter.record(charge, { guardChecks: 1 }));
      }

      return { guard: { ...request, useOperatorModel: gate.permitted } };
    }

    this.spend(caller);

    return { guard: { ...request, useOperatorModel: false } };
  }

  private patternOnly(request: GuardRequest): boolean {
    return request.guard.checks.includes("secret") && matchesSecretPattern(request.text);
  }

  /** Counts a public socket's initial catch-up, without a grace read at exhaustion. */
  meterSocketCatchUp(
    policy: MeteringPolicy,
    grant: AllowanceGrant | null,
  ): AllowanceRequest | null {
    this.requireInitialized();

    if (grant !== null) this.meter.accept(policy, grant);

    const gate = this.meter.check(policy, "reads", grant);

    if ("allowance" in gate) return gate.allowance;

    if (gate.charge !== null) {
      const charge = gate.charge;

      this.store.transaction(() => this.meter.record(charge, { reads: 1 }));
    }

    return null;
  }

  applyPlan(plan: Plan | null, revision: number): void {
    this.meter.applyPlan(plan, revision);
  }

  meterSocketDelivery(policy: MeteringPolicy, reads: number): void {
    this.meter.deliver(policy, reads);
  }

  usageReport(policy: MeteringPolicy, period: BillingPeriod): BoardUsage {
    return this.meter.report(policy, period);
  }

  freezeForDeletion(): number | null {
    if (!this.initialized()) return null;

    const previous = this.meta("deleting");

    if (previous !== null) return Number(previous);

    const frozenAt = this.clock.now();

    this.setMeta("deleting", String(frozenAt));

    return frozenAt;
  }

  private requireServing(): void {
    if (this.meta("deleting") !== null) throw denied();
  }

  private alreadyWritten(caller: Caller, command: BoardCommand): boolean {
    if (command.op !== "post" && command.op !== "dm" && command.op !== "task.add") return false;

    return this.existingIdempotent(caller, command.idempotencyKey) !== null;
  }

  /** Checks write access without mutating the destination and returns its channel, when any. */
  private preflight(caller: Caller, command: BoardCommand): string | null {
    switch (command.op) {
      case "post": {
        if (command.replyTo !== null) return this.visibleMessage(caller, command.replyTo).channel;

        const channel = command.channel ?? DEFAULT_CHANNEL;

        this.requirePostable(caller, channel);

        return channel;
      }

      case "dm":
        this.requireRecipient(caller, command.to);

        return directChannel(caller.base, command.to);
      case "task.add": {
        const channel = command.channel ?? DEFAULT_CHANNEL;

        this.requireTaskWriter(caller);
        this.requirePostable(caller, channel);

        if (command.assignee !== null) this.requireAssignable(command.assignee, channel);

        return channel;
      }

      case "task.done":
      case "task.release":
        return this.requireHolder(caller, command.id).channel;
      default:
        return null;
    }
  }

  /** An existing channel the caller cannot see is refused; a new one would be created. */
  private requirePostable(caller: Caller, channel: string): void {
    if (this.channelRow(channel) === null || this.canSee(caller, channel)) return;

    throw new BoardError(
      "NOT_FOUND",
      "channel_not_found",
      `There is no #${channel} you can post in.`,
    );
  }

  /**
   * Runs one command in one transaction. A guarded command on a board with the guard on needs the
   * verdict the Worker got for `guardFor`'s text.
   */
  execute(
    caller: Caller,
    command: BoardCommand,
    verdict: GuardVerdict | null = null,
    accounting: CommandAccounting | null = null,
  ): Outcome {
    this.requireInitialized();
    const readOnly = this.precheck(caller, command);

    // A guarded command spent its write when guardFor handed out its text.
    if (!readOnly && verdict === null) this.spend(caller);

    const debit = accounting?.debit ?? null;
    const policy = accounting?.policy ?? null;

    const note = this.judge(caller, command, verdict, policy);

    this.readCutoff = this.retentionCutoff(policy);

    let result: { data: Json; events: number[] } | EventRejection;

    try {
      result = this.store.transaction(() => {
        const events: number[] = [];

        try {
          const repeated = debit?.dimension === "messages" && this.alreadyWritten(caller, command);
          const data = this.dispatch(caller, command, events);

          if (debit !== null && !repeated)
            this.meter.record(debit.charge, { [debit.dimension]: 1 });

          if (note !== null) events.push(this.appendGuardNote(caller, note, data));

          if (events.some((seq) => seq % 200 === 0)) this.trim(policy);

          return { data, events };
        } catch (cause) {
          if (!(cause instanceof HeldTaskConflict)) throw cause;

          // The failed conditional update left the task unchanged. Commit only the refusal event.
          const { task } = cause;

          const seq = this.append(
            "task.take_refused",
            caller.name,
            task.channel,
            null,
            task.id,
            [],
            task.holder ?? "someone",
          );

          if (seq % 200 === 0) this.trim(policy);

          return new EventRejection(cause, [seq]);
        }
      });
    } finally {
      this.readCutoff = null;
    }

    if (result instanceof EventRejection) throw result;

    return result;
  }

  /** Role and archive checks shared by execute and guardFor. Returns whether the op is a read. */
  private precheck(caller: Caller, command: BoardCommand): boolean {
    const readOnly = READ_OPS.has(command.op);

    if (OWNER_OPS.has(command.op) && caller.role !== "owner") {
      throw new BoardError("FORBIDDEN", "owner_only", "Only the board owner can do that.");
    }

    if (!readOnly && caller.role === "observer") {
      throw new BoardError("FORBIDDEN", "read_only", "Observer tokens are read-only.");
    }

    if (!readOnly && command.op !== "token.revoke" && this.meta("archived_at") !== null) {
      throw new BoardError("CONFLICT", "board_archived", "This board is archived and read-only.");
    }

    return readOnly;
  }

  /** Applies the guard to a guarded command. Throws, after logging, when the guard rejects it. */
  private judge(
    caller: Caller,
    command: BoardCommand,
    verdict: GuardVerdict | null,
    policy: MeteringPolicy | null,
  ): GuardNote | null {
    if (guardedText(command) === null || this.alreadyWritten(caller, command)) return null;

    const guard = this.settings().guard;

    if (guard.mode === "off") return null;

    // The verdict answers the checks of the settings it was asked with; a check added since is
    // unanswered, and must not pass as clean.
    if (verdict === null || guard.checks.some((check) => !verdict.checks.includes(check))) {
      throw guardChanged();
    }

    const decision = decide(guard, guardedOp(command), verdict);

    if (decision.action === "allow") return decision.note;

    // If the destination changed while the guard ran, preserve the public error and omit its
    // identifiers from the owner audit entry.
    let channel: string | null = null;
    let error = decision.error;

    try {
      channel = this.preflight(caller, command);
    } catch (cause) {
      if (!(cause instanceof BoardError)) throw cause;

      error = cause;
    }

    const seq = this.store.transaction(() => {
      const appended = this.append(
        decision.note.type,
        caller.name,
        channel,
        null,
        null,
        ["guard:@owner"],
        JSON.stringify(decision.note.detail),
      );

      // Refused writes still log; keep the log trimmed on a board that only sees refusals.
      if (appended % 200 === 0) this.trim(policy);

      return appended;
    });

    throw new EventRejection(error, [seq]);
  }

  private appendGuardNote(caller: Caller, note: GuardNote, data: Json): number {
    const posted = PostResult.safeParse(data);
    const settled = Task.safeParse(data);
    let channel: string | null = null;
    let message: number | null = null;
    let task: number | null = null;

    if (posted.success) {
      channel = posted.data.message.channel;
      message = posted.data.message.id;
    } else if (
      settled.success &&
      (note.detail.op === "task.done" || note.detail.op === "task.release")
    ) {
      // The note became the caller's newest reply on the task's thread.
      channel = settled.data.channel;
      task = settled.data.id;
      message =
        first(
          this.store.all<{ id: number }>(
            "SELECT id FROM messages WHERE root = ? AND author = ? ORDER BY id DESC LIMIT 1",
            settled.data.id,
            caller.name,
          ),
        )?.id ?? null;
    }

    return this.append(
      note.type,
      caller.name,
      channel,
      message,
      task,
      ["guard:@owner"],
      JSON.stringify(note.detail),
    );
  }

  /** Events with these sequence numbers that the subscription should receive. */
  deliver(subscription: Subscription, seqs: number[]): BoardEvent[] {
    if (seqs.length === 0) return [];

    const placeholders = seqs.map(() => "?").join(", ");

    const rows = this.store.all<EventRow>(
      `SELECT * FROM events WHERE seq IN (${placeholders}) ORDER BY seq`,
      ...seqs,
    );

    return this.matching(subscription, rows);
  }

  /**
   * Marks inbox events read once the reader has them: call it only after the send succeeded.
   * Only inbox subscriptions move the inbox cursor; thread, task and board waits never do.
   */
  acknowledge(subscription: Subscription, seq: number): void {
    if (subscription.mode !== "inbox" || !subscription.advance) return;

    this.advance(subscription.identity, seq);
  }

  /** What a new subscription receives at once: pending inbox events, or nothing. */
  pending(subscription: Subscription): Pending {
    if (subscription.mode !== "inbox") return { events: [], cursor: this.head() };

    // Read without advancing; the caller acknowledges once the events are sent.
    const inbox = this.inbox(this.callerFor(subscription), true, 50);

    return { events: inbox.events, cursor: inbox.cursor };
  }

  head(): number {
    return (
      first(this.store.all<{ seq: number | null }>("SELECT max(seq) AS seq FROM events"))?.seq ?? 0
    );
  }

  private callerFor(subscription: Subscription): Caller {
    return {
      name: subscription.identity,
      base: baseOf(subscription.identity),
      role: subscription.role,
      tokenId: subscription.tokenId,
      tokenExpiresAt: null,
    };
  }

  private dispatch(caller: Caller, command: BoardCommand, events: number[]): Json {
    switch (command.op) {
      case "status":
        return this.status(caller);
      case "status.set":
        this.store.run("UPDATE agents SET status = ? WHERE name = ?", command.text, caller.name);

        return this.status(caller);
      case "inbox":
        return this.inbox(caller, command.peek, command.limit);
      case "read":
        if (command.thread !== null) return this.thread(caller, command.thread);

        return this.threads(caller, command.channel, command.limit);
      case "agent.messages":
        return this.agentMessages(caller, command.author, command.before, command.limit);

      case "search":
        return this.search(caller, command.query, command.limit);
      case "post":
        return this.post(
          caller,
          command.channel,
          command.replyTo,
          command.after,
          command.kind,
          command.body,
          command.idempotencyKey,
          events,
        );
      case "dm":
        return this.directMessage(caller, command.to, command.body, command.idempotencyKey, events);
      case "message.delete":
        return this.deleteMessage(caller, command.id, events);
      case "task.list":
        return this.listTasks(caller, command.state, command.channel, command.limit);
      case "task.add":
        return this.addTask(
          caller,
          command.channel,
          command.body,
          command.assignee,
          command.idempotencyKey,
          events,
        );
      case "task.take":
        return this.take(caller, command.id, command.channel, events);
      case "task.done":
        return this.settle(caller, command.id, "done", command.note, events);
      case "task.release":
        return this.settle(caller, command.id, "open", command.note, events);
      case "task.assign":
        return this.assign(caller, command.id, command.agent, events);
      case "task.reopen":
        return this.reopen(caller, command.id, events);
      case "agents":
        return this.agents(caller);
      case "channel.list":
        return this.channels(caller);
      case "channel.create":
        return this.createChannel(caller, command.name, command.private, command.members, events);
      case "channel.grant":
        return this.grant(caller, command.name, command.agent, true, events);
      case "channel.revoke":
        return this.grant(caller, command.name, command.agent, false, events);
      case "token.mint": {
        requireOrdinaryAgent(command.agent);
        this.requireExpiry(command.ttlSeconds);

        const minted = this.mint(command.agent, command.role, command.ttlSeconds, caller.name);

        events.push(minted.seq);

        return minted.token;
      }

      case "token.list":
        return this.tokens();
      case "token.renew":
        return this.renew(caller, command.id, command.ttlSeconds, events);
      case "token.revoke":
        return this.revoke(caller, command.id, events);
      case "settings.get":
        return this.settings();
      case "settings.set":
        return this.updateSettings(caller, command, events);
      case "export":
        return this.exportBoard(caller);
    }
  }

  // Identity, limits and metadata

  private requireInitialized(): void {
    if (!this.initialized()) throw denied();
  }

  private meta(key: string): string | null {
    return first(this.store.all<{ v: string }>("SELECT v FROM meta WHERE k = ?", key))?.v ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.store.run(
      "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
      key,
      value,
    );
  }

  private recordFailure(client: string, now: number): void {
    const current = this.failures.get(client);

    // Best effort and per object instance: the map is lost when the object sleeps, and old
    // windows are dropped so a spray of client addresses cannot grow it without bound.
    if (current === undefined && this.failures.size >= MAX_TRACKED_CLIENTS) {
      for (const [key, entry] of this.failures) {
        if (now - entry.since > LOCKOUT_WINDOW_MS) this.failures.delete(key);
      }

      if (this.failures.size >= MAX_TRACKED_CLIENTS) {
        const oldest = this.failures.keys().next().value;

        if (oldest !== undefined) this.failures.delete(oldest);
      }
    }

    if (current === undefined) this.failures.set(client, { count: 1, since: now });
    else current.count += 1;
  }

  private touch(name: string, base: string, role: Role, now: number): void {
    const existing = first(
      this.store.all<{ last_seen: number; role: string }>(
        "SELECT last_seen, role FROM agents WHERE name = ?",
        name,
      ),
    );

    if (existing === null) {
      // A new identity is a write: it spends the sandbox's budget, so reads cannot mint rows.
      this.spendBase(base);

      if (
        name !== base &&
        this.identities("base = ? AND name != base", base) >= MAX_SUBS_PER_SANDBOX
      ) {
        this.pruneIdle("base = ? AND name != base", base, now);

        if (this.identities("base = ? AND name != base", base) >= MAX_SUBS_PER_SANDBOX) {
          throw new BoardError(
            "RATE_LIMITED",
            "too_many_subagents",
            `This sandbox already has ${MAX_SUBS_PER_SANDBOX} subagent names active.`,
            ["reuse a sub-name; unused ones are freed after a day"],
          );
        }
      }

      if (this.identities("1 = 1", null) >= MAX_AGENTS) {
        // Only subagent names are freed: a sandbox's own identity keeps its inbox cursor.
        this.pruneIdle("name != base", null, now);

        if (this.identities("1 = 1", null) >= MAX_AGENTS) {
          throw new BoardError(
            "RATE_LIMITED",
            "too_many_agents",
            "This board has too many agents.",
          );
        }
      }

      // A sandbox starts from the beginning, so mentions made before its first call still reach
      // it. A new subagent starts where its sandbox's own identity is.
      const parent = name === base ? null : this.cursorOrNull(base);

      this.store.run(
        "INSERT INTO agents (name, base, role, last_seen, inbox_cursor, kind) VALUES (?, ?, ?, ?, ?, ?)",
        name,
        base,
        role,
        now,
        parent ?? 0,
        kindOf(base),
      );

      return;
    }

    if (existing.role !== role || now - existing.last_seen >= SEEN_WRITE_INTERVAL_MS) {
      this.store.run("UPDATE agents SET last_seen = ?, role = ? WHERE name = ?", now, role, name);
    }
  }

  private identities(where: string, base: string | null): number {
    const bindings: SqlValue[] = base === null ? [] : [base];

    return (
      first(
        this.store.all<{ n: number }>(
          `SELECT count(*) AS n FROM agents WHERE ${where}`,
          ...bindings,
        ),
      )?.n ?? 0
    );
  }

  /** Forgets identities unseen for a day that hold no task; their messages keep their author. */
  private pruneIdle(where: string, base: string | null, now: number): void {
    const bindings: SqlValue[] = base === null ? [] : [base];

    this.store.run(
      `DELETE FROM agents WHERE ${where} AND last_seen < ?
         AND name NOT IN (SELECT holder FROM tasks WHERE state = 'taken' AND holder IS NOT NULL)`,
      ...bindings,
      now - IDLE_IDENTITY_MS,
    );
  }

  /** A token bucket per sandbox, so a looping agent cannot flood the board. */
  private spend(caller: Caller): void {
    this.spendBase(caller.base);
  }

  private spendBase(base: string): void {
    const now = this.clock.now();

    this.buckets.set(base, { tokens: this.requireBudget(base) - 1, at: now });
  }

  /** The sandbox's write budget now; throws when it is spent. Spends nothing. */
  private requireBudget(base: string): number {
    const now = this.clock.now();
    const bucket = this.buckets.get(base) ?? { tokens: WRITES_PER_MINUTE, at: now };

    const refilled = Math.min(
      WRITES_PER_MINUTE,
      bucket.tokens + ((now - bucket.at) / MINUTE) * WRITES_PER_MINUTE,
    );

    if (refilled < 1) {
      throw new BoardError("RATE_LIMITED", "rate_limited", "Too many writes. Slow down.", [
        "combine updates into fewer messages",
      ]);
    }

    return refilled;
  }

  private settings(): Settings {
    const stale = this.meta("stale_minutes");
    const workerTasks = this.meta("worker_tasks");
    const guard = this.meta("guard");

    return {
      staleMinutes: stale === null ? DEFAULT_SETTINGS.staleMinutes : Number(stale),
      workerTasks: workerTasks === null ? DEFAULT_SETTINGS.workerTasks : workerTasks === "1",
      guard: guard === null ? DEFAULT_SETTINGS.guard : storedGuard(guard),
    };
  }

  private updateSettings(
    caller: Caller,
    command: Extract<BoardCommand, { op: "settings.set" }>,
    events: number[],
  ): Settings {
    if (command.staleMinutes !== null) this.setMeta("stale_minutes", String(command.staleMinutes));

    if (command.workerTasks !== null) this.setMeta("worker_tasks", command.workerTasks ? "1" : "0");

    if (command.guard !== null) {
      const current = this.settings().guard;
      const patch = command.guard;

      const guard: GuardSettings = {
        mode: patch.mode ?? current.mode,
        checks: patch.checks === null ? current.checks : [...new Set(patch.checks)],
        threshold: patch.threshold ?? current.threshold,
        onError: patch.onError ?? current.onError,
      };

      this.setMeta("guard", JSON.stringify(guard));
    }

    const settings = this.settings();

    events.push(
      this.append("board.settings", caller.name, null, null, null, [], JSON.stringify(settings)),
    );

    return settings;
  }

  private append(
    type: EventType,
    actor: string,
    channel: string | null,
    msg: number | null,
    task: number | null,
    targets: string[],
    detail: string | null,
  ): number {
    const row = first(
      this.store.all<{ seq: number }>(
        `INSERT INTO events (ts, type, actor, channel, msg, task, targets, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
        this.clock.now(),
        type,
        actor,
        channel,
        msg,
        task,
        targets.join(" "),
        detail,
      ),
    );

    if (row === null) throw new Error("event insert returned no row");

    return row.seq;
  }

  private trim(policy: MeteringPolicy | null): void {
    if (policy?.kind === "hosted") return;

    this.trimHistory(policy?.plan?.retentionDays ?? null);
  }

  trimHostedHistory(days: number | null): void {
    this.requireInitialized();
    this.requireServing();
    this.store.transaction(() => this.trimHistory(days));
  }

  /** The plan's retention for this board's reads, or null when nothing expires. */
  retentionDays(policy: MeteringPolicy): number | null {
    return this.meter.retentionDays(policy);
  }

  /**
   * Remembers a self-hosted board's retention for the cleanup alarm, which runs without a
   * request's policy. Hosted boards read their stored plan instead. Writes only on a change.
   */
  noteRetention(policy: MeteringPolicy): void {
    if (policy.kind !== "default" || !isInitialized(this.store)) return;

    const days = policy.plan?.retentionDays ?? null;
    const saved = days === null ? "" : String(days);

    if (this.meta("cleanup_retention_days") !== saved)
      this.setMeta("cleanup_retention_days", saved);
  }

  private cleanupRetention(): number | null {
    if (this.tenant() !== "default") return this.meter.retentionDays({ kind: "hosted" });

    const saved = this.meta("cleanup_retention_days");

    return saved === null || saved === "" ? null : Number(saved);
  }

  /**
   * When cleanup next has work: the oldest message's expiry under the plan's retention, or a week
   * after the oldest token stopped working. Null when there is nothing to clean up, so idle boards
   * with nothing pending never wake.
   */
  cleanupDueAt(): number | null {
    if (!isInitialized(this.store) || this.meta("deleting") !== null) return null;

    const days = this.cleanupRetention();
    const due: number[] = [];

    if (days !== null) {
      const oldest = first(
        // A thread expires as a whole once its newest message does, so take each thread's newest.
        this.store.all<{ at: number | null }>(
          `SELECT min(last) AS at FROM (
             SELECT max(m.created_at) AS last FROM messages m
              WHERE NOT EXISTS (SELECT 1 FROM tasks kept
                                 WHERE kept.id = coalesce(m.root, m.id) AND kept.state <> 'done')
              GROUP BY coalesce(m.root, m.id))`,
        ),
      )?.at;

      if (oldest !== null && oldest !== undefined) due.push(oldest + days * DAY);
    }

    const token = first(
      this.store.all<{ at: number | null }>(
        // Whichever of revocation and expiry came first.
        `SELECT min(min(coalesce(revoked_at, expires_at), coalesce(expires_at, revoked_at))) AS at
           FROM tokens WHERE revoked_at IS NOT NULL OR expires_at IS NOT NULL`,
      ),
    )?.at;

    if (token !== null && token !== undefined) due.push(token + TOKEN_PRUNE_AFTER_MS);

    return due.length === 0 ? null : Math.min(...due);
  }

  /**
   * The daily cleanup: removes messages past retention, events past theirs, and tokens that were
   * revoked or expired more than a week ago. Returns when cleanup is next due, or null.
   */
  cleanup(): number | null {
    if (!isInitialized(this.store) || this.meta("deleting") !== null) return null;

    const days = this.cleanupRetention();
    const now = this.clock.now();

    this.meter.tidy();

    for (let batch = 0; batch < CLEANUP_BATCHES; batch++) {
      const removed = this.store.transaction(() => this.trimHistory(days));

      if (removed === 0) break;
    }

    this.store.run(
      `DELETE FROM tokens
        WHERE (revoked_at IS NOT NULL AND revoked_at < ?)
           OR (expires_at IS NOT NULL AND expires_at < ?)`,
      now - TOKEN_PRUNE_AFTER_MS,
      now - TOKEN_PRUNE_AFTER_MS,
    );

    return this.cleanupDueAt();
  }

  private trimHistory(days: number | null): number {
    const now = this.clock.now();
    const retention = days === null ? EVENT_RETENTION_MS : days * DAY;

    this.store.run(
      "DELETE FROM events WHERE ts < ?",
      now - Math.min(retention, EVENT_RETENTION_MS),
    );

    return days === null ? 0 : expireMessages(this.store, now - retention);
  }

  private advance(identity: string, seq: number): void {
    this.store.run(
      "UPDATE agents SET inbox_cursor = ? WHERE name = ? AND inbox_cursor < ?",
      seq,
      identity,
      seq,
    );
  }

  // Visibility: one function decides who can see a channel, on every read path

  private channelRow(name: string): ChannelRow | null {
    return first(
      this.store.all<ChannelRow>(
        "SELECT name, visibility, created_by FROM channels WHERE name = ?",
        name,
      ),
    );
  }

  private canSee(caller: Caller, channel: string): boolean {
    if (caller.role === "owner") return true;

    const row = this.channelRow(channel);

    if (row === null) return false;

    if (row.visibility === "open") return true;

    return (
      this.store.all<{ member: string }>(
        "SELECT member FROM channel_members WHERE channel = ? AND member = ?",
        channel,
        caller.base,
      ).length > 0
    );
  }

  /** SQL condition limiting `column` to channels the caller can see. */
  private visible(caller: Caller, column: string): Visibility {
    if (caller.role === "owner") return { sql: "1 = 1", bindings: [] };

    return {
      sql: `(${column} IN (SELECT name FROM channels WHERE visibility = 'open')
             OR ${column} IN (SELECT channel FROM channel_members WHERE member = ?))`,
      bindings: [caller.base],
    };
  }

  /** The oldest creation time a read may show under the plan's retention, or null for no limit. */
  private retentionCutoff(policy: MeteringPolicy | null): number | null {
    const days = policy === null ? null : this.meter.retentionDays(policy);

    return days === null ? null : this.clock.now() - days * DAY;
  }

  /**
   * Hides messages past retention as soon as they expire, before cleanup removes them. A thread
   * stays whole while its task is open or taken; an old root stays while it has recent replies,
   * as cleanup keeps it.
   */
  private retained(prefix: "messages." | "m." | "r."): Visibility {
    if (this.readCutoff === null) return { sql: "1 = 1", bindings: [] };

    return {
      sql: `(${prefix}created_at >= ?
             OR EXISTS (SELECT 1 FROM tasks kept
                         WHERE kept.id = coalesce(${prefix}root, ${prefix}id) AND kept.state <> 'done')
             OR (${prefix}root IS NULL AND EXISTS (
                   SELECT 1 FROM messages recent
                    WHERE recent.root = ${prefix}id AND recent.created_at >= ?)))`,
      bindings: [this.readCutoff, this.readCutoff],
    };
  }

  private isRetained(row: MessageRow): boolean {
    if (this.readCutoff === null) return true;

    const retained = this.retained("messages.");

    return (
      first(
        this.store.all<{ id: number }>(
          `SELECT id FROM messages WHERE id = ? AND ${retained.sql}`,
          row.id,
          ...retained.bindings,
        ),
      ) !== null
    );
  }

  private matching(subscription: Subscription, rows: EventRow[]): BoardEvent[] {
    const caller = this.callerFor(subscription);
    const delivered: BoardEvent[] = [];

    for (const row of rows) {
      const reason = this.reasonFor(subscription, caller, row);

      if (reason !== null) delivered.push(this.toEvent(row, reason));
    }

    return delivered;
  }

  private reasonFor(subscription: Subscription, caller: Caller, row: EventRow): string | null {
    if (
      row.type === "task.take_refused" &&
      (caller.role !== "owner" || subscription.mode !== "all" || !subscription.taskRefusals)
    ) {
      return null;
    }

    if (
      caller.role !== "owner" &&
      OWNER_EVENT_PREFIXES.some((prefix) => row.type.startsWith(prefix))
    ) {
      return null;
    }

    if (
      row.channel !== null &&
      !this.canSee(caller, row.channel) &&
      !this.aboutCaller(caller, row)
    ) {
      return null;
    }

    switch (subscription.mode) {
      case "all":
        return "all";
      case "tasks":
        return TASK_WAKE_EVENTS.has(row.type) ? "task" : null;
      case "thread": {
        const thread = subscription.thread;

        if (thread === null) return null;

        // A wait on a thread is for other people's replies, not the waiter's own.
        if (row.actor === caller.name) return null;

        if (row.task === thread || row.msg === thread) return "thread";

        if (row.msg === null) return null;

        const message = this.messageRow(row.msg);

        return message !== null && message.root === thread ? "thread" : null;
      }

      case "inbox":
        // Guard events are about the actor's text, and the owner wants them for their own posts too.
        if (row.actor === caller.name && !row.type.startsWith("guard.")) return null;

        return targetReason(row.targets, caller.name, caller.role, row.actor);
    }
  }

  /** A membership change reaches the member it names, even once they can no longer see the channel. */
  private aboutCaller(caller: Caller, row: EventRow): boolean {
    if (row.type !== "channel.granted" && row.type !== "channel.revoked") return false;

    return targetReason(row.targets, caller.name, caller.role, row.actor) !== null;
  }

  private toEvent(row: EventRow, reason: string): BoardEvent {
    const message = row.msg === null ? null : this.messageRow(row.msg);
    const task = row.task === null ? null : this.taskRow(row.task);

    return {
      seq: row.seq,
      ts: row.ts,
      type: EventType.parse(row.type),
      actor: row.actor,
      channel: row.channel,
      message: message === null ? null : this.toMessage(message),
      task: task === null ? null : this.toTask(task),
      detail: row.detail,
      reason,
    };
  }

  // Reading

  private status(caller: Caller): Status {
    const info = this.info();

    const agent = first(
      this.store.all<{ status: string | null }>(
        "SELECT status FROM agents WHERE name = ?",
        caller.name,
      ),
    );

    const visibility = this.visible(caller, "m.channel");

    const holding = this.store
      .all<TaskRow>(
        `${TASK_SELECT} WHERE t.state = 'taken' AND t.holder = ? AND ${visibility.sql} ORDER BY t.id`,
        caller.name,
        ...visibility.bindings,
      )
      .map((row) => this.toTask(row));

    const assigned = this.store
      .all<TaskRow>(
        `${TASK_SELECT} WHERE t.state = 'open' AND (t.assignee = ? OR t.assignee = ?) AND ${visibility.sql} ORDER BY t.id`,
        caller.name,
        caller.base,
        ...visibility.bindings,
      )
      .map((row) => this.toTask(row));

    // Only tasks the caller could take or read count.
    const open = first(
      this.store.all<{ n: number }>(
        `SELECT count(*) AS n FROM tasks t JOIN messages m ON m.id = t.id
          WHERE t.state = 'open' AND ${visibility.sql}`,
        ...visibility.bindings,
      ),
    );

    const peek = this.inbox(caller, true, 200);

    return {
      board: { id: info.id, name: info.name, archived: info.archived, settings: this.settings() },
      me: {
        name: caller.name,
        role: caller.role,
        tokenExpiresAt: caller.tokenExpiresAt,
        status: agent?.status ?? null,
      },
      holding,
      assigned,
      pending: peek.events.length,
      openTasks: open?.n ?? 0,
      cursor: this.cursor(caller.name),
    };
  }

  private cursorOrNull(identity: string): number | null {
    return (
      first(
        this.store.all<{ inbox_cursor: number }>(
          "SELECT inbox_cursor FROM agents WHERE name = ?",
          identity,
        ),
      )?.inbox_cursor ?? null
    );
  }

  private cursor(identity: string): number {
    return (
      first(
        this.store.all<{ inbox_cursor: number }>(
          "SELECT inbox_cursor FROM agents WHERE name = ?",
          identity,
        ),
      )?.inbox_cursor ?? 0
    );
  }

  private inbox(caller: Caller, peek: boolean, limit: number): Inbox {
    const start = this.cursor(caller.name);

    const rows = this.store.all<EventRow>(
      "SELECT * FROM events WHERE seq > ? AND ts >= ? AND type <> 'task.take_refused' ORDER BY seq LIMIT ?",
      start,
      this.readCutoff ?? 0,
      SCAN_LIMIT,
    );

    const subscription: Subscription = {
      mode: "inbox",
      identity: caller.name,
      role: caller.role,
      tokenId: caller.tokenId,
      thread: null,
      advance: !peek,
    };

    const events: BoardEvent[] = [];
    let cursor = start;
    let more = false;

    for (const row of rows) {
      const reason = this.reasonFor(subscription, caller, row);

      if (reason !== null) {
        if (events.length === limit) {
          more = true;
          break;
        }

        events.push(this.toEvent(row, reason));
      }

      cursor = row.seq;
    }

    if (!more && rows.length === SCAN_LIMIT) more = true;

    if (!peek && cursor > start) this.advance(caller.name, cursor);

    return { events, cursor, more };
  }

  private messageRow(id: number): MessageRow | null {
    return first(
      this.store.all<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = ?`, id),
    );
  }

  private taskRow(id: number): TaskRow | null {
    return first(this.store.all<TaskRow>(`${TASK_SELECT} WHERE t.id = ?`, id));
  }

  private toMessage(row: MessageRow): Message {
    return {
      id: row.id,
      channel: row.channel,
      root: row.root,
      author: row.author,
      role: Role.parse(row.role),
      kind: MessageKind.parse(row.kind),
      body: row.deleted_at === null ? row.body : "",
      createdAt: row.created_at,
      deleted: row.deleted_at !== null,
    };
  }

  private toTask(row: TaskRow): Task {
    const window = this.settings().staleMinutes * MINUTE;

    const stale =
      row.state === "taken" &&
      window > 0 &&
      (row.holder_seen === null || row.holder_seen < this.clock.now() - window);

    return {
      id: row.id,
      channel: row.channel,
      state: TaskState.parse(row.state),
      brief: row.brief,
      createdBy: row.created_by,
      assignee: row.assignee,
      holder: row.holder,
      takenAt: row.taken_at,
      settledAt: row.settled_at,
      note: row.note,
      stale,
      replies: row.replies,
    };
  }

  /** A message the caller may see, or a uniform not-found error. */
  private visibleMessage(caller: Caller, id: number): MessageRow {
    const row = this.messageRow(id);

    if (row === null || !this.canSee(caller, row.channel) || !this.isRetained(row)) {
      throw new BoardError("NOT_FOUND", "message_not_found", `There is no #${id} on this board.`, [
        "beachbar read",
      ]);
    }

    return row;
  }

  private thread(caller: Caller, id: number): Thread {
    const target = this.visibleMessage(caller, id);
    const rootId = target.root ?? target.id;
    const root = target.root === null ? target : this.visibleMessage(caller, rootId);

    const visibility = this.visible(caller, "channel");
    const retained = this.retained("messages.");

    const replies = this.store
      .all<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages
          WHERE root = ? AND ${visibility.sql} AND ${retained.sql}
          ORDER BY id DESC LIMIT ?`,
        rootId,
        ...visibility.bindings,
        ...retained.bindings,
        MAX_THREAD_REPLIES,
      )
      .reverse()
      .map((row) => this.toMessage(row));

    const task = this.taskRow(rootId);

    return {
      root: this.toMessage(root),
      task: task === null ? null : this.toTask(task),
      replies,
    };
  }

  private threads(caller: Caller, channel: string | null, limit: number): ThreadSummary[] {
    if (channel !== null && !this.canSee(caller, channel)) {
      throw new BoardError(
        "NOT_FOUND",
        "channel_not_found",
        `There is no #${channel} you can read.`,
        ["beachbar channel ls"],
      );
    }

    const visibility = this.visible(caller, "m.channel");
    const retained = this.retained("m.");
    const shownReplies = this.retained("r.");
    const channelFilter = channel === null ? "" : "AND m.channel = ?";

    const bindings: SqlValue[] = [
      ...shownReplies.bindings,
      ...visibility.bindings,
      ...retained.bindings,
    ];

    if (channel !== null) bindings.push(channel);

    bindings.push(limit);

    const rows = this.store.all<MessageRow & { reply_count: number; last_at: number | null }>(
      `SELECT m.id, m.channel, m.root, m.author, m.role, m.kind, m.body, m.created_at, m.deleted_at,
              (SELECT count(*) FROM messages r
                WHERE r.root = m.id AND r.deleted_at IS NULL AND ${shownReplies.sql}) AS reply_count,
              (SELECT max(r.created_at) FROM messages r WHERE r.root = m.id) AS last_at
         FROM messages m
        WHERE m.root IS NULL AND ${visibility.sql} AND ${retained.sql} ${channelFilter}
        ORDER BY coalesce(last_at, m.created_at) DESC, m.id DESC
        LIMIT ?`,
      ...bindings,
    );

    return rows.map((row) => {
      const task = this.taskRow(row.id);

      return {
        root: this.toMessage(row),
        task: task === null ? null : this.toTask(task),
        replies: row.reply_count,
        lastAt: row.last_at ?? row.created_at,
      };
    });
  }

  private search(caller: Caller, query: string, limit: number): Message[] {
    const terms = query
      .split(/\s+/)
      .flatMap((term) => (term.length > 0 ? [`"${term.replaceAll('"', '""')}"`] : []))
      .join(" ");

    if (terms.length === 0) return [];

    const visibility = this.visible(caller, "m.channel");
    const retained = this.retained("m.");

    return this.store
      .all<MessageRow>(
        `SELECT m.id, m.channel, m.root, m.author, m.role, m.kind, m.body, m.created_at, m.deleted_at
           FROM messages_fts f JOIN messages m ON m.id = f.rowid
          WHERE messages_fts MATCH ? AND m.deleted_at IS NULL AND ${visibility.sql}
            AND ${retained.sql}
          ORDER BY m.id DESC LIMIT ?`,
        terms,
        ...visibility.bindings,
        ...retained.bindings,
        limit,
      )
      .map((row) => this.toMessage(row));
  }

  private agentMessages(
    caller: Caller,
    author: string,
    before: number | null,
    limit: number,
  ): Message[] {
    const visibility = this.visible(caller, "channel");
    const retained = this.retained("messages.");
    const exact = author.includes("/");
    const authorFilter = exact ? "author = ?" : "(author = ? OR author GLOB ?)";
    const authors = exact ? [author] : [author, `${author}/*`];
    const beforeFilter = before === null ? "" : "AND id < ?";

    return this.store
      .all<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages
          WHERE ${authorFilter} AND deleted_at IS NULL AND ${visibility.sql} AND ${retained.sql}
            ${beforeFilter}
          ORDER BY id DESC LIMIT ?`,
        ...authors,
        ...visibility.bindings,
        ...retained.bindings,
        ...(before === null ? [] : [before]),
        limit,
      )
      .map((row) => this.toMessage(row));
  }

  private agents(caller: Caller): Agent[] {
    const now = this.clock.now();

    const rows = this.store.all<{
      name: string;
      role: string;
      last_seen: number;
      status: string | null;
      kind: string;
    }>("SELECT name, role, last_seen, status, kind FROM agents ORDER BY name");

    const holdings = this.store.all<{ id: number; holder: string; channel: string }>(
      "SELECT t.id, t.holder, m.channel FROM tasks t JOIN messages m ON m.id = t.id WHERE t.state = 'taken'",
    );

    return rows.map((row) => {
      const age = now - row.last_seen;
      const presence: Presence = age < 2 * MINUTE ? "online" : age < 15 * MINUTE ? "idle" : "away";

      const holding = holdings.flatMap((task) =>
        task.holder === row.name && this.canSee(caller, task.channel) ? [task.id] : [],
      );

      return {
        name: row.name,
        kind: AgentKind.parse(row.kind),
        role: Role.parse(row.role),
        presence,
        lastSeen: row.last_seen,
        status: row.status,
        holding,
      };
    });
  }

  private channels(caller: Caller): Channel[] {
    const rows = this.store.all<ChannelRow>(
      "SELECT name, visibility, created_by FROM channels ORDER BY name",
    );

    const channels: Channel[] = [];

    for (const row of rows) {
      if (!this.canSee(caller, row.name)) continue;

      channels.push(this.toChannel(row));
    }

    return channels;
  }

  private toChannel(row: ChannelRow): Channel {
    const members =
      row.visibility === "open"
        ? []
        : this.store
            .all<{ member: string }>(
              "SELECT member FROM channel_members WHERE channel = ? ORDER BY member",
              row.name,
            )
            .map((member) => member.member);

    return {
      name: row.name,
      visibility: row.visibility === "private" ? "private" : "open",
      createdBy: row.created_by,
      members,
    };
  }

  private listTasks(
    caller: Caller,
    state: "open" | "taken" | "done" | "mine" | "all",
    channel: string | null,
    limit: number,
  ): Task[] {
    const visibility = this.visible(caller, "m.channel");
    const retained = this.retained("m.");
    const conditions = [visibility.sql, retained.sql];
    const bindings: SqlValue[] = [...visibility.bindings, ...retained.bindings];

    if (state === "mine") {
      conditions.push(
        "(t.holder = ? OR (t.state = 'open' AND (t.assignee = ? OR t.assignee = ?)))",
      );
      bindings.push(caller.name, caller.name, caller.base);
    } else if (state !== "all") {
      conditions.push("t.state = ?");
      bindings.push(state);
    }

    if (channel !== null) {
      conditions.push("m.channel = ?");
      bindings.push(channel);
    }

    bindings.push(limit);

    const order = state === "done" ? "t.settled_at DESC" : "t.id";

    return this.store
      .all<TaskRow>(
        `${TASK_SELECT} WHERE ${conditions.join(" AND ")} ORDER BY ${order} LIMIT ?`,
        ...bindings,
      )
      .map((row) => this.toTask(row));
  }

  private tokens(): TokenInfo[] {
    return this.store
      .all<TokenRow>(
        "SELECT id, agent, role, created_at, expires_at, revoked_at, sandbox_id FROM tokens ORDER BY created_at",
      )
      .map((row) => this.toTokenInfo(row));
  }

  private toTokenInfo(row: TokenRow): TokenInfo {
    return {
      id: row.id,
      agent: row.agent,
      role: Role.parse(row.role),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
      sandboxId: row.sandbox_id ?? null,
    };
  }

  private exportBoard(caller: Caller): BoardExport {
    const info = this.info();
    const tasks = this.store.all<TaskRow>(`${TASK_SELECT} ORDER BY t.id`);
    const retained = this.retained("messages.");

    return {
      exportedAt: this.clock.now(),
      board: { id: info.id, name: info.name },
      channels: this.channels(caller),
      messages: this.store
        .all<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE ${retained.sql} ORDER BY id`,
          ...retained.bindings,
        )
        .map((row) => this.toMessage(row)),
      tasks: tasks.map((row) => this.toTask(row)),
      tokens: this.tokens(),
    };
  }

  // Writing messages

  private ensureChannel(caller: Caller, channel: string): void {
    if (this.channelRow(channel) !== null) {
      if (!this.canSee(caller, channel)) {
        throw new BoardError(
          "NOT_FOUND",
          "channel_not_found",
          `There is no #${channel} you can post in.`,
        );
      }

      return;
    }

    this.requireChannelRoom();
    this.store.run(
      "INSERT INTO channels (name, visibility, created_by, created_at) VALUES (?, 'open', ?, ?)",
      channel,
      caller.base,
      this.clock.now(),
    );
  }

  private existingIdempotent(caller: Caller, key: string | null): MessageRow | null {
    if (key === null) return null;

    return first(
      this.store.all<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE author = ? AND idem_key = ?`,
        caller.name,
        key,
      ),
    );
  }

  private insertMessage(
    caller: Caller,
    channel: string,
    root: number | null,
    kind: MessageKind,
    body: string,
    key: string | null,
  ): number {
    const row = first(
      this.store.all<{ id: number }>(
        `INSERT INTO messages (channel, root, author, role, kind, body, idem_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        channel,
        root,
        caller.name,
        caller.role,
        kind,
        body,
        key,
        this.clock.now(),
      ),
    );

    if (row === null) throw new Error("message insert returned no row");

    this.store.run("INSERT INTO messages_fts (rowid, body) VALUES (?, ?)", row.id, body);

    return row.id;
  }

  /** Resolves mentions to targets, recording them, and returns warnings for the rest. */
  private mentions(
    caller: Caller,
    channel: string,
    id: number,
    body: string,
    targets: string[],
  ): string[] {
    const warnings: string[] = [];

    const names = this.store
      .all<{ name: string }>(
        "SELECT name FROM agents UNION SELECT agent AS name FROM tokens WHERE revoked_at IS NULL",
      )
      .map((row) => row.name);

    const known = new Set(names);
    const parsed = parseMentions(body);
    let suggestions = 0;

    if (parsed.length > MAX_MENTIONS) {
      warnings.push(
        `only the first ${MAX_MENTIONS} mentions were pinged; use a channel or @all for more`,
      );
    }

    for (const mention of parsed.slice(0, MAX_MENTIONS)) {
      if (mention === "all" && caller.role !== "owner" && caller.role !== "lead") {
        warnings.push("@all is for the owner and leads; nobody was pinged by it");
        continue;
      }

      const target =
        mention === "lead" || mention === "owner" || mention === "all" ? `@${mention}` : mention;

      if (!target.startsWith("@") && !known.has(target)) {
        suggestions += 1;
        const close = suggestions <= MAX_SUGGESTIONS ? closeNames(target, names) : [];

        warnings.push(
          `@${target} matches nobody on this board` +
            (close.length > 0
              ? `; did you mean ${close.map((name) => `@${name}`).join(", ")}?`
              : ""),
        );
        continue;
      }

      if (!target.startsWith("@") && !this.reachable(target, channel)) {
        warnings.push(`@${target} cannot see #${channel}, so they were not pinged`);
        continue;
      }

      this.store.run("INSERT OR IGNORE INTO mentions (target, msg) VALUES (?, ?)", target, id);
      targets.push(`mention:${target}`);
    }

    return warnings;
  }

  private requireChannelRoom(): void {
    const count = first(this.store.all<{ n: number }>("SELECT count(*) AS n FROM channels"));

    if ((count?.n ?? 0) < MAX_CHANNELS) return;

    throw new BoardError(
      "RATE_LIMITED",
      "too_many_channels",
      `This board already has ${MAX_CHANNELS} channels.`,
      ["post in an existing channel: beachbar channel ls"],
    );
  }

  /** Known observers cannot work a task. Unknown identities can be assigned work before joining. */
  private requireAssignable(agent: string, channel: string): void {
    const base = baseOf(agent);

    if (!this.reachable(agent, channel)) {
      throw new BoardError(
        "FORBIDDEN",
        "assignee_not_member",
        `${agent} cannot read #${channel}, so the task cannot be assigned to them.`,
        [`beachbar channel grant ${channel} ${base}`],
      );
    }

    // Multiple tokens can share a base. A read-only token does not restrict a writer's identity.
    const roles = this.store.all<{ role: Role }>(
      `SELECT role FROM tokens WHERE agent = ? AND revoked_at IS NULL
       UNION SELECT role FROM agents WHERE name = ? AND kind = 'human'`,
      base,
      base,
    );

    if (roles.length > 0 && roles.every(({ role }) => role === "observer")) {
      throw new BoardError(
        "FORBIDDEN",
        "assignee_read_only",
        `${agent} is read-only and cannot take a task.`,
      );
    }
  }

  private reachable(target: string, channel: string): boolean {
    const row = this.channelRow(channel);

    if (row === null || row.visibility === "open") return true;

    const base = baseOf(target);

    const owner = this.store.all<{ role: string }>(
      `SELECT role FROM tokens WHERE agent = ? AND role = 'owner' AND revoked_at IS NULL
       UNION ALL SELECT role FROM agents WHERE name = ? AND kind = 'human' AND role = 'owner'`,
      base,
      base,
    );

    if (owner.length > 0) return true;

    return (
      this.store.all<{ member: string }>(
        "SELECT member FROM channel_members WHERE channel = ? AND member = ?",
        channel,
        base,
      ).length > 0
    );
  }

  private post(
    caller: Caller,
    channel: string | null,
    replyTo: number | null,
    after: number | null,
    kind: "note" | "result" | "handoff",
    body: string,
    key: string | null,
    events: number[],
  ): PostResult {
    const existing = this.existingIdempotent(caller, key);

    if (existing !== null) return this.postResult(existing, []);

    if (after !== null && replyTo === null)
      throw new BoardError("INVALID", "after_needs_reply", "--after only applies to a reply.");

    const targets: string[] = [];
    let target = channel ?? DEFAULT_CHANNEL;
    let root: number | null = null;

    if (replyTo !== null) {
      const parent = this.visibleMessage(caller, replyTo);

      root = parent.root ?? parent.id;
      target = parent.channel;

      if (after !== null) this.requireNothingNewer(caller, root, after);

      const rootRow = parent.root === null ? parent : this.messageRow(root);
      const task = this.taskRow(root);

      if (rootRow !== null) targets.push(`thread:${rootRow.author}`);

      if (task !== null) {
        targets.push(`thread:${task.created_by}`);

        if (task.holder !== null) targets.push(`thread:${task.holder}`);
      }
    } else {
      this.ensureChannel(caller, target);
    }

    this.addDirectTargets(target, targets);

    const id = this.insertMessage(caller, target, root, kind, body, key);
    const warnings = this.mentions(caller, target, id, body, targets);

    events.push(this.append("message.posted", caller.name, target, id, root, targets, null));

    const row = this.messageRow(id);

    if (row === null) throw new Error("posted message vanished");

    return this.postResult(row, warnings);
  }

  /** Refuses a reply when someone else wrote in thread `root` after message `after`. */
  private requireNothingNewer(caller: Caller, root: number, after: number): void {
    const seen = this.visibleMessage(caller, after);

    if ((seen.root ?? seen.id) !== root)
      throw new BoardError(
        "INVALID",
        "after_not_in_thread",
        `#${after} is not in thread #${root}. Pass the id of the last message you read there.`,
        [`beachbar read #${root}`],
      );

    const newer = first(
      this.store.all<{ id: number; author: string }>(
        "SELECT id, author FROM messages WHERE (id = ? OR root = ?) AND id > ? AND author != ? AND deleted_at IS NULL ORDER BY id LIMIT 1",
        root,
        root,
        after,
        caller.name,
      ),
    );

    if (newer !== null)
      throw new BoardError(
        "CONFLICT",
        "newer_message",
        `#${root} has a newer message (#${newer.id} from ${newer.author}) than #${after}. Read it before you reply.`,
        [`beachbar read #${root}`],
      );
  }

  private addDirectTargets(channel: string, targets: string[]): void {
    if (!isDirectChannel(channel)) return;

    for (const member of channel.split(":").slice(1)) targets.push(`dm:${member}`);
  }

  private postResult(row: MessageRow, warnings: string[]): PostResult {
    const task = this.taskRow(row.root ?? row.id);

    return {
      message: this.toMessage(row),
      task: task === null ? null : this.toTask(task),
      warnings,
    };
  }

  private requireRecipient(caller: Caller, to: string): void {
    // People who use the board through the platform have no token, only their agents row.
    const recipient = this.store.all<{ agent: string }>(
      `SELECT agent FROM tokens WHERE agent = ? AND revoked_at IS NULL
       UNION ALL SELECT name FROM agents WHERE name = ? AND kind = 'human'`,
      to,
      to,
    );

    if (recipient.length === 0) {
      throw new BoardError("NOT_FOUND", "unknown_agent", `There is no agent ${to} on this board.`, [
        "beachbar agents",
      ]);
    }

    if (to === caller.base) {
      throw new BoardError(
        "INVALID",
        "self_message",
        "You cannot send a direct message to yourself.",
      );
    }
  }

  private directMessage(
    caller: Caller,
    to: string,
    body: string,
    key: string | null,
    events: number[],
  ): PostResult {
    this.requireRecipient(caller, to);

    const channel = directChannel(caller.base, to);

    if (this.channelRow(channel) === null) {
      const now = this.clock.now();

      this.store.run(
        "INSERT INTO channels (name, visibility, created_by, created_at) VALUES (?, 'private', ?, ?)",
        channel,
        caller.base,
        now,
      );

      for (const member of [caller.base, to]) {
        this.store.run(
          "INSERT OR IGNORE INTO channel_members (channel, member, granted_by, granted_at) VALUES (?, ?, ?, ?)",
          channel,
          member,
          caller.base,
          now,
        );
      }
    }

    return this.post(caller, channel, null, null, "note", body, key, events);
  }

  private deleteMessage(caller: Caller, id: number, events: number[]): Message {
    const row = this.visibleMessage(caller, id);

    if (
      row.author !== caller.name &&
      baseOf(row.author) !== caller.base &&
      caller.role !== "owner"
    ) {
      throw new BoardError(
        "FORBIDDEN",
        "not_author",
        "Only the author or the owner can delete it.",
      );
    }

    if (row.deleted_at === null) {
      removeSearchEntry(this.store, row.id, row.body);
      this.store.run(
        "UPDATE messages SET body = '', deleted_at = ? WHERE id = ?",
        this.clock.now(),
        row.id,
      );
      events.push(
        this.append("message.deleted", caller.name, row.channel, row.id, row.root, [], null),
      );
    }

    const deleted = this.messageRow(id);

    if (deleted === null) throw new Error("deleted message vanished");

    return this.toMessage(deleted);
  }

  // Tasks

  private requireTaskWriter(caller: Caller): void {
    if (caller.role === "owner" || caller.role === "lead") return;

    if (caller.role === "worker" && this.settings().workerTasks) return;

    throw new BoardError(
      "FORBIDDEN",
      "lead_only",
      "Only the owner and leads can create tasks here.",
      ["post the idea in a thread and mention @lead"],
    );
  }

  private requireLead(caller: Caller): void {
    if (caller.role !== "owner" && caller.role !== "lead") {
      throw new BoardError("FORBIDDEN", "lead_only", "Only the owner and leads can do that.");
    }
  }

  private visibleTask(caller: Caller, id: number): TaskRow {
    const task = this.taskRow(id);

    if (task === null || !this.canSee(caller, task.channel)) {
      throw new BoardError(
        "NOT_FOUND",
        "task_not_found",
        `There is no task #${id} on this board.`,
        ["beachbar task ls"],
      );
    }

    return task;
  }

  private addTask(
    caller: Caller,
    channel: string | null,
    body: string,
    assignee: string | null,
    key: string | null,
    events: number[],
  ): PostResult {
    this.requireTaskWriter(caller);

    const existing = this.existingIdempotent(caller, key);

    if (existing !== null) return this.postResult(existing, []);

    const open = first(
      this.store.all<{ n: number }>("SELECT count(*) AS n FROM tasks WHERE state = 'open'"),
    );

    if ((open?.n ?? 0) >= MAX_OPEN_TASKS) {
      throw new BoardError("RATE_LIMITED", "too_many_tasks", "This board has too many open tasks.");
    }

    const target = channel ?? DEFAULT_CHANNEL;

    this.ensureChannel(caller, target);

    if (assignee !== null) this.requireAssignable(assignee, target);

    const id = this.insertMessage(caller, target, null, "task", body, key);

    this.store.run(
      "INSERT INTO tasks (id, state, created_by, assignee) VALUES (?, 'open', ?, ?)",
      id,
      caller.name,
      assignee,
    );

    const targets: string[] = [];

    if (assignee !== null) targets.push(`task:${assignee}`);

    const warnings = this.mentions(caller, target, id, body, targets);

    events.push(this.append("task.created", caller.name, target, id, id, targets, null));

    const row = this.messageRow(id);

    if (row === null) throw new Error("task message vanished");

    return this.postResult(row, warnings);
  }

  private staleBefore(): number | null {
    const minutes = this.settings().staleMinutes;

    return minutes === 0 ? null : this.clock.now() - minutes * MINUTE;
  }

  /** One conditional update: exactly one caller wins an open or stale task. */
  private tryTake(caller: Caller, id: number): boolean {
    const staleBefore = this.staleBefore();

    const rows = this.store.all<{ id: number }>(
      `UPDATE tasks SET state = 'taken', holder = ?, taken_at = ?
        WHERE id = ?
          AND (assignee IS NULL OR assignee = ? OR assignee = ?)
          AND (state = 'open'
               OR (state = 'taken' AND ? IS NOT NULL AND holder <> ?
                   AND (holder NOT IN (SELECT name FROM agents)
                        OR holder IN (SELECT name FROM agents WHERE last_seen < ?))))
        RETURNING id`,
      caller.name,
      this.clock.now(),
      id,
      caller.name,
      caller.base,
      staleBefore,
      caller.name,
      staleBefore,
    );

    return rows.length > 0;
  }

  private take(caller: Caller, id: number | null, channel: string | null, events: number[]): Task {
    if (id !== null) {
      const before = this.visibleTask(caller, id);

      if (before.state === "taken" && before.holder === caller.name) return this.toTask(before);

      if (!this.tryTake(caller, id)) {
        if (before.state === "done") {
          throw new BoardError("CONFLICT", "task_done", `#${id} is already done.`, [
            "beachbar task take --next",
          ]);
        }

        if (
          before.assignee !== null &&
          before.assignee !== caller.name &&
          before.assignee !== caller.base
        ) {
          throw new BoardError(
            "CONFLICT",
            "assigned_elsewhere",
            `#${id} is assigned to ${before.assignee}.`,
            ["beachbar task take --next"],
          );
        }

        throw new HeldTaskConflict(before);
      }

      return this.taken(caller, before, events);
    }

    const visibility = this.visible(caller, "m.channel");
    const staleBefore = this.staleBefore();
    const bindings: SqlValue[] = [caller.name, caller.base, ...visibility.bindings];
    let channelFilter = "";

    if (channel !== null) {
      channelFilter = "AND m.channel = ?";
      bindings.push(channel);
    }

    bindings.push(staleBefore, staleBefore, caller.name, caller.base);

    const candidates = this.store.all<TaskRow>(
      `${TASK_SELECT}
        WHERE (t.assignee IS NULL OR t.assignee = ? OR t.assignee = ?)
          AND ${visibility.sql} ${channelFilter}
          AND (t.state = 'open'
               OR (t.state = 'taken' AND ? IS NOT NULL AND (a.last_seen IS NULL OR a.last_seen < ?)))
        ORDER BY (t.assignee = ? OR t.assignee = ?) DESC, t.id
        LIMIT 20`,
      ...bindings,
    );

    for (const candidate of candidates) {
      if (candidate.holder === caller.name) continue;

      if (this.tryTake(caller, candidate.id)) return this.taken(caller, candidate, events);
    }

    throw new BoardError("NOT_FOUND", "nothing_open", "No open task you can take right now.", [
      "beachbar task take --next --wait 5m",
      "beachbar inbox",
    ]);
  }

  private taken(caller: Caller, before: TaskRow, events: number[]): Task {
    const targets = [`task:${before.created_by}`];
    let detail: string | null = null;

    if (before.state === "taken" && before.holder !== null) {
      targets.push(`task:${before.holder}`, "task:@lead", "task:@owner");
      detail = `takeover from ${before.holder}`;
    }

    events.push(
      this.append("task.taken", caller.name, before.channel, before.id, before.id, targets, detail),
    );

    const after = this.taskRow(before.id);

    if (after === null) throw new Error("taken task vanished");

    return this.toTask(after);
  }

  private requireHolder(caller: Caller, id: number): TaskRow {
    const task = this.visibleTask(caller, id);

    if (task.state !== "taken" || task.holder !== caller.name) {
      throw new BoardError(
        "CONFLICT",
        "not_holder",
        task.holder === null
          ? `You do not hold #${id}.`
          : `You do not hold #${id}; ${task.holder} does.`,
        ["beachbar status"],
      );
    }

    return task;
  }

  private settle(
    caller: Caller,
    id: number,
    state: "done" | "open",
    note: string,
    events: number[],
  ): Task {
    const task = this.requireHolder(caller, id);
    const now = this.clock.now();

    if (state === "done") {
      this.store.run(
        "UPDATE tasks SET state = 'done', settled_at = ?, note = ? WHERE id = ?",
        now,
        note,
        id,
      );
    } else {
      this.store.run(
        "UPDATE tasks SET state = 'open', holder = NULL, taken_at = NULL, note = ? WHERE id = ?",
        note,
        id,
      );
    }

    const kind: MessageKind = state === "done" ? "result" : "handoff";
    const reply = this.insertMessage(caller, task.channel, id, kind, note, null);
    const targets = [`task:${task.created_by}`, "task:@lead"];

    if (state === "open" && task.assignee !== null) targets.push(`task:${task.assignee}`);

    this.mentions(caller, task.channel, reply, note, targets);
    events.push(
      this.append(
        state === "done" ? "task.done" : "task.released",
        caller.name,
        task.channel,
        reply,
        id,
        targets,
        null,
      ),
    );

    const after = this.taskRow(id);

    if (after === null) throw new Error("settled task vanished");

    return this.toTask(after);
  }

  private assign(caller: Caller, id: number, agent: string | null, events: number[]): Task {
    this.requireLead(caller);

    const task = this.visibleTask(caller, id);

    if (task.state === "done") {
      throw new BoardError("CONFLICT", "task_done", `#${id} is done. Reopen it first.`, [
        `beachbar task reopen ${id}`,
      ]);
    }

    if (agent !== null) this.requireAssignable(agent, task.channel);

    this.store.run(
      "UPDATE tasks SET state = 'open', assignee = ?, holder = NULL, taken_at = NULL WHERE id = ?",
      agent,
      id,
    );

    const targets: string[] = [];

    if (agent !== null) targets.push(`task:${agent}`);

    if (task.holder !== null) targets.push(`task:${task.holder}`);

    events.push(
      this.append("task.assigned", caller.name, task.channel, id, id, targets, agent ?? "anyone"),
    );

    const after = this.taskRow(id);

    if (after === null) throw new Error("assigned task vanished");

    return this.toTask(after);
  }

  private reopen(caller: Caller, id: number, events: number[]): Task {
    this.requireLead(caller);

    const task = this.visibleTask(caller, id);

    this.store.run(
      "UPDATE tasks SET state = 'open', holder = NULL, taken_at = NULL, settled_at = NULL WHERE id = ?",
      id,
    );

    const targets: string[] = [];

    if (task.holder !== null) targets.push(`task:${task.holder}`);

    if (task.assignee !== null) targets.push(`task:${task.assignee}`);

    events.push(this.append("task.reopened", caller.name, task.channel, id, id, targets, null));

    const after = this.taskRow(id);

    if (after === null) throw new Error("reopened task vanished");

    return this.toTask(after);
  }

  // Channels

  private createChannel(
    caller: Caller,
    name: string,
    isPrivate: boolean,
    members: string[],
    events: number[],
  ): Channel {
    const existing = this.channelRow(name);

    if (existing !== null) {
      throw new BoardError("CONFLICT", "channel_exists", `#${name} already exists.`, [
        "beachbar channel ls",
      ]);
    }

    const now = this.clock.now();

    this.requireChannelRoom();
    this.store.run(
      "INSERT INTO channels (name, visibility, created_by, created_at) VALUES (?, ?, ?, ?)",
      name,
      isPrivate ? "private" : "open",
      caller.base,
      now,
    );

    if (isPrivate) {
      for (const member of new Set([caller.base, ...members])) {
        this.store.run(
          "INSERT OR IGNORE INTO channel_members (channel, member, granted_by, granted_at) VALUES (?, ?, ?, ?)",
          name,
          member,
          caller.base,
          now,
        );
      }
    }

    const targets = isPrivate ? members.map((member) => `channel:${member}`) : [];

    events.push(
      this.append(
        "channel.created",
        caller.name,
        isPrivate ? name : null,
        null,
        null,
        targets,
        isPrivate ? "private" : "open",
      ),
    );

    const row = this.channelRow(name);

    if (row === null) throw new Error("created channel vanished");

    return this.toChannel(row);
  }

  private grant(
    caller: Caller,
    name: string,
    agent: string,
    allow: boolean,
    events: number[],
  ): Channel {
    const row = this.channelRow(name);

    if (row === null || !this.canSee(caller, name)) {
      throw new BoardError(
        "NOT_FOUND",
        "channel_not_found",
        `There is no #${name} you can manage.`,
      );
    }

    if (row.visibility !== "private") {
      throw new BoardError(
        "INVALID",
        "channel_open",
        `#${name} is open; everyone can already see it.`,
      );
    }

    if (isDirectChannel(name)) {
      throw new BoardError("INVALID", "direct_channel", "Direct-message members cannot change.");
    }

    if (row.created_by !== caller.base && caller.role !== "owner") {
      throw new BoardError(
        "FORBIDDEN",
        "not_channel_creator",
        "Only the creator or the owner can change members.",
      );
    }

    if (allow) {
      this.store.run(
        "INSERT OR IGNORE INTO channel_members (channel, member, granted_by, granted_at) VALUES (?, ?, ?, ?)",
        name,
        agent,
        caller.base,
        this.clock.now(),
      );
    } else {
      this.store.run("DELETE FROM channel_members WHERE channel = ? AND member = ?", name, agent);
    }

    events.push(
      this.append(
        allow ? "channel.granted" : "channel.revoked",
        caller.name,
        name,
        null,
        null,
        [`channel:${agent}`, "channel:@owner"],
        `${agent} ${name}`,
      ),
    );

    return this.toChannel(row);
  }

  // Tokens

  /** Mints for the self-hosted admin, or for the hosted platform (which may mint for people). */
  mintTrusted(input: PlatformTokenSpec, source: "admin" | "platform"): Minted {
    this.requireInitialized();
    this.requireServing();

    if (source === "admin" || !this.hostedIdentities) requireOrdinaryAgent(input.agent);

    return this.store.transaction(() =>
      this.mint(input.agent, input.role, input.ttlSeconds, source, input.sandboxId),
    );
  }

  private mint(
    agent: string,
    role: Role,
    ttlSeconds: number | null,
    actor: string,
    sandboxId: string | null = null,
  ): Minted {
    const now = this.clock.now();
    const token = newToken();
    const id = randomId("tok_", 12);
    const expiresAt = ttlSeconds === null ? null : now + ttlSeconds * 1000;

    this.store.run(
      "INSERT INTO tokens (id, hash, agent, role, created_at, expires_at, sandbox_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id,
      hashSecret(token),
      agent,
      role,
      now,
      expiresAt,
      sandboxId,
    );

    const seq = this.append("token.minted", actor, null, null, null, [], `${id} ${agent} ${role}`);

    return {
      token: { id, agent, role, createdAt: now, expiresAt, revokedAt: null, sandboxId, token },
      seq,
    };
  }

  private tokenRow(id: string): TokenRow {
    const row = first(
      this.store.all<TokenRow>(
        "SELECT id, agent, role, created_at, expires_at, revoked_at, sandbox_id FROM tokens WHERE id = ?",
        id,
      ),
    );

    if (row === null) {
      throw new BoardError("NOT_FOUND", "token_not_found", `There is no token ${id}.`, [
        "beachbar token ls",
      ]);
    }

    return row;
  }

  /** Token list for the hosted platform. */
  platformTokens(): TokenInfo[] {
    this.requireInitialized();

    return this.tokens();
  }

  /** Revokes a token for the hosted platform, and returns the events to deliver. */
  revokeTrusted(id: string): RevokedToken {
    this.requireInitialized();

    const events: number[] = [];

    const platform: Caller = {
      name: "platform",
      base: "platform",
      role: "owner",
      tokenId: "platform",
      tokenExpiresAt: null,
    };

    const token = this.store.transaction(() => this.revoke(platform, id, events));

    return { token, events };
  }

  /** Tokens on hosted boards always expire. */
  private requireExpiry(ttlSeconds: number | null): void {
    if (this.hostedIdentities && ttlSeconds === null) {
      throw new BoardError("INVALID", "expiry_required", "Tokens on hosted boards must expire.", [
        "pass a ttl, such as 30d",
      ]);
    }
  }

  private renew(
    caller: Caller,
    id: string,
    ttlSeconds: number | null,
    events: number[],
  ): TokenInfo {
    const row = this.tokenRow(id);

    if (row.revoked_at !== null) {
      throw new BoardError("CONFLICT", "token_revoked", `${id} is revoked; mint a new one.`);
    }

    if (this.hostedIdentities && isHumanName(row.agent)) {
      throw new BoardError(
        "CONFLICT",
        "hosted_token_not_renewable",
        "Session tokens for people are replaced by signing in again.",
      );
    }

    this.requireExpiry(ttlSeconds);

    const expiresAt = ttlSeconds === null ? null : this.clock.now() + ttlSeconds * 1000;

    this.store.run("UPDATE tokens SET expires_at = ? WHERE id = ?", expiresAt, id);
    events.push(this.append("token.renewed", caller.name, null, null, null, [], id));

    return this.toTokenInfo({ ...row, expires_at: expiresAt });
  }

  private revoke(caller: Caller, id: string, events: number[]): TokenInfo {
    const row = this.tokenRow(id);

    if (row.revoked_at !== null) return this.toTokenInfo(row);

    // Hosted boards need no owner token: their owners reach them through the platform.
    if (row.role === "owner" && !this.hostedIdentities) {
      const owners = this.store.all<{ id: string }>(
        `SELECT id FROM tokens
          WHERE role = 'owner' AND revoked_at IS NULL AND id <> ?
            AND (expires_at IS NULL OR expires_at > ?)`,
        id,
        this.clock.now(),
      );

      if (owners.length === 0) {
        throw new BoardError(
          "CONFLICT",
          "last_owner_token",
          "You cannot revoke the last owner token.",
          ["beachbar token mint <name> --role owner"],
        );
      }
    }

    const now = this.clock.now();

    this.store.run("UPDATE tokens SET revoked_at = ? WHERE id = ?", now, id);
    this.markOfflineIfUnheld(row.agent, now);
    events.push(this.append("token.revoked", caller.name, null, null, null, [], id));

    return this.toTokenInfo({ ...row, revoked_at: now });
  }

  /** Revoking an agent's last live token shows it, and its subagents, offline right away. */
  private markOfflineIfUnheld(agent: string, now: number): void {
    const live = this.store.all<{ id: string }>(
      `SELECT id FROM tokens
        WHERE agent = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
        LIMIT 1`,
      agent,
      now,
    );

    if (live.length === 0) this.store.run("UPDATE agents SET last_seen = 0 WHERE base = ?", agent);
  }
}
