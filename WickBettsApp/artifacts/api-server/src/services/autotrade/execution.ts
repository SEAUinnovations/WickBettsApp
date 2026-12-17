// Shared plumbing for the live runner, the backtester and the risk preview,
// so all three size and evaluate trades the same way.

import { CANDLE_EVALUATOR, LIQUIDITY_GRAB_EVALUATOR } from "./candles.js";
import { scalpEvaluator, trendPullbackEvaluator } from "./scalp.js";
import { smaEntryEvaluator } from "./smaEntry.js";
import { SMA_BOUNCE_SPECS, smaBounceEvaluator } from "./smaBounce.js";
import { sessionRetestEvaluator } from "./sessionLevels.js";
import { timeframeMs } from "./strategy.js";
import { KEY_REVERSAL_EVALUATOR, LEVEL_REVERSAL_EVALUATOR } from "./levelReversal.js";
import { gapFillEvaluator, gapGoEvaluator } from "./gap.js";
import { withProfileSymbol } from "./rangeProfile.js";
import type { AutotradeAccount, AutotradeStrategy } from "../../lib/db.js";
import type { TlInstrument, TradeLockerClient } from "./tradelocker.js";
import {
  evaluateEmaCross,
  evaluateSmcConfluence,
  smcParamsFrom,
  smcWarmup,
  type Bar,
  type EmaCrossParams,
  type TradeIdea,
} from "./strategy.js";
import { RISK_LIMITS, accountRiskPct } from "./risk.js";
import { SYMBOL_SPECS, canonicalSymbol, quoteToAccountRate, type CanonSymbol } from "./symbols.js";

export const STRATEGY_TYPES = ["ema_cross", "smc_confluence"] as const;
export type StrategyType = (typeof STRATEGY_TYPES)[number];

export interface Evaluator {
  evaluate: (bars: Bar[]) => TradeIdea | null;
  /** Bars needed before a signal is possible. */
  warmup: number;
  /** Bars handed to evaluate() each step, live and in backtests. */
  window: number;
}

export function evaluatorFor(s: AutotradeStrategy): Evaluator {
  const ev = evaluatorForRaw(s);
  // Key levels include the market's month / week volume profiles (rangeProfile.ts).
  return { ...ev, evaluate: (b) => withProfileSymbol(s.symbol, () => ev.evaluate(b)) };
}

function evaluatorForRaw(s: AutotradeStrategy): Evaluator {
  if (s.type === "candle_confluence") return CANDLE_EVALUATOR;
  if (s.type === "liquidity_grab") return LIQUIDITY_GRAB_EVALUATOR;
  if (s.type === "scalp") return scalpEvaluator(s.symbol);
  if (s.type === "trend_pullback") return trendPullbackEvaluator(s.symbol);
  if (s.type === "sma_entry") return smaEntryEvaluator(s.rewardRiskRatio);
  if (s.type === "sma_bounce") {
    const spec = SMA_BOUNCE_SPECS[s.playbook as keyof typeof SMA_BOUNCE_SPECS];
    if (spec) return smaBounceEvaluator(spec, timeframeMs(s.timeframe) ?? 3_600_000);
  }
  if (s.type === "session_retest") return sessionRetestEvaluator(timeframeMs(s.timeframe) ?? 300_000, s.rewardRiskRatio);
  if (s.type === "level_reversal") return LEVEL_REVERSAL_EVALUATOR;
  if (s.type === "key_reversal") return KEY_REVERSAL_EVALUATOR;
  if (s.type === "gap_fill") return gapFillEvaluator(s.symbol);
  if (s.type === "gap_go") return gapGoEvaluator(s.symbol);
  if (s.type === "smc_confluence") {
    const p = smcParamsFrom(s.params, s.direction);
    const warmup = smcWarmup(p);
    return { evaluate: (b) => evaluateSmcConfluence(b, p), warmup, window: Math.max(400, warmup * 2) };
  }
  const p: EmaCrossParams = {
    fastPeriod: s.fastPeriod,
    slowPeriod: s.slowPeriod,
    trendPeriod: s.trendPeriod,
    atrPeriod: s.atrPeriod,
    stopAtrMultiple: s.stopAtrMultiple,
    rewardRiskRatio: s.rewardRiskRatio,
    direction: (s.direction as EmaCrossParams["direction"]) ?? "both",
  };
  const warmup = Math.max(p.slowPeriod, p.trendPeriod, p.atrPeriod + 1) + 2;
  return { evaluate: (b) => evaluateEmaCross(b, p), warmup, window: Math.max(400, warmup * 2) };
}

export interface ResolvedInstrument {
  symbol: CanonSymbol;
  ins: TlInstrument;
  contractSize: number;
  /** Where contractSize came from, for the admin screen. */
  contractSizeSource: "broker" | "strategy" | "default";
  minLot: number;
  lotStep: number;
  quoteCurrency: string;
  accountCurrency: string;
  /** Account-currency value of 1 unit of quote currency. */
  quoteToAccount: number;
}

const rateCache = new Map<string, { at: number; rate: number }>();

/**
 * Finds the instrument on the broker, reads its contract specs, and works out
 * the currency conversion. Contract size priority: broker-reported, then the
 * strategy's saved value if it differs from the symbol default, then the default.
 */
export async function resolveInstrument(
  client: TradeLockerClient,
  acct: AutotradeAccount,
  symbol: string,
  strategyContractSize?: number | null,
): Promise<ResolvedInstrument> {
  const sym = canonicalSymbol(symbol);
  if (!sym) throw new Error(`${symbol} is not one of the allowed symbols`);
  const spec = SYMBOL_SPECS[sym];
  const ins = await client.findCanonical(acct.brokerAccountId, acct.brokerAccNum, sym);
  if (!ins) throw new Error(`${spec.label} (${sym}) isn't available on this TradeLocker account`);

  let specs: Awaited<ReturnType<TradeLockerClient["getInstrumentSpecs"]>> | null = null;
  try {
    specs = await client.getInstrumentSpecs(acct.brokerAccNum, ins);
  } catch {
    specs = null;
  }

  let contractSize = spec.defaultContractSize;
  let contractSizeSource: ResolvedInstrument["contractSizeSource"] = "default";
  if (specs?.contractSize) {
    contractSize = specs.contractSize;
    contractSizeSource = "broker";
  } else if (strategyContractSize && strategyContractSize > 0 && strategyContractSize !== spec.defaultContractSize) {
    contractSize = strategyContractSize;
    contractSizeSource = "strategy";
  }

  const quoteCurrency = specs?.quoteCurrency ?? spec.quoteCurrency;
  const accountCurrency = (acct.currency ?? "USD").toUpperCase();
  const quoteToAccount = await conversionRate(client, acct, quoteCurrency, accountCurrency);
  if (quoteToAccount === null) {
    throw new Error(`No ${quoteCurrency}/${accountCurrency} price on this account to convert ${sym} P&L`);
  }

  return {
    symbol: sym,
    ins,
    contractSize,
    contractSizeSource,
    minLot: specs?.minLot ?? 0.01,
    lotStep: specs?.lotStep ?? 0.01,
    quoteCurrency,
    accountCurrency,
    quoteToAccount,
  };
}

async function conversionRate(
  client: TradeLockerClient,
  acct: AutotradeAccount,
  quote: string,
  account: string,
): Promise<number | null> {
  if (quote === account) return 1;
  const key = `${acct.id}|${quote}|${account}`;
  const hit = rateCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.rate;
  const mids = new Map<string, number | null>();
  for (const pair of [`${account}${quote}`, `${quote}${account}`]) {
    const ins = await client.findInstrument(acct.brokerAccountId, acct.brokerAccNum, pair);
    if (!ins) {
      mids.set(pair, null);
      continue;
    }
    const q = await client.getQuote(acct.brokerAccNum, ins);
    mids.set(pair, (q.ask + q.bid) / 2);
  }
  const rate = quoteToAccountRate(quote, account, (p) => mids.get(p) ?? null);
  if (rate !== null) rateCache.set(key, { at: Date.now(), rate });
  return rate;
}

/**
 * Effective risk % for a strategy: its own per-symbol setting if set, else
 * the account default. Always capped at the hard ceiling in risk.ts.
 */
/**
 * Risk % for a trade: the symbol's own % if its strategy sets one, otherwise
 * the account default (fixed money amount at current equity, or %).
 */
export function effectiveRiskPct(acct: AutotradeAccount, s: AutotradeStrategy | null, equity?: number | null): number {
  const own = s?.riskPerTradePct;
  if (own !== null && own !== undefined && own > 0) return Math.min(own, RISK_LIMITS.maxRiskPerTradePct);
  return accountRiskPct(acct.riskPerTradePct, acct.riskPerTradeAmount, equity ?? acct.lastEquity);
}
