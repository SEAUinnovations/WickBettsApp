// Playbook evidence and stages (v3). Pure: tested in playbooks.test.ts.
//
//   study   shadow trades only: the rules are replayed on real price paths of
//           every coin they would have bought; no paper or live trades
//   test    paper trades at half size, while the shadow record still counts
//   active  full size; the only stage allowed to trade live money
//
// A playbook moves up on its record and back down when it stops working.

import { exitDecision, type CryptoStrategy } from "./strategy.js";

export type PlaybookStage = "study" | "test" | "active";
export const STAGE_SIZE: Record<PlaybookStage, number> = { study: 0, test: 0.5, active: 1 };
/**
 * v4: in paper (demo) mode a playbook in study still paper-trades at a quarter
 * size. With study at 0, a playbook that fell back to study (or new launches,
 * which start there) never placed another trade, and paper fills are the only
 * evidence that counts toward "active". Live money still needs "active".
 */
export const STUDY_PAPER_SIZE = 0.25;

/** Playbooks the bot runs: the two pump.fun playbooks plus majors (v5, majors.ts). */
export type PlaybookId = "new_launch" | "trending" | "majors";

/**
 * v6 (Dec 16, owner): every playbook in study paper-trades at a quarter size again, memecoins
 * included. v5 had cut memecoins to shadow trades only after a negative record (66 trades,
 * −9.5%/trade), which stopped paper trades altogether and left no paper stats to judge the
 * bot on. Paper is free; live money still needs "active", earned on the paper record.
 */
export const studyPaperSize = (_id: PlaybookId) => STUDY_PAPER_SIZE;

/** Costs per round trip in the replay: slippage both ways plus pump.fun / PumpPortal fees. */
export const REPLAY_COST_PCT = 7;

export interface ReplayResult {
  pnlPct: number;
  reason: string;
  exitSec: number;
  highPct: number;
}

/** Runs a playbook's exits over a recorded price path ([seconds since entry, price]). */
export function replayPath(strategy: CryptoStrategy, entry: number, path: Array<[number, number]>, finished: boolean): ReplayResult | null {
  if (!(entry > 0) || !path.length) return null;
  let high = entry;
  let tp1Done = false;
  let remaining = 1;
  let realized = 0;
  for (const [sec, price] of path) {
    high = Math.max(high, price);
    const d = exitDecision({ strategy, entryPriceSol: entry, highPriceSol: high, tp1Done, openedAt: 0 }, price, sec * 1000);
    if (d.action === "sell") {
      const part = remaining * d.fraction;
      realized += part * (price / entry);
      remaining -= part;
      if (d.fraction < 1) tp1Done = true;
      if (remaining <= 1e-9) return { pnlPct: (realized - 1) * 100 - REPLAY_COST_PCT, reason: d.reason, exitSec: sec, highPct: (high / entry - 1) * 100 };
    }
  }
  if (!finished) return null;
  const [sec, last] = path[path.length - 1]!;
  return { pnlPct: (realized + remaining * (last / entry) - 1) * 100 - REPLAY_COST_PCT, reason: "end of record", exitSec: sec, highPct: (high / entry - 1) * 100 };
}

export interface PlaybookStats {
  n: number;
  winRate: number;
  avgPct: number;
  profitFactor: number | null;
  days: number;
}

export function playbookStats(rows: Array<{ pnlPct: number; at: number }>): PlaybookStats {
  const n = rows.length;
  const wins = rows.filter((r) => r.pnlPct > 0);
  const gross = wins.reduce((a, r) => a + r.pnlPct, 0);
  const loss = -rows.filter((r) => r.pnlPct < 0).reduce((a, r) => a + r.pnlPct, 0);
  const days = new Set(rows.map((r) => new Date(r.at).toISOString().slice(0, 10))).size;
  return { n, winRate: n ? wins.length / n : 0, avgPct: n ? rows.reduce((a, r) => a + r.pnlPct, 0) / n : 0, profitFactor: loss > 0 ? gross / loss : gross > 0 ? null : 0, days };
}

export const PLAYBOOK_RULES = {
  /** study → test, on shadow trades (after costs). */
  shadowMinTrades: 30,
  shadowMinAvgPct: 3,
  /** test → active, on paper trades. */
  paperMinTrades: 15,
  paperMinDays: 5,
  minWinRate: 0.35,
  minProfitFactor: 1.2,
  /** active → test when the last N paper trades lose. */
  recentTrades: 15,
} as const;

const pct = (x: number) => `${Math.round(x * 100)}%`;
const pf = (s: PlaybookStats) => (s.profitFactor === null ? "∞" : s.profitFactor.toFixed(2));
const good = (s: PlaybookStats) => s.winRate >= PLAYBOOK_RULES.minWinRate && (s.profitFactor === null || s.profitFactor >= PLAYBOOK_RULES.minProfitFactor);

export function nextPlaybookStage(stage: PlaybookStage, shadow: PlaybookStats, paper: PlaybookStats, recentPaper: PlaybookStats): { stage: PlaybookStage; why: string } {
  const R = PLAYBOOK_RULES;
  const sh = `shadow ${shadow.n} trades, ${shadow.avgPct >= 0 ? "+" : ""}${shadow.avgPct.toFixed(1)}% avg, ${pct(shadow.winRate)} wins, PF ${pf(shadow)}`;
  if (stage === "study") {
    if (shadow.n >= R.shadowMinTrades && shadow.avgPct >= R.shadowMinAvgPct && good(shadow)) return { stage: "test", why: `${sh}: paper testing at half size` };
    // v4: quarter-size paper trades made in study can also earn the move up.
    const recentOk = recentPaper.n >= R.paperMinTrades && recentPaper.avgPct > 0 && good(recentPaper);
    if (recentOk) return { stage: "test", why: `last ${recentPaper.n} quarter-size paper trades +${recentPaper.avgPct.toFixed(1)}% avg, ${pct(recentPaper.winRate)} wins: paper testing at half size` };
    return { stage, why: `${sh} (needs ${R.shadowMinTrades}+, +${R.shadowMinAvgPct}% avg, ${pct(R.minWinRate)} wins, PF ${R.minProfitFactor}; or ${R.paperMinTrades} profitable quarter-size paper trades)` };
  }
  const pp = `paper ${paper.n} trades over ${paper.days} days, ${paper.avgPct >= 0 ? "+" : ""}${paper.avgPct.toFixed(1)}% avg, ${pct(paper.winRate)} wins, PF ${pf(paper)}`;
  if (stage === "active") {
    if (recentPaper.n >= R.recentTrades && recentPaper.avgPct < 0) return { stage: "test", why: `last ${recentPaper.n} paper trades ${recentPaper.avgPct.toFixed(1)}% avg: back to half size` };
    return { stage, why: pp };
  }
  // test
  // Judged on the latest trades, so a bad first week can't keep pulling a fixed playbook back down.
  if (recentPaper.n >= R.paperMinTrades && recentPaper.avgPct < 0) return { stage: "study", why: `last ${recentPaper.n} paper trades ${recentPaper.avgPct.toFixed(1)}% avg: losing, back to study` };
  if (paper.n >= R.paperMinTrades && paper.days >= R.paperMinDays && paper.avgPct > 0 && good(paper)) return { stage: "active", why: `${pp}: active, full size` };
  return { stage, why: `${pp} (needs ${R.paperMinTrades}+ over ${R.paperMinDays} days, profitable, ${pct(R.minWinRate)} wins, PF ${R.minProfitFactor})` };
}
