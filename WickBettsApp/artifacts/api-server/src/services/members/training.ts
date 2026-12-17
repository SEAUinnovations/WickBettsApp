// Member bots (Dec 17 2026): strategies are dragged onto a bot, trained on demo (paper) and only
// then become ready for a live bot. Pure (training.test.ts); routes/members.ts wires it.
//
//   Demo training   every strategy attached to a bot trains on paper: the bot proposes, the
//                   member approves, it fills on paper.
//   Ready for live  TRAINING.minTrades closed paper trades with a profit factor of at least
//                   TRAINING.minProfitFactor and a positive total. Live member orders aren't
//                   open yet; "ready" is the gate they'll use.

export const BOT_MARKETS = ["stocks", "options", "futures", "crypto"] as const;
export type BotMarket = (typeof BOT_MARKETS)[number];
export const isBotMarket = (v: unknown): v is BotMarket => typeof v === "string" && (BOT_MARKETS as readonly string[]).includes(v);

export const TRAINING = { minTrades: 20, minProfitFactor: 1.2 } as const;

export interface Training {
  closed: number;
  wins: number;
  winRate: number | null;
  pnlUsd: number;
  profitFactor: number | null;
  ready: boolean;
  /** What's left before it's ready, in plain words. */
  next: string;
}

export function trainingOf(pnls: Array<number | null | undefined>): Training {
  const xs = pnls.filter((p): p is number => typeof p === "number" && Number.isFinite(p));
  const wins = xs.filter((p) => p > 0);
  const losses = xs.filter((p) => p < 0);
  const gross = wins.reduce((a, b) => a + b, 0);
  const lost = -losses.reduce((a, b) => a + b, 0);
  const pnlUsd = Math.round((gross - lost) * 100) / 100;
  const profitFactor = lost > 0 ? Math.round((gross / lost) * 100) / 100 : xs.length ? (gross > 0 ? null : 0) : null;
  const pfOk = lost === 0 ? gross > 0 : gross / lost >= TRAINING.minProfitFactor;
  const ready = xs.length >= TRAINING.minTrades && pfOk && pnlUsd > 0;
  const left = TRAINING.minTrades - xs.length;
  const next = ready
    ? "Ready for a live bot"
    : left > 0
      ? `${left} more demo trade${left === 1 ? "" : "s"} to go (${xs.length}/${TRAINING.minTrades})`
      : `Needs a profit factor of ${TRAINING.minProfitFactor} and a profit on demo (now ${profitFactor ?? "—"}, ${pnlUsd >= 0 ? "+" : "−"}$${Math.abs(pnlUsd).toFixed(2)})`;
  return { closed: xs.length, wins: wins.length, winRate: xs.length ? wins.length / xs.length : null, pnlUsd, profitFactor, ready, next };
}

/** High-level strategy names and plain-English blurbs for the WickBetts strategies members see. */
export function strategyFamily(playbook: string | null | undefined): { name: string; blurb: string } {
  const k = playbook ?? "";
  if (/^sma100_bounce/.test(k)) return { name: "100 SMA bounce (4H)", blurb: "Buys when price pulls back to the 4-hour 100 SMA, the last line of defense, and bounces; shorts the mirror. Held longest, 4R target." };
  if (/^sma50_bounce/.test(k)) return { name: "50 SMA bounce", blurb: "Buys a bounce off the hourly 50 SMA in an uptrend (shorts a rejection in a downtrend). 3R target." };
  if (/^sma20_bounce/.test(k)) return { name: "20 SMA bounce", blurb: "Quick trend entries off the 15-minute 20 SMA. 2R target." };
  if (/^sma_entry/.test(k)) return { name: "20/50 SMA pullback", blurb: "Waits for a pullback to the 20 or 50 SMA in a trend and enters when it holds." };
  if (/^session_retest/.test(k)) return { name: "Session break & retest", blurb: "Trades the Asia, London and New York highs and lows: a break, a retest of the level, then the move." };
  if (/^pullback_|^scalp_/.test(k)) return { name: "Trend pullback", blurb: "Joins a trend after a dip to its fast moving average." };
  if (/^ema_/.test(k)) return { name: "EMA trend cross", blurb: "Follows the trend when the 9 EMA crosses the 21 EMA with the 200 EMA behind it." };
  if (/^candles_/.test(k)) return { name: "Candles at key levels", blurb: "Reversal candles (engulfing, pin bars) at support and resistance, confirmed." };
  if (/^orb_|_orb$/.test(k)) return { name: "Opening range break & retest", blurb: "The session's first range breaks, comes back to retest, then runs." };
  if (/^sweep_/.test(k)) return { name: "Liquidity grab", blurb: "A wick runs the stops past a swing high or low and snaps back inside." };
  if (/reversal/.test(k)) return { name: "Key-level reversal", blurb: "A fast move into a key level that closes back off it." };
  if (/^gap_/.test(k)) return { name: "Opening gap", blurb: "Index opening gaps that fill back or hold and go." };
  if (/^smc_/.test(k)) return { name: "S/R + fair value gap", blurb: "Support or resistance with a fair value gap and RSI agreeing." };
  if (/^pattern_/.test(k)) return { name: "Chart pattern entry", blurb: "A higher-timeframe pattern with a 5-minute entry." };
  return { name: "WickBetts strategy", blurb: "A strategy WickBetts tested." };
}
