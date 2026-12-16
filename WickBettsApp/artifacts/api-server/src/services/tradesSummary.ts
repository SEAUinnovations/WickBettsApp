// Pure helpers for the admin trades dashboard (routes/tradesDashboard.ts).

import type { TradeBasis } from "./tradeBasis.js";
import { SYMBOL_SPECS, canonicalSymbol } from "./autotrade/symbols.js";

export type TradeCategory = "futures" | "crypto" | "options";

export interface DashboardTrade {
  id: string;
  category: TradeCategory;
  source: "genesisfx" | "pumpfun" | "optionslab";
  account: string;
  live: boolean;
  symbol: string;
  name: string;
  side: "long" | "short";
  /** Options only: the contract's type (the app shows CALL / PUT). */
  optionType?: "call" | "put";
  size: string;
  entry: number;
  current: number | null;
  /** Unrealized P&L in USD (or account currency for GenesisFX). */
  pnlUsd: number | null;
  pnlPct: number | null;
  /** pump.fun only. */
  pnlSol?: number;
  openedAt: string | null;
  link?: string;
  /** The lane / playbook behind the entry and its stat card (tradeBasis.ts). */
  basis?: TradeBasis | null;
}

/** Buckets a GenesisFX instrument by its canonical symbol's asset class. */
export function categoryOf(brokerName: string): TradeCategory {
  const sym = canonicalSymbol(brokerName.replace(/[._-].*$/, "")) ?? canonicalSymbol(brokerName);
  if (sym) return SYMBOL_SPECS[sym].assetClass === "crypto" ? "crypto" : "futures";
  return /BTC|ETH|SOL|XRP|DOGE|LTC|ADA|BNB/i.test(brokerName) ? "crypto" : "futures";
}

/** Sums by category; the filter picks which rows and totals to show. */
export function summarize(trades: DashboardTrade[], filter: "all" | TradeCategory) {
  const rows = filter === "all" ? trades : trades.filter((t) => t.category === filter);
  const sum = (xs: DashboardTrade[]) => xs.reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  return {
    rows,
    totals: {
      open: rows.length,
      unrealizedUsd: sum(rows),
      winners: rows.filter((t) => (t.pnlUsd ?? 0) > 0).length,
      losers: rows.filter((t) => (t.pnlUsd ?? 0) < 0).length,
      byCategory: {
        futures: { open: trades.filter((t) => t.category === "futures").length, unrealizedUsd: sum(trades.filter((t) => t.category === "futures")) },
        crypto: { open: trades.filter((t) => t.category === "crypto").length, unrealizedUsd: sum(trades.filter((t) => t.category === "crypto")) },
        options: { open: trades.filter((t) => t.category === "options").length, unrealizedUsd: sum(trades.filter((t) => t.category === "options")) },
      },
    },
  };
}

