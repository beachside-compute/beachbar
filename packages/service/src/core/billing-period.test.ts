import { describe, expect, test } from "bun:test";

import { Plan, SelfHostLimits } from "@beachside-internal/beachbar-protocol";

import { CALENDAR_MONTH_ANCHOR, billingPeriod } from "./billing-period";

describe("billing periods", () => {
  test("short months clamp the anchor day without moving subsequent boundaries", () => {
    const anchor = Date.parse("2025-01-31T00:00:00Z");
    const february = Date.parse("2025-02-28T00:00:00Z");
    const march = Date.parse("2025-03-31T00:00:00Z");

    expect(billingPeriod(anchor, february - 1)).toEqual({ startsAt: anchor, endsAt: february });
    expect(billingPeriod(anchor, february)).toEqual({ startsAt: february, endsAt: march });
    expect(billingPeriod(anchor, march)).toEqual({
      startsAt: march,
      endsAt: Date.parse("2025-04-30T00:00:00Z"),
    });
  });

  test("a leap February preserves the exact UTC time and milliseconds", () => {
    const anchor = Date.parse("2024-01-31T12:34:56.789Z");
    const february = Date.parse("2024-02-29T12:34:56.789Z");

    expect(billingPeriod(anchor, february - 1)).toEqual({ startsAt: anchor, endsAt: february });
    expect(billingPeriod(anchor, february)).toEqual({
      startsAt: february,
      endsAt: Date.parse("2024-03-31T12:34:56.789Z"),
    });
  });

  test("the self-host anchor gives UTC calendar months across years", () => {
    expect(billingPeriod(CALENDAR_MONTH_ANCHOR, Date.parse("2026-12-31T23:59:59.999Z"))).toEqual({
      startsAt: Date.parse("2026-12-01T00:00:00Z"),
      endsAt: Date.parse("2027-01-01T00:00:00Z"),
    });
  });

  test("there is no billing period before the anchor", () => {
    const anchor = Date.parse("2026-11-29T19:20:00Z");

    expect(() => billingPeriod(anchor, anchor - 1)).toThrow(RangeError);
  });
});

describe("plans", () => {
  const plan = {
    messages: null,
    reads: Number.MAX_SAFE_INTEGER,
    guardChecks: 0,
    retentionDays: 60,
    boards: 15,
    cycleAnchor: Date.parse("2024-01-31T12:34:56.789Z"),
  };

  test("hosted plans require their limits and an exact epoch anchor", () => {
    expect(Plan.parse(plan)).toEqual(plan);
    expect(Plan.safeParse({ ...plan, boards: undefined }).success).toBe(false);
    expect(Plan.safeParse({ ...plan, cycleAnchor: 0.5 }).success).toBe(false);
    expect(Plan.safeParse({ ...plan, cycleAnchor: 8_640_000_000_000_001 }).success).toBe(false);
  });

  test("limits reject negatives, fractions, unsafe integers and strings", () => {
    for (const reads of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "25"]) {
      expect(Plan.safeParse({ ...plan, reads }).success).toBe(false);
    }
  });

  test("self-hosted limits default omitted fields to unlimited and reject typos", () => {
    expect(SelfHostLimits.parse({ reads: 1000, guardChecks: 0, boards: null })).toEqual({
      messages: null,
      reads: 1000,
      guardChecks: 0,
      retentionDays: null,
      boards: null,
    });
    expect(SelfHostLimits.safeParse({ cycleAnchor: 0 }).success).toBe(false);
    expect(SelfHostLimits.safeParse({ guardchecks: 0 }).success).toBe(false);
  });
});
