// Pure parsers and math for the free market-data sources (marketData.ts).
// Every function takes raw API output and returns hourly bars, oldest first.

export interface HBar {
  /** Bar open time, ms since epoch (UTC). */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

const HOUR = 3_600_000;
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN);

/**
 * Twelve Data /time_series (interval=1h, timezone=UTC):
 * { meta, values: [{ datetime: "2026-12-04 15:00:00", open, high, low, close }], status: "ok" }
 * values are newest first. Errors: { code, message, status: "error" }.
 */
export function parseTwelve(raw: unknown): HBar[] {
  const o = raw as { status?: string; message?: string; values?: Array<Record<string, unknown>> };
  if (!o || o.status === "error") throw new Error(`Twelve Data: ${o?.message ?? "error"}`);
  const out: HBar[] = [];
  for (const v of o.values ?? []) {
    const dt = String(v.datetime ?? "");
    const t = Date.parse(dt.length <= 10 ? `${dt}T00:00:00Z` : `${dt.replace(" ", "T")}Z`);
    const bar = { t, o: num(v.open), h: num(v.high), l: num(v.low), c: num(v.close) };
    if (Number.isFinite(t) && [bar.o, bar.h, bar.l, bar.c].every((x) => Number.isFinite(x) && x > 0)) out.push(bar);
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Coinbase Exchange candles: [[time(s), low, high, open, close, volume], ...], newest first. */
export function parseCoinbase(raw: unknown): HBar[] {
  if (!Array.isArray(raw)) throw new Error(`Coinbase: ${(raw as { message?: string })?.message ?? "bad response"}`);
  const out: HBar[] = [];
  for (const r of raw) {
    if (!Array.isArray(r) || r.length < 5) continue;
    const [time, low, high, open, close] = r.map(num);
    if ([time, low, high, open, close].every(Number.isFinite)) out.push({ t: time! * 1000, o: open!, h: high!, l: low!, c: close! });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * US Treasury daily par yield curve CSV (newest first):
 * Date,"1 Mo",...,"10 Yr",...  /  12/03/2026,4.29,...,5.08,...
 * Returns [{ day (ms, 00:00 UTC), y10 }] oldest first.
 */
export function parseTreasuryCsv(csv: string): Array<{ t: number; y10: number }> {
  const lines = csv.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const header = lines[0]!.split(",").map((h) => h.replace(/"/g, "").trim());
  const col = header.indexOf("10 Yr");
  if (col < 0) throw new Error("Treasury CSV: no 10 Yr column");
  const out: Array<{ t: number; y10: number }> = [];
  for (const line of lines.slice(1)) {
    const cells = line.split(",");
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec((cells[0] ?? "").trim());
    const y = num(cells[col]);
    if (!m || !Number.isFinite(y)) continue;
    out.push({ t: Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2])), y10: y });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * Daily values as hourly bars: each day's close is published around 20:00
 * UTC (after the US close), held flat until the next one. Lets hour-based
 * scorers (e.g. "change over 120h") use daily data without changing.
 */
export function dailyToHourly(days: Array<{ t: number; v: number }>, until: number, publishHourUtc = 20): HBar[] {
  if (!days.length) return [];
  const out: HBar[] = [];
  const first = days[0]!.t + publishHourUtc * HOUR;
  let i = 0;
  let cur = days[0]!.v;
  for (let t = first; t <= until; t += HOUR) {
    while (i + 1 < days.length && days[i + 1]!.t + publishHourUtc * HOUR <= t) cur = days[++i]!.v;
    out.push({ t, o: cur, h: cur, l: cur, c: cur });
  }
  return out;
}

/** CBOE delayed quote JSON ({ data: { current_price | close | last } }) → price. */
export function parseCboeQuote(raw: unknown): number | null {
  const d = (raw as { data?: Record<string, unknown> })?.data;
  if (!d) return null;
  for (const k of ["current_price", "last", "close", "price"]) {
    const v = num(d[k]);
    if (Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

/** Nasdaq API quote ({ data: { primaryData: { lastSalePrice: "$21,345.67" } } }) → price. */
export function parseNasdaqQuote(raw: unknown): number | null {
  const s = (raw as { data?: { primaryData?: { lastSalePrice?: string } } })?.data?.primaryData?.lastSalePrice;
  if (!s) return null;
  const v = Number(s.replace(/[$,\s]/g, ""));
  return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * Rescales a proxy's bars (an ETF) to the level of what it tracks (an index),
 * so prices and levels read like the real thing while % moves stay exact.
 */
export function scaleBars(bars: HBar[], level: number): HBar[] {
  const last = bars.at(-1)?.c;
  if (!last || !(level > 0)) return bars;
  const k = level / last;
  return bars.map((b) => ({ t: b.t, o: b.o * k, h: b.h * k, l: b.l * k, c: b.c * k }));
}

/**
 * ICE US Dollar Index from its six currency pairs:
 * 50.14348112 × EURUSD^−0.576 × USDJPY^0.136 × GBPUSD^−0.119 × USDCAD^0.091 × USDSEK^0.042 × USDCHF^0.036
 */
export const DXY_PAIRS = { EURUSD: -0.576, USDJPY: 0.136, GBPUSD: -0.119, USDCAD: 0.091, USDSEK: 0.042, USDCHF: 0.036 } as const;

export function dxyFromPairs(series: Record<keyof typeof DXY_PAIRS, HBar[]>): HBar[] {
  const maps = Object.fromEntries(
    (Object.keys(DXY_PAIRS) as Array<keyof typeof DXY_PAIRS>).map((k) => [k, new Map(series[k].map((b) => [b.t, b]))]),
  ) as Record<keyof typeof DXY_PAIRS, Map<number, HBar>>;
  const out: HBar[] = [];
  for (const b of series.EURUSD) {
    const parts = (Object.keys(DXY_PAIRS) as Array<keyof typeof DXY_PAIRS>).map((k) => maps[k].get(b.t));
    if (parts.some((p) => !p)) continue;
    const at = (f: "o" | "h" | "l" | "c") =>
      50.14348112 * (Object.keys(DXY_PAIRS) as Array<keyof typeof DXY_PAIRS>).reduce((acc, k, i) => acc * parts[i]![f] ** DXY_PAIRS[k], 1);
    const o = at("o"), c = at("c");
    // High/low of the index aren't the product of each pair's extremes; bound by open/close.
    out.push({ t: b.t, o, h: Math.max(o, c), l: Math.min(o, c), c });
  }
  return out;
}

/**
 * Token bucket for Twelve Data's free plan: 8 credits a minute, 800 a day
 * (we keep a margin). `take` waits for a free slot or refuses if the day is spent.
 */
export class CreditBudget {
  private readonly perMinute: number;
  private readonly perDay: number;
  private minute: number[] = [];
  private day = { start: 0, used: 0 };

  constructor(perMinute: number, perDay: number) {
    this.perMinute = perMinute;
    this.perDay = perDay;
  }

  /** ms to wait before `credits` can be spent now, or -1 if today's cap is reached. */
  waitFor(credits: number, now: number): number {
    const dayStart = Math.floor(now / 86_400_000) * 86_400_000;
    if (this.day.start !== dayStart) this.day = { start: dayStart, used: 0 };
    if (this.day.used + credits > this.perDay) return -1;
    this.minute = this.minute.filter((t) => now - t < 60_000);
    if (this.minute.length + credits <= this.perMinute) return 0;
    const oldest = this.minute[this.minute.length + credits - this.perMinute - 1] ?? this.minute[0]!;
    return 60_000 - (now - oldest) + 50;
  }

  spend(credits: number, now: number): void {
    for (let i = 0; i < credits; i++) this.minute.push(now);
    this.day.used += credits;
  }

  get usedToday(): number {
    return this.day.used;
  }
}

/** CBOE's VIX_History.csv ("DATE,OPEN,HIGH,LOW,CLOSE", dates MM/DD/YYYY) → daily closes. */
export function parseCboeVixHistory(csv: string): Array<{ t: number; v: number }> {
  const out: Array<{ t: number; v: number }> = [];
  for (const line of csv.split(/\r?\n/).slice(1)) {
    const [d, , , , c] = line.split(",");
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec((d ?? "").trim());
    const v = Number(c);
    if (m && Number.isFinite(v) && v > 0) out.push({ t: Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2])), v });
  }
  return out.sort((a, b) => a.t - b.t);
}
