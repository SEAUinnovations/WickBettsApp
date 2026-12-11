// Which tickers' options fit an account balance. Pure (tested in affordability.test.ts);
// the live scan that feeds it is affordabilityScan() in alpaca/lab.ts.
//
// For each ticker: the contract the bot would buy (nearest the money with
// |delta| 0.30–0.55, else the nearest with |delta| ≥ 0.20), its cost for one
// contract, and whether the account's per-entry budget (half the account,
// optionsEntryBudget) covers it. Tickers are ranked by:
//   fit       comfortable (≤ 40% of the budget: room for a second trade) > fits > too big
//   payoff    what a 1% move in the stock pays on the option, after the spread
//   spread    a wide bid/ask is a cost paid twice
// so a small account sees first the names it can trade with an edge.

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
  /** Preferred |delta| band: real moves, not lottery tickets or stock substitutes. */
  bandLow: 0.3,
  bandHigh: 0.55,
  /** Never pick below this |delta|. */
  minDelta: 0.2,
  /** Under this share of the entry budget a trade leaves room for another. */
  comfortablePct: 40,
  /** Spreads wider than this (% of mid) are marked down hard. */
  wideSpreadPct: 15,
} as const;

/** The contract the bot would buy on one side, or null when nothing usable is quoted. */
export function chooseContract(rows: ChainRow[], spot: number, type: "call" | "put"): ContractChoice | null {
  const usable = rows.filter((r) => r.type === type && r.ask > 0.05 && r.bid >= 0);
  if (!usable.length || !(spot > 0)) return null;
  const d = (r: ChainRow) => (r.delta === null ? null : Math.abs(r.delta));
  const otmOrAtm = usable.filter((r) => (type === "call" ? r.strike >= spot * 0.995 : r.strike <= spot * 1.005));
  const inBand = otmOrAtm.filter((r) => d(r) !== null && d(r)! >= AFFORD.bandLow && d(r)! <= AFFORD.bandHigh);
  const ok = otmOrAtm.filter((r) => d(r) === null || d(r)! >= AFFORD.minDelta);
  const near = (a: ChainRow, b: ChainRow) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot);
  const pick = (inBand.length ? inBand : ok).sort(near)[0];
  if (!pick) return null;
  const mid = pick.bid > 0 ? (pick.bid + pick.ask) / 2 : pick.ask;
  const spreadPct = pick.bid > 0 ? ((pick.ask - pick.bid) / mid) * 100 : null;
  const delta = pick.delta;
  const movePays = delta !== null ? ((Math.abs(delta) * spot * 0.01) / pick.ask) * 100 - (spreadPct ?? 0) / 2 : null;
  return { strike: pick.strike, ask: pick.ask, bid: pick.bid, delta, cost: pick.ask * 100, spreadPct, movePays };
}

/** Rates one ticker for a balance (openCost = money already in open contracts). */
export function rateTicker(x: { ticker: string; group: string; onWatchlist: boolean; spot: number; volume: number; expiry: string; call: ContractChoice | null; put: ContractChoice | null }, balance: number, openCost = 0): TickerFit {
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
  const score = Math.round(fitW * spreadW * liqW * Math.max(0, movePays) * 10) / 10;
  const why: string[] = [];
  why.push(fit === "too_big" ? `$${cost.toFixed(0)} a contract, over the $${budget.toFixed(0)} entry budget` : `$${cost.toFixed(0)} a contract, ${contracts} per entry`);
  if (pays.length) why.push(`a 1% move pays ≈${movePays.toFixed(0)}%`);
  if (spreads.length) why.push(`spread ${spread.toFixed(0)}%`);
  return { ...x, cost, fit, contracts, score, note: why.join(" · ") };
}

/** Sorted best first: fit, then score. */
export function rankFits(rows: TickerFit[]): TickerFit[] {
  const order: Record<Fit, number> = { comfortable: 0, fits: 1, too_big: 2, no_data: 3 };
  return [...rows].sort((a, b) => order[a.fit] - order[b.fit] || b.score - a.score || (a.cost ?? 1e9) - (b.cost ?? 1e9));
}
