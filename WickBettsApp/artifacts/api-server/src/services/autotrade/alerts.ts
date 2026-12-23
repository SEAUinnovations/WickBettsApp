// Which auto-trader events alert the admins, and how loudly.
// Pure mapping; delivery is utils/adminAlerts.ts (push + email, de-duplicated),
// called from runner.ts's logEvent.
//
//   critical  daily loss limit hit, close-all failed, bot unable to trade for 15+ min,
//             a stop enforced by the bot / a missing broker stop fixed / protection failed
//   warning   order rejected/failed, new error, live trading armed, market data down
//   info      order placed, trade closed (estimate), real fill that differs, positions flattened, bot on/off, restart, daily brief
// Orders carry the full trade plan (entry, stop, targets, R:R, risk, biases,
// analyst view) and are always emailed. Demo orders alert too unless
// AUTOTRADE_ALERT_DEMO_ORDERS=false.

import type { AdminAlert } from "../../utils/adminAlerts.js";
import type { AutotradeAccount } from "../../lib/db.js";
import { orderPlanSections, orderPushBody, type TradePlan } from "./tradePlan.js";

export interface AlertableEvent {
  kind: string;
  symbol?: string | null;
  side?: string | null;
  lots?: number | null;
  entryPrice?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
  message: string;
  /** Full plan for order events (built by the runner). */
  plan?: TradePlan | null;
}

/** Pure mapping from an event to an alert (or null). Exported for tests. */
/** The alert for an account event, tagged with the account so its notifications switch applies. */
export function alertFor(e: AlertableEvent, acct: Pick<AutotradeAccount, "id" | "label" | "environment">): AdminAlert | null {
  const alert = alertForEvent(e, acct);
  return alert ? { ...alert, accountId: acct.id } : null;
}

function alertForEvent(e: AlertableEvent, acct: Pick<AutotradeAccount, "id" | "label" | "environment">): AdminAlert | null {
  const live = acct.environment === "live";
  const where = `${acct.label}${live ? " (LIVE)" : " (demo)"}`;
  const sym = e.symbol ? `${e.symbol} ` : "";
  switch (e.kind) {
    case "order_placed": {
      if (!live && process.env.AUTOTRADE_ALERT_DEMO_ORDERS === "false") return null;
      return {
        level: "info",
        title: `${live ? "LIVE " : "Demo "}${(e.side ?? "").toUpperCase()} ${e.lots ?? ""} ${e.symbol ?? ""}`.replace(/\s+/g, " ").trim(),
        body: e.plan
          ? `${where}: ${orderPushBody(e.plan)}`
          : e.message.startsWith("[prop ")
            ? // The prop bot's message is the full preview: entry, stop, trail, target.
              `${where}: ${e.message.replace(/^\[prop [^\]]*\] /, "").split(" · ").slice(0, 5).join(" · ")}`
            : `${where}: entry ~${e.entryPrice ?? "?"}, stop ${e.stopLoss ?? "?"}, target ${e.takeProfit ?? "?"}`,
        details: [e.message],
        sections: e.plan ? orderPlanSections(e.plan) : undefined,
        email: true,
        ...(live ? { live: true } : { digest: true }),
        dedupeKey: `order:${acct.id}:${e.symbol}:${e.entryPrice}`,
      };
    }
    case "position_closed": {
      if (!live && process.env.AUTOTRADE_ALERT_DEMO_ORDERS === "false") return null;
      // GenesisFX writes "…: -1.00R, -12.34 USD"; Tradovate writes "…, −$5.00 …".
      const won = !/: -\d|−\$/.test(e.message);
      return {
        level: "info",
        title: `${live ? "LIVE " : "Demo "}closed ${e.symbol ?? ""}${won ? "" : " (loss)"}`.replace(/\s+/g, " ").trim(),
        body: `${where}: ${e.message}`,
        email: true,
        ...(live ? { live: true } : { digest: true }),
        dedupeKey: `closed:${acct.id}:${e.symbol}:${e.message.slice(0, 80)}`,
      };
    }
    // The broker's real result, only when it changes the picture the close alert gave: a win that
    // was a loss (or the reverse), or $5+ off.
    case "fill": {
      if (!live && process.env.AUTOTRADE_ALERT_DEMO_ORDERS === "false") return null;
      const m = /lots: ([+-][\d.]+) \(bot had ([+-][\d.]+)\)/.exec(e.message);
      if (!m) return null;
      const [real, est] = [Number(m[1]), Number(m[2])];
      const flipped = real > 0 !== est > 0 && Math.abs(real - est) >= 0.5;
      if (!flipped && Math.abs(real - est) < 5) return null;
      const money = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;
      return {
        level: "info",
        title: `${live ? "LIVE " : "Demo "}${sym}real result: ${money(real)}`,
        body: `${where}: the close alert estimated ${money(est)}; the broker's fills make it ${money(real)}. ${e.message}`,
        email: true,
        ...(live ? { live: true } : { digest: true }),
        dedupeKey: `fill:${acct.id}:${e.symbol}:${e.message.slice(0, 80)}`,
      };
    }
    // Position protection (runner.ts trailOpenPositions): loud, because each one means a stop wasn't where it should be.
    case "stop_enforced":
      return {
        level: "critical",
        title: `${live ? "LIVE " : ""}Stop enforced: ${sym}closed at market`.replace(/\s+/g, " ").trim(),
        body: `${where}: ${e.message}`,
        email: true,
        ...(live ? { live: true } : {}),
        dedupeKey: `stop_enforced:${acct.id}:${e.symbol}:${e.stopLoss}`,
      };
    case "stop_set":
      return {
        level: "critical",
        title: `${live ? "LIVE " : ""}Missing stop fixed: ${sym}`.trim(),
        body: `${where}: ${e.message}`,
        email: true,
        dedupeKey: `stop_set:${acct.id}:${e.symbol}:${e.stopLoss}`,
      };
    case "stop_adopted":
      return {
        level: "warning",
        title: `Unmanaged position protected: ${sym}`.trim(),
        body: `${where}: ${e.message}`,
        email: true,
        dedupeKey: `stop_adopted:${acct.id}:${e.symbol}:${e.stopLoss}`,
      };
    // Sprint (sprint.ts): graduations and daily stops.
    case "sprint":
      return {
        level: "info",
        title: /graduated/.test(e.message) ? "Sprint graduated: back to normal risk" : "Sprint: done for the day",
        body: `${where}: ${e.message}`,
        email: /graduated/.test(e.message),
        dedupeKey: `sprint:${acct.id}:${e.message.slice(0, 60)}`,
      };
    // Small account mode (smallAccount.ts): a whole session went by without a bot trade.
    case "no_trade_session":
      return {
        level: "warning",
        title: `${live ? "LIVE " : ""}No bot trade last session`,
        body: `${where}: ${e.message}`,
        email: true,
        ...(live ? { live: true } : {}),
        dedupeKey: `no_trade_session:${acct.id}:${e.message.slice(0, 60)}`,
      };
    case "hand_no_stop":
      return {
        level: "warning",
        title: `${live ? "LIVE " : ""}Your ${sym}trade has no stop`.replace(/\s+/g, " ").trim(),
        body: `${where}: ${e.message}`,
        email: true,
        ...(live ? { live: true } : {}),
        dedupeKey: `hand_no_stop:${acct.id}:${e.symbol}:${e.entryPrice}`,
      };
    case "hand_lockout":
      return {
        level: "critical",
        title: `${live ? "LIVE " : ""}Hand-trade limit reached: trade closed`,
        body: `${where}: ${e.message}`,
        email: true,
        ...(live ? { live: true } : {}),
        dedupeKey: `hand_lockout:${acct.id}:${e.message}`,
      };
    case "hand_stop_set":
      return {
        level: "warning",
        title: `${live ? "LIVE " : ""}Safety stop added to your ${sym}trade`.replace(/\s+/g, " ").trim(),
        body: `${where}: ${e.message}`,
        email: true,
        dedupeKey: `hand_stop_set:${acct.id}:${e.symbol}:${e.stopLoss}`,
      };
    case "protect_failed":
      return {
        level: "critical",
        title: `${live ? "LIVE " : ""}Position protection FAILED: ${sym}check the broker now`.replace(/\s+/g, " ").trim(),
        body: `${where}: ${e.message}`,
        email: true,
        ...(live ? { live: true } : {}),
        dedupeKey: `protect_failed:${acct.id}:${e.symbol}:${e.message.slice(0, 60)}`,
      };
    case "goal_request":
      return {
        level: "warning",
        title: "Weekly goal: permission to raise risk?",
        body: `${where}: ${e.message}`,
        email: true,
        dedupeKey: `goal_request:${acct.id}:${e.message.slice(0, 60)}`,
      };
    case "goal_met":
      return { level: "info", title: "Weekly goal met", body: `${where}: ${e.message}`, email: true, dedupeKey: `goal_met:${acct.id}` };
    case "suggestion":
      return {
        level: "info",
        title: `Trade suggestion: ${(e.side ?? "").toUpperCase()} ${e.symbol ?? ""}`.replace(/\s+/g, " ").trim(),
        body: `${where}: ${e.message}`,
        dedupeKey: `suggestion:${acct.id}:${e.symbol}:${e.side}:${e.entryPrice}`,
      };
    case "order_failed":
      return {
        level: "warning",
        title: `Order failed: ${sym}${e.side ?? ""}`.trim(),
        body: `${where}: ${e.message}`,
        details: e.plan ? ["The order was not placed. This was the plan:"] : undefined,
        sections: e.plan ? orderPlanSections(e.plan) : undefined,
        dedupeKey: `order_failed:${acct.id}:${e.symbol}:${e.message}`,
      };
    case "halt":
      if (/(daily|session) loss/i.test(e.message)) {
        return {
          level: "critical",
          title: "Session loss limit hit: bot halted",
          body: `${where}: ${e.message}. All positions are being closed. The bot stays halted for the rest of this session and starts fresh when the next session opens (or clear it yourself).`,
          dedupeKey: `halt:${acct.id}`,
        };
      }
      return { level: "info", title: "Bot stopped", body: `${where}: ${e.message}`, dedupeKey: `halt:${acct.id}:${e.message}` };
    case "flatten":
      return { level: "info", title: "Positions closed", body: `${where}: ${e.message}`, dedupeKey: `flatten:${acct.id}` };
    case "resume":
      if (/LIVE/.test(e.message)) {
        return { level: "warning", title: "Live trading armed", body: `${where}: the bot is now placing real-money orders.`, dedupeKey: `live:${acct.id}` };
      }
      return { level: "info", title: "Bot resumed", body: `${where}: ${e.message}`, dedupeKey: `resume:${acct.id}:${e.message}` };
    case "error":
      if (/close-all failed/i.test(e.message)) {
        return {
          level: "critical",
          title: "Close-all FAILED: check positions now",
          body: `${where}: ${e.message}`,
          dedupeKey: `closeall:${acct.id}`,
        };
      }
      return { level: "warning", title: "Auto-trader error", body: `${where}: ${e.message}`, dedupeKey: `error:${acct.id}:${e.message}` };
    default:
      return null;
  }
}
