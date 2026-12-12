export type SubStatus = "trial" | "active" | "past_due" | "grace_period" | "cancelled" | "expired" | "refunded";
export const GRACE_DAYS = 7;

/**
 * The plan a workspace is entitled to right now. Derived from stored state, never from event order:
 * paid access lasts while the status is good, or until the period (plus grace for failed renewals) ends.
 */
export function entitledPlan(sub: { planId: string; status: SubStatus; periodEnd: Date | null } | null, now = new Date()): string {
  if (!sub) return "free";
  const end = sub.periodEnd?.getTime() ?? 0;
  const t = now.getTime();
  switch (sub.status) {
    case "active":
    case "trial":
      return sub.periodEnd === null || t <= end ? sub.planId : "free";
    case "past_due":
    case "grace_period":
      return t <= end + GRACE_DAYS * 86_400_000 ? sub.planId : "free";
    case "cancelled": // cancelled at period end: keep what was paid for
      return t <= end ? sub.planId : "free";
    default:
      return "free"; // expired, refunded
  }
}
