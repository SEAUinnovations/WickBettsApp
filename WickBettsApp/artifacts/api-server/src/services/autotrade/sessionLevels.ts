// Session levels (owner, Dec 17 2026): the open, high, low and close of every Asia / London /
// New York session on a chart (sessions.ts windows, New York time). Kept per market
// (market_session_levels, recorded by the runner) and traded as break & retest levels:
//
//   session_retest_5m / session_retest_15m
//   Levels     the high and low of the last 3 completed sessions, and the open and close of
//              the last one (e.g. "London high", "Asia low", "New York close").
//   Break      within the last breakBars bars, a bar closed through the level by at least
//              breakAtr × ATR after the bar before it closed on the other side.
//   Retest     price has held the broken side since and pulled away; the signal bar is the first
//              to come back to the level
//              (within touchAtr × ATR, or through it) and closed back on the broken side, in the
//              trade's direction, with a rejection wick (≥ minWick of its range) or a strong close.
//   Stop       past the retest's extreme and the level, stopPadAtr × ATR beyond; target 2R.
// Pure (sessionLevels.test.ts).

import { activeSession, type SessionName } from "./sessions.js";
import { atr, type Bar, type Side, type TradeIdea } from "./strategy.js";

export interface SessionBar {
  session: SessionName;
  start: number;
  /** Open time of the session's last bar + one bar. */
  end: number;
  open: number;
  high: number;
  low: number;
  close: number;
  bars: number;
}

export const SESSION_NAME: Record<SessionName, string> = { ny: "New York", london: "London", asia: "Asia" };

// activeSession reads the New York clock (Intl) — cached per 5 minutes, it's called for every bar.
const sessionCache = new Map<number, SessionName | null>();
export function sessionAt(t: number): SessionName | null {
  const k = Math.floor(t / 300_000);
  let s = sessionCache.get(k);
  if (s === undefined) {
    s = activeSession(new Date(k * 300_000));
    if (sessionCache.size > 200_000) sessionCache.clear();
    sessionCache.set(k, s);
  }
  return s;
}

/**
 * The sessions in the bars, oldest first. A session ends when the session clock changes or
 * the bars stop for more than two bars. The last one may still be running (complete=false).
 */
export function sessionsOf(bars: Bar[], tfMs: number): Array<SessionBar & { complete: boolean }> {
  const out: Array<SessionBar & { complete: boolean }> = [];
  let cur: (SessionBar & { complete: boolean }) | null = null;
  let prevT = -Infinity;
  for (const b of bars) {
    const s = sessionAt(b.t);
    const gap = b.t - prevT > tfMs * 2;
    if (cur && (s !== cur.session || gap)) {
      cur.complete = true;
      out.push(cur);
      cur = null;
    }
    if (s) {
      if (!cur) cur = { session: s, start: b.t, end: b.t + tfMs, open: b.o, high: b.h, low: b.l, close: b.c, bars: 1, complete: false };
      else {
        cur.high = Math.max(cur.high, b.h);
        cur.low = Math.min(cur.low, b.l);
        cur.close = b.c;
        cur.end = b.t + tfMs;
        cur.bars++;
      }
    }
    prevT = b.t;
  }
  if (cur) out.push(cur);
  return out;
}

export interface Level {
  price: number;
  label: string;
}

/** Break & retest levels: high and low of the last 3 completed sessions, open and close of the last. */
export function sessionLevels(sessions: Array<SessionBar & { complete: boolean }>): Level[] {
  const done = sessions.filter((s) => s.complete && s.bars >= 3).slice(-3);
  const out: Level[] = [];
  for (const s of done) {
    out.push({ price: s.high, label: `${SESSION_NAME[s.session]} high` }, { price: s.low, label: `${SESSION_NAME[s.session]} low` });
  }
  const last = done[done.length - 1];
  if (last) out.push({ price: last.open, label: `${SESSION_NAME[last.session]} open` }, { price: last.close, label: `${SESSION_NAME[last.session]} close` });
  return out;
}

export const SESSION_RETEST = {
  version: 1,
  breakBars: 12,
  breakAtr: 0.1,
  /** Bars since the break that closed back on the wrong side (more = the break failed). */
  maxFailedCloses: 1,
  atrPeriod: 14,
  touchAtr: 0.15,
  minWick: 0.35,
  closeZone: 0.4,
  maxExtAtr: 1.0,
  stopPadAtr: 0.2,
  minStopAtr: 0.3,
  maxStopAtr: 2.0,
  rr: 2,
} as const;

export function evaluateSessionRetest(bars: Bar[], tfMs: number, rr: number = SESSION_RETEST.rr): TradeIdea | null {
  const R = SESSION_RETEST;
  if (bars.length < 60) return null;
  const i = bars.length - 1;
  const bar = bars[i]!;
  const a = atr(bars, R.atrPeriod)[i];
  const range = bar.h - bar.l;
  if (!a || !(a > 0) || !(range > 0)) return null;
  // Levels from sessions that ended before the break window began, so the break happens after them.
  const levels = sessionLevels(sessionsOf(bars.slice(0, i - R.breakBars + 1), tfMs));
  let best: { side: Side; level: Level; dist: number } | null = null;
  for (const lv of levels) {
    for (const side of ["buy", "sell"] as const) {
      const dir = side === "buy" ? 1 : -1;
      // The break: a close through the level after a close on the other side.
      let brokeAt = -1;
      for (let k = i - R.breakBars; k < i; k++) {
        if (k < 1) continue;
        if (dir * (bars[k - 1]!.c - lv.price) <= 0 && dir * (bars[k]!.c - lv.price) >= R.breakAtr * a) brokeAt = k;
      }
      if (brokeAt < 0) continue;
      let failed = 0;
      let touchedBefore = false;
      for (let k = brokeAt + 1; k < i; k++) {
        if (dir * (bars[k]!.c - lv.price) < 0) failed++;
        if (side === "buy" ? bars[k]!.l <= lv.price + a * R.touchAtr : bars[k]!.h >= lv.price - a * R.touchAtr) touchedBefore = true;
      }
      // The first retest only, after the break pulled away from the level.
      if (failed > R.maxFailedCloses || touchedBefore || brokeAt === i - 1) continue;
      // The retest bar.
      const touched = side === "buy" ? bar.l <= lv.price + a * R.touchAtr : bar.h >= lv.price - a * R.touchAtr;
      if (!touched || dir * (bar.c - lv.price) <= 0 || dir * (bar.c - bar.o) <= 0) continue;
      const wick = side === "buy" ? Math.min(bar.o, bar.c) - bar.l : bar.h - Math.max(bar.o, bar.c);
      const closePos = side === "buy" ? (bar.c - bar.l) / range : (bar.h - bar.c) / range;
      if (wick / range < R.minWick && closePos < 1 - R.closeZone) continue;
      if (dir * (bar.c - lv.price) > a * R.maxExtAtr) continue;
      const dist = Math.abs(bar.c - lv.price);
      if (!best || dist < best.dist) best = { side, level: lv, dist };
    }
  }
  if (!best) return null;
  const { side, level } = best;
  const dir = side === "buy" ? 1 : -1;
  const extreme = side === "buy" ? Math.min(bar.l, level.price) : Math.max(bar.h, level.price);
  const stopDistance = dir * (bar.c - extreme) + a * R.stopPadAtr;
  if (stopDistance < a * R.minStopAtr || stopDistance > a * R.maxStopAtr) return null;
  return {
    side,
    referencePrice: bar.c,
    stopDistance,
    targetDistance: stopDistance * rr,
    barTime: bar.t,
    reason: `Session break & retest: ${level.label} (${Number(level.price.toPrecision(7))}) broke ${side === "buy" ? "up" : "down"}, price came back to it and held; stop past the retest, target ${rr}R`,
  };
}

export function sessionRetestEvaluator(tfMs: number, rr: number = SESSION_RETEST.rr): { evaluate: (bars: Bar[]) => TradeIdea | null; warmup: number; window: number } {
  // Enough bars for three full sessions plus the break window.
  const window = Math.max(200, Math.ceil((36 * 3_600_000) / tfMs));
  return { evaluate: (b) => evaluateSessionRetest(b, tfMs, rr), warmup: 60, window };
}
