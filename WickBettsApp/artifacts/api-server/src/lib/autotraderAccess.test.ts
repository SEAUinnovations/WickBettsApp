import { test } from "node:test";
import assert from "node:assert/strict";
import type { Subscription } from "./db.js";
import { autotraderAccess, liveBase } from "./autotraderAccess.js";
import { pickPrimarySubscription } from "./subscriptionUtils.js";

const NOW = new Date("2026-12-13T16:00:00Z");
const day = 86_400_000;
let n = 0;
const sub = (plan: string, status: string, extra: Partial<Subscription> = {}): Subscription =>
  ({
    id: `${plan}-${status}-${n++}`,
    userId: "u1",
    plan,
    status,
    stripeSubscriptionId: `sub_${plan}_${status}_${n}`,
    currentPeriodEnd: new Date(NOW.getTime() + 20 * day),
    cancelAtPeriodEnd: "false",
    createdAt: new Date(NOW.getTime() - 40 * day),
    updatedAt: new Date(NOW.getTime() - day),
    ...extra,
  }) as unknown as Subscription;

const member = { role: "member" };
const reason = (r: ReturnType<typeof autotraderAccess>) => (r.access ? "IN" : r.reason);

test("no subscription at all: needs the Auto Trader", () => {
  assert.equal(reason(autotraderAccess(member, [], NOW)), "no_addon");
});

test("a base plan alone (Membership $50, Signals or Mentorship) isn't enough: the Auto Trader is an add-on", () => {
  for (const p of ["membership", "signals", "mentorship"]) assert.equal(reason(autotraderAccess(member, [sub(p, "active")], NOW)), "no_addon", p);
});

test("base plan + Auto Trader add-on: in", () => {
  for (const p of ["membership", "signals", "mentorship"]) {
    const r = autotraderAccess(member, [sub(p, "active"), sub("autotrader", "active")], NOW);
    assert.equal(r.access, true, p);
    if (r.access) {
      assert.equal(r.via, "subscription");
      assert.equal(r.base?.plan, p);
      assert.equal(r.addon?.plan, "autotrader");
    }
  }
  assert.equal(autotraderAccess(member, [sub("membership", "trialing"), sub("autotrader", "trialing")], NOW).access, true);
});

test("the Auto Trader works without a base plan (standalone, or after the base plan ended)", () => {
  const a = autotraderAccess(member, [sub("membership", "canceled"), sub("autotrader", "active")], NOW);
  assert.equal(a.access, true);
  if (a.access) assert.equal(a.base, null);
  assert.equal(autotraderAccess(member, [sub("autotrader", "active")], NOW).access, true);
  assert.equal(autotraderAccess(member, [sub("autotrader", "trialing")], NOW).access, true);
});

test("past_due keeps access for the 5-day grace (base and add-on), then lapses", () => {
  const grace = { currentPeriodEnd: new Date(NOW.getTime() - 2 * day) };
  const late = { currentPeriodEnd: new Date(NOW.getTime() - 9 * day) };
  assert.equal(autotraderAccess(member, [sub("signals", "past_due", grace), sub("autotrader", "past_due", grace)], NOW).access, true);
  assert.equal(reason(autotraderAccess(member, [sub("signals", "active"), sub("autotrader", "past_due", late)], NOW)), "lapsed");
  assert.equal(autotraderAccess(member, [sub("signals", "past_due", late), sub("autotrader", "active")], NOW).access, true, "a lapsed base plan doesn't stop a paid Auto Trader");
});

test("canceled add-on: lapsed; a newer active add-on wins over an old canceled one", () => {
  assert.equal(reason(autotraderAccess(member, [sub("membership", "active"), sub("autotrader", "canceled")], NOW)), "lapsed");
  const r = autotraderAccess(member, [sub("membership", "active"), sub("autotrader", "canceled", { updatedAt: NOW }), sub("autotrader", "active", { updatedAt: new Date(NOW.getTime() - 3 * day) })], NOW);
  assert.equal(r.access, true);
});

test("cancel at period end: still in, and the app is told when it ends", () => {
  const r = autotraderAccess(member, [sub("membership", "active"), sub("autotrader", "active", { cancelAtPeriodEnd: "true" } as Partial<Subscription>)], NOW);
  assert.equal(r.access, true);
  if (r.access) {
    assert.equal(r.cancelAtPeriodEnd, true);
    assert.ok(r.renewsAt);
  }
});

test("admins always get in", () => {
  const r = autotraderAccess({ role: "admin" }, [], NOW);
  assert.equal(r.access, true);
  if (r.access) assert.equal(r.via, "admin");
});

test("liveBase ignores the add-on", () => {
  assert.equal(liveBase([sub("autotrader", "active")], NOW), null);
  assert.equal(liveBase([sub("mentorship", "active"), sub("autotrader", "active")], NOW)?.plan, "mentorship");
});

test("the main subscription shown and billed (cancel/resume) is never the add-on", () => {
  // The add-on is newer, but the member's plan is still Signals.
  const subs = [sub("signals", "active", { updatedAt: new Date(NOW.getTime() - 5 * day) }), sub("autotrader", "active", { updatedAt: NOW })];
  assert.equal(pickPrimarySubscription(subs)?.plan, "signals");
  assert.equal(pickPrimarySubscription([sub("autotrader", "active")]), null);
});
