// Study of the owner's hand trades (Dec 14). Once a day (and ~4 minutes after boot):
// reads each GenesisFX account's TradeLocker history (90 days), keeps the closed
// positions the bot didn't open, reads the 5m setup at each entry (manualSetup.ts),
// ranks the setups by how often the owner trades them, and hands the trades that a
// bot playbook's signal matched to lane grading as evidence (training).

import { and, eq, inArray } from "drizzle-orm";
import { autotradeAccountsTable, autotradeEventsTable, db, type AutotradeAccount } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { closedPositions, fillPnl } from "./fills.js";
import { setManualStudy, type ManualStudy } from "./manualEvidence.js";
import { laneEvidence, readSetup, summarizeSetups, type HandTrade } from "./manualSetup.js";
import { clientFor, logEvent } from "./runner.js";
import { resolveInstrument } from "./execution.js";
import { closedBars } from "./strategy.js";
import { canonicalSymbol } from "./symbols.js";

const DAYS = 90;
const M5 = 300_000;
let running = false;
let timer: ReturnType<typeof setInterval> | null = null;

export function startManualStudy(): void {
  if (timer) return;
  setTimeout(() => void runManualStudy().catch((err) => logger.warn(`[study] ${err instanceof Error ? err.message : String(err)}`)), 4 * 60_000).unref?.();
  timer = setInterval(() => void runManualStudy().catch((err) => logger.warn(`[study] ${err instanceof Error ? err.message : String(err)}`)), 24 * 3_600_000);
  timer.unref?.();
}

export async function runManualStudy(): Promise<ManualStudy | null> {
  if (running) return null;
  running = true;
  try {
    const now = Date.now();
    const accounts = ((await db.select().from(autotradeAccountsTable)) as AutotradeAccount[]).filter(
      (a) => a.provider === "tradelocker" && !(a as { propFirm?: string | null }).propFirm,
    );
    const trades: HandTrade[] = [];
    for (const acct of accounts) {
      const client = clientFor(acct);
      const history = await client.getOrdersHistory(acct.brokerAccountId, acct.brokerAccNum, { from: now - DAYS * 86_400_000, to: now }).catch(() => null);
      if (!history) continue;
      const closed = closedPositions(history).filter((c) => c.closedAt !== null);
      if (!closed.length) continue;
      // The bot's own orders: anything else was opened by hand.
      const openIds = closed.flatMap((c) => history.filter((o) => o.positionId === c.positionId && o.isOpen === true).map((o) => o.id));
      const botIds = new Set<string>();
      for (let k = 0; k < openIds.length; k += 500) {
        const rows = (await db
          .select({ id: autotradeEventsTable.brokerOrderId })
          .from(autotradeEventsTable)
          .where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "order_placed"), inArray(autotradeEventsTable.brokerOrderId, openIds.slice(k, k + 500))))) as Array<{ id: string | null }>;
        for (const r of rows) if (r.id) botIds.add(r.id);
      }
      const instruments = await client.getInstruments(acct.brokerAccountId, acct.brokerAccNum);
      const hand = closed
        .filter((c) => !history.some((o) => o.positionId === c.positionId && o.isOpen === true && botIds.has(o.id)))
        .map((c) => ({ c, sym: canonicalSymbol(instruments.find((i) => i.tradableInstrumentId === c.tradableInstrumentId)?.name ?? "") }))
        .filter((x): x is { c: (typeof closed)[number]; sym: NonNullable<typeof x.sym> } => !!x.sym && x.c.openedAt !== null);
      // One symbol at a time: 5m bars from 10 days before its first hand trade to its last.
      const bySym = new Map<string, typeof hand>();
      for (const h of hand) (bySym.get(h.sym) ?? bySym.set(h.sym, []).get(h.sym)!).push(h);
      for (const [sym, list] of bySym) {
        const inst = await resolveInstrument(client, acct, sym).catch(() => null);
        if (!inst) continue;
        const from = Math.min(...list.map((h) => h.c.openedAt!)) - 10 * 86_400_000;
        const to = Math.max(...list.map((h) => h.c.openedAt!));
        const bars = closedBars(await client.getBarsRange(acct.brokerAccNum, inst.ins, "5m", M5, from, to).catch(() => []), M5, to);
        for (const h of list) {
          await new Promise((r) => setImmediate(r));
          // Bars closed before the entry.
          let end = bars.length - 1;
          while (end >= 0 && bars[end]!.t + M5 > h.c.openedAt!) end--;
          if (end < 120) continue;
          const side = /sell|short/i.test(h.c.side) ? "sell" : "buy";
          const setup = readSetup(bars.slice(Math.max(0, end - 3000), end + 1), side, sym);
          if (!setup) continue;
          const pnl = fillPnl({ side: h.c.side, entry: h.c.entry, exit: h.c.exit, qty: h.c.qty, contractSize: inst.contractSize, quoteToAccount: inst.quoteToAccount });
          trades.push({ symbol: sym, side, entry: h.c.entry, exit: h.c.exit, openedAt: h.c.openedAt!, closedAt: h.c.closedAt, pnl: Number(pnl.toFixed(2)), setup });
        }
      }
    }
    trades.sort((x, y) => x.openedAt - y.openedAt);
    const setups = summarizeSetups(trades);
    const study: ManualStudy = {
      at: new Date(now).toISOString(),
      days: DAYS,
      accounts: accounts.map((a) => a.label),
      handTrades: trades.length,
      setups,
      evidence: Object.fromEntries(laneEvidence(trades)),
    };
    setManualStudy(study);
    const fmt = (s: (typeof setups)[number]) =>
      `${s.signature}: ${s.count} trades, ${Math.round(s.winRate * 100)}% wins, ${s.avgAtr >= 0 ? "+" : ""}${s.avgAtr.toFixed(2)} ATR avg, ${s.pnl >= 0 ? "+" : ""}${s.pnl.toFixed(2)} USD; ` +
      `${s.sides.buy} long / ${s.sides.sell} short; markets ${s.symbols.map(([k, n]) => `${k}×${n}`).join(" ")}` +
      `${s.candles.length ? `; candles ${s.candles.map(([k, n]) => `${k}×${n}`).join(" ")}` : ""}` +
      `${s.playbooks.length ? `; bot lanes that agreed ${s.playbooks.map(([k, n]) => `${k}×${n}`).join(" ")}` : ""}`;
    const msg = `Hand-trade study (${DAYS} days, ${trades.length} trades opened by hand). Most frequent setups: ${setups.slice(0, 5).map((s, k) => `${k + 1}) ${fmt(s)}`).join(" | ") || "none"}`;
    logger.info(`[study] ${msg}`);
    if (accounts[0]) await logEvent({ accountId: accounts[0].id, kind: "settings", message: msg.slice(0, 4000) });
    return study;
  } finally {
    running = false;
  }
}
