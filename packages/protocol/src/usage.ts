import { z } from "zod";

const Count = z.int().nonnegative();
const Limit = Count.nullable();
const EpochMilliseconds = Count.max(8_640_000_000_000_000);

export const Plan = z.strictObject({
  messages: Limit,
  reads: Limit,
  guardChecks: Limit,
  retentionDays: Limit,
  boards: Limit,
  cycleAnchor: EpochMilliseconds,
});

export type Plan = z.infer<typeof Plan>;

export const SelfHostLimits = Plan.omit({ cycleAnchor: true }).extend({
  messages: Limit.default(null),
  reads: Limit.default(null),
  guardChecks: Limit.default(null),
  retentionDays: Limit.default(null),
  boards: Limit.default(null),
});

export type SelfHostLimits = z.infer<typeof SelfHostLimits>;

export const UsageCounts = z.object({
  messages: Count,
  reads: Count,
  guardChecks: Count,
});

export type UsageCounts = z.infer<typeof UsageCounts>;

export const UsageDay = UsageCounts.extend({ day: z.iso.date() });

export type UsageDay = z.infer<typeof UsageDay>;

export const BillingPeriod = z
  .object({ startsAt: EpochMilliseconds, endsAt: EpochMilliseconds })
  .refine((period) => period.endsAt > period.startsAt, { path: ["endsAt"] });

export type BillingPeriod = z.infer<typeof BillingPeriod>;

export const BoardUsage = z.object({
  period: BillingPeriod,
  counting: z.boolean(),
  totals: UsageCounts,
  days: z.array(UsageDay),
});

export type BoardUsage = z.infer<typeof BoardUsage>;

export const UsageReport = BoardUsage.extend({
  plan: Plan.nullable(),
  boards: z.array(
    BoardUsage.pick({ totals: true, days: true }).extend({
      id: z.string(),
      name: z.string(),
      retired: z.boolean(),
    }),
  ),
});

export type UsageReport = z.infer<typeof UsageReport>;
