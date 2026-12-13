import { test } from "node:test";
import assert from "node:assert/strict";
import type { Subscription } from "./db.js";
import { autotraderAccess } from "./autotraderAccess.js";

const NOW = new Date("2026-12-13T16:00:00Z");
const day = 86_400_000;
const sub = (plan: string, status: string, extra: Partial<Subscription> = {}): Subscription =>
  ({
    id: `${plan}-${status}`,
    userId: "u1",
    plan,
    status,
    stripeSubscriptionId: `sub_${plan}_${status}`,
    currentPeriodEnd: new Date(NOW.getTime() + 20 * day),
    cancelAtPeriodEnd: "false",
    createdAt: new Date(NOW.getTime() - 40 * day),
    updatedAt: new Date(NOW.getTime() - day),
    ...extra,
  }) as unknown as Subscription;

const member = { role: "member" };

test("unpaid member: no subscription → paywall", () => {
  assert.deepEqual(autotraderAccess(member, [], NOW), { access: false, reason: "no_subscription", plan: null, status: null });
});

test("member on another plan (Signals) → paywall that says so", () => {
  const r = autotraderAccess(member, [sub("signals", "active")], NOW);
  assert.equal(r.access, false);
  if (!r.access) assert.equal(r.reason, "other_plan");
});

test("paid: Auto Trader active or trialing, or all-access Membership → in", () => {
  for (const s of [sub("autotrader", "active"), sub("autotrader", "trialing"), sub("membership", "active")]) {
    const r = autotraderAccess(member, [s], NOW);
    assert.equal(r.access, true, `${s.plan}/${s.status}`);
    if (r.access) assert.equal(r.via, "subscription");
  }
});

test("past_due keeps access for the 5-day grace, then the paywall says lapsed", () => {
  const inGrace = sub("autotrader", "past_due", { currentPeriodEnd: new Date(NOW.getTime() - 2 * day) });
  assert.equal(autotraderAccess(member, [inGrace], NOW).access, true);
  const late = sub("autotrader", "past_due", { currentPeriodEnd: new Date(NOW.getTime() - 9 * day) });
  const r = autotraderAccess(member, [late], NOW);
  assert.equal(r.access, false);
  if (!r.access) assert.equal(r.reason, "lapsed");
});

test("canceled / unpaid Auto Trader → lapsed; a newer active one wins over an old canceled one", () => {
  const r = autotraderAccess(member, [sub("autotrader", "canceled")], NOW);
  assert.equal(r.access, false);
  if (!r.access) assert.equal(r.reason, "lapsed");
  assert.equal(autotraderAccess(member, [sub("autotrader", "unpaid")], NOW).access, false);
  const mixed = autotraderAccess(member, [sub("autotrader", "canceled", { updatedAt: new Date(NOW.getTime()) }), sub("autotrader", "active", { updatedAt: new Date(NOW.getTime() - 3 * day) })], NOW);
  assert.equal(mixed.access, true);
});

test("cancel at period end: still in until then, and the app is told", () => {
  const r = autotraderAccess(member, [sub("autotrader", "active", { cancelAtPeriodEnd: "true" } as Partial<Subscription>)], NOW);
  assert.equal(r.access, true);
  if (r.access) {
    assert.equal(r.cancelAtPeriodEnd, true);
    assert.ok(r.renewsAt);
  }
});

test("admins always get in (the owner's console), with or without a subscription", () => {
  const r = autotraderAccess({ role: "admin" }, [], NOW);
  assert.equal(r.access, true);
  if (r.access) assert.equal(r.via, "admin");
});
