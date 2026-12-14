import type { Subscription } from "./db.js";
import { isEntitled } from "./subscriptionUtils.js";

/**
 * Who gets the Auto Trader. Pure (autotraderAccess.test.ts).
 *   - admins: always (the owner's own console)
 *   - members with an entitling Auto Trader or Membership (all-access)
 *     subscription: active, trialing, or past_due inside the 5-day grace
 *   - everyone else: no, with the reason the app shows on the paywall
 */
export const AUTOTRADER_PLANS = ["autotrader", "membership"] as const;

export type AutotraderAccess =
  | { access: true; via: "admin" | "subscription"; plan: string | null; status: string | null; renewsAt: string | null; cancelAtPeriodEnd: boolean }
  | { access: false; reason: "no_subscription" | "other_plan" | "lapsed"; plan: string | null; status: string | null };

export function autotraderAccess(user: { role: string }, subs: Subscription[], now: Date = new Date()): AutotraderAccess {
  if (user.role === "admin") return { access: true, via: "admin", plan: null, status: null, renewsAt: null, cancelAtPeriodEnd: false };
  const ours = subs.filter((s) => (AUTOTRADER_PLANS as readonly string[]).includes(s.plan));
  const live = ours.filter((s) => isEntitled(s, now)).sort((a, b) => new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime())[0];
  if (live) {
    return {
      access: true,
      via: "subscription",
      plan: live.plan,
      status: live.status,
      renewsAt: live.currentPeriodEnd ? new Date(live.currentPeriodEnd).toISOString() : null,
      cancelAtPeriodEnd: String(live.cancelAtPeriodEnd) === "true",
    };
  }
  if (ours.length) {
    const last = [...ours].sort((a, b) => new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime())[0]!;
    return { access: false, reason: "lapsed", plan: last.plan, status: last.status };
  }
  const other = subs.find((s) => isEntitled(s, now));
  return other ? { access: false, reason: "other_plan", plan: other.plan, status: other.status } : { access: false, reason: "no_subscription", plan: null, status: null };
}
