// Chart mode: candles + 20/50/100 SMA + the bot's documented entries, stops,
// targets and exits, so admins can watch a trade play out live.
//   Futures: broker candles from TradeLocker (falls back to the free
//            market-data chain, 1H and up), markers from autotrade_events.
//   pump.fun: GeckoTerminal pool candles priced in SOL, markers from the
//             position and its sell events, levels from the exit rules.
// Mounted at /api/admin/chart behind requireAuth + requireAdmin.

import { brokerLevels } from "../services/autotrade/fills.js";
import { livePrice } from "../services/autotrade/livePrices.js";
import { Router, type Request, type Response } from "express";
import { and, asc, desc, eq, gte, inArray } from "drizzle-orm";
import {
  db,
  autotradeAccountsTable,
  autotradeEventsTable,
  cryptoEventsTable,
  cryptoPositionsTable,
  type AutotradeAccount,
  type CryptoPosition,
} from "../lib/db.js";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import { logger } from "../lib/logger.js";
import { clientFor } from "../services/autotrade/runner.js";
import { SYMBOL_SPECS, canonicalSymbol, type CanonSymbol } from "../services/autotrade/symbols.js";
import { hourlyBars } from "../services/marketData.js";
import { getBotMode } from "../services/botMode.js";
import { EXITS } from "../services/crypto/strategy.js";
import {
  CHART_TF_MS,
  aggregateBars,
  chartTf,
  cryptoOverlay,
  futuresOverlay,
  geckoTimeframe,
  parseGeckoOhlcv,
  poolFromLookup,
  smaOverlays,
  type ChartBar,
  type ChartLevel,
  type ChartMarker,
  type ChartTf,
  type OpenFuturesPosition, withLiveBar
} from "../services/chartData.js";

const router = Router();
router.use(requireAuth, requireAdmin);

/** Bars on screen; 100 more than the 100 SMA needs. */
const BARS = 220;
const POLL_MS = 5_000;

interface ChartResponse {
  title: string;
  subtitle: string;
  symbol: string;
  tf: ChartTf;
  tfs: ChartTf[];
  units: string;
  source: string;
  bars: ChartBar[];
  sma: Record<"20" | "50" | "100", Array<number | null>>;
  markers: ChartMarker[];
  levels: ChartLevel[];
  /** A position is open right now. */
  live: boolean;
  lastPrice: number | null;
  pnlText: string | null;
  pollMs: number;
  notes: string[];
  updatedAt: string;
}

function respond(res: Response, base: Omit<ChartResponse, "sma" | "lastPrice" | "pollMs" | "updatedAt">): void {
  const bars = base.bars.slice(-BARS);
  const body: ChartResponse = {
    ...base,
    bars,
    sma: smaOverlays(bars),
    lastPrice: bars.length ? bars[bars.length - 1]!.c : null,
    pollMs: POLL_MS,
    updatedAt: new Date().toISOString(),
  };
  // SMAs need history before the first visible bar; recompute on the full set.
  if (base.bars.length > bars.length) {
    const full = smaOverlays(base.bars);
    const off = base.bars.length - bars.length;
    body.sma = { "20": full["20"].slice(off), "50": full["50"].slice(off), "100": full["100"].slice(off) };
  }
  res.json(body);
}

// ── Futures ──────────────────────────────────────────────────────────────────

const barCache = new Map<string, { at: number; bars: ChartBar[]; source: string }>();

async function futuresBars(sym: CanonSymbol, tf: ChartTf, accounts: AutotradeAccount[]): Promise<{ bars: ChartBar[]; source: string; acct: AutotradeAccount | null; notes: string[] }> {
  const notes: string[] = [];
  const tfMs = CHART_TF_MS[tf];
  // History for the 100 SMA plus the visible window.
  const span = (BARS + 110) * tfMs;
  for (const a of accounts) {
    const key = `${a.id}:${sym}:${tf}`;
    const hit = barCache.get(key);
    if (hit && Date.now() - hit.at < Math.min(POLL_MS - 500, tfMs / 4)) return { bars: hit.bars, source: hit.source, acct: a, notes };
    try {
      const client = clientFor(a);
      const ins = await client.findCanonical(a.brokerAccountId, a.brokerAccNum, sym);
      if (!ins) continue;
      const now = Date.now();
      const bars = await client.getBars(a.brokerAccNum, ins, tf, now - span, now);
      if (bars.length) {
        const source = `GenesisFX ${a.environment} (${a.label})`;
        barCache.set(key, { at: Date.now(), bars, source });
        return { bars, source, acct: a, notes };
      }
    } catch (err) {
      notes.push(`${a.label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // No broker: free data, hourly and up.
  const days = Math.ceil(span / 86_400_000) + 2;
  const r = await hourlyBars(sym, Math.min(days, 400));
  const hourly: ChartBar[] = r.bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
  if (tfMs < 3_600_000) notes.push(`No broker candles; showing 1H from ${r.source}.`);
  const bars = tfMs > 3_600_000 ? aggregateBars(hourly, tfMs) : hourly;
  return { bars, source: r.source, acct: null, notes };
}

// GET /api/admin/chart/futures?symbol=XAUUSD&tf=15m[&account=<id>]
router.get("/futures", async (req: Request, res: Response) => {
  const sym = canonicalSymbol(String(req.query.symbol ?? ""));
  if (!sym) {
    res.status(400).json({ error: "Unknown symbol" });
    return;
  }
  const tf = chartTf(req.query.tf, "15m");
  try {
    const mode = await getBotMode("futures").catch(() => "demo" as const);
    const all = (await db.select().from(autotradeAccountsTable)) as AutotradeAccount[];
    const wanted = typeof req.query.account === "string" ? all.filter((a) => a.id === req.query.account) : [];
    const ordered = [...wanted, ...all.filter((a) => a.environment === mode && !wanted.includes(a)), ...all.filter((a) => a.environment !== mode && !wanted.includes(a))];
    const fb = await futuresBars(sym, tf, ordered);
    const { source, acct, notes } = fb;
    // Live: the forming candle follows the streamed price (in GenesisFX terms).
    const lp = livePrice(sym);
    const bars = lp ? withLiveBar(fb.bars, CHART_TF_MS[tf], lp.price) : fb.bars;
    if (lp && lp.source !== "tradelocker") notes.push(`Live candle from the ${lp.source === "oanda" ? "OANDA" : "CME futures"} stream, adjusted to GenesisFX prices.`);

    // Open positions on that instrument (broker), for live levels.
    const open: OpenFuturesPosition[] = [];
    let pnl = 0;
    let havePnl = false;
    if (acct) {
      try {
        const client = clientFor(acct);
        const ins = await client.findCanonical(acct.brokerAccountId, acct.brokerAccNum, sym);
        const positions = ins ? (await client.getPositions(acct.brokerAccountId, acct.brokerAccNum)).filter((p) => p.tradableInstrumentId === ins.tradableInstrumentId) : [];
        // The broker's own stop and target per position (not the bot's last order for the symbol).
        const orders = positions.length ? await client.getOpenOrders(acct.brokerAccountId, acct.brokerAccNum).catch(() => null) : null;
        if (positions.length && !orders) notes.push("Couldn't read the broker's stop and target orders; levels shown from the bot's orders.");
        for (const p of positions) {
          const lv = orders ? brokerLevels(p, orders) : null;
          open.push({ side: /sell|short/i.test(p.side) ? "short" : "long", qty: p.qty, avgPrice: p.avgPrice, unrealizedPl: p.unrealizedPl, ...(lv ? { stop: lv.stop, target: lv.target } : {}) });
          if (p.unrealizedPl !== null) {
            pnl += p.unrealizedPl;
            havePnl = true;
          }
        }
      } catch (err) {
        notes.push(`Positions: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const from = new Date((bars[0]?.t ?? Date.now() - BARS * CHART_TF_MS[tf]) - CHART_TF_MS[tf]);
    const evRows = await db
      .select()
      .from(autotradeEventsTable)
      .where(and(
        eq(autotradeEventsTable.symbol, sym),
        inArray(autotradeEventsTable.kind, ["order_placed", "flatten", "position_closed", "trail"]),
        gte(autotradeEventsTable.createdAt, from),
        ...(acct ? [eq(autotradeEventsTable.accountId, acct.id)] : []),
      ))
      .orderBy(asc(autotradeEventsTable.createdAt))
      .limit(200);
    const overlay = futuresOverlay(
      evRows.map((e) => ({ kind: e.kind, side: e.side, lots: e.lots, entryPrice: e.entryPrice, stopLoss: e.stopLoss, takeProfit: e.takeProfit, message: e.message, createdAt: e.createdAt.getTime() })),
      open,
      bars,
    );
    if (!overlay.markers.length) notes.push("No bot entries on this chart window yet.");

    respond(res, {
      title: `${SYMBOL_SPECS[sym].label} (${sym})`,
      subtitle: acct ? `${acct.label}${acct.environment === "live" ? " · LIVE" : " · demo"}` : "No broker account; free data",
      symbol: sym,
      tf,
      tfs: acct ? ["1m", "5m", "15m", "1H", "4H", "1D"] : ["1H", "4H", "1D"],
      units: SYMBOL_SPECS[sym].quoteCurrency,
      source,
      bars,
      markers: overlay.markers,
      levels: overlay.levels,
      live: open.length > 0,
      pnlText: havePnl ? `${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} ${acct?.currency ?? "USD"} open` : null,
      notes,
    });
  } catch (err) {
    logger.warn({ err, sym, tf }, "[chart] futures failed");
    res.status(502).json({ error: err instanceof Error ? err.message : "Chart data unavailable" });
  }
});

// ── pump.fun ─────────────────────────────────────────────────────────────────

const GECKO = "https://api.geckoterminal.com/api/v2";
const poolCache = new Map<string, string>();
const geckoCache = new Map<string, { at: number; bars: ChartBar[] }>();
// GeckoTerminal's public API allows ~30 calls/min; keep well under it.
let geckoCalls: number[] = [];

async function getJson(url: string): Promise<unknown> {
  if (url.startsWith(GECKO)) {
    const now = Date.now();
    geckoCalls = geckoCalls.filter((t) => now - t < 60_000);
    if (geckoCalls.length >= 25) throw new Error("GeckoTerminal rate limit; try again in a few seconds");
    geckoCalls.push(now);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const r = await fetch(url, { headers: { accept: "application/json" }, signal: ctrl.signal });
    if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

async function poolFor(pos: CryptoPosition): Promise<string | null> {
  const meta = (pos.meta ?? {}) as Record<string, unknown>;
  const known = typeof meta.pairAddress === "string" ? meta.pairAddress : poolCache.get(pos.mint);
  if (known) return known;
  let pool: string | null = null;
  try {
    pool = poolFromLookup(await getJson(`${GECKO}/networks/solana/tokens/${pos.mint}/pools?page=1`));
  } catch {
    pool = null;
  }
  if (!pool) {
    try {
      pool = poolFromLookup(await getJson(`https://api.dexscreener.com/latest/dex/tokens/${pos.mint}`));
    } catch {
      pool = null;
    }
  }
  if (pool) {
    poolCache.set(pos.mint, pool);
    await db
      .update(cryptoPositionsTable)
      .set({ meta: { ...meta, pairAddress: pool } })
      .where(eq(cryptoPositionsTable.id, pos.id))
      .catch(() => undefined);
  }
  return pool;
}

async function geckoBars(pool: string, mint: string, tf: ChartTf): Promise<ChartBar[]> {
  const key = `${pool}:${tf}`;
  const hit = geckoCache.get(key);
  if (hit && Date.now() - hit.at < Math.max(POLL_MS * 2, Math.min(60_000, CHART_TF_MS[tf] / 6))) return hit.bars;
  const g = geckoTimeframe(tf);
  // currency=token prices the coin in the pool's other side (SOL for pump.fun pools).
  const url = `${GECKO}/networks/solana/pools/${pool}/ohlcv/${g.timeframe}?aggregate=${g.aggregate}&limit=${BARS + 110}&currency=token&token=${mint}`;
  try {
    const bars = parseGeckoOhlcv(await getJson(url));
    geckoCache.set(key, { at: Date.now(), bars });
    return bars;
  } catch (err) {
    if (hit) return hit.bars;
    throw err;
  }
}

// GET /api/admin/chart/crypto/:id?tf=1m
router.get("/crypto/:id", async (req: Request, res: Response) => {
  const tf = chartTf(req.query.tf, "1m");
  const [pos] = (await db.select().from(cryptoPositionsTable).where(eq(cryptoPositionsTable.id, String(req.params.id))).limit(1)) as CryptoPosition[];
  if (!pos) {
    res.status(404).json({ error: "Position not found" });
    return;
  }
  const notes: string[] = [];
  let bars: ChartBar[] = [];
  let source = "GeckoTerminal";
  try {
    const pool = await poolFor(pos);
    if (pool) bars = await geckoBars(pool, pos.mint, tf);
    else notes.push("No DEX pool indexed for this coin yet (still early on the bonding curve).");
  } catch (err) {
    notes.push(`Candles: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!bars.length) {
    // Fall back to what the bot recorded so the trade is still visible.
    source = "bot record (no candles)";
    const t0 = Math.floor(pos.openedAt.getTime() / CHART_TF_MS[tf]) * CHART_TF_MS[tf];
    const t1 = Math.floor((pos.closedAt?.getTime() ?? Date.now()) / CHART_TF_MS[tf]) * CHART_TF_MS[tf];
    bars = [{ t: t0, o: pos.entryPriceSol, h: Math.max(pos.entryPriceSol, pos.highPriceSol), l: Math.min(pos.entryPriceSol, pos.lastPriceSol), c: pos.entryPriceSol }];
    if (t1 > t0) bars.push({ t: t1, o: pos.entryPriceSol, h: pos.highPriceSol, l: pos.lastPriceSol, c: pos.lastPriceSol });
  }

  const sells = await db
    .select()
    .from(cryptoEventsTable)
    .where(and(eq(cryptoEventsTable.mint, pos.mint), eq(cryptoEventsTable.kind, "sell"), gte(cryptoEventsTable.createdAt, pos.openedAt)))
    .orderBy(desc(cryptoEventsTable.createdAt))
    .limit(20);
  const rule = EXITS[pos.strategy as keyof typeof EXITS] ?? EXITS.new_launch;
  const overlay = cryptoOverlay(
    {
      status: pos.status,
      entryPriceSol: pos.entryPriceSol,
      highPriceSol: pos.highPriceSol,
      lastPriceSol: pos.lastPriceSol,
      tp1Done: pos.tp1Done,
      openedAt: pos.openedAt.getTime(),
      closedAt: pos.closedAt?.getTime() ?? null,
      exitReason: pos.exitReason,
    },
    rule,
    sells.map((s) => {
      const p = (s.payload ?? {}) as Record<string, unknown>;
      return { createdAt: s.createdAt.getTime(), message: s.message, priceSol: typeof p.priceSol === "number" ? p.priceSol : null };
    }),
    bars,
  );
  // Live price from the bot beats a still-forming candle.
  if (pos.status === "open" && bars.length && source !== "bot record (no candles)") {
    const last = bars[bars.length - 1]!;
    if (Date.now() - last.t < CHART_TF_MS[tf] * 2) {
      last.c = pos.lastPriceSol;
      last.h = Math.max(last.h, last.c);
      last.l = Math.min(last.l, last.c);
    }
  }
  const pnlPct = pos.entryPriceSol > 0 ? (pos.lastPriceSol / pos.entryPriceSol - 1) * 100 : 0;
  respond(res, {
    title: `${pos.symbol} · ${pos.name}`,
    subtitle: `Crypto ${pos.mode === "live" ? "LIVE" : "paper"} · ${pos.strategy.replace("_", " ")} · ${pos.status}`,
    symbol: pos.symbol,
    tf,
    tfs: ["1m", "5m", "15m", "1H", "4H"],
    units: "SOL",
    source,
    bars,
    markers: overlay.markers,
    levels: overlay.levels,
    live: pos.status === "open",
    pnlText: pos.status === "open" ? `${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}% open` : pos.exitReason ? `Closed: ${pos.exitReason}` : "Closed",
    notes,
  });
});

export default router;
