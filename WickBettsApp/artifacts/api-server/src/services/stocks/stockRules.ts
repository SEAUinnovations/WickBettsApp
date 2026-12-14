// Pure rules for the stock bot (stockRules.test.ts).

import { OPTIONS_WATCHLIST } from "../options/watchlist.js";

export interface StockSettings {
  enabled: boolean;
  /** "paper" = demo on Robinhood prices; "live" = real orders in the Agentic account. */
  mode: "paper" | "live";
  /** LIVE entries: "propose" waits for your Approve tap; "auto" places them (needs STOCK_BOT_ALLOW_AUTO=true). Stop exits always go through. */
  approval: "propose" | "auto";
  /** Your stop: % below entry. */
  stopPct: number;
  /** Once this % up, the stop moves to break-even. */
  breakEvenPct: number;
  /** % of the account risked between entry and stop on each trade. */
  riskPct: number;
  maxPositions: number;
  /** Most of the account in one stock, %. */
  maxPositionPct: number;
  /** Paper (demo) account size, USD. */
  paperStartUsd: number;
  /** Tickers the lanes test. */
  tickers: string[];
}

export const MAJOR_ETFS = ["SPY", "QQQ", "IWM", "DIA", "VTI"];

/** Default tickers: the major ETFs plus the bot watchlist (leveraged ETFs left out: decay makes them poor holds). */
export function defaultTickers(): string[] {
  const all = [...MAJOR_ETFS, ...Object.values(OPTIONS_WATCHLIST).flat()];
  return [...new Set(all.map((t) => t.toUpperCase()))].filter((t) => !/^(SOXL|TQQQ|SQQQ|UVXY)$/.test(t));
}

export const DEFAULT_SETTINGS: StockSettings = {
  enabled: false,
  mode: "paper",
  approval: "propose",
  stopPct: 20,
  breakEvenPct: 20,
  riskPct: 2,
  maxPositions: 8,
  maxPositionPct: 20,
  paperStartUsd: 1000,
  tickers: [],
};

const clamp = (v: unknown, lo: number, hi: number, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
};

export function settingsOf(raw: unknown): StockSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<StockSettings>;
  const tickers = Array.isArray(r.tickers) ? [...new Set(r.tickers.map((t) => String(t).trim().toUpperCase()).filter((t) => /^[A-Z][A-Z.]{0,6}$/.test(t)))] : [];
  return {
    enabled: r.enabled === true,
    mode: r.mode === "live" ? "live" : "paper",
    approval: r.approval === "auto" ? "auto" : "propose",
    stopPct: clamp(r.stopPct, 1, 50, DEFAULT_SETTINGS.stopPct),
    breakEvenPct: clamp(r.breakEvenPct, 1, 200, DEFAULT_SETTINGS.breakEvenPct),
    riskPct: clamp(r.riskPct, 0.1, 10, DEFAULT_SETTINGS.riskPct),
    maxPositions: Math.round(clamp(r.maxPositions, 1, 40, DEFAULT_SETTINGS.maxPositions)),
    maxPositionPct: clamp(r.maxPositionPct, 1, 100, DEFAULT_SETTINGS.maxPositionPct),
    paperStartUsd: clamp(r.paperStartUsd, 100, 10_000_000, DEFAULT_SETTINGS.paperStartUsd),
    tickers: tickers.length ? tickers : defaultTickers(),
  };
}

/** Stop price for a buy at `entry` with your stop %. */
export const stopFor = (entry: number, stopPct: number) => Number((entry * (1 - stopPct / 100)).toFixed(2));

/**
 * Shares to buy: risk % of the account over the stop distance, capped by the
 * max position % and by buying power. Whole shares, or fractional (4 decimals)
 * when allowed. 0 = skip.
 */
export function sharesFor(x: { equity: number; buyingPower: number; price: number; stopPct: number; riskPct: number; maxPositionPct: number; fractional: boolean }): number {
  if (!(x.price > 0) || !(x.equity > 0)) return 0;
  const riskUsd = (x.equity * x.riskPct) / 100;
  const perShareRisk = (x.price * x.stopPct) / 100;
  const byRisk = riskUsd / perShareRisk;
  const byCap = (x.equity * x.maxPositionPct) / 100 / x.price;
  const byCash = Math.max(0, x.buyingPower) / x.price;
  const raw = Math.min(byRisk, byCap, byCash);
  const q = x.fractional ? Math.floor(raw * 10_000) / 10_000 : Math.floor(raw);
  return q > 0 && q * x.price >= 1 ? q : 0;
}

/** Stop after a price update: never lower; at break-even once up breakEvenPct. */
export function nextStop(p: { entryPrice: number; stopPrice: number }, last: number, breakEvenPct: number): number {
  if (last >= p.entryPrice * (1 + breakEvenPct / 100)) return Math.max(p.stopPrice, p.entryPrice);
  return p.stopPrice;
}

/** LIVE unlock: the paper record must prove itself first (same idea as the other bots' gates). */
export const STOCK_GATE = { minTrades: 20, minDays: 5, minWinRate: 0.4, minProfitFactor: 1.2 };

export interface GateCheck {
  key: string;
  label: string;
  value: string;
  done: boolean;
}

export function liveGate(closed: Array<{ pnl: number | null; openedAt: Date | string }>, now = Date.now()): { ready: boolean; checks: GateCheck[] } {
  const pnls = closed.map((c) => c.pnl ?? 0);
  const wins = pnls.filter((p) => p > 0);
  const losses = pnls.filter((p) => p < 0);
  const pf = losses.length ? wins.reduce((a, b) => a + b, 0) / -losses.reduce((a, b) => a + b, 0) : wins.length ? Infinity : 0;
  const first = closed.length ? Math.min(...closed.map((c) => new Date(c.openedAt).getTime())) : now;
  const days = (now - first) / 86_400_000;
  const winRate = pnls.length ? wins.length / pnls.length : 0;
  const checks: GateCheck[] = [
    { key: "trades", label: "Paper trades closed", value: `${pnls.length} / ${STOCK_GATE.minTrades}`, done: pnls.length >= STOCK_GATE.minTrades },
    { key: "days", label: "Days of paper trading", value: `${Math.floor(days)} / ${STOCK_GATE.minDays}`, done: days >= STOCK_GATE.minDays },
    { key: "winRate", label: "Win rate", value: `${Math.round(winRate * 100)}% / ${STOCK_GATE.minWinRate * 100}%`, done: winRate >= STOCK_GATE.minWinRate },
    { key: "pf", label: "Profit factor", value: `${Number.isFinite(pf) ? pf.toFixed(2) : "∞"} / ${STOCK_GATE.minProfitFactor}`, done: pf >= STOCK_GATE.minProfitFactor },
  ];
  return { ready: checks.every((c) => c.done), checks };
}

/** US regular hours, Mon–Fri 9:30–16:00 New York (minutes = NY minutes since midnight). */
export const usRegularHours = (weekday: number, minutes: number) => weekday >= 1 && weekday <= 5 && minutes >= 9 * 60 + 30 && minutes < 16 * 60;

/** Limit price that should fill now: a little through the quote. */
export function limitFor(side: "buy" | "sell", q: { last: number; bid: number | null; ask: number | null }): number {
  const ref = side === "buy" ? q.ask ?? q.last : q.bid ?? q.last;
  return Number((side === "buy" ? ref * 1.002 : ref * 0.998).toFixed(2));
}
