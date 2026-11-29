import type { BillingPeriod } from "@beachside-internal/beachbar-protocol";

export const CALENDAR_MONTH_ANCHOR = 0;

function boundary(anchor: Date, months: number): number {
  const date = new Date(anchor.getTime());

  // Use the original anchor each time, so a short month does not move the next boundary.
  date.setUTCMonth(anchor.getUTCMonth() + months + 1, 0);

  return date.setUTCDate(Math.min(anchor.getUTCDate(), date.getUTCDate()));
}

function monthsBetween(first: Date, second: Date): number {
  return (
    (second.getUTCFullYear() - first.getUTCFullYear()) * 12 +
    second.getUTCMonth() -
    first.getUTCMonth()
  );
}

/** Subtracts whole periods from a period boundary without losing the original anchor day. */
export function priorPeriodStart(cycleAnchor: number, startsAt: number, months: number): number {
  const anchor = new Date(cycleAnchor);
  const offset = monthsBetween(anchor, new Date(startsAt));

  return boundary(anchor, Math.max(0, offset - months));
}

/** The half-open UTC period containing now, keyed by its start in epoch milliseconds. */
export function billingPeriod(cycleAnchor: number, now: number): BillingPeriod {
  const anchor = new Date(cycleAnchor);
  const current = new Date(now);

  if (!(anchor.getTime() <= current.getTime())) {
    throw new RangeError("Billing period requires a valid anchor at or before now.");
  }

  let months = monthsBetween(anchor, current);
  let startsAt = boundary(anchor, months);

  if (startsAt > now) {
    months -= 1;
    startsAt = boundary(anchor, months);
  }

  const endsAt = boundary(anchor, months + 1);

  if (!Number.isFinite(endsAt)) throw new RangeError("Billing period is outside the date range.");

  return { startsAt, endsAt };
}
