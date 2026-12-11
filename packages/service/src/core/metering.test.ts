import { describe, expect, test } from "bun:test";

import {
  type BoardCommand,
  BoardError,
  type Plan,
  PostResult,
} from "@beachside-internal/beachbar-protocol";

import { ManualClock, SqliteStore } from "../testing/sqlite-store";
import type { AllowanceGrant, MeteringPolicy } from "./allowance";
import { billingPeriod } from "./billing-period";
import { BoardCore, type MeteredOutcome, type MeteredRunOptions } from "./board";
import { hashSecret } from "./crypto";

const DEFAULT: MeteringPolicy = { kind: "default", counting: true, plan: null };
const HOSTED: MeteringPolicy = { kind: "hosted" };

const POST: BoardCommand = {
  op: "post",
  channel: null,
  replyTo: null,
  after: null,
  kind: "note",
  body: "one message",
  idempotencyKey: null,
};

const INBOX: BoardCommand = { op: "inbox", peek: true, limit: 10 };
const MISSING_THREAD: BoardCommand = { op: "read", thread: 999, channel: null, limit: 10 };

function plan(caps: Partial<Plan>): Plan {
  return {
    messages: null,
    reads: null,
    guardChecks: null,
    retentionDays: null,
    boards: null,
    cycleAnchor: 0,
    ...caps,
  };
}

function setup(now: number = Date.parse("2026-11-29T18:00:00Z")) {
  const store = new SqliteStore();
  const clock = new ManualClock(now);
  const board = new BoardCore(store, clock);
  const token = board.init("b_metered", "metering", "owner").token;
  const auth = { tokenHash: hashSecret(token), sub: null, client: "test" };
  const owner = board.authenticate(auth);

  return { store, clock, board, auth, owner };
}

function applied(outcome: MeteredOutcome) {
  if ("data" in outcome) return outcome;

  throw new Error("expected the command to run");
}

function boardError(work: () => void): BoardError {
  try {
    work();
  } catch (cause) {
    if (cause instanceof BoardError) return cause;

    throw cause;
  }

  throw new Error("expected a BoardError");
}

describe("metered board commands", () => {
  test("counts successful reads and newly inserted messages, but skips exceptions and task settlement", () => {
    const { board, owner, clock } = setup();
    const options = { policy: DEFAULT, operatorModel: false };
    const post = { ...POST, idempotencyKey: "same-key" };

    expect(applied(board.runMetered(owner, post, options)).data).toEqual(
      applied(board.runMetered(owner, post, options)).data,
    );
    applied(board.runMetered(owner, INBOX, options));
    applied(board.runMetered(owner, { op: "status" }, options));
    expect(boardError(() => board.runMetered(owner, MISSING_THREAD, options)).code).toBe(
      "NOT_FOUND",
    );

    const added = PostResult.parse(
      applied(
        board.runMetered(
          owner,
          {
            op: "task.add",
            channel: null,
            body: "task brief",
            assignee: null,
            idempotencyKey: null,
          },
          options,
        ),
      ).data,
    );

    applied(
      board.runMetered(owner, { op: "task.take", id: added.message.id, channel: null }, options),
    );
    applied(
      board.runMetered(owner, { op: "task.done", id: added.message.id, note: "settled" }, options),
    );
    expect(board.usageReport(DEFAULT, billingPeriod(0, clock.now())).totals).toEqual({
      messages: 2,
      reads: 1,
      guardChecks: 0,
    });
  });

  test("counts are opt-out for the default tenant", () => {
    const { board, owner, clock } = setup();
    const policy: MeteringPolicy = { kind: "default", counting: false, plan: null };
    const options = { policy, operatorModel: false };

    applied(board.runMetered(owner, POST, options));
    applied(board.runMetered(owner, INBOX, options));
    board.meterSocketDelivery(policy, 20);

    expect(board.usageReport(policy, billingPeriod(0, clock.now()))).toMatchObject({
      counting: false,
      totals: { messages: 0, reads: 0, guardChecks: 0 },
      days: [],
    });
  });

  test("exhaustion is per challenge and reordered grants cannot reduce entitlement", () => {
    const { board, owner, clock } = setup();
    const options = { policy: HOSTED, operatorModel: false };
    const period = billingPeriod(0, clock.now());
    const oldPlan = plan({ messages: 1 });

    const initial: AllowanceGrant = {
      dimension: "messages",
      period,
      plan: oldPlan,
      entitlement: 1,
      revision: 1,
      planRevision: 1,
      exhausted: false,
    };

    expect(board.runMetered(owner, POST, options)).toEqual({
      allowance: {
        dimension: "messages",
        periodStart: null,
        used: 0,
        entitlement: null,
        revision: null,
      },
    });
    applied(board.runMetered(owner, POST, { ...options, grant: initial }));
    expect(board.runMetered(owner, POST, options)).toMatchObject({
      allowance: { used: 1, revision: 1 },
    });

    const denial = { ...initial, exhausted: true };
    const error = boardError(() => board.runMetered(owner, POST, { ...options, grant: denial }));

    expect(error.toBody()).toMatchObject({
      code: "RATE_LIMITED",
      reason: "message_limit",
      retryAt: period.endsAt,
    });
    expect(board.runMetered(owner, POST, options)).toMatchObject({
      allowance: { used: 1, revision: 1 },
    });

    const bigger = {
      ...initial,
      plan: plan({ messages: 3 }),
      entitlement: 3,
      revision: 2,
      planRevision: 2,
    };

    applied(board.runMetered(owner, POST, { ...options, grant: bigger }));
    applied(board.runMetered(owner, POST, { ...options, grant: initial }));
    expect(board.runMetered(owner, POST, options)).toMatchObject({
      allowance: { used: 3, revision: 2 },
    });
    expect(board.usageReport(HOSTED, period).totals.messages).toBe(3);
  });

  test("grace is durable, scoped to the full identity, and consumed only by a successful read", () => {
    const { board, store, owner, auth, clock } = setup();
    const cap = plan({ reads: 0 });
    const policy: MeteringPolicy = { kind: "default", counting: true, plan: cap };
    const period = billingPeriod(0, clock.now());

    const options: MeteredRunOptions = {
      policy,
      operatorModel: false,
      grant: {
        dimension: "reads",
        period,
        plan: cap,
        entitlement: 0,
        revision: 0,
        planRevision: 0,
        exhausted: true,
      },
    };

    expect(boardError(() => board.runMetered(owner, MISSING_THREAD, options)).code).toBe(
      "NOT_FOUND",
    );
    applied(board.runMetered(owner, INBOX, options));
    const resumed = new BoardCore(store, clock);

    expect(boardError(() => resumed.runMetered(owner, INBOX, options)).toBody()).toMatchObject({
      reason: "read_limit",
      retryAt: clock.now() + 30_000,
    });

    const sub = resumed.authenticate({ ...auth, sub: "helper" });

    applied(resumed.runMetered(sub, INBOX, options));
    expect(boardError(() => resumed.meterSocketCatchUp(policy, options.grant ?? null)).reason).toBe(
      "read_limit",
    );
    resumed.meterSocketDelivery(policy, 3);
    clock.advance(30_000);
    applied(resumed.runMetered(owner, INBOX, options));
    expect(resumed.usageReport(policy, period).totals.reads).toBe(6);
  });

  test("a guard attempt stays in its original period when the successful write crosses the reset", () => {
    const cycleAnchor = Date.parse("2024-01-31T12:34:56.789Z");
    const reset = Date.parse("2024-02-29T12:34:56.789Z");
    const { board, owner, clock } = setup(reset - 1);
    const firstPeriod = billingPeriod(cycleAnchor, clock.now());
    const cap = plan({ messages: 1, cycleAnchor });

    const first: AllowanceGrant = {
      dimension: "messages",
      period: firstPeriod,
      plan: cap,
      entitlement: 1,
      revision: 1,
      planRevision: 1,
      exhausted: false,
    };

    board.execute(owner, {
      op: "settings.set",
      staleMinutes: null,
      workerTasks: null,
      guard: { mode: "report", checks: ["secret"], onError: null, threshold: null },
    });
    expect(
      board.runMetered(owner, POST, { policy: HOSTED, operatorModel: true, grant: first }),
    ).toMatchObject({
      guard: { useOperatorModel: true },
    });

    clock.advance(1);

    const options: MeteredRunOptions = {
      policy: HOSTED,
      operatorModel: true,
      verdict: { checks: ["secret"], model: null, error: "provider timed out", findings: [] },
    };

    const nextPeriod = billingPeriod(cycleAnchor, clock.now());

    expect(board.runMetered(owner, POST, options)).toMatchObject({
      allowance: { dimension: "messages", periodStart: reset, used: 0 },
    });
    applied(board.runMetered(owner, POST, { ...options, grant: { ...first, period: nextPeriod } }));
    expect(board.usageReport(HOSTED, firstPeriod).totals).toEqual({
      messages: 0,
      reads: 0,
      guardChecks: 1,
    });
    expect(board.usageReport(HOSTED, nextPeriod).totals).toEqual({
      messages: 1,
      reads: 0,
      guardChecks: 0,
    });
  });

  test("a write asks for one read per open socket first, and stops at the read limit", () => {
    const { board, owner, clock } = setup();
    const cap = plan({ reads: 10 });
    const policy: MeteringPolicy = { kind: "default", counting: true, plan: cap };
    const period = billingPeriod(0, clock.now());
    const options: MeteredRunOptions = { policy, operatorModel: false };

    expect(board.runMetered(owner, POST, options, 3)).toMatchObject({
      allowance: { dimension: "reads", need: 3 },
    });

    const reads: AllowanceGrant = {
      dimension: "reads",
      period,
      plan: cap,
      entitlement: 3,
      revision: 1,
      planRevision: 0,
      exhausted: false,
    };

    const delivered = applied(board.runMetered(owner, POST, { ...options, grant: reads }, 3));

    expect(delivered.readLimit).toBeUndefined();
    board.meterSocketDelivery(policy, 3);

    const spent = applied(
      board.runMetered(
        owner,
        POST,
        { ...options, grant: { ...reads, revision: 2, exhausted: true } },
        3,
      ),
    );

    expect(spent.readLimit?.reason).toBe("read_limit");
    expect(board.usageReport(policy, period).totals).toMatchObject({ messages: 2, reads: 3 });
  });

  test("the next non-read call settles socket overage once without spending another read", () => {
    const { board, owner, clock } = setup();
    const cap = plan({ reads: 2 });
    const policy: MeteringPolicy = { kind: "default", counting: true, plan: cap };
    const period = billingPeriod(0, clock.now());
    const options = { policy, operatorModel: false };

    const initial: AllowanceGrant = {
      dimension: "reads",
      period,
      plan: cap,
      entitlement: 2,
      revision: 1,
      planRevision: 0,
      exhausted: false,
    };

    expect(board.meterSocketCatchUp(policy, initial)).toBeNull();
    board.meterSocketDelivery(policy, 3);
    expect(board.runMetered(owner, { op: "status" }, options)).toEqual({
      allowance: {
        dimension: "reads",
        periodStart: period.startsAt,
        used: 4,
        entitlement: 2,
        revision: 1,
        settleOnly: true,
      },
    });

    const settled = { ...initial, entitlement: 4, revision: 2, exhausted: true };

    applied(board.runMetered(owner, { op: "status" }, { ...options, grant: settled }));
    applied(board.runMetered(owner, POST, { ...options, grant: initial }));
    expect(board.usageReport(policy, period).totals).toEqual({
      messages: 1,
      reads: 4,
      guardChecks: 0,
    });
  });

  test("known patterns and hosted null plans ask for no operator checks", () => {
    const { board, owner, clock } = setup();
    const period = billingPeriod(0, clock.now());

    board.execute(owner, {
      op: "settings.set",
      staleMinutes: null,
      workerTasks: null,
      guard: { mode: "report", checks: ["secret"], onError: null, threshold: null },
    });

    expect(
      board.runMetered(
        owner,
        { ...POST, body: "-----BEGIN PRIVATE KEY-----" },
        {
          policy: DEFAULT,
          operatorModel: true,
        },
      ),
    ).toMatchObject({ guard: { useOperatorModel: false } });

    const grant: AllowanceGrant = {
      dimension: "messages",
      period,
      plan: null,
      entitlement: null,
      revision: 0,
      planRevision: 0,
      exhausted: false,
    };

    const options = { policy: HOSTED, operatorModel: true };

    expect(board.runMetered(owner, POST, { ...options, grant })).toMatchObject({
      allowance: { dimension: "guardChecks" },
    });
    expect(
      board.runMetered(owner, POST, { ...options, grant: { ...grant, dimension: "guardChecks" } }),
    ).toMatchObject({ guard: { useOperatorModel: false } });

    expect(board.usageReport(HOSTED, period).totals.guardChecks).toBe(0);
  });

  test("a frozen board captures the period of its first freeze across rollover and retry", () => {
    const reset = Date.parse("2026-12-01T00:00:00.000Z");
    const { board, store, owner, auth, clock } = setup(reset - 1);
    const requestPeriod = billingPeriod(0, clock.now());

    clock.advance(1);
    applied(board.runMetered(owner, POST, { policy: DEFAULT, operatorModel: false }));
    const frozenAt = board.freezeForDeletion();

    if (frozenAt === null) throw new Error("The initialized board did not freeze.");

    expect(frozenAt).toBe(reset);
    expect(board.usageReport(DEFAULT, requestPeriod).totals.messages).toBe(0);

    const snapshot = board.usageReport(DEFAULT, billingPeriod(0, frozenAt));

    expect(snapshot.totals.messages).toBe(1);
    clock.advance(31 * 86_400_000);

    const resumed = new BoardCore(store, clock);
    const retriedAt = resumed.freezeForDeletion();

    if (retriedAt === null) throw new Error("The initialized board lost its freeze.");

    expect(retriedAt).toBe(frozenAt);
    expect(boardError(() => resumed.authenticate(auth)).code).toBe("UNAUTHORIZED");
    expect(resumed.usageReport(DEFAULT, billingPeriod(0, retriedAt))).toEqual(snapshot);
  });

  test("freezing an unknown board leaves it schema-free", () => {
    const store = new SqliteStore();
    const board = new BoardCore(store, new ManualClock());

    expect(board.freezeForDeletion()).toBeNull();
    expect(store.all("SELECT name FROM sqlite_master")).toEqual([]);
  });
});

test("reopened boards recover their tenant scope from storage and legacy boards use default", () => {
  const store = new SqliteStore();
  const clock = new ManualClock();

  new BoardCore(store, clock).init("b_hosted", "hosted", "owner", "tenantaa");
  expect(new BoardCore(store, clock).tenant()).toBe("tenantaa");

  store.run("DELETE FROM meta WHERE k = 'tenant'");
  expect(new BoardCore(store, clock).tenant()).toBe("default");
});
