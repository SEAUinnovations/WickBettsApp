// Pure: which demo account a LIVE account copies its strategy lanes from
// (laneSource.test.ts). Live must trade exactly the lanes the demo proved, so
// it never grades on its own: stages, backtests and retired lanes all come
// from the demo.

export type LaneSourceCandidate = {
  id: string;
  environment: string;
  provider: string;
  server: string;
  email: string;
  propFirm?: string | null;
  /** Latest grading time of the account's lanes (ms), 0 if never graded. */
  gradedAt: number;
};

export function pickLaneSource(
  live: { id: string; environment: string; provider: string; server: string; email: string; propFirm?: string | null; laneSourceAccountId?: string | null },
  candidates: LaneSourceCandidate[],
): LaneSourceCandidate | null {
  if (live.environment !== "live" || live.propFirm) return null;
  const demos = candidates.filter((c) => c.id !== live.id && c.environment === "demo" && c.provider === live.provider && !c.propFirm);
  if (live.laneSourceAccountId) {
    const chosen = demos.find((c) => c.id === live.laneSourceAccountId);
    if (chosen) return chosen;
  }
  const sameServer = demos.filter((c) => c.server.toLowerCase() === live.server.toLowerCase());
  const pool = sameServer.length ? sameServer : demos;
  const graded = pool.filter((c) => c.gradedAt > 0);
  const ranked = (graded.length ? graded : pool).sort((a, b) => {
    const em = Number(b.email.toLowerCase() === live.email.toLowerCase()) - Number(a.email.toLowerCase() === live.email.toLowerCase());
    return em !== 0 ? em : b.gradedAt - a.gradedAt;
  });
  return ranked[0] ?? null;
}

export type RiskFields = {
  riskProfile: string;
  riskPerTradePct: number;
  riskPerTradeAmount: number | null;
  maxDailyLossPct: number;
  maxOpenPositions: number;
  maxTradesPerDay: number;
  maxLotsPerOrder: number;
  sessionStartUtc: string;
  sessionEndUtc: string;
};

/**
 * The demo's risk settings for its live account. A fixed $ risk on the demo is
 * turned into the same % of the account, so it scales to the live cash instead
 * of risking a demo-sized dollar amount.
 */
export function riskFieldsFrom(demo: RiskFields & { lastEquity: number | null }): RiskFields {
  const pct =
    demo.riskPerTradeAmount && demo.riskPerTradeAmount > 0 && demo.lastEquity && demo.lastEquity > 0
      ? Number(((demo.riskPerTradeAmount / demo.lastEquity) * 100).toFixed(3))
      : demo.riskPerTradePct;
  return {
    riskProfile: demo.riskProfile,
    riskPerTradePct: pct,
    riskPerTradeAmount: null,
    maxDailyLossPct: demo.maxDailyLossPct,
    maxOpenPositions: demo.maxOpenPositions,
    maxTradesPerDay: demo.maxTradesPerDay,
    maxLotsPerOrder: demo.maxLotsPerOrder,
    sessionStartUtc: demo.sessionStartUtc,
    sessionEndUtc: demo.sessionEndUtc,
  };
}
