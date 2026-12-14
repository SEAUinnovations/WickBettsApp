/**
 * The Auto Trader add-on against a real database (same style as clerk.test.ts:
 * real rows in the @smoke-test.invalid domain, exported middleware called with
 * mock req/res, cleaned up afterward).
 *
 *  1. member-bot endpoints: open reads stay open; everything else needs the Auto Trader (with or without a base plan)
 *  2. the add-on alone never unlocks base-plan content (signals/community gate)
 *  3. checkout: allowed with or without a base plan; already active → ALREADY_ACTIVE
 *  4. the member runner only proposes for members with access
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { inArray } from "drizzle-orm";
import { db, usersTable, subscriptionsTable } from "../lib/db.js";
import { requireAutotrader } from "./members.js";
import { requireActiveSubscription } from "./signals.js";
import { autotraderCheckoutBlock } from "./stripe.js";
import { usersWithAccess } from "../services/members/memberRunner.js";

const users: string[] = [];

async function seedUser(role: "member" | "admin" = "member") {
  const id = randomUUID();
  await db.insert(usersTable).values({ id, email: `addon-${id}@smoke-test.invalid`, name: "Addon Test", role });
  users.push(id);
  return { id, role, email: `addon-${id}@smoke-test.invalid`, name: "Addon Test" };
}

async function seedSub(userId: string, plan: "signals" | "mentorship" | "membership" | "autotrader", status: "active" | "trialing" | "canceled" | "past_due") {
  await db.insert(subscriptionsTable).values({
    id: randomUUID(),
    userId,
    plan,
    status,
    stripeSubscriptionId: `sub_test_${randomUUID()}`,
    stripeCustomerId: `cus_test_${userId.slice(0, 8)}`,
    currentPeriodEnd: new Date(Date.now() + 20 * 86_400_000),
  } as never);
}

function call(mw: (req: Request, res: Response, next: (e?: unknown) => void) => unknown, user: { id: string; role: string }, method = "GET", path = "/strategies") {
  return new Promise<{ status: number; body: Record<string, unknown> | null; next: boolean }>((resolve) => {
    let statusCode = 200;
    const fake = {
      status(code: number) { statusCode = code; return fake; },
      json(body: Record<string, unknown>) { resolve({ status: statusCode, body, next: false }); return fake; },
    };
    const res = fake as unknown as Response;
    const req = { method, path, dbUser: user } as unknown as Request;
    void mw(req, res, (e) => resolve({ status: e ? 500 : 200, body: null, next: !e }));
  });
}

after(async () => {
  if (users.length) {
    await db.delete(subscriptionsTable).where(inArray(subscriptionsTable.userId, users));
    await db.delete(usersTable).where(inArray(usersTable.id, users));
  }
});

test("member-bot endpoints: status, agreement text and market board are open to everyone", async () => {
  const u = await seedUser();
  for (const p of ["/me", "/agreement", "/market-board"]) assert.equal((await call(requireAutotrader, u, "GET", p)).next, true, p);
});

test("member-bot endpoints need the Auto Trader subscription", async () => {
  const none = await seedUser();
  const r1 = await call(requireAutotrader, none, "GET", "/strategies");
  assert.equal(r1.status, 403);
  assert.equal(r1.body?.code, "AUTOTRADER_REQUIRED");
  assert.equal(r1.body?.reason, "no_addon");
  // Signing the agreement without paying is blocked too (POST /agreement isn't a read).
  assert.equal((await call(requireAutotrader, none, "POST", "/agreement")).status, 403);

  const baseOnly = await seedUser();
  await seedSub(baseOnly.id, "membership", "active");
  const r2 = await call(requireAutotrader, baseOnly, "POST", "/orders/x/approve");
  assert.equal(r2.status, 403);
  assert.equal(r2.body?.reason, "no_addon");

  const paid = await seedUser();
  await seedSub(paid.id, "membership", "active");
  await seedSub(paid.id, "autotrader", "active");
  assert.equal((await call(requireAutotrader, paid, "POST", "/orders/x/approve")).next, true);

  const addonOnly = await seedUser();
  await seedSub(addonOnly.id, "membership", "canceled");
  await seedSub(addonOnly.id, "autotrader", "active");
  assert.equal((await call(requireAutotrader, addonOnly, "GET", "/strategies")).next, true, "the Auto Trader works without a base plan (standalone price)");

  const admin = await seedUser("admin");
  assert.equal((await call(requireAutotrader, admin, "GET", "/strategies")).next, true);
});

test("the add-on alone never unlocks base-plan content", async () => {
  const addonOnly = await seedUser();
  await seedSub(addonOnly.id, "autotrader", "active");
  const r = await call(requireActiveSubscription as never, addonOnly);
  assert.equal(r.status, 403);
  assert.equal(r.body?.code, "SUBSCRIPTION_REQUIRED");

  // A real base plan still works even when the add-on row is newer.
  const both = await seedUser();
  await seedSub(both.id, "signals", "active");
  await seedSub(both.id, "autotrader", "active");
  assert.equal((await call(requireActiveSubscription as never, both)).next, true);
});

test("checkout: the Auto Trader can be bought with or without a base plan, but not twice", async () => {
  const none = await seedUser();
  assert.equal(await autotraderCheckoutBlock(none.id), null, "standalone purchase is allowed");
  const base = await seedUser();
  await seedSub(base.id, "signals", "trialing");
  assert.equal(await autotraderCheckoutBlock(base.id), null);
  const lapsed = await seedUser();
  await seedSub(lapsed.id, "mentorship", "active");
  await seedSub(lapsed.id, "autotrader", "canceled");
  assert.equal(await autotraderCheckoutBlock(lapsed.id), null, "a lapsed add-on can be restarted");
  const active = await seedUser();
  await seedSub(active.id, "membership", "active");
  await seedSub(active.id, "autotrader", "active");
  assert.equal((await autotraderCheckoutBlock(active.id))?.code, "ALREADY_ACTIVE");
});

test("the member runner only proposes for members with access", async () => {
  const paid = await seedUser();
  await seedSub(paid.id, "mentorship", "active");
  await seedSub(paid.id, "autotrader", "active");
  const baseOnly = await seedUser();
  await seedSub(baseOnly.id, "membership", "active");
  const standalone = await seedUser();
  await seedSub(standalone.id, "autotrader", "active");
  const admin = await seedUser("admin");
  const nobody = await seedUser();
  const allowed = await usersWithAccess([paid.id, baseOnly.id, standalone.id, admin.id, nobody.id]);
  assert.deepEqual([...allowed].sort(), [paid.id, standalone.id, admin.id].sort());
  assert.equal((await usersWithAccess([])).size, 0);
});
