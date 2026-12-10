// Copy groups as the runners see them: who leads, who follows (cached 10 s,
// dropped whenever the routes change a group), plus the copy records.

import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import {
  db,
  autotradeCopyFollowersTable,
  autotradeCopyGroupsTable,
  autotradeCopyLinksTable,
  type CopyFollower,
  type CopyGroup,
  type CopyLink,
} from "../../../lib/db.js";

export interface CopyIndex {
  /** Enabled groups by leader account id, with their enabled followers. */
  byLeader: Map<string, { group: CopyGroup; followers: CopyFollower[] }>;
  /** Accounts following an enabled group: they take no entries of their own. */
  following: Map<string, { group: CopyGroup; follower: CopyFollower }>;
}

let cache: { at: number; idx: CopyIndex } | null = null;

export function invalidateCopy(): void {
  cache = null;
}

export async function copyIndex(): Promise<CopyIndex> {
  if (cache && Date.now() - cache.at < 10_000) return cache.idx;
  const [groups, followers] = await Promise.all([db.select().from(autotradeCopyGroupsTable), db.select().from(autotradeCopyFollowersTable)]);
  const idx: CopyIndex = { byLeader: new Map(), following: new Map() };
  for (const g of groups as CopyGroup[]) {
    if (!g.enabled) continue;
    const fs = (followers as CopyFollower[]).filter((f) => f.groupId === g.id && f.enabled);
    idx.byLeader.set(g.leaderAccountId, { group: g, followers: fs });
    for (const f of fs) idx.following.set(f.accountId, { group: g, follower: f });
  }
  cache = { at: Date.now(), idx };
  return idx;
}

/** The group this account follows, if copying is on for it. */
export async function followingGroup(accountId: string) {
  return (await copyIndex()).following.get(accountId) ?? null;
}

export async function openLinks(leaderAccountId: string): Promise<CopyLink[]> {
  return (await db
    .select()
    .from(autotradeCopyLinksTable)
    .where(and(eq(autotradeCopyLinksTable.leaderAccountId, leaderAccountId), eq(autotradeCopyLinksTable.status, "open")))) as CopyLink[];
}

export async function recordLink(l: Omit<CopyLink, "id" | "openedAt" | "closedAt"> & { closedAt?: Date | null }): Promise<string> {
  const id = randomUUID();
  await db.insert(autotradeCopyLinksTable).values({ ...l, id } as any);
  return id;
}

export async function closeLink(id: string, status: "closed" | "failed" = "closed", reason?: string): Promise<void> {
  await db
    .update(autotradeCopyLinksTable)
    .set({ status, closedAt: new Date(), ...(reason ? { reason } : {}) })
    .where(eq(autotradeCopyLinksTable.id, id));
}

export async function recentLinks(limit = 60): Promise<CopyLink[]> {
  return (await db.select().from(autotradeCopyLinksTable).orderBy(desc(autotradeCopyLinksTable.openedAt)).limit(limit)) as CopyLink[];
}
