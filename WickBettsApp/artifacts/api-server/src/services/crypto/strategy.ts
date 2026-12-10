// Crypto specialist rules (pure; tested in strategy.test.ts).
//
// Two playbooks for pump.fun tokens:
//   new_launch  minutes-old tokens still on the bonding curve, bought only
//               when early buying is broad and accelerating, sold fast
//   trending    graduated tokens on PumpSwap/Raydium with real liquidity and
//               continuing buy pressure, held longer with wider room
// Most pump.fun tokens go to zero; these filters skip the large majority and
// every position has a hard stop and a time stop.

import type { DexPair } from "./dexscreener.js";
import { bondingPct, reservesFromPrice } from "./curve.js";

export type CryptoStrategy = "new_launch" | "trending";

export interface Screen {
  ok: boolean;
  score: number;
  /** Why it passed (for the activity log and alert). */
  reasons: string[];
  /** First failed check, when it didn't. */
  reject: string | null;
}

// v2 (Dec 2026): loosened to common trader setups. The v1 rules screened
// thousands of coins a day and passed none, so the bot sat out days when
// memecoins made money. Safety checks (creator buy, chasing, liquidity vs
// market cap, rumor fact-check, smart-money and risk limits) stay.
//   - Launch play now covers the curve's "final stretch" (to 92%, up to 60 min).
//   - Momentum: flat-or-up in 5m with buyers ahead, instead of +5% and 1.3x.
//   - Migrated/trending: $10k+ liquidity and liquidity >= 10% of market cap
//     (DEXTools' "10% rule"), $50k+ market cap, $10k+ 1h volume.
export const NEW_LAUNCH = {
  minAgeMin: 2,
  maxAgeMin: 60,
  minBondingPct: 8,
  maxBondingPct: 92,
  minBuysM5: 12,
  minBuySellRatio: 1.1,
  minVolumeM5Usd: 1_500,
  minChangeM5: 0,
  maxChangeM5: 200,
  minMarketCapUsd: 5_000,
  maxMarketCapUsd: 80_000,
  maxCreatorBuySol: 3,
} as const;

export const TRENDING = {
  minAgeMin: 10,
  minLiquidityUsd: 10_000,
  /** Liquidity must be at least this share of market cap (exit slippage). */
  minLiquidityToMcap: 0.1,
  minMarketCapUsd: 50_000,
  maxMarketCapUsd: 25_000_000,
  minVolumeH1Usd: 10_000,
  minBuysH1: 50,
  minBuySellRatioM5: 1.05,
  minChangeH1: 0,
  maxChangeH1: 200,
  /** 5m may dip a little (a pullback is an entry), not dump. */
  minChangeM5: -5,
  minChangeH6: -40,
} as const;

const ratio = (b: number, s: number) => (s > 0 ? b / s : b > 0 ? b : 0);

/** Bonding-curve progress implied by a curve price. */
export function curveProgressFromPrice(priceSol: number): number {
  return bondingPct(reservesFromPrice(priceSol).vTokens);
}

export function screenNewLaunch(
  pair: DexPair,
  launch: { at: number; initialBuySol: number },
  now: number,
): Screen {
  const reasons: string[] = [];
  const fail = (reject: string): Screen => ({ ok: false, score: 0, reasons, reject });
  const ageMin = (now - launch.at) / 60_000;
  const R = NEW_LAUNCH;
  if (ageMin < R.minAgeMin) return fail(`too new (${ageMin.toFixed(1)} min)`);
  if (ageMin > R.maxAgeMin) return fail(`too old for a launch play (${ageMin.toFixed(0)} min)`);
  const progress = curveProgressFromPrice(pair.priceNative);
  if (progress < R.minBondingPct) return fail(`curve only ${progress}% filled`);
  if (progress > R.maxBondingPct) return fail(`curve ${progress}% filled: late`);
  if (launch.initialBuySol > R.maxCreatorBuySol) return fail(`creator bought ${launch.initialBuySol.toFixed(2)} SOL at launch`);
  const { buys, sells } = pair.txns.m5;
  if (buys < R.minBuysM5) return fail(`only ${buys} buys in 5m`);
  const br = ratio(buys, sells);
  if (br < R.minBuySellRatio) return fail(`buys/sells ${br.toFixed(2)} in 5m`);
  if (pair.volume.m5 < R.minVolumeM5Usd) return fail(`5m volume $${Math.round(pair.volume.m5)}`);
  if (pair.priceChange.m5 < R.minChangeM5) return fail(`5m change ${pair.priceChange.m5}%`);
  if (pair.priceChange.m5 > R.maxChangeM5) return fail(`already up ${pair.priceChange.m5}% in 5m: chasing`);
  const mc = pair.marketCap ?? 0;
  if (mc < R.minMarketCapUsd || mc > R.maxMarketCapUsd) return fail(`market cap $${Math.round(mc)}`);

  reasons.push(
    `${buys} buys vs ${sells} sells in 5m`,
    `curve ${progress}% filled at ${ageMin.toFixed(0)} min`,
    `5m +${pair.priceChange.m5.toFixed(0)}% on $${Math.round(pair.volume.m5).toLocaleString("en-US")}`,
  );
  if (pair.socials + pair.websites > 0) reasons.push("has socials/website");
  // 0–1: breadth of buying, buy pressure, room left on the curve, socials.
  const score = Math.min(
    1,
    0.3 * Math.min(1, buys / 80) + 0.3 * Math.min(1, (br - 1) / 2) + 0.25 * (1 - progress / 100) + 0.15 * (pair.socials + pair.websites > 0 ? 1 : 0),
  );
  return { ok: true, score, reasons, reject: null };
}

export function screenTrending(pair: DexPair, now: number): Screen {
  const reasons: string[] = [];
  const fail = (reject: string): Screen => ({ ok: false, score: 0, reasons, reject });
  const R = TRENDING;
  if (pair.dexId === "pumpfun") return fail("still on the bonding curve");
  const ageMin = pair.pairCreatedAt ? (now - pair.pairCreatedAt) / 60_000 : Infinity;
  if (ageMin < R.minAgeMin) return fail(`pool only ${ageMin.toFixed(0)} min old`);
  const liq = pair.liquidityUsd ?? 0;
  if (liq < R.minLiquidityUsd) return fail(`liquidity $${Math.round(liq)}`);
  const mc = pair.marketCap ?? 0;
  if (mc < R.minMarketCapUsd || mc > R.maxMarketCapUsd) return fail(`market cap $${Math.round(mc)}`);
  if (mc > 0 && liq / mc < R.minLiquidityToMcap) return fail(`liquidity only ${((liq / mc) * 100).toFixed(1)}% of market cap`);
  if (pair.volume.h1 < R.minVolumeH1Usd) return fail(`1h volume $${Math.round(pair.volume.h1)}`);
  if (pair.txns.h1.buys < R.minBuysH1) return fail(`only ${pair.txns.h1.buys} buys in 1h`);
  const br = ratio(pair.txns.m5.buys, pair.txns.m5.sells);
  if (br < R.minBuySellRatioM5) return fail(`5m buys/sells ${br.toFixed(2)}`);
  if (pair.priceChange.h1 < R.minChangeH1) return fail(`1h change ${pair.priceChange.h1}%`);
  if (pair.priceChange.h1 > R.maxChangeH1) return fail(`already up ${pair.priceChange.h1}% in 1h: chasing`);
  if (pair.priceChange.m5 < R.minChangeM5) return fail(`fading in the last 5m (${pair.priceChange.m5}%)`);
  if (pair.priceChange.h6 < R.minChangeH6) return fail(`down ${pair.priceChange.h6}% over 6h`);

  reasons.push(
    `liquidity $${Math.round(liq).toLocaleString("en-US")}, mcap $${Math.round(mc).toLocaleString("en-US")}`,
    `1h +${pair.priceChange.h1.toFixed(0)}% on $${Math.round(pair.volume.h1).toLocaleString("en-US")}`,
    `5m buys/sells ${br.toFixed(2)}`,
  );
  const score = Math.min(
    1,
    0.35 * Math.min(1, liq / 200_000) + 0.25 * Math.min(1, pair.volume.h1 / 300_000) + 0.25 * Math.min(1, (br - 1) / 1.5) + 0.15 * (pair.boosts > 0 || pair.socials > 0 ? 1 : 0),
  );
  return { ok: true, score, reasons, reject: null };
}

// ── Exits ────────────────────────────────────────────────────────────────────

export const EXITS: Record<CryptoStrategy, {
  /** Take part profit at +tp1Pct, selling tp1SellPct of the position. */
  tp1Pct: number;
  tp1SellPct: number;
  /** Sell the rest at +tp2Pct. */
  tp2Pct: number;
  /** Hard stop below entry. */
  stopPct: number;
  /** After TP1: sell the rest if price falls this far from its high. */
  trailPct: number;
  /** Sell if not up at least timeStopMinGainPct after this long. */
  timeStopMin: number;
  timeStopMinGainPct: number;
  /** Sell regardless after this long. */
  maxHoldMin: number;
  /** Once up this much, the stop moves to break-even (a winner can't turn into a loss). */
  breakevenAfterPct: number;
  /**
   * Where the "break-even" stop actually sits, in % above entry. Round-trip
   * costs (fees + exit slippage) are several percent, so a stop at +1% closes
   * red after costs; this keeps a real profit instead.
   */
  breakevenFloorPct: number;
}> = {
  // v3 (Dec 2026): paper results showed winners reaching +40–56% and closing red,
  // so the first target is earlier and the stop goes to break-even at +20%.
  // v4 (Dec 2026): the break-even stop sat at +1%, below round-trip costs, so
  // every "break-even" exit lost 5–7%. It now locks in a profit above costs.
  // Trending also takes its first half sooner (+20%) and arms the floor at +15%.
  new_launch: { tp1Pct: 35, tp1SellPct: 50, tp2Pct: 120, stopPct: 20, trailPct: 25, timeStopMin: 20, timeStopMinGainPct: 10, maxHoldMin: 120, breakevenAfterPct: 20, breakevenFloorPct: 8 },
  trending: { tp1Pct: 20, tp1SellPct: 50, tp2Pct: 70, stopPct: 12, trailPct: 18, timeStopMin: 240, timeStopMinGainPct: 5, maxHoldMin: 24 * 60, breakevenAfterPct: 15, breakevenFloorPct: 5 },
};

export type ExitDecision = { action: "hold" } | { action: "sell"; fraction: number; reason: string };

export function exitDecision(
  pos: { strategy: CryptoStrategy; entryPriceSol: number; highPriceSol: number; tp1Done: boolean; openedAt: number },
  priceSol: number,
  now: number,
): ExitDecision {
  const r = EXITS[pos.strategy];
  const gain = (priceSol / pos.entryPriceSol - 1) * 100;
  const fromHigh = pos.highPriceSol > 0 ? (1 - priceSol / pos.highPriceSol) * 100 : 0;
  const heldMin = (now - pos.openedAt) / 60_000;
  if (gain <= -r.stopPct) return { action: "sell", fraction: 1, reason: `stop: ${gain.toFixed(1)}%` };
  if (gain >= r.tp2Pct) return { action: "sell", fraction: 1, reason: `target 2: +${gain.toFixed(0)}%` };
  if (!pos.tp1Done && gain >= r.tp1Pct) return { action: "sell", fraction: r.tp1SellPct / 100, reason: `target 1: +${gain.toFixed(0)}%, selling ${r.tp1SellPct}%` };
  if (pos.tp1Done && fromHigh >= r.trailPct) return { action: "sell", fraction: 1, reason: `trailing stop: ${fromHigh.toFixed(0)}% off the high` };
  // Break-even stop: it was up breakevenAfterPct; never let it close red.
  const peak = (pos.highPriceSol / pos.entryPriceSol - 1) * 100;
  if (peak >= r.breakevenAfterPct && gain <= r.breakevenFloorPct) return { action: "sell", fraction: 1, reason: `break-even stop: was up ${peak.toFixed(0)}%, back to ${gain >= 0 ? "+" : ""}${gain.toFixed(1)}%` };
  // Trail whenever in profit: once the high is a full trail-distance above
  // entry, give back at most trailPct from the high and never let it go red.
  const highGain = (pos.highPriceSol / pos.entryPriceSol - 1) * 100;
  if (highGain >= r.trailPct && (fromHigh >= r.trailPct || gain <= r.breakevenFloorPct))
    return { action: "sell", fraction: 1, reason: `trailing stop in profit: ${fromHigh.toFixed(0)}% off the high (+${gain.toFixed(0)}% overall)` };
  if (heldMin >= r.maxHoldMin) return { action: "sell", fraction: 1, reason: `max hold ${r.maxHoldMin} min` };
  if (heldMin >= r.timeStopMin && gain < r.timeStopMinGainPct && !pos.tp1Done)
    return { action: "sell", fraction: 1, reason: `time stop: ${gain.toFixed(1)}% after ${Math.round(heldMin)} min` };
  return { action: "hold" };
}

// ── Market context ───────────────────────────────────────────────────────────

export interface CryptoContextInput {
  btcChange24hPct: number | null;
  solChange24hPct: number | null;
  /** BTC hourly trend −1…+1 (same scorer as the index agent). */
  btcTrend: number | null;
  /** NAS100 coordinator bias −1…+1 from the futures agents. */
  nasdaqBias: number | null;
  /** VIX score −1 (spiking) … +1 (falling). */
  vixScore: number | null;
}

export interface CryptoContext {
  /** Multiplier on trade size per playbook; 0 = no new entries. */
  size: Record<CryptoStrategy, number>;
  label: "risk-on" | "neutral" | "cautious" | "risk-off";
  notes: string[];
}

/**
 * Memecoins are the highest-beta corner of crypto: they bleed hardest when
 * BTC/SOL drop or stocks go risk-off. Down markets shrink or pause entries.
 */
export function cryptoContext(i: CryptoContextInput): CryptoContext {
  const notes: string[] = [];
  let pts = 0;
  if (i.btcChange24hPct !== null) {
    notes.push(`BTC ${i.btcChange24hPct >= 0 ? "+" : ""}${i.btcChange24hPct.toFixed(1)}% 24h`);
    if (i.btcChange24hPct <= -4) pts -= 2;
    else if (i.btcChange24hPct <= -2) pts -= 1;
    else if (i.btcChange24hPct >= 2) pts += 1;
  }
  if (i.solChange24hPct !== null) {
    notes.push(`SOL ${i.solChange24hPct >= 0 ? "+" : ""}${i.solChange24hPct.toFixed(1)}% 24h`);
    if (i.solChange24hPct <= -6) pts -= 2;
    else if (i.solChange24hPct <= -3) pts -= 1;
    else if (i.solChange24hPct >= 3) pts += 1;
  }
  if (i.btcTrend !== null) {
    notes.push(`BTC trend ${i.btcTrend >= 0 ? "+" : ""}${i.btcTrend.toFixed(2)}`);
    if (i.btcTrend <= -0.5) pts -= 1;
    else if (i.btcTrend >= 0.5) pts += 1;
  }
  if (i.nasdaqBias !== null && i.vixScore !== null) {
    notes.push(`Nasdaq bias ${i.nasdaqBias >= 0 ? "+" : ""}${i.nasdaqBias.toFixed(2)}, VIX score ${i.vixScore.toFixed(2)}`);
    if (i.nasdaqBias <= -0.4 && i.vixScore <= -0.4) pts -= 1;
  }
  if (pts <= -3) return { label: "risk-off", size: { new_launch: 0, trending: 0 }, notes };
  // v4: a mildly soft BTC/SOL day no longer switches launches off entirely
  // (memecoin flows often run on their own); it trades them at a third size.
  if (pts <= -1) return { label: "cautious", size: { new_launch: 0.35, trending: 0.5 }, notes };
  if (pts >= 2) return { label: "risk-on", size: { new_launch: 1, trending: 1 }, notes };
  return { label: "neutral", size: { new_launch: 0.75, trending: 1 }, notes };
}

// ── Risk and P&L ─────────────────────────────────────────────────────────────

/** Hard ceiling the admin chose: never more than this per position. */
export const MAX_SOL_PER_TRADE = 1;

export interface EntryGate {
  enabled: boolean;
  halted: string | null;
  openPositions: number;
  maxOpenPositions: number;
  tradesToday: number;
  maxTradesPerDay: number;
  /** Realized + open P&L today, SOL (negative = loss). */
  pnlTodaySol: number;
  maxDailyLossSol: number;
  freeSol: number;
  sizeSol: number;
  holdsMint: boolean;
  tradedMintRecently: boolean;
}

export function canEnter(g: EntryGate): { ok: true } | { ok: false; reason: string } {
  if (!g.enabled) return { ok: false, reason: "bot is off" };
  if (g.halted) return { ok: false, reason: `halted: ${g.halted}` };
  if (g.sizeSol <= 0) return { ok: false, reason: "market context says no new entries" };
  if (g.sizeSol > MAX_SOL_PER_TRADE + 1e-9) return { ok: false, reason: `size ${g.sizeSol} SOL is over the ${MAX_SOL_PER_TRADE} SOL cap` };
  if (g.openPositions >= g.maxOpenPositions) return { ok: false, reason: `${g.openPositions} positions open (max ${g.maxOpenPositions})` };
  if (g.tradesToday >= g.maxTradesPerDay) return { ok: false, reason: `max ${g.maxTradesPerDay} trades today` };
  if (g.pnlTodaySol <= -g.maxDailyLossSol) return { ok: false, reason: `daily loss limit: ${g.pnlTodaySol.toFixed(3)} SOL` };
  if (g.holdsMint) return { ok: false, reason: "already holding this token" };
  if (g.tradedMintRecently) return { ok: false, reason: "traded this token in the last 24h" };
  // Keep 0.02 SOL for fees and rent.
  if (g.freeSol < g.sizeSol + 0.02) return { ok: false, reason: `only ${g.freeSol.toFixed(3)} SOL free` };
  return { ok: true };
}

export interface PositionLike {
  entrySol: number;
  tokens: number;
  solOut: number;
}

/** Mark-to-market: value of tokens held at price, plus SOL already taken out. */
export function positionPnl(p: PositionLike, priceSol: number): { valueSol: number; pnlSol: number; pnlPct: number } {
  const valueSol = p.tokens * priceSol;
  const pnlSol = p.solOut + valueSol - p.entrySol;
  return { valueSol, pnlSol, pnlPct: p.entrySol > 0 ? (pnlSol / p.entrySol) * 100 : 0 };
}

/** Settings bounds checked on save. */
export function validateCryptoSettings(s: {
  tradeSizeSol: number;
  maxOpenPositions: number;
  maxTradesPerDay: number;
  maxDailyLossSol: number;
  slippagePct: number;
  priorityFeeSol: number;
  paperStartSol: number;
}): string[] {
  const p: string[] = [];
  if (!(s.tradeSizeSol >= 0.01 && s.tradeSizeSol <= MAX_SOL_PER_TRADE)) p.push(`Trade size must be 0.01–${MAX_SOL_PER_TRADE} SOL`);
  if (!(Number.isInteger(s.maxOpenPositions) && s.maxOpenPositions >= 1 && s.maxOpenPositions <= 10)) p.push("Max open positions must be 1–10");
  if (!(Number.isInteger(s.maxTradesPerDay) && s.maxTradesPerDay >= 1 && s.maxTradesPerDay <= 100)) p.push("Max trades per day must be 1–100");
  if (!(s.maxDailyLossSol > 0 && s.maxDailyLossSol <= 50)) p.push("Daily loss limit must be 0–50 SOL");
  if (!(s.slippagePct >= 1 && s.slippagePct <= 50)) p.push("Slippage must be 1–50%");
  if (!(s.priorityFeeSol >= 0 && s.priorityFeeSol <= 0.01)) p.push("Priority fee must be 0–0.01 SOL");
  if (!(s.paperStartSol >= 0.1 && s.paperStartSol <= 10_000)) p.push("Paper balance must be 0.1–10,000 SOL");
  return p;
}


// ── Entry timing: buy pullbacks, not spikes (v3) ─────────────────────────

export interface Bar1m { t: number; o: number; h: number; l: number; c: number }

export const TIMING = {
  /** Skip if the last minute ran more than this (chasing). */
  maxLast1mPct: 25,
  /** Price must have come off the recent peak at least this much (a real pullback). */
  minPullbackPct: 5,
  /** …but not so far that the move is broken. */
  maxPullbackPct: 45,
  /** Candles looked at. */
  lookback: 15,
  /** Distinct buying wallets in the last 2 minutes (when the trade stream has them). */
  minUniqueBuyers: 15,
} as const;

/**
 * Buy the first higher low after a burst: the latest swing low is above the
 * one before it, price has pulled back from the peak, and the last candle is
 * green (a bounce). Never right after a vertical minute.
 */
export function entryTiming(bars: Bar1m[], uniqueBuyers2m: number | null): { ok: boolean; reason: string } {
  const b = bars.slice(-TIMING.lookback);
  if (b.length < 5) return { ok: false, reason: `only ${b.length} one-minute candles: not enough to time an entry` };
  const last = b[b.length - 1]!;
  const prev = b[b.length - 2]!;
  const lastMove = prev.c > 0 ? (last.c / prev.c - 1) * 100 : 0;
  if (lastMove > TIMING.maxLast1mPct) return { ok: false, reason: `last minute +${lastMove.toFixed(0)}%: chasing a spike` };
  const peak = Math.max(...b.map((x) => x.h));
  const pull = (1 - last.c / peak) * 100;
  if (pull < TIMING.minPullbackPct) return { ok: false, reason: `at the high (${pull.toFixed(0)}% off the peak): wait for a pullback` };
  if (pull > TIMING.maxPullbackPct) return { ok: false, reason: `${pull.toFixed(0)}% off the peak: the move is broken` };
  // Swing lows: a candle whose low is below both neighbours.
  const lows: Array<{ i: number; l: number }> = [];
  for (let i = 1; i < b.length - 1; i++) if (b[i]!.l <= b[i - 1]!.l && b[i]!.l <= b[i + 1]!.l) lows.push({ i, l: b[i]!.l });
  if (lows.length < 2) return { ok: false, reason: "no higher low yet" };
  const [a, z] = [lows[lows.length - 2]!, lows[lows.length - 1]!];
  if (z.l <= a.l) return { ok: false, reason: "lower low: still falling" };
  if (last.c <= last.o) return { ok: false, reason: "no bounce yet (last candle red)" };
  if (uniqueBuyers2m !== null && uniqueBuyers2m < TIMING.minUniqueBuyers) return { ok: false, reason: `${uniqueBuyers2m} distinct buyers in 2 min (needs ${TIMING.minUniqueBuyers})` };
  return { ok: true, reason: `higher low after a ${pull.toFixed(0)}% pullback, bouncing${uniqueBuyers2m !== null ? `, ${uniqueBuyers2m} buyers in 2 min` : ""}` };
}

// ── Rug checks (v3) ──────────────────────────────────────────────────────

export const RUG = { maxTop10Share: 0.3, maxBundleShare: 0.2 } as const;

/** Holder concentration (excluding the curve / pool), bundled launch buys, dev selling. */
export function rugVerdict(x: { top10Share: number | null; bundleShare: number | null; devSold: boolean }): { ok: boolean; reason: string } {
  if (x.devSold) return { ok: false, reason: "the dev wallet has sold" };
  // RPC can't always list holders (public endpoints rate-limit): allowed, but the runner halves the size.
  if (x.top10Share === null) return { ok: true, reason: "holder list unavailable (half size)" };
  if (x.top10Share > RUG.maxTop10Share) return { ok: false, reason: `top 10 holders own ${(x.top10Share * 100).toFixed(0)}% (max ${RUG.maxTop10Share * 100}%)` };
  if (x.bundleShare !== null && x.bundleShare > RUG.maxBundleShare) return { ok: false, reason: `bundled launch: ${(x.bundleShare * 100).toFixed(0)}% bought in the first seconds` };
  return { ok: true, reason: `top 10 hold ${(x.top10Share * 100).toFixed(0)}%${x.bundleShare !== null ? `, ${(x.bundleShare * 100).toFixed(0)}% bundled` : ""}, dev hasn't sold` };
}
