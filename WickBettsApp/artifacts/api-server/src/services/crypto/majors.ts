// Majors playbook (v5, Dec 2026): trade crypto's blue chips like stocks.
// Pure rules; tested in majors.test.ts. I/O lives in majorsRunner.ts.
//
// Why: 66 closed memecoin trades (Dec 7–13) averaged −9.5% with a 32% win
// rate, a payoff of 0.94 and t = −2.31: a real, negative edge. Even with
// perfect stops and true break-even exits the same trades still lose
// (−2.9%/trade, PF 0.73). Memecoin outcomes are a lottery with fat left tails
// and fills that slip 10–70% past the stop.
//
// Backtest that chose these rules (400 days of Coinbase 1h candles for the
// nine coins below, 0.30% round-trip costs, first 60% in-sample, last 40%
// out-of-sample; every coin fell 17–82% over the period):
//   - 1h pullback, 1h breakout and RSI(2) dip-buying all LOST after costs,
//     in and out of sample (PF 0.3–0.9). Intraday crypto is noise plus fees.
//   - Shorting breakdowns lost too, even in a bear market.
//   - This 4h trend breakout was the only family profitable in both halves:
//     173 trades, 19% wins, 45% break-even exits, 36% losses; average win
//     +2.73R, average loss −0.78R, expectancy +0.24R/trade, PF 1.84 (in R),
//     in-sample PF 1.31, out-of-sample PF 1.57. All 27 neighbouring settings
//     (channel 15–25 / 8–12, stop 2.5–3.5 ATR) were profitable overall.
//     Cluster bootstrap: 89% probability the edge is real; t = 1.84.
//   - Replaying THIS module's functions on the same data (UTC-aligned 4h
//     bars, as live): 179 trades, +0.17R/trade, PF 1.57 in R, t = 1.55;
//     in-sample PF 1.21, out-of-sample PF 1.98. Use these, the more
//     conservative numbers. Evidence, not proof: the playbook still earns its
//     way up the stages on paper before any real money.
//
// Rules, all on 4-hour candles (UTC 00/04/08/12/16/20):
//   regime  BTC 4h close above its 200-bar (≈33-day) average. Below it the
//           playbook sits in cash: the main reason it lost little in the bear.
//   entry   4h close above the highest high of the prior 20 bars, on volume at
//           least 1.2× the 20-bar average, bought at the next bar's open.
//   stop    entry − 3 × ATR(14). Placed with the entry (owner's rule).
//   BE      once price has been 0.4R above entry (20% of a 2R target, the
//           owner's rule) the stop moves to entry + costs.
//   exit    a 4h close below the lowest low of the prior 10 bars (the trail),
//           or the stop. No fixed target: trends pay for all the small losses.
//   size    fixed risk per trade (default 1% of the bot's equity), capped at
//           the 1 SOL ceiling; at most 4 majors open (they move together).

export type MajorSymbol = "BTC" | "ETH" | "SOL" | "BONK" | "WIF" | "JTO" | "RAY" | "PYTH" | "RENDER";

export interface MajorAsset {
  symbol: MajorSymbol;
  name: string;
  /** Coinbase Exchange product used for candles and prices. */
  coinbase: string;
  /** Solana mint traded through Jupiter (USDC ↔ token). */
  mint: string;
}

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

/** High-volume coins that trade both on Coinbase (data) and on Solana (execution). Priority order. */
export const MAJORS: MajorAsset[] = [
  { symbol: "BTC", name: "Bitcoin (cbBTC)", coinbase: "BTC-USD", mint: "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij" },
  { symbol: "ETH", name: "Ether (Wormhole)", coinbase: "ETH-USD", mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs" },
  { symbol: "SOL", name: "Solana", coinbase: "SOL-USD", mint: WSOL_MINT },
  { symbol: "BONK", name: "Bonk", coinbase: "BONK-USD", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
  { symbol: "WIF", name: "dogwifhat", coinbase: "WIF-USD", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" },
  { symbol: "JTO", name: "Jito", coinbase: "JTO-USD", mint: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL" },
  { symbol: "RAY", name: "Raydium", coinbase: "RAY-USD", mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R" },
  { symbol: "PYTH", name: "Pyth Network", coinbase: "PYTH-USD", mint: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3" },
  { symbol: "RENDER", name: "Render", coinbase: "RENDER-USD", mint: "rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof" },
];

export const MAJORS_RULES = {
  barHours: 4,
  breakoutBars: 20,
  exitBars: 10,
  atrBars: 14,
  stopAtr: 3,
  /** Break-even once the high is this many R above entry (20% of a 2R target). */
  breakevenR: 0.4,
  minVolumeRatio: 1.2,
  volumeBars: 20,
  regimeBars: 200,
  /** Paper fill cost per side (Jupiter route + slippage on liquid pairs). */
  costPerSidePct: 0.15,
  /** Risk per trade, % of the bot's equity. */
  riskPct: 1,
  maxOpen: 4,
} as const;

/** [time ms, open, high, low, close, volume]. */
export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

const BAR_MS = MAJORS_RULES.barHours * 3_600_000;

/**
 * Hourly candles → 4h candles aligned to UTC (00, 04, …). Only complete bars
 * (all four hours present, ending at or before `now`) are returned.
 */
export function toFourHour(hourly: Candle[], now = Date.now()): Candle[] {
  const groups = new Map<number, Candle[]>();
  for (const b of hourly) {
    const k = Math.floor(b.t / BAR_MS) * BAR_MS;
    const g = groups.get(k);
    if (g) g.push(b);
    else groups.set(k, [b]);
  }
  const out: Candle[] = [];
  for (const [k, g] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    if (g.length < MAJORS_RULES.barHours || k + BAR_MS > now) continue;
    g.sort((a, b) => a.t - b.t);
    out.push({ t: k, o: g[0]!.o, h: Math.max(...g.map((x) => x.h)), l: Math.min(...g.map((x) => x.l)), c: g[g.length - 1]!.c, v: g.reduce((s, x) => s + x.v, 0) });
  }
  return out;
}

/** Wilder ATR (simple average for the first n bars), as in the backtest. */
export function atrSeries(b: Candle[], n = MAJORS_RULES.atrBars): number[] {
  const out: number[] = [];
  let a = 0;
  for (let i = 0; i < b.length; i++) {
    const x = b[i]!;
    const tr = i ? Math.max(x.h - x.l, Math.abs(x.h - b[i - 1]!.c), Math.abs(x.l - b[i - 1]!.c)) : x.h - x.l;
    a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n;
    out.push(a);
  }
  return out;
}

const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;

/** BTC's 4h close is above its 200-bar average at the last bar. */
export function btcRegimeUp(btc4h: Candle[]): { up: boolean; close: number | null; average: number | null } {
  const n = MAJORS_RULES.regimeBars;
  if (btc4h.length < n) return { up: false, close: null, average: null };
  const last = btc4h[btc4h.length - 1]!;
  const average = mean(btc4h.slice(-n).map((x) => x.c));
  return { up: last.c > average, close: last.c, average };
}

export interface MajorsSignal {
  ok: boolean;
  reason: string;
  /** Close of the signal bar (entry is the next open, i.e. the price now). */
  close?: number;
  atr?: number;
  breakoutLevel?: number;
  volumeRatio?: number;
}

/** Entry check on the last complete 4h bar. The regime is checked separately (btcRegimeUp). */
export function majorsEntry(b: Candle[]): MajorsSignal {
  const R = MAJORS_RULES;
  const need = Math.max(R.breakoutBars, R.volumeBars, R.atrBars) + 1;
  if (b.length < need) return { ok: false, reason: `only ${b.length} 4h bars` };
  const i = b.length - 1;
  const x = b[i]!;
  const level = Math.max(...b.slice(i - R.breakoutBars, i).map((y) => y.h));
  const atr = atrSeries(b)[i]!;
  const avgVol = mean(b.slice(i - R.volumeBars + 1, i + 1).map((y) => y.v));
  const volumeRatio = avgVol > 0 ? x.v / avgVol : 0;
  if (!(x.c > level)) return { ok: false, reason: `no breakout (close ${x.c} ≤ 20-bar high ${level})`, close: x.c, atr, breakoutLevel: level, volumeRatio };
  if (volumeRatio < R.minVolumeRatio) return { ok: false, reason: `breakout on thin volume (${volumeRatio.toFixed(2)}× average)`, close: x.c, atr, breakoutLevel: level, volumeRatio };
  return { ok: true, reason: `4h close above the 20-bar high on ${volumeRatio.toFixed(1)}× volume`, close: x.c, atr, breakoutLevel: level, volumeRatio };
}

/** Lowest low of the 10 bars before the last complete bar (the trailing exit level). */
export function channelLow(b: Candle[]): number | null {
  const n = MAJORS_RULES.exitBars;
  if (b.length < n + 1) return null;
  return Math.min(...b.slice(b.length - 1 - n, b.length - 1).map((y) => y.l));
}

export interface MajorsPlan {
  stop: number;
  risk: number;
  breakevenAt: number;
  breakevenStop: number;
}

export function majorsPlan(entry: number, atr: number): MajorsPlan {
  const R = MAJORS_RULES;
  const risk = R.stopAtr * atr;
  return {
    stop: entry - risk,
    risk,
    breakevenAt: entry + R.breakevenR * risk,
    breakevenStop: entry * (1 + (2 * R.costPerSidePct) / 100 + 0.0005),
  };
}

export interface MajorsPositionState {
  entry: number;
  stop: number;
  risk: number;
  high: number;
}

export type MajorsExit = { action: "hold"; stop: number } | { action: "sell"; reason: string; stop: number };

/**
 * Exit check. Runs on every price update (stop, break-even move) and, when a
 * new 4h bar has closed, on that bar (channel trail).
 */
export function majorsExit(pos: MajorsPositionState, price: number, closedBar?: { close: number; channelLow: number | null }): MajorsExit {
  const plan = { breakevenAt: pos.entry + MAJORS_RULES.breakevenR * pos.risk, breakevenStop: pos.entry * (1 + (2 * MAJORS_RULES.costPerSidePct) / 100 + 0.0005) };
  let stop = pos.stop;
  if (price <= stop) return { action: "sell", reason: stop >= pos.entry ? `break-even stop at ${fmt(stop)}` : `stop at ${fmt(stop)} (−1R)`, stop };
  if (Math.max(pos.high, price) >= plan.breakevenAt) stop = Math.max(stop, plan.breakevenStop);
  if (closedBar && closedBar.channelLow !== null && closedBar.close < closedBar.channelLow)
    return { action: "sell", reason: `4h close ${fmt(closedBar.close)} below the 10-bar low ${fmt(closedBar.channelLow)} (trend over)`, stop };
  return { action: "hold", stop };
}

/**
 * Position size in SOL for a fixed risk: risk = equity × riskPct, size =
 * risk ÷ stop distance, capped by the 1 SOL ceiling and the cash available.
 */
export function majorsSizeSol(i: { equitySol: number; entry: number; stop: number; maxSol: number; freeSol: number; stageMult: number; riskPct?: number }): number {
  const stopFrac = (i.entry - i.stop) / i.entry;
  if (!(stopFrac > 0) || !(i.equitySol > 0) || !(i.stageMult > 0)) return 0;
  const riskSol = i.equitySol * (clampRiskPct(i.riskPct ?? MAJORS_RULES.riskPct) / 100) * i.stageMult;
  const size = Math.min(riskSol / stopFrac, i.maxSol, Math.max(0, i.freeSol - 0.02));
  return size >= 0.01 ? Number(size.toFixed(4)) : 0;
}

/** Pilot settings: risk 0.1–2% per trade, 1–4 majors open (the backtest ran 1% and 4). */
export const PILOT_LIMITS = { riskPct: { min: 0.1, max: 2 }, maxOpen: { min: 1, max: MAJORS_RULES.maxOpen } } as const;
export const clampRiskPct = (x: number) => Math.min(PILOT_LIMITS.riskPct.max, Math.max(PILOT_LIMITS.riskPct.min, Number.isFinite(x) ? x : MAJORS_RULES.riskPct));
export const clampMaxOpen = (x: number) => Math.min(PILOT_LIMITS.maxOpen.max, Math.max(PILOT_LIMITS.maxOpen.min, Number.isInteger(x) ? x : MAJORS_RULES.maxOpen));

/** Signals beyond the open-slot limit are taken in MAJORS priority order (BTC, ETH, SOL first). */
export function pickSignals<T extends { symbol: MajorSymbol }>(signals: T[], openCount: number, maxOpen: number = MAJORS_RULES.maxOpen): T[] {
  const slots = Math.max(0, clampMaxOpen(maxOpen) - openCount);
  const order = new Map(MAJORS.map((m, i) => [m.symbol, i]));
  return [...signals].sort((a, b) => (order.get(a.symbol) ?? 99) - (order.get(b.symbol) ?? 99)).slice(0, slots);
}

/** % worse than the reference price for a buy (paid more) or a sell (got less). */
export function slippagePct(side: "buy" | "sell", fillPrice: number, reference: number | null): number | null {
  if (!reference || !(fillPrice > 0)) return null;
  const pct = side === "buy" ? (fillPrice / reference - 1) * 100 : (1 - fillPrice / reference) * 100;
  return Math.round(pct * 1000) / 1000;
}

const fmt = (x: number) => (x >= 100 ? x.toFixed(2) : x >= 1 ? x.toFixed(4) : x.toPrecision(4));
