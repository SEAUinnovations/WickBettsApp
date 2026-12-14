import type { Subscription } from "./db.js";
import { isEntitled } from "./subscriptionUtils.js";

/**
 * Who gets the Auto Trader. Pure (autotraderAccess.test.ts).
 *
 * The Auto Trader is an add-on: a member needs a base plan (Membership $50,
 * Signals or Mentorship, so at least $50 a month) AND the Auto Trader
 * subscription on top. AI-builder credits are bought separately.
 *   - admins: always (the owner's own console)
 *   - base plan + Auto Trader both entitling (active, trialing, or past_due
 *     inside the 5-day grace): yes
 *   - otherwise no, with the reason the app shows:
 *       no_base   no entitling base plan (start one first; the add-on can't be bought alone)
 *       no_addon  base plan is fine, the Auto Trader was never bought
 *       lapsed    the Auto Trader subscription ended or payment failed
 */
export const BASE_PLANS = ["membership", "signals", "mentorship"] as const;
export const ADDON_PLANS = ["autotrader"] as const;

type SubView = { plan: string; status: string; renewsAt: string | null; cancelAtPeriodEnd: boolean };

export type AutotraderAccess =
  | { access: true; via: "admin" | "subscription"; plan: string | null; status: string | null; renewsAt: string | null; cancelAtPeriodEnd: boolean; base: SubView | null; addon: SubView | null }
  | { access: false; reason: "no_base" | "no_addon" | "lapsed"; plan: string | null; status: string | null; base: SubView | null; addon: SubView | null };

const newest = (list: Subscription[]) => [...list].sort((a, b) => new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime())[0] ?? null;
const view = (s: Subscription | null): SubView | null =>
  s ? { plan: s.plan, status: s.status, renewsAt: s.currentPeriodEnd ? new Date(s.currentPeriodEnd).toISOString() : null, cancelAtPeriodEnd: String(s.cancelAtPeriodEnd) === "true" } : null;

/** The member's entitling base plan, if any (newest first). */
export function liveBase(subs: Subscription[], now: Date = new Date()): Subscription | null {
  return newest(subs.filter((s) => (BASE_PLANS as readonly string[]).includes(s.plan) && isEntitled(s, now)));
}

export function autotraderAccess(user: { role: string }, subs: Subscription[], now: Date = new Date()): AutotraderAccess {
  const base = liveBase(subs, now);
  const addons = subs.filter((s) => (ADDON_PLANS as readonly string[]).includes(s.plan));
  const liveAddon = newest(addons.filter((s) => isEntitled(s, now)));
  const addonShown = liveAddon ?? newest(addons);
  if (user.role === "admin") return { access: true, via: "admin", plan: null, status: null, renewsAt: null, cancelAtPeriodEnd: false, base: view(base), addon: view(addonShown) };
  if (!base) return { access: false, reason: "no_base", plan: addonShown?.plan ?? null, status: addonShown?.status ?? null, base: null, addon: view(addonShown) };
  if (liveAddon) {
    const v = view(liveAddon)!;
    return { access: true, via: "subscription", plan: v.plan, status: v.status, renewsAt: v.renewsAt, cancelAtPeriodEnd: v.cancelAtPeriodEnd, base: view(base), addon: v };
  }
  if (addons.length) return { access: false, reason: "lapsed", plan: addonShown!.plan, status: addonShown!.status, base: view(base), addon: view(addonShown) };
  return { access: false, reason: "no_addon", plan: null, status: null, base: view(base), addon: null };
}
