// /api/admin/autotrade/copy — copy trading between the owner's own accounts
// (services/autotrade/copy). Admin-only (mounted after requireAdmin).
//
//   GET    /             groups, followers, which accounts can lead/follow, recent copies, limits
//   POST   /             { name?, leaderAccountId, followers: [{ accountId, multiplier? }] } → new group (off)
//   PATCH  /:id          { name?, enabled?, mirrorExits?, followers? }  (turning on needs the terms)
//   DELETE /:id          removes the group; copies already open keep their own stops

import { Router, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  db,
  autotradeAccountsTable,
  autotradeCopyFollowersTable,
  autotradeCopyGroupsTable,
  type AutotradeAccount,
  type CopyFollower,
  type CopyGroup,
} from "../lib/db.js";
import { logEvent } from "../services/autotrade/runner.js";
import { invalidateCopy, recentLinks } from "../services/autotrade/copy/groups.js";
import { COPY_LIMITS, KIND_LABEL, clampMultiplier, kindOf, validateGroup, type CopyAccount } from "../services/autotrade/copy/plan.js";
import { TERMS_REQUIRED, termsAccepted } from "../services/autotrade/terms.js";

const router = Router();
const userIdOf = (req: Request) => String((req as { dbUser?: { id?: unknown } }).dbUser?.id ?? "");

const asCopy = (a: AutotradeAccount): CopyAccount => ({ id: a.id, label: a.label, provider: a.provider, environment: a.environment, propFirm: a.propFirm, propPhase: a.propPhase });

async function load() {
  const [accounts, groups, followers] = await Promise.all([
    db.select().from(autotradeAccountsTable) as Promise<AutotradeAccount[]>,
    db.select().from(autotradeCopyGroupsTable) as Promise<CopyGroup[]>,
    db.select().from(autotradeCopyFollowersTable) as Promise<CopyFollower[]>,
  ]);
  const shapes = groups.map((g) => ({ id: g.id, leaderAccountId: g.leaderAccountId, followerIds: followers.filter((f) => f.groupId === g.id).map((f) => f.accountId) }));
  return { accounts, groups, followers, shapes };
}

router.get("/", async (_req: Request, res: Response) => {
  const { accounts, groups, followers } = await load();
  const links = await recentLinks(80);
  const label = (id: string) => accounts.find((a) => a.id === id)?.label ?? "(removed account)";
  res.json({
    limits: COPY_LIMITS,
    accounts: accounts.map((a) => ({ id: a.id, label: a.label, environment: a.environment, enabled: a.enabled, kind: kindOf(a), kindLabel: kindOf(a) ? KIND_LABEL[kindOf(a)!] : null, propPhase: a.propPhase })),
    groups: groups.map((g) => ({
      ...g,
      kindLabel: KIND_LABEL[g.kind as keyof typeof KIND_LABEL] ?? g.kind,
      leaderLabel: label(g.leaderAccountId),
      followers: followers.filter((f) => f.groupId === g.id).map((f) => ({ ...f, label: label(f.accountId), enabledAccount: accounts.find((a) => a.id === f.accountId)?.enabled ?? false })),
    })),
    links: links.map((l) => ({ ...l, leaderLabel: label(l.leaderAccountId), followerLabel: label(l.followerAccountId) })),
  });
});

function parseFollowers(raw: unknown): Array<{ accountId: string; multiplier: number; enabled: boolean }> | null {
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((f) => f && typeof f.accountId === "string")
    .map((f) => ({ accountId: String(f.accountId), multiplier: clampMultiplier(f.multiplier ?? 1), enabled: f.enabled !== false }));
}

router.post("/", async (req: Request, res: Response) => {
  const b = req.body ?? {};
  const { accounts, shapes } = await load();
  const leader = accounts.find((a) => a.id === String(b.leaderAccountId));
  const fs = parseFollowers(b.followers) ?? [];
  if (!leader) {
    res.status(400).json({ error: "Pick the leader account" });
    return;
  }
  const fAccts = fs.map((f) => accounts.find((a) => a.id === f.accountId)).filter(Boolean) as AutotradeAccount[];
  if (fAccts.length !== fs.length) {
    res.status(400).json({ error: "A follower account wasn't found" });
    return;
  }
  const v = validateGroup(asCopy(leader), fAccts.map(asCopy), shapes, accounts.filter((a) => a.propFirm).map(asCopy));
  if (!v.ok) {
    res.status(400).json({ error: v.reason });
    return;
  }
  const id = randomUUID();
  const name = (typeof b.name === "string" && b.name.trim().slice(0, 60)) || `${leader.label} → ${fAccts.length} follower${fAccts.length === 1 ? "" : "s"}`;
  await db.insert(autotradeCopyGroupsTable).values({ id, name, kind: v.kind, leaderAccountId: leader.id, enabled: false, mirrorExits: b.mirrorExits !== false });
  for (const f of fs) await db.insert(autotradeCopyFollowersTable).values({ accountId: f.accountId, groupId: id, multiplier: f.multiplier, enabled: f.enabled });
  invalidateCopy();
  await logEvent({ accountId: leader.id, kind: "config", message: `Copy group "${name}" created (off): ${fAccts.map((a) => a.label).join(", ")} will copy ${leader.label}` });
  res.status(201).json({ ok: true, id });
});

router.patch("/:id", async (req: Request, res: Response) => {
  const b = req.body ?? {};
  const { accounts, groups, shapes } = await load();
  const g = groups.find((x) => x.id === String(req.params.id));
  if (!g) {
    res.status(404).json({ error: "Copy group not found" });
    return;
  }
  const leader = accounts.find((a) => a.id === g.leaderAccountId);
  if (!leader) {
    res.status(400).json({ error: "The leader account was removed" });
    return;
  }
  const fs = parseFollowers(b.followers);
  if (fs) {
    const fAccts = fs.map((f) => accounts.find((a) => a.id === f.accountId)).filter(Boolean) as AutotradeAccount[];
    if (fAccts.length !== fs.length) {
      res.status(400).json({ error: "A follower account wasn't found" });
      return;
    }
    const v = validateGroup(asCopy(leader), fAccts.map(asCopy), shapes.filter((s) => s.id !== g.id), accounts.filter((a) => a.propFirm).map(asCopy));
    if (!v.ok) {
      res.status(400).json({ error: v.reason });
      return;
    }
    await db.delete(autotradeCopyFollowersTable).where(eq(autotradeCopyFollowersTable.groupId, g.id));
    for (const f of fs) await db.insert(autotradeCopyFollowersTable).values({ accountId: f.accountId, groupId: g.id, multiplier: f.multiplier, enabled: f.enabled });
  }
  const enabled = typeof b.enabled === "boolean" ? b.enabled : g.enabled;
  if (enabled && !g.enabled && !(await termsAccepted(userIdOf(req)))) {
    res.status(400).json({ error: TERMS_REQUIRED, reason: "terms" });
    return;
  }
  await db
    .update(autotradeCopyGroupsTable)
    .set({
      enabled,
      mirrorExits: typeof b.mirrorExits === "boolean" ? b.mirrorExits : g.mirrorExits,
      name: typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 60) : g.name,
      updatedAt: new Date(),
    })
    .where(eq(autotradeCopyGroupsTable.id, g.id));
  invalidateCopy();
  if (enabled !== g.enabled) {
    await logEvent({
      accountId: leader.id,
      kind: enabled ? "resume" : "halt",
      message: enabled ? `Copy trading on: "${g.name}" followers now copy ${leader.label} and take no trades of their own` : `Copy trading off: "${g.name}" followers trade on their own again; open copies keep their stops`,
    });
  }
  res.json({ ok: true });
});

router.delete("/:id", async (req: Request, res: Response) => {
  const [g] = (await db.select().from(autotradeCopyGroupsTable).where(eq(autotradeCopyGroupsTable.id, String(req.params.id)))) as CopyGroup[];
  if (!g) {
    res.status(404).json({ error: "Copy group not found" });
    return;
  }
  await db.delete(autotradeCopyGroupsTable).where(eq(autotradeCopyGroupsTable.id, g.id));
  invalidateCopy();
  await logEvent({ accountId: g.leaderAccountId, kind: "config", message: `Copy group "${g.name}" removed; open copies keep their own stops and targets` });
  res.json({ ok: true });
});

export default router;
