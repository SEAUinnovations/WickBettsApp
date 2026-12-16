// The admin push / email for a LIVE trade waiting for approval (tradeApprovals.ts).
import { notifyAdmins } from "../../utils/adminAlerts.js";
import { setApprovalNotifier } from "./tradeApprovals.js";

setApprovalNotifier((t, key) => {
  const mins = Math.round((t.expiresAt - t.createdAt) / 60_000);
  notifyAdmins({
    level: "warning",
    title: `Approve LIVE ${t.side.toUpperCase()} ${t.symbol}?`,
    body: `${t.lane} wins ${Math.round(t.laneWinRate * 100)}% of the time${t.laneAvgR !== null ? ` (${t.laneAvgR >= 0 ? "+" : ""}${t.laneAvgR.toFixed(2)}R a trade)` : ""}, so it asks first. ${t.size} @ ~${t.entry}, stop ${t.stop}, target ${t.target}, risking ~${t.riskAmount.toFixed(2)} ${t.currency}.${t.edgeP !== null ? ` Equation: ${Math.round(t.edgeP * 100)}% win odds, EV ${t.edgeEv !== null ? `${t.edgeEv >= 0 ? "+" : ""}${t.edgeEv.toFixed(2)}R` : "—"}.` : ""} Open the bot panel to approve (${mins} min).`,
    details: [t.why],
    live: true,
    dedupeKey: `approve:${key}`,
  });
});
