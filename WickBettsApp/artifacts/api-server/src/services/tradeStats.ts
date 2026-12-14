// Pure: trading statistics like the broker's dashboard (tradeStats.test.ts).

export interface StatTrade {
  pnl: number | null;
  /** Lots / shares / contracts traded. */
  volume?: number | null;
  closedAt: string | Date;
}

export interface TradeStats {
  totalTrades: number;
  winRate: number;
  profitFactor: number | null;
  totalVolume: number;
  consecutiveWins: number;
  consecutiveLosses: number;
  netProfit: number;
  averageWin: number;
  averageLoss: number;
  /** Average win ÷ average loss. */
  riskReward: number | null;
  bestTrade: number;
  worstTrade: number;
}

export function tradeStats(trades: StatTrade[]): TradeStats {
  const sorted = [...trades].filter((t) => t.pnl !== null).sort((a, b) => new Date(a.closedAt).getTime() - new Date(b.closedAt).getTime());
  const pnls = sorted.map((t) => t.pnl as number);
  const wins = pnls.filter((p) => p > 0);
  const losses = pnls.filter((p) => p < 0);
  const gross = wins.reduce((a, b) => a + b, 0);
  const lossSum = -losses.reduce((a, b) => a + b, 0);
  let streakW = 0, streakL = 0, maxW = 0, maxL = 0;
  for (const p of pnls) {
    if (p > 0) { streakW++; streakL = 0; } else if (p < 0) { streakL++; streakW = 0; } else { streakW = 0; streakL = 0; }
    maxW = Math.max(maxW, streakW);
    maxL = Math.max(maxL, streakL);
  }
  const avgWin = wins.length ? gross / wins.length : 0;
  const avgLoss = losses.length ? -lossSum / losses.length : 0;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    totalTrades: pnls.length,
    winRate: pnls.length ? wins.length / pnls.length : 0,
    profitFactor: lossSum > 0 ? r2(gross / lossSum) : gross > 0 ? null : 0,
    totalVolume: r2(trades.reduce((a, t) => a + (t.volume ?? 0), 0)),
    consecutiveWins: maxW,
    consecutiveLosses: maxL,
    netProfit: r2(pnls.reduce((a, b) => a + b, 0)),
    averageWin: r2(avgWin),
    averageLoss: r2(avgLoss),
    riskReward: avgLoss < 0 && avgWin > 0 ? r2(avgWin / -avgLoss) : null,
    bestTrade: pnls.length ? r2(Math.max(...pnls)) : 0,
    worstTrade: pnls.length ? r2(Math.min(...pnls)) : 0,
  };
}
