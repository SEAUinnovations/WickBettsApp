// Daily trading session review for the journal (Dec 15): what traded, what it made, transfers
// kept apart from P&L, halts, and a few plain lessons. Pure; sessionReview.test.ts.

export interface ReviewTrade {
  account: string;
  live: boolean;
  symbol: string;
  pnlUsd: number | null;
  r: number | null;
  holdMinutes: number;
  exitReason: string;
  /** Opened by hand (the owner) rather than by a bot lane. */
  hand: boolean;
  /** An "unmatched" cash line (fees, swaps or trades the bot didn't record), not a trade. */
  adjust: boolean;
  grade: string;
}

export interface ReviewFlow {
  account: string;
  live: boolean;
  kind: "deposit" | "withdrawal";
  amount: number;
}

export interface ReviewEvent {
  account: string;
  kind: "halt" | "resume";
  message: string;
}

export interface SessionReview {
  date: string;
  live: boolean;
  headline: string;
  pnlUsd: number;
  trades: number;
  wins: number;
  lines: string[];
  transfers: string[];
  lessons: string[];
}

const usd = (n: number) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;
const plain = (n: number) => `$${Math.abs(n).toFixed(2)}`;

export function buildSessionReview(x: { date: string; live: boolean; trades: ReviewTrade[]; flows: ReviewFlow[]; events: ReviewEvent[] }): SessionReview {
  const all = x.trades.filter((t) => t.live === x.live);
  const real = all.filter((t) => !t.adjust);
  const adjust = all.filter((t) => t.adjust);
  const pnl = round2(all.reduce((s, t) => s + (t.pnlUsd ?? 0), 0));
  const wins = real.filter((t) => (t.pnlUsd ?? 0) > 0).length;
  const losses = real.filter((t) => (t.pnlUsd ?? 0) < 0).length;
  const flows = x.flows.filter((f) => f.live === x.live);
  const day = new Date(`${x.date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

  const headline = real.length
    ? `${day}: ${usd(pnl)} on ${real.length} trade${real.length === 1 ? "" : "s"} (${wins} won, ${losses} lost${real.length ? `, ${Math.round((wins / real.length) * 100)}%` : ""})`
    : adjust.length
      ? `${day}: no trades closed; ${usd(pnl)} in cash changes`
      : `${day}: no trades closed`;

  const lines: string[] = [];
  for (const acct of [...new Set(all.map((t) => t.account))]) {
    const ts = real.filter((t) => t.account === acct);
    const net = round2(all.filter((t) => t.account === acct).reduce((s, t) => s + (t.pnlUsd ?? 0), 0));
    const hand = ts.filter((t) => t.hand);
    const bot = ts.filter((t) => !t.hand);
    const parts = [`${acct}: ${usd(net)}`];
    if (bot.length) parts.push(`bot ${bot.length} trade${bot.length === 1 ? "" : "s"} ${usd(sum(bot))}`);
    if (hand.length) parts.push(`by hand ${hand.length} ${usd(sum(hand))}`);
    const adj = all.filter((t) => t.account === acct && t.adjust);
    if (adj.length) parts.push(`unmatched cash ${usd(sum(adj))}`);
    lines.push(parts.join(" · "));
  }
  if (real.length) {
    const best = real.reduce((a, b) => ((b.pnlUsd ?? 0) > (a.pnlUsd ?? 0) ? b : a));
    const worst = real.reduce((a, b) => ((b.pnlUsd ?? 0) < (a.pnlUsd ?? 0) ? b : a));
    lines.push(`Best ${best.symbol} ${usd(best.pnlUsd ?? 0)}${best.hand ? " (by hand)" : ""} · worst ${worst.symbol} ${usd(worst.pnlUsd ?? 0)}${worst.hand ? " (by hand)" : ""}`);
    const bySym = group(real, (t) => t.symbol);
    const top = [...bySym.entries()].sort((a, b) => b[1].length - a[1].length)[0];
    if (top && top[1].length >= 3) lines.push(`Most traded: ${top[0]} ×${top[1].length} (${usd(sum(top[1]))})`);
  }
  for (const e of x.events) lines.push(`${e.account}: ${e.kind === "halt" ? "halted" : "resumed"} — ${e.message}`);

  const transfers = flows.map((f) => `${f.kind === "deposit" ? "Deposit" : "Withdrawal"} ${plain(f.amount)} (${f.account}) — money moved, not counted as profit or loss`);

  const lessons: string[] = [];
  const hand = real.filter((t) => t.hand);
  if (hand.length >= 5) {
    const syms = group(hand, (t) => t.symbol);
    const [sym, ts] = [...syms.entries()].sort((a, b) => b[1].length - a[1].length)[0]!;
    if (ts.length >= 5) lessons.push(`${ts.length} hand trades on ${sym} (${usd(sum(ts))}): stacked entries on one market add up fast — size the stack as one position.`);
  }
  const quickStops = real.filter((t) => (t.pnlUsd ?? 0) < 0 && t.holdMinutes < 5 && /stop/i.test(t.exitReason));
  if (quickStops.length >= 2) lessons.push(`${quickStops.length} losses stopped out within 5 minutes: stops may sit inside the noise or the spread.`);
  if (losses >= 3 && wins === 0) lessons.push("No winners this session: check the market regime before the next one.");
  if (real.length && wins / real.length >= 0.6 && pnl > 0) lessons.push("Winning session: note what the setups had in common.");
  const fGrades = real.filter((t) => t.grade === "F" || t.grade === "D").length;
  if (fGrades >= 3) lessons.push(`${fGrades} trades graded D/F: review their entries in the journal.`);
  if (adjust.length) lessons.push(`Unmatched cash ${usd(sum(adjust))}: fees, swaps, or trades not recorded yet (the history scan matches them).`);

  return { date: x.date, live: x.live, headline, pnlUsd: pnl, trades: real.length, wins, lines, transfers, lessons };
}

/** The NY session is reviewed once after it ends: 4:15 PM New York time or later, weekdays. Pure. */
export function reviewDue(now: Date): { due: boolean; date: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" }).formatToParts(now).map((x) => [x.type, x.value]));
  const date = `${p.year}-${p.month}-${p.day}`;
  const mins = Number(p.hour) * 60 + Number(p.minute);
  return { due: !["Sat", "Sun"].includes(String(p.weekday)) && mins >= 16 * 60 + 15, date };
}

function sum(ts: ReviewTrade[]): number {
  return round2(ts.reduce((s, t) => s + (t.pnlUsd ?? 0), 0));
}
function group<T>(xs: T[], k: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) m.set(k(x), [...(m.get(k(x)) ?? []), x]);
  return m;
}
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
