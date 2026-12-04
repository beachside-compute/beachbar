import { describe, expect, test } from "bun:test";

import { UsageReport } from "@beachside-internal/beachbar-protocol";

import { SqliteStore } from "../testing/sqlite-store";
import { billingPeriod } from "./billing-period";
import { SCHEMA_VERSION, migrate, migrateInitialized } from "./schema";
import { addUsage, incrementUsage, pruneUsage, usageDays, usageTotals } from "./usage";

function v1Board(): SqliteStore {
  const store = new SqliteStore();

  store.script(`
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema_version', '1'), ('board_id', 'b_existing');
    CREATE TABLE channel_members (member TEXT NOT NULL);
    CREATE TABLE agents (name TEXT PRIMARY KEY);
    CREATE TABLE tokens (id TEXT PRIMARY KEY);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, author TEXT NOT NULL, body TEXT NOT NULL);
    INSERT INTO messages VALUES (1, 'owner', 'existing message');
  `);

  return store;
}

function newBoard(): SqliteStore {
  const store = new SqliteStore();

  store.transaction(() => migrate(store));

  return store;
}

describe("usage schema migration", () => {
  test("checking an unknown board does not create storage", () => {
    const store = new SqliteStore();

    expect(migrateInitialized(store)).toBe(false);
    expect(store.all("SELECT name FROM sqlite_master")).toEqual([]);
  });

  test("upgrades an existing board and preserves both prior data and new counters", () => {
    const store = v1Board();

    expect(migrateInitialized(store)).toBe(true);
    incrementUsage(store, 0, 0, { reads: 1 });
    expect(migrateInitialized(store)).toBe(true);
    expect(store.all("SELECT v FROM meta WHERE k = 'schema_version'")).toEqual([
      { v: String(SCHEMA_VERSION) },
    ]);
    expect(store.all("SELECT body FROM messages")).toEqual([{ body: "existing message" }]);
    expect(usageTotals(store, 0)).toEqual({ messages: 0, reads: 1, guardChecks: 0 });
  });

  test("an unsuccessful upgrade leaves version, data and indexes as they were", () => {
    const store = v1Board();

    store.script("CREATE TABLE usage_days (unexpected INTEGER)");
    expect(() => migrateInitialized(store)).toThrow();
    expect(store.all("SELECT v FROM meta WHERE k = 'schema_version'")).toEqual([{ v: "1" }]);
    expect(
      store.all(
        "SELECT name FROM sqlite_master WHERE name IN ('channel_members_member', 'messages_author')",
      ),
    ).toEqual([]);
    expect(store.all("SELECT body FROM messages")).toEqual([{ body: "existing message" }]);
  });
});

describe("board usage ledger", () => {
  test("counts the two halves of a UTC date in the correct billing periods", () => {
    const anchor = Date.parse("2024-01-31T12:34:56.789Z");
    const boundary = Date.parse("2024-02-29T12:34:56.789Z");
    const march = Date.parse("2024-03-01T00:00:00Z");
    const store = newBoard();
    const first = billingPeriod(anchor, boundary - 1);
    const second = billingPeriod(anchor, boundary);

    incrementUsage(store, first.startsAt, boundary - 1, { messages: 1, reads: 2 });
    incrementUsage(store, second.startsAt, boundary, { reads: 5, guardChecks: 1 });
    incrementUsage(store, second.startsAt, boundary, { messages: 1, reads: 3 });
    incrementUsage(store, second.startsAt, march, { reads: 2 });

    expect(usageDays(store, first.startsAt)).toEqual([
      { day: "2024-02-29", messages: 1, reads: 2, guardChecks: 0 },
    ]);
    expect(usageDays(store, second.startsAt)).toEqual([
      { day: "2024-02-29", messages: 1, reads: 8, guardChecks: 1 },
      { day: "2024-03-01", messages: 0, reads: 2, guardChecks: 0 },
    ]);
    expect(
      addUsage(usageTotals(store, first.startsAt), usageTotals(store, second.startsAt)),
    ).toEqual({ messages: 2, reads: 12, guardChecks: 1 });
  });

  test("counter increments roll back with the transaction and zero increments leave no row", () => {
    const store = newBoard();

    incrementUsage(store, 0, 0, {});
    expect(() =>
      store.transaction(() => {
        incrementUsage(store, 0, 0, { messages: 1 });
        throw new Error("command failed");
      }),
    ).toThrow("command failed");
    expect(usageDays(store, 0)).toEqual([]);
    expect(usageTotals(store, 0)).toEqual({ messages: 0, reads: 0, guardChecks: 0 });
  });

  test("pruning uses the exact anchored period and leaves the 13 prior periods available", () => {
    const anchor = Date.parse("2024-01-31T12:34:56.789Z");
    const cutoff = Date.parse("2024-02-29T12:34:56.789Z");
    const now = Date.parse("2025-03-31T12:34:56.789Z");
    const store = newBoard();

    incrementUsage(store, anchor, cutoff - 1, { reads: 1 });
    incrementUsage(store, cutoff, cutoff, { reads: 2 });
    incrementUsage(store, now, now, { reads: 3 });
    pruneUsage(store, anchor, now);

    expect(usageDays(store, anchor)).toEqual([]);
    expect(usageTotals(store, cutoff).reads).toBe(2);
    expect(usageTotals(store, now).reads).toBe(3);
  });

  test("usage reports carry dated rows for retired boards", () => {
    const totals = { messages: 1, reads: 0, guardChecks: 0 };
    const day = { day: "2026-08-12", ...totals };

    const report = {
      period: billingPeriod(0, Date.parse("2026-08-12T00:00:00Z")),
      plan: null,
      counting: true,
      totals,
      days: [day],
      boards: [{ id: "b_old", name: "old-board", retired: true, totals, days: [day] }],
    };

    expect(UsageReport.parse(report)).toEqual(report);
    expect(
      UsageReport.safeParse({ ...report, days: [{ ...day, day: "2026-13-01" }] }).success,
    ).toBe(false);
  });
});
