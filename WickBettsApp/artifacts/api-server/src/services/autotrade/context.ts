// Pure logic for the market-context agents and the coordinator that merges
// them. No I/O; the agents that fetch data live in contextAgents.ts.
//
// Agents
//   index     NAS100 / US30 / SPX500 trend + momentum from 1H bars   (backtestable)
//   macro     VIX / dollar / gold / bonds regime (macroConfluence.ts)  (live only)
//   news      LLM read of the latest market headlines                 (live only)
//   calendar  blackout around NFP, CPI and FOMC releases              (backtestable)
// Coordinator
//   turns those into, per symbol: a bias from −1 (bearish) to +1 (bullish),
//   whether longs/shorts are allowed, and a position-size multiplier.

import { ema, rsi, type Bar, type Side } from "./strategy.js";
import { SYMBOL_SPECS, INDEX_SYMBOLS, type CanonSymbol } from "./symbols.js";

const clamp = (v: number, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, v));

// ── Index agent ──────────────────────────────────────────────────────────────

/**
 * Per-bar trend score in [−1, 1] from 1H bars:
 *   0.4 × (close vs EMA200) + 0.3 × (EMA50 vs EMA200) + 0.3 × RSI momentum
 * Computed over the whole series in one pass so the backtester can look up
 * the score at any past hour without lookahead.
 */
export function indexTrendScores(bars: Bar[]): number[] {
  const closes = bars.map((b) => b.c);
  const e50 = ema(closes, 50);
  const e200 = ema(closes, 200);
  const r = rsi(closes, 14);
  return closes.map((c, i) => {
    if (![e50[i], e200[i], r[i]].every(Number.isFinite)) return NaN;
    return clamp(0.4 * Math.sign(c - e200[i]) + 0.3 * Math.sign(e50[i] - e200[i]) + 0.3 * clamp((r[i] - 50) / 20));
  });
}

/** Score as of time t: the last bar that had CLOSED by t. */
export function scoreAt(bars: Bar[], scores: number[], barMs: number, t: number): number | null {
  let lo = 0;
  let hi = bars.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t + barMs <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found < 0) return null;
  const s = scores[found];
  return Number.isFinite(s) ? s : null;
}

// ── Calendar agent ───────────────────────────────────────────────────────────

/** US Eastern UTC offset in hours (4 during DST, 5 otherwise). */
export function easternOffsetHours(y: number, m0: number, d: number): number {
  const nthSunday = (month0: number, n: number) => {
    const first = new Date(Date.UTC(y, month0, 1)).getUTCDay();
    return 1 + ((7 - first) % 7) + 7 * (n - 1);
  };
  const dstStart = Date.UTC(y, 2, nthSunday(2, 2)); // 2nd Sunday of March
  const dstEnd = Date.UTC(y, 10, nthSunday(10, 1)); // 1st Sunday of November
  const t = Date.UTC(y, m0, d);
  return t >= dstStart && t < dstEnd ? 4 : 5;
}

function etToUtcMs(y: number, m0: number, d: number, hh: number, mm: number): number {
  return Date.UTC(y, m0, d, hh + easternOffsetHours(y, m0, d), mm);
}

export interface CalendarEvent {
  name: string;
  at: number;
  approximate: boolean;
}

/**
 * High-impact US releases in [fromMs, toMs]:
 *   NFP  first Friday, 08:30 ET
 *   CPI  ~12th of the month (next weekday), 08:30 ET (approximate: BLS publishes the real date)
 *   FOMC statement days, 14:00 ET (dates passed in from economicCalendar.ts)
 */
export function highImpactEvents(fromMs: number, toMs: number, fomcDates: string[]): CalendarEvent[] {
  const out: CalendarEvent[] = [];
  const start = new Date(fromMs);
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  while (cursor.getTime() <= toMs) {
    const y = cursor.getUTCFullYear();
    const m = cursor.getUTCMonth();
    const firstDow = new Date(Date.UTC(y, m, 1)).getUTCDay();
    const firstFriday = 1 + ((5 - firstDow + 7) % 7);
    out.push({ name: "US jobs report (NFP)", at: etToUtcMs(y, m, firstFriday, 8, 30), approximate: false });
    let cpiDay = 12;
    const dow = new Date(Date.UTC(y, m, cpiDay)).getUTCDay();
    if (dow === 6) cpiDay += 2;
    else if (dow === 0) cpiDay += 1;
    out.push({ name: "US CPI (approx. date)", at: etToUtcMs(y, m, cpiDay, 8, 30), approximate: true });
    cursor.setUTCMonth(m + 1);
  }
  for (const iso of fomcDates) {
    const [y, m, d] = iso.split("-").map(Number);
    out.push({ name: "FOMC rate decision", at: etToUtcMs(y, m - 1, d, 14, 0), approximate: false });
  }
  return out.filter((e) => e.at >= fromMs && e.at <= toMs).sort((a, b) => a.at - b.at);
}

export const BLACKOUT_BEFORE_MS = 15 * 60_000;
export const BLACKOUT_AFTER_MS = 30 * 60_000;

/** The event whose blackout window (15 min before → 30 min after) contains t, if any. */
export function blackoutAt(t: number, events: CalendarEvent[]): CalendarEvent | null {
  return events.find((e) => t >= e.at - BLACKOUT_BEFORE_MS && t <= e.at + BLACKOUT_AFTER_MS) ?? null;
}

// ── News agent output ────────────────────────────────────────────────────────

export interface NewsRead {
  /** −1 bearish … +1 bullish for US stock indexes. */
  equities: number;
  /** −1 bearish … +1 bullish for gold/silver. */
  metals: number;
  /** +1 = flight to the yen (risk-off), −1 = yen weakening. */
  yenHaven: number;
  summary: string;
  headlineCount: number;
}

/** Validates and clamps whatever the LLM returned. */
export function parseNewsRead(raw: unknown, headlineCount: number): NewsRead | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? clamp(v) : null);
  const equities = n(o.equities);
  const metals = n(o.metals);
  const yenHaven = n(o.yenHaven);
  if (equities === null || metals === null || yenHaven === null) return null;
  return {
    equities,
    metals,
    yenHaven,
    summary: typeof o.summary === "string" ? o.summary.slice(0, 400) : "",
    headlineCount,
  };
}

// ── Coordinator ──────────────────────────────────────────────────────────────

export interface ContextInputs {
  /** Index agent score per index, or null if unavailable. */
  indexScores: Partial<Record<CanonSymbol, number | null>>;
  /** Macro regime score, roughly −4 (risk-off) … +4 (risk-on). */
  macroScore: number | null;
  news: NewsRead | null;
  blackout: CalendarEvent | null;
}

export interface SymbolView {
  bias: number;
  /** Share of the possible evidence that was available (0–1). */
  confidence: number;
  drivers: string[];
}

export interface ContextVerdict {
  ok: boolean;
  sizeMultiplier: number;
  reason: string;
}

/** Weighted average over the components that are available. */
function blend(parts: Array<[number | null | undefined, number, string]>): SymbolView {
  let sum = 0;
  let wsum = 0;
  let wall = 0;
  const drivers: string[] = [];
  for (const [v, w, label] of parts) {
    wall += w;
    if (v === null || v === undefined || !Number.isFinite(v)) continue;
    sum += v * w;
    wsum += w;
    drivers.push(`${label} ${v >= 0 ? "+" : ""}${v.toFixed(2)}`);
  }
  return { bias: wsum ? clamp(sum / wsum) : 0, confidence: wall ? wsum / wall : 0, drivers };
}

export function equityBreadth(indexScores: ContextInputs["indexScores"]): number | null {
  const vals = INDEX_SYMBOLS.map((s) => indexScores[s]).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
}

export function symbolView(sym: CanonSymbol, inp: ContextInputs): SymbolView {
  const breadth = equityBreadth(inp.indexScores);
  const macro = inp.macroScore === null ? null : clamp(inp.macroScore / 4);
  const cls = SYMBOL_SPECS[sym].assetClass;
  if (cls === "index") {
    return blend([
      [inp.indexScores[sym], 0.45, `${sym} trend`],
      [breadth, 0.25, "index breadth"],
      [macro, 0.15, "macro risk-on"],
      [inp.news?.equities, 0.15, "news (stocks)"],
    ]);
  }
  if (cls === "metal") {
    return blend([
      [inp.news?.metals, 0.45, "news (metals)"],
      [macro === null ? null : -macro, 0.35, "macro risk-off"],
      [breadth === null ? null : -breadth * 0.5, 0.2, "stocks weak"],
    ]);
  }
  // GBPJPY: a risk-on carry pair — rises with stocks, falls when money runs to the yen.
  return blend([
    [breadth, 0.4, "index breadth"],
    [macro, 0.3, "macro risk-on"],
    [inp.news ? -inp.news.yenHaven : null, 0.3, "news (yen)"],
  ]);
}

export const VETO_THRESHOLD = 0.35;

/**
 * Gate for one trade. Alignment = bias in the trade's direction.
 *   blackout                  → blocked
 *   alignment ≤ −0.35         → blocked (context strongly against)
 *   −0.35 < alignment < 0     → half size
 *   0 ≤ alignment < 0.25      → ¾ size
 *   alignment ≥ 0.25          → full size
 */
export function contextVerdict(view: SymbolView, side: Side, blackout: CalendarEvent | null): ContextVerdict {
  if (blackout) return { ok: false, sizeMultiplier: 0, reason: `News blackout: ${blackout.name}` };
  const alignment = (side === "buy" ? 1 : -1) * view.bias;
  const tag = `context bias ${view.bias >= 0 ? "+" : ""}${view.bias.toFixed(2)}`;
  if (alignment <= -VETO_THRESHOLD) return { ok: false, sizeMultiplier: 0, reason: `Market context against the trade (${tag})` };
  if (alignment < 0) return { ok: true, sizeMultiplier: 0.5, reason: `${tag}: half size` };
  if (alignment < 0.25) return { ok: true, sizeMultiplier: 0.75, reason: `${tag}: ¾ size` };
  return { ok: true, sizeMultiplier: 1, reason: `${tag}: full size` };
}
