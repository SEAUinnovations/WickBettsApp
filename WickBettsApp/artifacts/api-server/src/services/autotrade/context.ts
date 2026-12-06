// Pure logic for the market-context agents and the coordinator that merges
// them. No I/O; the agents that fetch data live in contextAgents.ts.
//
// Agents
//   index     NAS100 / US30 / SPX500 trend + momentum from 1H bars   (backtestable)
//   macro     VIX / dollar / gold / bonds regime (macroConfluence.ts)  (live only)
//   news      LLM read of the latest market headlines                 (live only)
//   intermarket VIX level/change, dollar index and 10-year yield trend (backtestable)
//   calendar  blackout around NFP, CPI and FOMC releases              (backtestable)
// Coordinator
//   turns those into, per symbol: a bias from −1 (bearish) to +1 (bullish),
//   whether longs/shorts are allowed, and a position-size multiplier.

import { ema, rsi, type Bar, type Side } from "./strategy.js";
import { SYMBOL_SPECS, INDEX_SYMBOLS, type CanonSymbol } from "./symbols.js";
import type { RelId, RelationshipFactors } from "./relationships.js";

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

// ── Intermarket agent (VIX, dollar, rates) ───────────────────────────────────
//
// The owner's rules, scored hour by hour so they can be replayed in backtests:
//   • High or rising VIX → stock indexes lean down; low or falling VIX → up.
//   • Dollar down → gold/silver up; dollar up → metals down.
//   • Rising yields (10-year) → pressure on stocks (Nasdaq most), gold and
//     silver; falling yields → the reverse. Yields are also tracked for GBPJPY.

/** Index of the last bar whose open time is ≤ t − hours, or −1. */
function barHoursBefore(bars: Bar[], i: number, hours: number): number {
  const target = bars[i].t - hours * 3_600_000;
  let lo = 0;
  let hi = i;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t <= target) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** Piecewise-linear map from VIX level to a stock bias: calm → +, fearful → −. */
export function vixLevelScore(level: number): number {
  const pts: Array<[number, number]> = [[12, 0.5], [15, 0.3], [18, 0], [22, -0.4], [26, -0.75], [32, -1]];
  if (level <= pts[0][0]) return pts[0][1];
  for (let k = 1; k < pts.length; k++) {
    const [x1, y1] = pts[k];
    const [x0, y0] = pts[k - 1];
    if (level <= x1) return y0 + ((level - x0) / (x1 - x0)) * (y1 - y0);
  }
  return -1;
}

/**
 * Per-bar VIX score for stocks (+1 bullish … −1 bearish):
 *   half from the level (above ~18 turns negative, 30+ is fully bearish),
 *   half from the 24h change (VIX +10% in a day → fully bearish).
 */
export function vixScores(bars: Bar[]): number[] {
  return bars.map((b, i) => {
    const j = barHoursBefore(bars, i, 24);
    const levelPart = vixLevelScore(b.c);
    if (j < 0 || !(bars[j].c > 0)) return clamp(levelPart);
    const change = b.c / bars[j].c - 1;
    return clamp(0.5 * levelPart + 0.5 * clamp(-change / 0.1));
  });
}

/**
 * Per-bar trend score (+1 rising … −1 falling) for the dollar index or the
 * 10-year yield: 40% EMA20 vs EMA50 on hourly bars, 60% change over
 * `hours`, scaled so `fullMove` counts as a full ±1.
 *   dollar: 24h change, full at ±0.5%   (relative)
 *   yields: 120h (5 days) change, full at ±15 bps (absolute, ^TNX is in %)
 */
export function trendScores(bars: Bar[], hours: number, fullMove: number, mode: "relative" | "absolute"): number[] {
  const closes = bars.map((b) => b.c);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  return bars.map((b, i) => {
    const j = barHoursBefore(bars, i, hours);
    if (j < 0 || !Number.isFinite(e50[i])) return NaN;
    const move = mode === "relative" ? (bars[j].c > 0 ? b.c / bars[j].c - 1 : 0) : b.c - bars[j].c;
    return clamp(0.4 * Math.sign(e20[i] - e50[i]) + 0.6 * clamp(move / fullMove));
  });
}

export const dollarScores = (bars: Bar[]) => trendScores(bars, 24, 0.005, "relative");
export const ratesScores = (bars: Bar[]) => trendScores(bars, 120, 0.15, "absolute");

export interface IntermarketScores {
  /** + = calm/falling VIX (bullish stocks). */
  vix: number | null;
  /** + = dollar rising. */
  dollar: number | null;
  /** + = yields rising. */
  rates: number | null;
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
  /** VIX / dollar / 10-year yield scores. */
  intermarket: IntermarketScores | null;
  /**
   * Relationship monitor factors (−1 inverted … +1 holding). Missing = assume
   * the rule holds. Scales or flips the matching component below.
   */
  relationships?: RelationshipFactors | null;
  /** Semiconductor leadership vs the S&P (−1 lagging … +1 leading), from the sector scan. */
  semisLead?: number | null;
  /** AI analyst's per-symbol view, if a recent report exists (live only). */
  analyst?: Partial<Record<CanonSymbol, { bias: number; confidence: number }>> | null;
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
    if (w <= 0) continue; // switched off (broken relationship / no analyst)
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
  const vix = inp.intermarket?.vix ?? null;
  const dollar = inp.intermarket?.dollar ?? null;
  const rates = inp.intermarket?.rates ?? null;
  const neg = (v: number | null) => (v === null ? null : -v);
  const cls = SYMBOL_SPECS[sym].assetClass;

  /**
   * A rule-based component, scaled by how well its relationship is holding:
   * factor 1 = full weight, 0 = off, negative = flipped (relationship inverted).
   */
  const rule = (v: number | null | undefined, w: number, label: string, id: RelId): [number | null | undefined, number, string] => {
    const raw = inp.relationships?.[id];
    const k = raw === null || raw === undefined ? 1 : raw;
    if (v === null || v === undefined) return [v, w, label];
    const tag = k < 0 ? " (inverted)" : k < 0.66 ? " (weak)" : "";
    return [k < 0 ? -v : v, w * Math.abs(k), label + tag];
  };
  const analyst = inp.analyst?.[sym];
  const analystPart: [number | null | undefined, number, string] = [
    analyst?.bias,
    0.2 * Math.max(0, Math.min(1, analyst?.confidence ?? 0)),
    "AI analyst",
  ];

  if (cls === "index") {
    // Rate-sensitive growth names make the Nasdaq react most to yields.
    const rateWeight = sym === "NAS100" ? 0.15 : 0.1;
    return blend([
      [inp.indexScores[sym], 0.3, `${sym} trend`],
      rule(vix, 0.25, "VIX (high/rising = down)", "vix_stocks"),
      [breadth, 0.15, "index breadth"],
      rule(neg(rates), rateWeight, "yields (rising = down)", "yields_nasdaq"),
      [inp.news?.equities, 0.1, "news (stocks)"],
      [macro, 0.05, "macro risk-on"],
      // Semis leading tends to carry the Nasdaq (and the broad market) with it.
      [inp.semisLead, sym === "NAS100" ? 0.15 : 0.08, "semis leadership"],
      analystPart,
    ]);
  }
  if (cls === "metal") {
    return blend([
      rule(neg(dollar), 0.35, "dollar (down = metals up)", "dollar_gold"),
      rule(neg(rates), 0.15, "yields (rising = down)", "yields_gold"),
      [inp.news?.metals, 0.25, "news (metals)"],
      [neg(vix), 0.1, "VIX fear bid"],
      [macro === null ? null : -macro, 0.1, "macro risk-off"],
      [breadth === null ? null : -breadth * 0.5, 0.05, "stocks weak"],
      analystPart,
    ]);
  }
  // GBPJPY: a risk-on carry pair — rises with calm markets and higher yields,
  // falls when fear sends money into the yen.
  return blend([
    rule(vix, 0.25, "VIX (fear = yen bid)", "stocks_gbpjpy"),
    rule(breadth, 0.25, "index breadth", "stocks_gbpjpy"),
    [rates, 0.15, "yields (rising = carry bid)"],
    [inp.news ? -inp.news.yenHaven : null, 0.25, "news (yen)"],
    [macro, 0.1, "macro risk-on"],
    analystPart,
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

/** Thresholds for the owner's hard intermarket rules (scores, not raw levels). */
export const HARD_RULES = {
  /** VIX score at/below this = extreme or spiking fear (≈ VIX 26+ and rising). */
  vixFear: -0.7,
  /** VIX score at/above this = very calm and falling. */
  vixCalm: 0.5,
  /** Dollar score at/above (or at/below the negative) = strong dollar trend. */
  dollarStrong: 0.7,
} as const;

/**
 * Hard vetoes that apply even when the blended bias is favorable, as long as
 * the relationship monitor says the underlying relationship is holding:
 *   indexes: no buys in VIX fear; no sells when VIX is very calm and falling
 *   metals:  no buys into a strong dollar rally; no sells while the dollar slides
 */
export function intermarketVeto(
  sym: CanonSymbol,
  side: Side,
  im: IntermarketScores | null,
  relationships?: RelationshipFactors | null,
): string | null {
  if (!im) return null;
  // Only enforce a hard rule while the relationship behind it is clearly holding
  // (or hasn't been measured yet).
  const holds = (id: RelId) => {
    const f = relationships?.[id];
    return f === null || f === undefined || f >= 0.5;
  };
  const cls = SYMBOL_SPECS[sym].assetClass;
  if (cls === "index" && im.vix !== null && holds("vix_stocks")) {
    if (side === "buy" && im.vix <= HARD_RULES.vixFear) return "VIX rule: fear is high or spiking, no index buys";
    if (side === "sell" && im.vix >= HARD_RULES.vixCalm) return "VIX rule: VIX is low and falling, no index sells";
  }
  if (cls === "metal" && im.dollar !== null && holds("dollar_gold")) {
    if (side === "buy" && im.dollar >= HARD_RULES.dollarStrong) return "Dollar rule: dollar rallying, no gold/silver buys";
    if (side === "sell" && im.dollar <= -HARD_RULES.dollarStrong) return "Dollar rule: dollar falling, no gold/silver sells";
  }
  return null;
}
