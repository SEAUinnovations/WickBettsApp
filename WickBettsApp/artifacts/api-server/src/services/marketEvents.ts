// Scheduled market-moving events ("big news days"). Pure, no I/O.
// Shared by the auto-trader's calendar agent (blackouts) and the signal
// scanner's "keep in mind" star (economicCalendar.ts).
//
// OFFICIAL dates come from the publishing agency's schedule (sources below).
// Outside those tables (older history for backtests, or a year not published
// yet) a rule-based estimate is used and flagged `approximate`.
//   Fed (FOMC):  federalreserve.gov/monetarypolicy/fomccalendars.htm
//                (2027 revised Nov 12, 2026: Oct 26-27 has no policy decision;
//                December moved to Nov 16-17)
//   BLS (CPI, jobs, PPI): bls.gov/schedule/news_release/{cpi,empsit,ppi}.htm
//   BEA (PCE / personal income, GDP advance): bea.gov/news/schedule/next-year
//   Census (retail sales): census.gov/retail/release_schedule.html
//   Bank of England: bankofengland.co.uk (MPC dates for 2027), 12:00 London
//   Bank of Japan: boj.or.jp/en/mopo/mpmsche_minu (decision on the final day,
//                  usually around midday Tokyo, but not at a fixed minute)
// Update these tables when the agencies publish the next year (usually by
// autumn). Last updated: 2026-12-06.

export type EventImpact = "high" | "medium";
export type EventScope = "all" | "indexes" | "gbpjpy" | "usd"; // usd = indexes, metals, GBPJPY (everything we trade is USD-sensitive)

export interface MarketEvent {
  id: string;
  name: string;
  /** UTC ms of the release. */
  at: number;
  impact: EventImpact;
  /** Which instruments it should block. */
  scope: EventScope;
  approximate: boolean;
  /** Blackout window around `at`. */
  beforeMs: number;
  afterMs: number;
}

const MIN = 60_000;
const HIGH_WINDOW = { beforeMs: 15 * MIN, afterMs: 30 * MIN };
const MEDIUM_WINDOW = { beforeMs: 5 * MIN, afterMs: 15 * MIN };

// ── Official schedules ───────────────────────────────────────────────────────

/** FOMC statement days (second day of each meeting), 14:00 ET. */
export const FOMC_DATES = [
  // 2026
  "2026-01-28", "2026-03-18", "2026-04-29", "2026-06-17", "2026-07-29", "2026-09-16", "2026-10-28", "2026-12-09",
  // 2027 (revised schedule; Oct 26-27 is a strategy-only meeting with no decision)
  "2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09", "2027-07-28", "2027-09-15", "2027-11-17",
  // 2028
  "2028-01-26",
];

const CPI_DATES = [
  "2026-11-10", "2026-12-10",
  "2027-01-13", "2027-02-11", "2027-03-10", "2027-04-13", "2027-05-12", "2027-06-10",
  "2027-07-14", "2027-08-11", "2027-09-14", "2027-10-14", "2027-11-10", "2027-12-10",
];

const NFP_DATES = [
  "2026-11-06", "2026-12-04",
  "2027-01-08", "2027-02-05", "2027-03-05", "2027-04-02", "2027-05-07", "2027-06-04",
  "2027-07-02", "2027-08-06", "2027-09-03", "2027-10-08", "2027-11-05", "2027-12-03",
];

const PPI_DATES = [
  "2027-01-14", "2027-02-12", "2027-03-12", "2027-04-14", "2027-05-13", "2027-06-11",
  "2027-07-15", "2027-08-10", "2027-09-10", "2027-10-15", "2027-11-12", "2027-12-15",
];

const PCE_DATES = [
  "2027-01-28", "2027-02-25", "2027-03-31", "2027-04-29", "2027-05-27", "2027-06-25",
  "2027-07-29", "2027-08-25", "2027-09-30", "2027-10-28", "2027-11-24", "2027-12-22",
];

const GDP_ADVANCE_DATES = ["2027-01-28", "2027-04-29", "2027-07-29", "2027-10-28"];

const RETAIL_DATES = [
  "2026-10-15", "2026-11-17", "2026-12-16",
  "2027-01-15", "2027-02-17", "2027-03-16", "2027-04-16", "2027-05-14", "2027-06-16",
  "2027-07-16", "2027-08-16", "2027-09-16", "2027-10-15", "2027-11-16", "2027-12-15",
];

/** Bank of England Bank Rate announcements, 12:00 London. */
const BOE_DATES = [
  "2026-02-05", "2026-03-19", "2026-04-30", "2026-06-18", "2026-07-30", "2026-09-17", "2026-11-05", "2026-12-17",
  "2027-02-04", "2027-03-18", "2027-04-29", "2027-06-17", "2027-07-29", "2027-09-16", "2027-11-04", "2027-12-16",
];

/** Bank of Japan decision day (final day of each meeting). */
const BOJ_DATES = [
  "2026-12-18",
  "2027-01-22", "2027-03-18", "2027-04-28", "2027-06-11", "2027-07-22", "2027-09-22", "2027-10-29", "2027-12-17",
];

/** Range each official table covers (inclusive, YYYY-MM). Outside it, rules apply. */
const COVERAGE: Record<string, [string, string]> = {
  fomc: ["2026-01", "2028-01"],
  cpi: ["2026-11", "2027-12"],
  nfp: ["2026-11", "2027-12"],
  ppi: ["2027-01", "2027-12"],
  pce: ["2027-01", "2027-12"],
  gdp: ["2027-01", "2027-12"],
  retail: ["2026-10", "2027-12"],
  boe: ["2026-01", "2027-12"],
  boj: ["2026-12", "2027-12"],
};

// ── Time zones ───────────────────────────────────────────────────────────────

function nthSunday(y: number, m0: number, n: number): number {
  const first = new Date(Date.UTC(y, m0, 1)).getUTCDay();
  return 1 + ((7 - first) % 7) + 7 * (n - 1);
}
function lastSunday(y: number, m0: number): number {
  const last = new Date(Date.UTC(y, m0 + 1, 0));
  return last.getUTCDate() - last.getUTCDay();
}

/** US Eastern UTC offset in hours (4 during DST, 5 otherwise). */
export function easternOffsetHours(y: number, m0: number, d: number): number {
  const t = Date.UTC(y, m0, d);
  return t >= Date.UTC(y, 2, nthSunday(y, 2, 2)) && t < Date.UTC(y, 10, nthSunday(y, 10, 1)) ? 4 : 5;
}

/** UK offset in hours (1 during BST, 0 otherwise). */
export function londonOffsetHours(y: number, m0: number, d: number): number {
  const t = Date.UTC(y, m0, d);
  return t >= Date.UTC(y, 2, lastSunday(y, 2)) && t < Date.UTC(y, 9, lastSunday(y, 9)) ? 1 : 0;
}

export function etToUtcMs(y: number, m0: number, d: number, hh: number, mm: number): number {
  return Date.UTC(y, m0, d, hh + easternOffsetHours(y, m0, d), mm);
}

function parse(iso: string): [number, number, number] {
  const [y, m, d] = iso.split("-").map(Number);
  return [y, m - 1, d];
}

// ── Rule-based estimates (outside official coverage) ────────────────────────

function isWeekday(y: number, m0: number, d: number) {
  const w = new Date(Date.UTC(y, m0, d)).getUTCDay();
  return w !== 0 && w !== 6;
}
/** Moves a weekend day to the next Monday. */
function nextWeekday(y: number, m0: number, d: number): number {
  let day = d;
  while (!isWeekday(y, m0, day)) day++;
  return day;
}
/** n-th business day of the month (no holiday calendar). */
function nthBusinessDay(y: number, m0: number, n: number): number {
  let count = 0;
  for (let d = 1; d <= 31; d++) {
    if (isWeekday(y, m0, d) && ++count === n) return d;
  }
  return n;
}
function lastWeekdayOnOrBefore(y: number, m0: number, d: number): number {
  let day = d;
  while (!isWeekday(y, m0, day)) day--;
  return day;
}

type Rule = (y: number, m0: number) => number | null;
const RULES: Record<string, Rule> = {
  nfp: (y, m0) => 1 + ((5 - new Date(Date.UTC(y, m0, 1)).getUTCDay() + 7) % 7),
  cpi: (y, m0) => nextWeekday(y, m0, 12),
  ppi: (y, m0) => nextWeekday(y, m0, 14),
  retail: (y, m0) => nextWeekday(y, m0, 15),
  pce: (y, m0) => lastWeekdayOnOrBefore(y, m0, 28),
  gdp: (y, m0) => ([0, 3, 6, 9].includes(m0) ? lastWeekdayOnOrBefore(y, m0, 28) : null),
};

function inCoverage(key: string, y: number, m0: number) {
  const [a, b] = COVERAGE[key];
  const ym = `${y}-${String(m0 + 1).padStart(2, "0")}`;
  return ym >= a && ym <= b;
}

// ── Event list ───────────────────────────────────────────────────────────────

interface Series {
  key: string;
  name: string;
  impact: EventImpact;
  scope: EventScope;
  official: string[];
  /** Release time builder for a date. */
  time: (y: number, m0: number, d: number) => number;
  window?: { beforeMs: number; afterMs: number };
}

const at830 = (y: number, m0: number, d: number) => etToUtcMs(y, m0, d, 8, 30);

const SERIES: Series[] = [
  { key: "fomc", name: "FOMC rate decision", impact: "high", scope: "all", official: FOMC_DATES, time: (y, m, d) => etToUtcMs(y, m, d, 14, 0),
    // Statement at 2:00, press conference 2:30: keep out until it's done.
    window: { beforeMs: 30 * MIN, afterMs: 90 * MIN } },
  { key: "cpi", name: "US CPI inflation", impact: "high", scope: "all", official: CPI_DATES, time: at830 },
  { key: "nfp", name: "US jobs report (NFP)", impact: "high", scope: "all", official: NFP_DATES, time: at830 },
  { key: "pce", name: "US PCE inflation / personal income", impact: "high", scope: "all", official: PCE_DATES, time: at830 },
  { key: "gdp", name: "US GDP (advance)", impact: "high", scope: "all", official: GDP_ADVANCE_DATES, time: at830 },
  { key: "ppi", name: "US PPI inflation", impact: "high", scope: "all", official: PPI_DATES, time: at830 },
  { key: "retail", name: "US retail sales", impact: "high", scope: "all", official: RETAIL_DATES, time: at830 },
  { key: "boe", name: "Bank of England rate decision", impact: "high", scope: "gbpjpy", official: BOE_DATES,
    time: (y, m, d) => Date.UTC(y, m, d, 12 - londonOffsetHours(y, m, d), 0) },
  { key: "boj", name: "Bank of Japan rate decision", impact: "high", scope: "gbpjpy", official: BOJ_DATES,
    // Announced around midday Tokyo (~03:00 UTC) with no fixed minute: wide window.
    time: (y, m, d) => Date.UTC(y, m, d, 3, 0), window: { beforeMs: 60 * MIN, afterMs: 150 * MIN } },
];

/**
 * All scheduled events in [fromMs, toMs]: official dates where published,
 * rule-based estimates elsewhere, plus the ISM business surveys (first and
 * third business day, 10:00 ET, medium impact).
 */
export function scheduledEvents(fromMs: number, toMs: number): MarketEvent[] {
  const out: MarketEvent[] = [];
  const push = (s: Series, y: number, m0: number, d: number, approximate: boolean) => {
    const at = s.time(y, m0, d);
    if (at < fromMs - 3 * 3_600_000 || at > toMs + 3 * 3_600_000) return;
    out.push({
      id: `${s.key}-${y}-${m0 + 1}-${d}`,
      name: approximate ? `${s.name} (approx. date)` : s.name,
      at,
      impact: s.impact,
      scope: s.scope,
      approximate,
      ...(s.window ?? (s.impact === "high" ? HIGH_WINDOW : MEDIUM_WINDOW)),
    });
  };

  for (const s of SERIES) {
    for (const iso of s.official) {
      const [y, m0, d] = parse(iso);
      push(s, y, m0, d, false);
    }
  }

  // Month by month for rule-based estimates and ISM.
  const start = new Date(fromMs);
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - 1, 1));
  while (cursor.getTime() <= toMs) {
    const y = cursor.getUTCFullYear();
    const m0 = cursor.getUTCMonth();
    for (const s of SERIES) {
      const rule = RULES[s.key];
      if (!rule || inCoverage(s.key, y, m0)) continue;
      const d = rule(y, m0);
      if (d) push(s, y, m0, d, true);
    }
    const ismM = nthBusinessDay(y, m0, 1);
    const ismS = nthBusinessDay(y, m0, 3);
    const ism = (name: string): Series => ({ key: "ism", name, impact: "medium", scope: "all", official: [], time: (yy, mm, dd) => etToUtcMs(yy, mm, dd, 10, 0) });
    push(ism("ISM manufacturing PMI"), y, m0, ismM, false);
    push(ism("ISM services PMI"), y, m0, ismS, false);
    cursor.setUTCMonth(m0 + 1);
  }

  return out.filter((e) => e.at >= fromMs && e.at <= toMs).sort((a, b) => a.at - b.at);
}

/**
 * Earnings for a mega-cap that moves the indexes: reported after the US
 * close, so block index entries from 15:45 ET that day through 10:00 ET the
 * next trading day (the overnight gap and the opening reaction).
 */
export function earningsEvent(ticker: string, reportDate: Date): MarketEvent {
  const y = reportDate.getUTCFullYear();
  const m0 = reportDate.getUTCMonth();
  const d = reportDate.getUTCDate();
  const at = etToUtcMs(y, m0, d, 16, 0);
  let ny = y;
  let nm = m0;
  let nd = d + 1;
  const next = new Date(Date.UTC(ny, nm, nd));
  while (next.getUTCDay() === 0 || next.getUTCDay() === 6) next.setUTCDate(next.getUTCDate() + 1);
  ny = next.getUTCFullYear();
  nm = next.getUTCMonth();
  nd = next.getUTCDate();
  const reopen = etToUtcMs(ny, nm, nd, 10, 0);
  return {
    id: `earnings-${ticker}-${y}-${m0 + 1}-${d}`,
    name: `${ticker} earnings (after close)`,
    at,
    impact: "high",
    scope: "indexes",
    approximate: true, // report day is confirmed; the exact minute isn't
    beforeMs: 15 * MIN,
    afterMs: reopen - at,
  };
}

/** Mega-caps whose earnings move NAS100 / SPX500 / US30. */
export const INDEX_MOVING_EARNINGS = ["NVDA", "AAPL", "MSFT", "AMZN", "GOOGL", "META", "AVGO", "TSLA"];

/** Does this event's scope include the given instrument class? */
export function eventApplies(e: MarketEvent, cls: "index" | "metal" | "fx" | "crypto"): boolean {
  if (e.scope === "all" || e.scope === "usd") return true;
  if (e.scope === "indexes") return cls === "index";
  if (e.scope === "gbpjpy") return cls === "fx";
  return false;
}
