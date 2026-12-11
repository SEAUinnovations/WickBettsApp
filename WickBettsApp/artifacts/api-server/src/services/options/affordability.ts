// Which tickers' options fit an account balance. Pure (tested in affordability.test.ts);
// the live scan that feeds it is affordabilityScan() in alpaca/lab.ts.
//
// For each ticker: the contract the bot would buy (the nearest strike at or
// just out of the money, at most MAX_OTM_PCT away; chosen by distance, not
// delta, which swings with momentum), its cost for one contract, and whether
// the account's per-entry budget (half the account) covers it. Ranked by:
//   fit       comfortable (≤ 40% of the budget: room for a second trade) > fits > too big
//   flow      price action and volume first: today's volume vs. normal for
//             this time of day, and how far the stock has moved today
//   spread    a wide bid/ask is a cost paid twice
// What a 1% move pays (from delta) is shown for reference only.

import { optionsEntryBudget } from "../capitalMath.js";

export interface ChainRow {
  strike: number;
  type: "call" | "put";
  bid: number;
  ask: number;
  delta: number | null;
}

export interface ContractChoice {
  strike: number;
  ask: number;
  bid: number;
  delta: number | null;
  /** One contract, $. */
  cost: number;
  spreadPct: number | null;
  /** % gain on the option if the stock moves 1% its way (delta only), less half the spread. */
  movePays: number | null;
}

export type Fit = "comfortable" | "fits" | "too_big" | "no_data";

export interface TickerFit {
  ticker: string;
  group: string;
  onWatchlist: boolean;
  spot: number;
  /** Shares traded today (or the last session). */
  volume: number;
  /** Today's move, % from the prior close. */
  changePct: number | null;
  /** Today's volume vs. what's normal by this time of day (prior session pro-rated). */
  rvol: number | null;
  expiry: string;
  call: ContractChoice | null;
  put: ContractChoice | null;
  /** The dearer of the call and the put: what a trade either way needs. */
  cost: number | null;
  fit: Fit;
  /** Contracts one entry's budget buys. */
  contracts: number;
  score: number;
  note: string;
}

export const AFFORD = {
  /** Furthest out of the money a pick may be, % of the share price. */
  maxOtmPct: 3,
  /** Under this share of the entry budget a trade leaves room for another. */
  comfortablePct: 40,
  /** Spreads wider than this (% of mid) are marked down hard. */
  wideSpreadPct: 15,
} as const;

/** The contract the bot would buy on one side (nearest at/just-OTM strike), or null when nothing usable is quoted. */
export function chooseContract(rows: ChainRow[], spot: number, type: "call" | "put"): ContractChoice | null {
  if (!(spot > 0)) return null;
  const usable = rows.filter(
    (r) => r.type === type && r.ask > 0.05 && r.bid >= 0 && (type === "call" ? r.strike >= spot * 0.995 : r.strike <= spot * 1.005) && (Math.abs(r.strike - spot) / spot) * 100 <= AFFORD.maxOtmPct,
  );
  const pick = usable.sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot))[0];
  if (!pick) return null;
  const mid = pick.bid > 0 ? (pick.bid + pick.ask) / 2 : pick.ask;
  const spreadPct = pick.bid > 0 ? ((pick.ask - pick.bid) / mid) * 100 : null;
  const delta = pick.delta;
  const movePays = delta !== null ? ((Math.abs(delta) * spot * 0.01) / pick.ask) * 100 - (spreadPct ?? 0) / 2 : null;
  return { strike: pick.strike, ask: pick.ask, bid: pick.bid, delta, cost: pick.ask * 100, spreadPct, movePays };
}

/**
 * Today's volume vs. normal by now: the prior session's volume times the share
 * of the session gone (with the open's extra weight), or the full prior
 * session outside market hours. nyMin = minutes since midnight New York.
 */
export function relVolume(volume: number, prevVolume: number, nyMin: number): number | null {
  if (!(volume > 0) || !(prevVolume > 0)) return null;
  const open = 9 * 60 + 30;
  const elapsed = Math.min(390, Math.max(0, nyMin - open));
  if (elapsed <= 0 || elapsed >= 390) return volume / prevVolume;
  // About a fifth of a day's volume trades in the first half hour.
  const frac = elapsed <= 30 ? 0.2 * (elapsed / 30) : 0.2 + 0.8 * ((elapsed - 30) / 360);
  return volume / (prevVolume * frac);
}

/** Rates one ticker for a balance (openCost = money already in open contracts). */
export function rateTicker(
  x: { ticker: string; group: string; onWatchlist: boolean; spot: number; volume: number; changePct: number | null; rvol: number | null; expiry: string; call: ContractChoice | null; put: ContractChoice | null },
  balance: number,
  openCost = 0,
): TickerFit {
  const budget = optionsEntryBudget(balance, openCost);
  const sides = [x.call, x.put].filter((c): c is ContractChoice => c !== null);
  if (!sides.length) return { ...x, cost: null, fit: "no_data", contracts: 0, score: 0, note: "no usable option quotes for this expiry" };
  const cost = Math.max(...sides.map((c) => c.cost));
  const fit: Fit = cost > budget ? "too_big" : cost <= (budget * AFFORD.comfortablePct) / 100 ? "comfortable" : "fits";
  const contracts = cost > 0 ? Math.floor(budget / cost) : 0;
  const pays = sides.map((c) => c.movePays).filter((v): v is number => v !== null);
  const movePays = pays.length ? Math.min(...pays) : 0;
  const spreads = sides.map((c) => c.spreadPct).filter((v): v is number => v !== null);
  const spread = spreads.length ? Math.max(...spreads) : 25;
  const fitW = fit === "comfortable" ? 1 : fit === "fits" ? 0.7 : 0.1;
  const spreadW = spread <= 5 ? 1 : spread <= 10 ? 0.85 : spread <= AFFORD.wideSpreadPct ? 0.6 : 0.3;
  const liqW = x.volume >= 5_000_000 ? 1 : x.volume >= 1_000_000 ? 0.9 : x.volume >= 250_000 ? 0.75 : 0.5;
  // Flow leads: volume above normal and a stock that's actually moving today.
  const rv = x.rvol ?? 1;
  const volW = Math.min(2.5, Math.max(0.3, rv));
  const moveW = 1 + Math.min(4, Math.abs(x.changePct ?? 0)) / 2;
  const score = Math.round(fitW * spreadW * liqW * volW * moveW * 100) / 10;
  const why: string[] = [];
  why.push(fit === "too_big" ? `$${cost.toFixed(0)} a contract, over the $${budget.toFixed(0)} entry budget` : `$${cost.toFixed(0)} a contract, ${contracts} per entry`);
  if (x.rvol != null) why.push(`volume ${x.rvol.toFixed(1)}× normal`);
  if (x.changePct != null) why.push(`${x.changePct >= 0 ? "+" : ""}${x.changePct.toFixed(1)}% today`);
  if (spreads.length) why.push(`spread ${spread.toFixed(0)}%`);
  if (pays.length) why.push(`1% move ≈${movePays.toFixed(0)}% (delta, info)`);
  return { ...x, cost, fit, contracts, score, note: why.join(" · ") };
}

/** Sorted best first: fit, then score. */
export function rankFits(rows: TickerFit[]): TickerFit[] {
  const order: Record<Fit, number> = { comfortable: 0, fits: 1, too_big: 2, no_data: 3 };
  return [...rows].sort((a, b) => order[a.fit] - order[b.fit] || b.score - a.score || (a.cost ?? 1e9) - (b.cost ?? 1e9));
}
