// Reads the sign-up funnel from the database (logic: signupFunnelCore.ts).
import { and, eq, gte, inArray, isNotNull, ne } from "drizzle-orm";
import {
  db,
  usersTable,
  subscriptionsTable,
  memberProfilesTable,
  memberAgreementsTable,
  memberStrategiesTable,
  memberPlacementsTable,
  memberOrdersTable,
} from "./db.js";
import { biggestDrop, buildFunnel, type FunnelKey, type FunnelRow } from "./signupFunnelCore.js";

export async function signupFunnel(days: number | null): Promise<{ days: number | null; rows: FunnelRow[]; biggestDrop: FunnelKey | null }> {
  const since = days ? new Date(Date.now() - days * 86_400_000) : null;
  const members = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(since ? and(eq(usersTable.role, "member"), gte(usersTable.createdAt, since)) : eq(usersTable.role, "member"));
  const cohort = members.map((m) => m.id);
  if (!cohort.length) {
    const rows = buildFunnel([], {});
    return { days, rows, biggestDrop: null };
  }
  const ids = (rows: { userId: string }[]) => rows.map((r) => r.userId);
  const [paid, unlocked, profiles, signed, adopted, placed, approved] = await Promise.all([
    db.selectDistinct({ userId: subscriptionsTable.userId }).from(subscriptionsTable).where(and(inArray(subscriptionsTable.userId, cohort), ne(subscriptionsTable.status, "incomplete"))),
    db.selectDistinct({ userId: subscriptionsTable.userId }).from(subscriptionsTable).where(and(inArray(subscriptionsTable.userId, cohort), eq(subscriptionsTable.plan, "autotrader"), ne(subscriptionsTable.status, "incomplete"))),
    db.select({ userId: memberProfilesTable.userId, markets: memberProfilesTable.markets, experience: memberProfilesTable.experience, riskLevel: memberProfilesTable.riskLevel }).from(memberProfilesTable).where(inArray(memberProfilesTable.userId, cohort)),
    db.selectDistinct({ userId: memberAgreementsTable.userId }).from(memberAgreementsTable).where(inArray(memberAgreementsTable.userId, cohort)),
    db.selectDistinct({ userId: memberStrategiesTable.userId }).from(memberStrategiesTable).where(and(inArray(memberStrategiesTable.userId, cohort), isNotNull(memberStrategiesTable.adoptedAt))),
    db.selectDistinct({ userId: memberPlacementsTable.userId }).from(memberPlacementsTable).where(inArray(memberPlacementsTable.userId, cohort)),
    db.selectDistinct({ userId: memberOrdersTable.userId }).from(memberOrdersTable).where(and(inArray(memberOrdersTable.userId, cohort), inArray(memberOrdersTable.status, ["open", "closed"]))),
  ]);
  const built = profiles.filter((p) => (p.markets ?? []).length > 0 && !!p.experience && !!p.riskLevel);
  const rows = buildFunnel(cohort, {
    paid: ids(paid),
    unlocked: ids(unlocked),
    built: ids(built),
    signed: ids(signed),
    adopted: ids(adopted),
    placed: ids(placed),
    approved: ids(approved),
  });
  return { days, rows, biggestDrop: biggestDrop(rows) };
}
