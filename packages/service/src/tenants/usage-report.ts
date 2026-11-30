import type {
  BillingPeriod,
  BoardUsage,
  Plan,
  UsageDay,
  UsageReport,
} from "@beachside-internal/beachbar-protocol";

import type { Result } from "../board-object";
import type { MeteringPolicy } from "../core/allowance";
import { CALENDAR_MONTH_ANCHOR, billingPeriod } from "../core/billing-period";
import { addUsage } from "../core/usage";
import type { Tenant } from "./resolve";

interface UsageWindow {
  policy: MeteringPolicy;
  period: BillingPeriod;
  plan: Plan | null;
}

const SNAPSHOT_CONCURRENCY = 8;

export async function usageWindow(tenant: Tenant): Promise<Result<UsageWindow>> {
  const policy = tenant.metering();
  let plan: Plan | null;

  if (policy.kind === "default") {
    plan = policy.plan;
  } else {
    const stored = await tenant.registry.plan();

    if (!stored.ok) return stored;

    plan = stored.data;
  }

  const period = billingPeriod(plan?.cycleAnchor ?? CALENDAR_MONTH_ANCHOR, Date.now());

  return { ok: true, data: { policy, period, plan } };
}

export async function tenantUsage(tenant: Tenant): Promise<Result<UsageReport>> {
  const window = await usageWindow(tenant);

  if (!window.ok) return window;

  const { period, policy, plan } = window.data;
  const registry = tenant.registry;
  const listed = await registry.list();

  if (!listed.ok) return listed;

  const live: { id: string; name: string; usage: Result<BoardUsage> }[] = [];

  for (let offset = 0; offset < listed.data.length; offset += SNAPSHOT_CONCURRENCY) {
    const batch = listed.data.slice(offset, offset + SNAPSHOT_CONCURRENCY);

    live.push(
      ...(await Promise.all(
        batch.map(async ({ id, name }) => ({
          id,
          name,
          usage: await tenant.board(id).usageSnapshot(policy, period),
        })),
      )),
    );
  }

  // Read retirements last so a board deleted during snapshotting contributes its final totals.
  const retired = await registry.retiredUsage(period.startsAt);

  if (!retired.ok) return retired;

  const byId = new Map<string, UsageReport["boards"][number]>(
    retired.data.map((board) => [board.id, board]),
  );

  for (const { id, name, usage } of live) {
    if (byId.has(id)) continue;

    if (!usage.ok) return usage;

    const { totals, days } = usage.data;
    byId.set(id, { id, name, retired: false, totals, days });
  }

  const boards = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  const days = new Map<string, UsageDay>();
  let totals = { messages: 0, reads: 0, guardChecks: 0 };

  for (const board of boards) {
    totals = addUsage(totals, board.totals);

    for (const usage of board.days) {
      const previous = days.get(usage.day);
      days.set(
        usage.day,
        previous === undefined ? usage : { day: usage.day, ...addUsage(previous, usage) },
      );
    }
  }

  return {
    ok: true,
    data: {
      period,
      counting: policy.kind === "hosted" || policy.counting,
      plan,
      totals,
      days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
      boards,
    },
  };
}
