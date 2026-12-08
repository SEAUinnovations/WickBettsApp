// Realized P&L by period (day / week / month / year / all time) across every
// bot, split by demo/paper vs live. Pure: callers pass the closed trades.

export type Period = "day" | "week" | "month" | "year" | "all";
export const PERIODS: Period[] = ["day", "week", "month", "year", "all"];
export type Bot = "genesisfx" | "tradovate" | "pumpfun" | "optionslab";

export interface ClosedPnl {
  closedAt: Date;
  pnlUsd: number | null;
  bot: Bot;
  live: boolean;
}

export interface Bucket {
  pnlUsd: number;
  trades: number;
  wins: number;
  byBot: Record<Bot, number>;
}

/** Local wall-clock parts in a time zone. */
function partsIn(t: Date, tz: string): { y: number; m: number; d: number; wd: number } {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "numeric", day: "numeric", weekday: "short" }).formatToParts(t);
  const g = (k: string) => p.find((x) => x.type === k)?.value ?? "";
  return { y: Number(g("year")), m: Number(g("month")), d: Number(g("day")), wd: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(g("weekday")) };
}

/** UTC instant of local midnight on y-m-d in tz. */
export function midnightIn(y: number, m: number, d: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d);
  const local = new Date(new Date(guess).toLocaleString("en-US", { timeZone: tz }));
  const utc = new Date(new Date(guess).toLocaleString("en-US", { timeZone: "UTC" }));
  return new Date(guess + (utc.getTime() - local.getTime()));
}

/** Start of each period in tz (weeks start Monday). */
export function periodStarts(now: Date, tz: string): Record<Period, Date> {
  const { y, m, d, wd } = partsIn(now, tz);
  const back = (wd + 6) % 7;
  const mon = new Date(Date.UTC(y, m - 1, d - back));
  return {
    day: midnightIn(y, m, d, tz),
    week: midnightIn(mon.getUTCFullYear(), mon.getUTCMonth() + 1, mon.getUTCDate(), tz),
    month: midnightIn(y, m, 1, tz),
    year: midnightIn(y, 1, 1, tz),
    all: new Date(0),
  };
}

const empty = (): Bucket => ({ pnlUsd: 0, trades: 0, wins: 0, byBot: { genesisfx: 0, tradovate: 0, pumpfun: 0, optionslab: 0 } });

export function rollUp(rows: ClosedPnl[], now: Date, tz: string): Record<Period, { demo: Bucket; live: Bucket }> {
  const starts = periodStarts(now, tz);
  const out = Object.fromEntries(PERIODS.map((p) => [p, { demo: empty(), live: empty() }])) as Record<Period, { demo: Bucket; live: Bucket }>;
  for (const r of rows) {
    if (r.pnlUsd === null || !Number.isFinite(r.pnlUsd)) continue;
    for (const p of PERIODS) {
      if (r.closedAt.getTime() < starts[p].getTime()) continue;
      const b = out[p][r.live ? "live" : "demo"];
      b.pnlUsd += r.pnlUsd;
      b.trades++;
      if (r.pnlUsd > 0) b.wins++;
      b.byBot[r.bot] += r.pnlUsd;
    }
  }
  for (const p of PERIODS) for (const k of ["demo", "live"] as const) {
    const b = out[p][k];
    b.pnlUsd = Number(b.pnlUsd.toFixed(2));
    for (const bot of Object.keys(b.byBot) as Bot[]) b.byBot[bot] = Number(b.byBot[bot].toFixed(2));
  }
  return out;
}
