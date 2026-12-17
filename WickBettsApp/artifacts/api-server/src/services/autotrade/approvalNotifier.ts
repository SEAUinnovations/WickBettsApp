// The admin push / email for a LIVE trade waiting for approval (tradeApprovals.ts).
import { notifyAdmins } from "../../utils/adminAlerts.js";
import { and, eq, gte, like } from "drizzle-orm";
import { db, autotradeAccountsTable, autotradeEventsTable } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { addDroppedByRestart, setApprovalNotifier } from "./tradeApprovals.js";

setApprovalNotifier((t, key) => {
  const mins = Math.round((t.expiresAt - t.createdAt) / 60_000);
  notifyAdmins({
    level: "warning",
    // Always emailed to every admin's sign-up email (and ADMIN_ALERT_EMAILS), on its own (live: true).
    email: true,
    title: `Approve LIVE ${t.side.toUpperCase()} ${t.symbol}?`,
    body: `${t.lane} wins ${Math.round(t.laneWinRate * 100)}% of the time${t.laneAvgR !== null ? ` (${t.laneAvgR >= 0 ? "+" : ""}${t.laneAvgR.toFixed(2)}R a trade)` : ""}, so it asks first. ${t.size} @ ~${t.entry}, stop ${t.stop}, target ${t.target}, risking ~${t.riskAmount.toFixed(2)} ${t.currency}.${t.edgeP !== null ? ` Equation: ${Math.round(t.edgeP * 100)}% win odds, EV ${t.edgeEv !== null ? `${t.edgeEv >= 0 ? "+" : ""}${t.edgeEv.toFixed(2)}R` : "—"}.` : ""} Open the bot panel to approve (${mins} min).`,
    details: [t.why],
    live: true,
    dedupeKey: `approve:${key}`,
  });
});

// On boot: requests that were waiting when the server stopped show as skipped by the restart.
void (async () => {
  const since = new Date(Date.now() - 30 * 60_000);
  const rows = (await db
    .select({ id: autotradeEventsTable.id, accountId: autotradeEventsTable.accountId, symbol: autotradeEventsTable.symbol, side: autotradeEventsTable.side, lots: autotradeEventsTable.lots, entry: autotradeEventsTable.entryPrice, stop: autotradeEventsTable.stopLoss, target: autotradeEventsTable.takeProfit, message: autotradeEventsTable.message, at: autotradeEventsTable.createdAt, label: autotradeAccountsTable.label })
    .from(autotradeEventsTable)
    .leftJoin(autotradeAccountsTable, eq(autotradeAccountsTable.id, autotradeEventsTable.accountId))
    .where(and(eq(autotradeEventsTable.kind, "suggestion"), like(autotradeEventsTable.message, "Waiting for your approval%"), gte(autotradeEventsTable.createdAt, since)))) as Array<{ id: string; accountId: string; symbol: string | null; side: string | null; lots: number | null; entry: number | null; stop: number | null; target: number | null; message: string; at: Date; label: string | null }>;
  const n = addDroppedByRestart(
    rows.map((r) => ({
      id: r.id,
      bot: "genesisfx" as const,
      accountId: r.accountId,
      accountLabel: r.label ?? "",
      symbol: r.symbol ?? "?",
      side: r.side === "sell" ? ("sell" as const) : ("buy" as const),
      size: r.lots ?? 0,
      entry: r.entry ?? 0,
      stop: r.stop ?? 0,
      target: r.target ?? 0,
      riskAmount: 0,
      currency: "",
      lane: "",
      laneWinRate: 0,
      laneAvgR: null,
      edgeP: null,
      edgeEv: null,
      why: r.message,
      createdAt: new Date(r.at).getTime(),
      expiresAt: new Date(r.at).getTime(),
    })),
  );
  if (n) logger.info(`[approvals] ${n} request${n === 1 ? "" : "s"} were waiting when the server restarted: shown as skipped`);
})().catch(() => undefined);
