// Trade journal: turns closed trades from both bots into one shape with the
// reason for the trade, the result in R and money, a letter grade, a short
// review and a next step. Pure (no DB); routes/journal.ts feeds it.
//
// Grading weighs outcome and process. A planned −1R loss is a C: the plan
// worked, the market didn't. Losing more than the plan allowed is an F, and
// a winner that gave most of its gain back loses a grade.

export type JournalSource = "genesisfx" | "pumpfun";

export interface JournalEntry {
  id: string;
  source: JournalSource;
  account: string;
  live: boolean;
  symbol: string;
  name: string;
  side: "long" | "short";
  playbook: string | null;
  openedAt: string;
  closedAt: string;
  holdMinutes: number;
  entry: number;
  exit: number | null;
  stop: number | null;
  target: number | null;
  /** Result in R (profit ÷ planned risk), when the risk is known. */
  r: number | null;
  pnlUsd: number | null;
  pnlNative: number | null;
  pnlUnit: string;
  exitReason: string;
  estimated: boolean;
  why: string[];
  grade: Grade;
  review: string[];
  next: string;
  /** Lots traded (GenesisFX), price move in points, and your own review (tags, strategy, note). */
  lots?: number | null;
  points?: number | null;
  strategyTag?: string | null;
  tradeReview?: import("./tradeReview.js").TradeReview | null;
}

export type Grade = "A" | "B" | "C" | "D" | "F";

export interface GradeInput {
  r: number | null;
  /** Best open profit reached, in R, when known. */
  mfeR?: number | null;
  exitReason: string;
  win: boolean;
}

export function gradeTrade(g: GradeInput): Grade {
  if (g.r === null) return g.win ? "B" : "D";
  let score: number;
  if (g.r >= 2) score = 4;
  else if (g.r >= 1) score = 3.2;
  else if (g.r > 0.05) score = 2.6;
  else if (g.r >= -0.05) score = 2.3; // scratch
  else if (g.r >= -1.1) score = 2; // planned loss: stop did its job
  else score = 0.5; // lost more than planned
  if (g.mfeR != null && g.r > -1.1 && g.mfeR >= 1.5 && g.r < g.mfeR * 0.35) score -= 0.6; // gave back most of a good move
  return score >= 3.6 ? "A" : score >= 2.9 ? "B" : score >= 1.9 ? "C" : score >= 1 ? "D" : "F";
}

export function reviewTrade(t: {
  source: JournalSource;
  r: number | null;
  mfeR?: number | null;
  exitReason: string;
  holdMinutes: number;
  pnlText: string;
  win: boolean;
  estimated: boolean;
}): { review: string[]; next: string } {
  const review: string[] = [];
  const reason = t.exitReason.toLowerCase();
  review.push(`${t.win ? "Won" : t.r !== null && Math.abs(t.r) < 0.05 ? "Scratched" : "Lost"} ${t.pnlText}${t.r !== null ? ` (${t.r >= 0 ? "+" : ""}${t.r.toFixed(2)}R)` : ""} after ${fmtHold(t.holdMinutes)}; exit: ${t.exitReason}.`);
  if (t.estimated) review.push("Exit price estimated from the last quote before the position closed.");

  let next: string;
  if (t.r !== null && t.r < -1.1) {
    review.push("Lost more than the planned 1R: slippage or a gap through the stop.");
    next = "Avoid entries in the minutes around high-impact news and thin markets; consider a smaller size on this symbol.";
  } else if (!t.win && t.holdMinutes <= 20) {
    review.push("Stopped out fast: the entry was early or right into a level.");
    next = "Wait for the retest candle to close before entering; no size change.";
  } else if (!t.win) {
    review.push("A planned loss: the stop did its job.");
    next = "No change. Losses inside 1R are part of the plan; the pipeline benches the playbook if they keep coming.";
  } else if (reason.includes("trail")) {
    review.push(t.mfeR != null && t.r !== null && t.r < t.mfeR * 0.35 ? "The trailing stop gave back most of the open profit." : "The trailing stop locked in profit.");
    next = t.mfeR != null && t.r !== null && t.r < t.mfeR * 0.35 ? "Consider taking part profit at +1.5R before trailing." : "Keep taking this setup; trailing is working.";
  } else if (reason.includes("target")) {
    review.push("Played out to the target.");
    next = "Repeat: same setup, same size.";
  } else if (reason.includes("time")) {
    review.push("Closed on the time limit: the move never came.");
    next = "Fine to keep; if time stops keep showing up on this playbook, its entries need more momentum.";
  } else {
    next = "Keep the plan.";
  }
  if (t.source === "pumpfun" && t.win && t.r !== null && t.r >= 2) review.push("Memecoin runner: the partial at TP1 plus the trail paid.");
  return { review, next };
}

function fmtHold(min: number): string {
  if (min < 60) return `${Math.max(1, Math.round(min))} min`;
  if (min < 48 * 60) return `${(min / 60).toFixed(1)} h`;
  return `${Math.round(min / 1440)} days`;
}

export function money(n: number | null, unit = "USD"): string {
  if (n === null || !Number.isFinite(n)) return "—";
  if (unit === "SOL") return `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(4)} SOL`;
  return `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;
}

/** Day totals keyed by YYYY-MM-DD in the viewer's time zone. */
export function dayTotals(entries: Array<{ closedAt: string; pnlUsd: number | null }>, tz: string): Record<string, { pnlUsd: number; trades: number; wins: number }> {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const out: Record<string, { pnlUsd: number; trades: number; wins: number }> = {};
  for (const e of entries) {
    const d = f.format(new Date(e.closedAt));
    const cur = (out[d] ??= { pnlUsd: 0, trades: 0, wins: 0 });
    cur.trades++;
    cur.pnlUsd += e.pnlUsd ?? 0;
    if ((e.pnlUsd ?? 0) > 0) cur.wins++;
  }
  for (const v of Object.values(out)) v.pnlUsd = Number(v.pnlUsd.toFixed(2));
  return out;
}
