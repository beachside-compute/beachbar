import type { UsageCounts, UsageDay } from "@beachside-internal/beachbar-protocol";

import { priorPeriodStart } from "./billing-period";
import { type Store, first } from "./store";

const USAGE_HISTORY_MONTHS = 13;

// The current period and 13 prior periods can cover at most 448 charged UTC date rows.
const MAX_PRUNED_ROWS = 512;

export function addUsage(left: UsageCounts, right: UsageCounts): UsageCounts {
  return {
    messages: left.messages + right.messages,
    reads: left.reads + right.reads,
    guardChecks: left.guardChecks + right.guardChecks,
  };
}

/** Charges an initialized board in the caller's transaction, once for the entire delta. */
export function incrementUsage(
  store: Store,
  periodStartsAt: number,
  now: number,
  counts: Partial<UsageCounts>,
): void {
  const { messages = 0, reads = 0, guardChecks = 0 } = counts;

  if (messages === 0 && reads === 0 && guardChecks === 0) return;

  const day = new Date(now).toISOString().slice(0, 10);

  store.run(
    `INSERT INTO usage_days (period_start, day, messages, reads, guard_checks)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(period_start, day) DO UPDATE SET
       messages = messages + excluded.messages,
       reads = reads + excluded.reads,
       guard_checks = guard_checks + excluded.guard_checks`,
    periodStartsAt,
    day,
    messages,
    reads,
    guardChecks,
  );
}

export function usageTotals(store: Store, periodStartsAt: number): UsageCounts {
  const totals = first(
    store.all<UsageCounts>(
      `SELECT coalesce(sum(messages), 0) AS messages,
              coalesce(sum(reads), 0) AS reads,
              coalesce(sum(guard_checks), 0) AS guardChecks
       FROM usage_days WHERE period_start = ?`,
      periodStartsAt,
    ),
  );

  if (totals === null) throw new Error("usage sum returned no row");

  return totals;
}

export function usageDays(store: Store, periodStartsAt: number): UsageDay[] {
  return store.all<UsageDay>(
    `SELECT day, messages, reads, guard_checks AS guardChecks
     FROM usage_days WHERE period_start = ? ORDER BY day`,
    periodStartsAt,
  );
}

/** Called when a board enters a new period. Keeps the current period and 13 prior periods. */
export function pruneUsage(store: Store, cycleAnchor: number, periodStartsAt: number): number {
  const cutoff = priorPeriodStart(cycleAnchor, periodStartsAt, USAGE_HISTORY_MONTHS);

  store.run(
    `DELETE FROM usage_days WHERE (period_start, day) IN (
       SELECT period_start, day FROM usage_days WHERE period_start < ?
       ORDER BY period_start, day LIMIT ?
     )`,
    cutoff,
    MAX_PRUNED_ROWS,
  );

  return cutoff;
}
