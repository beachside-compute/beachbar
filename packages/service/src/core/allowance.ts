import {
  BillingPeriod,
  BoardError,
  type BoardUsage,
  Plan,
  type UsageCounts,
} from "@beachside-internal/beachbar-protocol";
import { z } from "zod";

import { CALENDAR_MONTH_ANCHOR, billingPeriod } from "./billing-period";
import { isInitialized, migrateInitialized } from "./schema";
import { type Clock, type Store, first } from "./store";
import { incrementUsage, pruneUsage, usageDays, usageTotals } from "./usage";

const Count = z.int().nonnegative();
const Dimension = z.enum(["messages", "reads", "guardChecks"]);

export type AllowanceDimension = z.infer<typeof Dimension>;

export const AllowanceRequest = z.object({
  dimension: Dimension,
  periodStart: Count.nullable(),
  used: Count,
  entitlement: Count.nullable(),
  revision: Count.nullable(),
  settleOnly: z.boolean().optional(),
  // Units the board needs at once, such as one read per open socket; 1 when absent.
  need: z.int().positive().optional(),
});

export type AllowanceRequest = z.infer<typeof AllowanceRequest>;

export const AllowanceGrant = z.object({
  dimension: Dimension,
  period: BillingPeriod,
  plan: Plan.nullable(),
  entitlement: Count.nullable(),
  revision: Count,
  planRevision: Count,
  exhausted: z.boolean(),
});

export type AllowanceGrant = z.infer<typeof AllowanceGrant>;

export const MeteringPolicy = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("default"), counting: z.boolean(), plan: Plan.nullable() }),
  z.object({ kind: z.literal("hosted") }),
]);

export type MeteringPolicy = z.infer<typeof MeteringPolicy>;

export interface UsageCharge {
  cycleAnchor: number;
  period: BillingPeriod;
  now: number;
  graceIdentity: string | null;
}

interface Entitlement {
  entitlement: number | null;
  revision: number;
}

interface StoredPlan {
  period_start: number;
  plan: string | null;
  revision: number;
}

type UsageGate =
  | { allowance: AllowanceRequest }
  | { charge: UsageCharge | null; permitted: boolean };

const READ_GRACE_MS = 30_000;

function counting(policy: MeteringPolicy): boolean {
  return policy.kind === "hosted" || policy.counting;
}

function anchor(plan: Plan | null): number {
  return plan?.cycleAnchor ?? CALENDAR_MONTH_ANCHOR;
}

export class BoardMeter {
  private schemaReady = false;

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
  ) {}

  private ready(): void {
    if (this.schemaReady) return;

    if (!migrateInitialized(this.store)) throw new Error("uninitialized board usage");

    this.schemaReady = true;
  }

  private storedPlan(): StoredPlan | null {
    return first(
      this.store.all<StoredPlan>(
        "SELECT period_start, plan, revision FROM metering_plan WHERE singleton = 1",
      ),
    );
  }

  private entitlement(periodStart: number, dimension: AllowanceDimension): Entitlement | null {
    return first(
      this.store.all<Entitlement>(
        "SELECT entitlement, revision FROM allowance WHERE period_start = ? AND dimension = ?",
        periodStart,
        dimension,
      ),
    );
  }

  private roll(cycleAnchor: number, periodStart: number): void {
    const latest = first(
      this.store.all<{ v: string }>("SELECT v FROM meta WHERE k = 'usage_period'"),
    );

    if (latest !== null && Number(latest.v) >= periodStart) return;

    const cutoff = pruneUsage(this.store, cycleAnchor, periodStart);

    this.store.run("DELETE FROM allowance WHERE period_start < ?", cutoff);
    this.store.run("DELETE FROM read_grace WHERE period_start < ?", periodStart);
    this.store.run(
      "INSERT INTO meta (k, v) VALUES ('usage_period', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      String(periodStart),
    );
  }

  /** A grant is cumulative. Duplicate and out-of-order RPC replies never add allowance. */
  accept(policy: MeteringPolicy, grant: AllowanceGrant): void {
    if (!counting(policy)) return;

    const cycleAnchor = anchor(policy.kind === "default" ? policy.plan : grant.plan);
    const period = billingPeriod(cycleAnchor, this.clock.now());

    if (period.startsAt !== grant.period.startsAt) return;

    this.ready();
    this.store.transaction(() => {
      this.roll(cycleAnchor, period.startsAt);

      if (policy.kind === "hosted") this.savePlan(period.startsAt, grant.plan, grant.planRevision);

      this.store.run(
        `INSERT INTO allowance (period_start, dimension, entitlement, revision) VALUES (?, ?, ?, ?)
         ON CONFLICT(period_start, dimension) DO UPDATE SET
           entitlement = excluded.entitlement, revision = excluded.revision
         WHERE excluded.revision > allowance.revision`,
        period.startsAt,
        grant.dimension,
        grant.entitlement,
        grant.revision,
      );
    });
  }

  /** Stores a hosted plan pushed by the platform, unless a newer one is already stored. */
  applyPlan(plan: Plan | null, revision: number): void {
    if (!migrateInitialized(this.store)) return;

    this.schemaReady = true;
    const period = billingPeriod(anchor(plan), this.clock.now());

    this.store.transaction(() => this.savePlan(period.startsAt, plan, revision));
  }

  private savePlan(periodStart: number, plan: Plan | null, revision: number): void {
    this.store.run(
      `INSERT INTO metering_plan (singleton, period_start, plan, revision)
       VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET
         period_start = excluded.period_start, plan = excluded.plan, revision = excluded.revision
       WHERE excluded.period_start > metering_plan.period_start
          OR (excluded.period_start = metering_plan.period_start
              AND excluded.revision > metering_plan.revision)`,
      periodStart,
      plan === null ? null : JSON.stringify(plan),
      revision,
    );
  }

  check(
    policy: MeteringPolicy,
    dimension: AllowanceDimension,
    grant: AllowanceGrant | null,
    graceIdentity: string | null = null,
    need = 1,
  ): UsageGate {
    if (!counting(policy)) return { charge: null, permitted: true };

    this.ready();
    const now = this.clock.now();
    const saved = policy.kind === "hosted" ? this.storedPlan() : null;

    if (policy.kind === "hosted" && saved === null) {
      return {
        allowance: withNeed(
          { dimension, periodStart: null, used: 0, entitlement: null, revision: null },
          need,
        ),
      };
    }

    const plan = policy.kind === "default" ? policy.plan : parseStoredPlan(saved);
    const cycleAnchor = anchor(plan);
    const period = billingPeriod(cycleAnchor, now);
    const charge = { cycleAnchor, period, now, graceIdentity: null };
    const limit = plan === null ? null : plan[dimension];

    const patternOnly = policy.kind === "hosted" && plan === null && dimension === "guardChecks";

    if (
      limit === null &&
      !patternOnly &&
      (saved === null || saved.period_start === period.startsAt)
    ) {
      return { charge, permitted: true };
    }

    if (patternOnly && saved?.period_start === period.startsAt) {
      if (
        grant?.dimension === "guardChecks" &&
        grant.period.startsAt === period.startsAt &&
        grant.planRevision === saved.revision
      ) {
        return { charge: null, permitted: false };
      }
    }

    const local = this.entitlement(period.startsAt, dimension);
    const used = usageTotals(this.store, period.startsAt)[dimension];
    const entitlement = local === null ? null : local.entitlement;

    if (
      !patternOnly &&
      entitlement !== null &&
      used + need <= Math.min(entitlement, limit ?? entitlement)
    ) {
      return { charge, permitted: true };
    }

    if (
      grant !== null &&
      grant.dimension === dimension &&
      grant.period.startsAt === period.startsAt &&
      grant.revision === local?.revision &&
      grant.exhausted
    ) {
      if (dimension === "guardChecks") return { charge: null, permitted: false };

      return this.overLimit(dimension, charge, graceIdentity);
    }

    return {
      allowance: withNeed(
        {
          dimension,
          periodStart: period.startsAt,
          used,
          entitlement,
          revision: local?.revision ?? null,
        },
        need,
      ),
    };
  }

  pendingReadSettlement(policy: MeteringPolicy): AllowanceRequest | null {
    if (!counting(policy)) return null;

    if (policy.kind === "default" && policy.plan?.reads == null) return null;

    this.ready();

    const plan = policy.kind === "default" ? policy.plan : parseStoredPlan(this.storedPlan());

    if (plan?.reads == null) return null;

    const period = billingPeriod(plan.cycleAnchor, this.clock.now());
    const local = this.entitlement(period.startsAt, "reads");
    const used = usageTotals(this.store, period.startsAt).reads;

    if (used <= (local?.entitlement ?? 0)) return null;

    return {
      dimension: "reads",
      periodStart: period.startsAt,
      used,
      entitlement: local?.entitlement ?? null,
      revision: local?.revision ?? null,
      settleOnly: true,
    };
  }

  private overLimit(
    dimension: "messages" | "reads",
    charge: UsageCharge,
    graceIdentity: string | null,
  ): UsageGate {
    const { period, now } = charge;
    let retryAt = period.endsAt;

    if (dimension === "reads" && graceIdentity !== null) {
      const recent = first(
        this.store.all<{ used_at: number }>(
          "SELECT used_at FROM read_grace WHERE period_start = ? AND identity = ?",
          period.startsAt,
          graceIdentity,
        ),
      );

      if (recent === null || now - recent.used_at >= READ_GRACE_MS) {
        return { charge: { ...charge, graceIdentity }, permitted: true };
      }

      retryAt = Math.min(retryAt, recent.used_at + READ_GRACE_MS);
    }

    const name = dimension === "messages" ? "message" : "read";
    const resets = new Date(period.endsAt).toISOString();

    throw new BoardError(
      "RATE_LIMITED",
      `${name}_limit`,
      `The monthly ${name} limit is reached. It resets at ${resets}.`,
      ["beachbar usage"],
      retryAt,
    );
  }

  /** The caller keeps this in the same transaction as the completed operation. */
  record(charge: UsageCharge, counts: Partial<UsageCounts>): void {
    const { cycleAnchor, period, now, graceIdentity } = charge;

    this.roll(cycleAnchor, period.startsAt);
    incrementUsage(this.store, period.startsAt, now, counts);

    if (graceIdentity !== null) {
      this.store.run(
        `INSERT INTO read_grace (period_start, identity, used_at) VALUES (?, ?, ?)
         ON CONFLICT(period_start, identity) DO UPDATE SET used_at = excluded.used_at`,
        period.startsAt,
        graceIdentity,
        now,
      );
    }
  }

  /**
   * Drops usage history past the kept months and stale allowance rows, for boards that cleanup
   * wakes but metered calls have not reached since the period turned.
   */
  tidy(): void {
    if (!migrateInitialized(this.store)) return;

    this.schemaReady = true;
    const cycleAnchor = anchor(parseStoredPlan(this.storedPlan()));

    this.store.transaction(() =>
      this.roll(cycleAnchor, billingPeriod(cycleAnchor, this.clock.now()).startsAt),
    );
  }

  /** The plan's retention in days, or null when nothing expires. */
  retentionDays(policy: MeteringPolicy): number | null {
    if (policy.kind === "default") return policy.plan?.retentionDays ?? null;

    this.ready();

    return parseStoredPlan(this.storedPlan())?.retentionDays ?? null;
  }

  /** A previously accepted subscription can still deliver after reaching the cap. */
  deliver(policy: MeteringPolicy, reads: number): void {
    if (!counting(policy) || reads === 0) return;

    this.ready();
    const now = this.clock.now();

    const cycleAnchor = anchor(
      policy.kind === "default" ? policy.plan : parseStoredPlan(this.storedPlan()),
    );

    const period = billingPeriod(cycleAnchor, now);

    this.store.transaction(() =>
      this.record({ cycleAnchor, period, now, graceIdentity: null }, { reads }),
    );
  }

  report(policy: MeteringPolicy, period: BillingPeriod): BoardUsage {
    if (!isInitialized(this.store)) {
      return {
        period,
        counting: counting(policy),
        totals: { messages: 0, reads: 0, guardChecks: 0 },
        days: [],
      };
    }

    this.ready();

    return {
      period,
      counting: counting(policy),
      totals: usageTotals(this.store, period.startsAt),
      days: usageDays(this.store, period.startsAt),
    };
  }
}

/** Requests for a single unit leave `need` out, as they did before it existed. */
function withNeed(request: AllowanceRequest, need: number): AllowanceRequest {
  if (need > 1) request.need = need;

  return request;
}

function parseStoredPlan(saved: StoredPlan | null): Plan | null {
  return saved?.plan == null ? null : Plan.parse(JSON.parse(saved.plan));
}
