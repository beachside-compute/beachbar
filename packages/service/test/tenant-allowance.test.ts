import { expect, test } from "bun:test";

import type { Plan } from "@beachside-internal/beachbar-protocol";

import type { AllowanceDimension, AllowanceGrant, AllowanceRequest } from "../src/core/allowance";
import { TenantAllowance } from "../src/tenants/allowance";
import { SqliteStore } from "../src/testing/sqlite-store";

const NOW = Date.UTC(2026, 10, 29);

function plan(overrides: Partial<Plan> = {}): Plan {
  return {
    messages: 23,
    reads: 250,
    guardChecks: 0,
    retentionDays: null,
    boards: null,
    cycleAnchor: 0,
    ...overrides,
  };
}

function request(
  dimension: AllowanceDimension,
  used = 0,
  previous?: AllowanceGrant,
): AllowanceRequest {
  return {
    dimension,
    used,
    periodStart: previous?.period.startsAt ?? null,
    entitlement: previous?.entitlement ?? null,
    revision: previous?.revision ?? null,
  };
}

function fixture() {
  const store = new SqliteStore();
  const grants = new TenantAllowance(store);

  return {
    store,
    grants,
    take(
      board: string,
      challenge: AllowanceRequest,
      current: Plan | null = plan(),
      revision = 1,
      now = NOW,
    ) {
      return store.transaction(() => grants.take(board, challenge, current, revision, now));
    },
  };
}

test("finite grants split the final remainder and keep zero and unlimited distinct", () => {
  const { take } = fixture();
  const owner = take("one", request("messages"));
  const peer = take("two", request("messages"));
  const topup = take("one", request("messages", 10, owner));

  expect(owner.entitlement).toBe(10);
  expect(peer.entitlement).toBe(10);
  expect(topup.entitlement).toBe(13);
  expect(topup.exhausted).toBe(false);

  const denied = take("one", request("messages", 13, topup));

  expect(denied.entitlement).toBe(13);
  expect(denied.exhausted).toBe(true);
  expect(take("one", request("guardChecks"))).toMatchObject({ entitlement: 0, exhausted: true });
  expect(take("one", request("reads"), null)).toMatchObject({
    entitlement: null,
    exhausted: false,
  });
});

test("duplicate and reordered refill challenges only issue one cumulative block", () => {
  const { take } = fixture();
  const current = plan({ messages: 100 });
  const initial = request("messages");
  const first = take("board", initial, current);
  const refill = request("messages", 10, first);
  const second = take("board", refill, current);
  const third = take("board", request("messages", 20, second), current);

  expect(first).toMatchObject({ entitlement: 10, revision: 1 });
  expect(second).toMatchObject({ entitlement: 20, revision: 2 });
  expect(third).toMatchObject({ entitlement: 30, revision: 3 });
  expect(take("board", initial, current)).toEqual(third);
  expect(take("board", refill, current)).toEqual(third);
});

test("socket overage advances a durable high-water mark without spending it twice", () => {
  const { store, take } = fixture();
  const current = plan({ reads: 200 });
  const first = take("board", request("reads"), current);
  const refill = request("reads", 130, first);
  const second = take("board", refill, current);

  expect(second).toMatchObject({ entitlement: 200, revision: 2, exhausted: false });
  expect(take("board", refill, current)).toEqual(second);

  const overage = request("reads", 230, first);

  expect(take("board", overage, current)).toMatchObject({ entitlement: 200, exhausted: true });
  take("board", overage, current);

  expect(store.all("SELECT reads FROM grants")).toEqual([{ reads: 230 }]);
});

test("settling unsolicited socket reads charges their high-water mark without granting another block", () => {
  const { store, take } = fixture();
  const current = plan({ reads: 200 });
  const first = take("board", request("reads"), current);
  const challenge = { ...request("reads", 130, first), settleOnly: true };
  const accounted = take("board", challenge, current);

  expect(accounted).toMatchObject({ entitlement: 130, revision: 2, exhausted: false });
  expect(take("board", challenge, current)).toEqual(accounted);
  expect(store.all("SELECT reads FROM grants")).toEqual([{ reads: 130 }]);
  expect(take("other", request("reads"), current).entitlement).toBe(70);
});

test("a same-period upgrade grants current headroom and a new period ignores old usage", () => {
  const { take } = fixture();
  const capped = plan({ messages: 10 });
  const first = take("board", request("messages"), capped);
  const refill = request("messages", 10, first);

  expect(take("board", refill, capped).exhausted).toBe(true);

  const expanded = plan({ messages: 18 });
  const upgraded = take("board", refill, expanded, 2);

  expect(upgraded).toMatchObject({
    entitlement: 18,
    revision: 2,
    planRevision: 2,
    exhausted: false,
  });
  expect(upgraded.period).toEqual(first.period);

  const next = take(
    "board",
    request("messages", 100, upgraded),
    expanded,
    2,
    upgraded.period.endsAt,
  );

  expect(next).toMatchObject({ entitlement: 10, revision: 1, planRevision: 2, exhausted: false });
  expect(next.period.startsAt).toBe(upgraded.period.endsAt);
});

test("retirement settles used units once, returns unused reservations, and preserves daily totals", () => {
  const { store, grants, take } = fixture();
  const first = take("old", request("messages"), plan({ messages: 20 }));
  const totals = { messages: 3, reads: 2, guardChecks: 0 };

  const report = {
    period: first.period,
    counting: true,
    totals,
    days: [{ ...totals, day: "2026-11-29" }],
  };

  store.transaction(() => grants.retire("old", "previous", report));
  store.transaction(() => grants.retire("old", "previous", report));

  const firstReplacement = take("new", request("messages"), plan({ messages: 20 }));
  const second = take("new", request("messages", 10, firstReplacement), plan({ messages: 20 }));

  expect(second.entitlement).toBe(17);
  expect(grants.isRetired("old")).toBe(true);
  expect(grants.retiredUsage(first.period.startsAt)).toEqual([
    { id: "old", name: "previous", retired: true, totals, days: report.days },
  ]);
  expect(grants.retiredUsage(first.period.endsAt)).toEqual([]);
  expect(store.all("SELECT messages, reads, retired_messages, retired_reads FROM grants")).toEqual([
    { messages: 20, reads: 2, retired_messages: 3, retired_reads: 2 },
  ]);
});

test("registry pruning retains recent grants and deletion markers for boards still being removed", () => {
  const { store, grants, take } = fixture();
  const old = Date.UTC(2024, 0, 1);

  take("old", request("messages"), plan(), 1, old);
  const recent = take("new", request("messages"));

  store.script(`
    CREATE TABLE boards(id TEXT PRIMARY KEY);
    INSERT INTO boards VALUES ('deleting');
    INSERT INTO retired_boards VALUES ('gone', ${old}, 'gone', '{}', '[]');
    INSERT INTO retired_boards VALUES ('deleting', ${old}, 'deleting', '{}', '[]');
  `);

  grants.prune(0, recent.period.startsAt);

  expect(store.all("SELECT period FROM grants")).toEqual([{ period: recent.period.startsAt }]);
  expect(store.all("SELECT board_id FROM board_grants")).toEqual([{ board_id: "new" }]);
  expect(grants.isRetired("gone")).toBe(false);
  expect(grants.isRetired("deleting")).toBe(true);
});

test("a board that needs several reads at once gets a block that covers them, or is told it is out", () => {
  const { take } = fixture();
  const current = plan({ reads: 1000 });
  const first = take("one", request("reads"), current);

  expect(first.entitlement).toBe(100);

  const sockets = take("one", { ...request("reads", 90, first), need: 30 }, current);

  expect(sockets.entitlement).toBe(200);
  expect(sockets.exhausted).toBe(false);

  const other = fixture();
  const near = plan({ reads: 120 });
  const small = other.take("two", request("reads"), near);
  const short = other.take("two", { ...request("reads", 100, small), need: 30 }, near);

  expect(short.entitlement).toBe(120);
  expect(short.exhausted).toBe(true);
});
