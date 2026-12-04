import {
  UsageCounts,
  UsageDay,
  type BoardUsage,
  type Plan,
} from "@beachside-internal/beachbar-protocol";
import { z } from "zod";

import type { AllowanceDimension, AllowanceGrant, AllowanceRequest } from "../core/allowance";
import { CALENDAR_MONTH_ANCHOR, billingPeriod, priorPeriodStart } from "../core/billing-period";
import { type Store, first } from "../core/store";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS grants (
    period INTEGER PRIMARY KEY,
    messages INTEGER NOT NULL DEFAULT 0,
    reads INTEGER NOT NULL DEFAULT 0,
    guard_checks INTEGER NOT NULL DEFAULT 0,
    retired_messages INTEGER NOT NULL DEFAULT 0,
    retired_reads INTEGER NOT NULL DEFAULT 0,
    retired_guard_checks INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS board_grants (
    period INTEGER NOT NULL,
    board_id TEXT NOT NULL,
    dimension TEXT NOT NULL,
    entitlement INTEGER,
    accounted INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (period, board_id, dimension)
  );
  CREATE TABLE IF NOT EXISTS retired_boards (
    id TEXT PRIMARY KEY,
    period INTEGER NOT NULL,
    name TEXT NOT NULL,
    totals TEXT NOT NULL,
    days TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS retired_boards_period ON retired_boards(period, id);
`;

const DIMENSIONS = ["messages", "reads", "guardChecks"] as const;

const BLOCK_FLOOR = { messages: 10, reads: 100, guardChecks: 1 } as const;

const COUNTS_COLUMN = {
  messages: "messages",
  reads: "reads",
  guardChecks: "guard_checks",
} as const;

const Days = z.array(UsageDay);

interface GrantRow {
  entitlement: number | null;
  accounted: number;
  revision: number;
}

interface RetiredRow {
  id: string;
  name: string;
  totals: string;
  days: string;
}

export interface RetiredBoard {
  id: string;
  name: string;
  retired: true;
  totals: UsageCounts;
  days: UsageDay[];
}

export class TenantAllowance {
  constructor(private readonly store: Store) {}

  initialized(): boolean {
    return (
      first(
        this.store.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'grants'"),
      ) !== null
    );
  }

  initialize(): void {
    if (!this.initialized()) this.store.script(SCHEMA);
  }

  prune(anchor: number, periodStart: number): void {
    const cutoff = priorPeriodStart(anchor, periodStart, 13);

    if (cutoff === anchor) return;

    this.store.run(
      "DELETE FROM grants WHERE period IN (SELECT period FROM grants WHERE period < ? ORDER BY period LIMIT 256)",
      cutoff,
    );
    this.store.run(
      "DELETE FROM board_grants WHERE rowid IN (SELECT rowid FROM board_grants WHERE period < ? ORDER BY period LIMIT 256)",
      cutoff,
    );
    this.store.run(
      `DELETE FROM retired_boards WHERE id IN (
         SELECT id FROM retired_boards WHERE period < ?
           AND NOT EXISTS (SELECT 1 FROM boards WHERE boards.id = retired_boards.id)
         ORDER BY period LIMIT 256
       )`,
      cutoff,
    );
  }

  /** The caller checks board eligibility and keeps the grant in the same transaction. */
  take(
    boardId: string,
    request: AllowanceRequest,
    plan: Plan | null,
    planRevision: number,
    now: number,
  ): AllowanceGrant {
    this.initialize();
    const period = billingPeriod(plan?.cycleAnchor ?? CALENDAR_MONTH_ANCHOR, now);
    const { dimension, settleOnly = false, need = 1 } = request;
    const start = period.startsAt;
    const previous = this.grant(start, boardId, dimension);
    const samePeriod = request.periodStart === start;
    const used = samePeriod ? request.used : 0;
    const accounted = Math.max(previous?.accounted ?? 0, used);
    const overage = accounted - (previous?.accounted ?? 0);
    const limit = plan?.[dimension] ?? null;
    const charged = this.charged(start, dimension);
    const room = limit === null ? 0 : Math.max(0, limit - charged - overage);

    const current =
      previous === null ||
      (samePeriod &&
        request.revision === previous.revision &&
        request.entitlement === previous.entitlement);

    const held = previous?.entitlement ?? 0;
    let entitlement = previous?.entitlement ?? null;
    let block = 0;

    if (limit === null) entitlement = null;
    else if (settleOnly) entitlement = accounted;
    else if (current) {
      // The high-water charge covers consumed WebSocket reads beyond outstanding reserved units.
      if (used + need > held || previous?.entitlement === null) {
        block = Math.min(room, Math.max(BLOCK_FLOOR[dimension], Math.floor(limit / 100), need));
      }

      entitlement = accounted + block;
    }

    const changed = previous === null || previous.entitlement !== entitlement;
    const revision = (previous?.revision ?? 0) + (changed ? 1 : 0);

    if (changed || overage !== 0) {
      this.store.run(
        `INSERT INTO board_grants (period, board_id, dimension, entitlement, accounted, revision)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(period, board_id, dimension) DO UPDATE SET
           entitlement = excluded.entitlement, accounted = excluded.accounted, revision = excluded.revision`,
        start,
        boardId,
        dimension,
        entitlement,
        accounted + block,
        revision,
      );
    }

    if (overage + block > 0) this.incrementCharge(start, dimension, overage + block);

    const exhausted =
      !settleOnly &&
      limit !== null &&
      used + need > Math.min(limit, entitlement ?? 0) &&
      room === block;

    return { period, dimension, plan, entitlement, revision, planRevision, exhausted };
  }

  isRetired(boardId: string): boolean {
    return (
      this.initialized() &&
      first(this.store.all("SELECT id FROM retired_boards WHERE id = ?", boardId)) !== null
    );
  }

  /** The board has stopped accepting metered work before the caller takes this snapshot. */
  retire(boardId: string, name: string, report: BoardUsage): void {
    this.initialize();

    if (this.isRetired(boardId)) return;

    const period = report.period.startsAt;
    const totals = report.totals;

    const delta = DIMENSIONS.map(
      (dimension) => totals[dimension] - (this.grant(period, boardId, dimension)?.accounted ?? 0),
    );

    this.store.run(
      "INSERT INTO retired_boards (id, period, name, totals, days) VALUES (?, ?, ?, ?, ?)",
      boardId,
      period,
      name,
      JSON.stringify(totals),
      JSON.stringify(report.days),
    );
    this.store.run(
      `INSERT INTO grants
         (period, messages, reads, guard_checks, retired_messages, retired_reads, retired_guard_checks)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(period) DO UPDATE SET
         messages = messages + excluded.messages,
         reads = reads + excluded.reads,
         guard_checks = guard_checks + excluded.guard_checks,
         retired_messages = retired_messages + excluded.retired_messages,
         retired_reads = retired_reads + excluded.retired_reads,
         retired_guard_checks = retired_guard_checks + excluded.retired_guard_checks`,
      period,
      ...delta,
      totals.messages,
      totals.reads,
      totals.guardChecks,
    );
    this.store.run("DELETE FROM board_grants WHERE period = ? AND board_id = ?", period, boardId);
  }

  retiredUsage(periodStartsAt: number): RetiredBoard[] {
    if (!this.initialized()) return [];

    return this.store
      .all<RetiredRow>(
        "SELECT id, name, totals, days FROM retired_boards WHERE period = ? ORDER BY id",
        periodStartsAt,
      )
      .map((row) => ({
        id: row.id,
        name: row.name,
        retired: true,
        totals: UsageCounts.parse(JSON.parse(row.totals)),
        days: Days.parse(JSON.parse(row.days)),
      }));
  }

  private grant(period: number, boardId: string, dimension: AllowanceDimension): GrantRow | null {
    return first(
      this.store.all<GrantRow>(
        "SELECT entitlement, accounted, revision FROM board_grants WHERE period = ? AND board_id = ? AND dimension = ?",
        period,
        boardId,
        dimension,
      ),
    );
  }

  private charged(period: number, dimension: AllowanceDimension): number {
    const col = COUNTS_COLUMN[dimension];

    return (
      first(
        this.store.all<{ charged: number }>(
          `SELECT ${col} AS charged FROM grants WHERE period = ?`,
          period,
        ),
      )?.charged ?? 0
    );
  }

  private incrementCharge(period: number, dimension: AllowanceDimension, delta: number): void {
    const col = COUNTS_COLUMN[dimension];

    this.store.run(
      `INSERT INTO grants (period, ${col}) VALUES (?, ?)
       ON CONFLICT(period) DO UPDATE SET ${col} = ${col} + excluded.${col}`,
      period,
      delta,
    );
  }
}
