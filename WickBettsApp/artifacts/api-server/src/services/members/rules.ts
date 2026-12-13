// Member strategy rules: the building blocks a member's strategy is made of,
// how they're validated, described, evaluated on bars, and backtested.
// Pure (no DB, no network). Tested in rules.test.ts.
//
// Members design their own strategies (docs/adr/0017-member-strategy-selector.md).
// Blocks have NO default values: every number comes from the member (or from
// the member's copy of an admin-greenlit template, which they must review and
// adopt). A stop loss is required on every strategy.
//
// Entry: every block must agree. At least one TRIGGER block (an event on the
// last closed bar) is required, so a strategy fires once per setup, not on
// every bar a condition happens to hold. FILTER blocks are conditions.
//   triggers  ma_cross · breakout · opening_range_break · playbook (templates)
//   filters   rsi · price_vs_ma · volume_spike · time_window
// Shorts mirror the long reading (cross down, break below, RSI mirrored to 100 − level).
//
// Exits: stop (required) · take profit (optional) · time exit (optional) ·
// close before the US session ends (optional). Every member position also
// follows the platform's safety rules shared by every WickBetts bot: the stop
// moves to break-even once the trade is 20% of the way to its target, and it
// trails from the first profit (autotrade/trailing.ts).

import { atr, ema, rsi, type Bar, type Side, type TradeIdea } from "../autotrade/strategy.js";
import { evaluatorForPlaybook, gradeLane, playbookByKey, simulateLane, type LaneStats, type SimTrade } from "../autotrade/pipeline.js";
import { breakevenTrigger } from "../autotrade/trailing.js";

export type VBar = Bar & { v?: number };
export type Timeframe = "15m" | "1H" | "4H" | "1D";
export const TIMEFRAMES: Timeframe[] = ["15m", "1H", "4H", "1D"];
export const TF_MS: Record<Timeframe, number> = { "15m": 900_000, "1H": 3_600_000, "4H": 14_400_000, "1D": 86_400_000 };

export type MaType = "ema" | "sma";

export type EntryBlock =
  | { kind: "ma_cross"; fast: number; slow: number; maType: MaType }
  | { kind: "breakout"; lookback: number }
  | { kind: "opening_range_break"; minutes: 15 | 30 | 60 }
  | { kind: "playbook"; key: string }
  | { kind: "rsi"; period: number; op: "below" | "above"; level: number }
  | { kind: "price_vs_ma"; period: number; maType: MaType; position: "above" | "below" }
  | { kind: "volume_spike"; lookback: number; multiple: number }
  | { kind: "time_window"; start: string; end: string };

export type StopBlock =
  | { kind: "atr"; period: number; multiple: number }
  | { kind: "pct"; pct: number }
  | { kind: "swing"; lookback: number }
  | { kind: "playbook" };

export type TakeProfitBlock = { kind: "r"; r: number } | { kind: "pct"; pct: number };

export interface MemberRules {
  timeframe: Timeframe;
  direction: "long" | "short" | "both";
  entry: EntryBlock[];
  exits: {
    stop: StopBlock;
    takeProfit?: TakeProfitBlock;
    /** Close after this many bars if neither stop nor target hit. */
    timeExitBars?: number;
    /** Close before the US stock session ends (15:55 ET). */
    closeBeforeSessionEnd?: boolean;
  };
}

const TRIGGERS = new Set(["ma_cross", "breakout", "opening_range_break", "playbook"]);
const NY_TZ = "America/New_York";

/** Playbooks a template can use (single-timeframe ones; pattern playbooks need the multi-timeframe replay). */
export function templatePlaybookAllowed(key: string): boolean {
  const pb = playbookByKey(key);
  return !!pb && pb.type !== "mtf_pattern" && (TIMEFRAMES as string[]).includes(pb.timeframe);
}

// ── Validation ───────────────────────────────────────────────────────────────

type Check = { ok: true; rules: MemberRules } | { ok: false; errors: string[] };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const intIn = (v: unknown, lo: number, hi: number) => {
  const n = num(v);
  return n !== null && Number.isInteger(n) && n >= lo && n <= hi ? n : null;
};
const numIn = (v: unknown, lo: number, hi: number) => {
  const n = num(v);
  return n !== null && n >= lo && n <= hi ? n : null;
};
const hhmm = (v: unknown) => (typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : null);

/**
 * Checks a rule set exactly as given. Nothing is filled in: a missing or
 * out-of-range value is an error the member has to fix.
 * allowPlaybook: only template copies may use playbook blocks.
 */
export function validateRules(raw: unknown, opts: { allowPlaybook?: boolean } = {}): Check {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ["Rules must be an object"] };
  const timeframe = TIMEFRAMES.includes(raw.timeframe as Timeframe) ? (raw.timeframe as Timeframe) : null;
  if (!timeframe) errors.push(`Timeframe must be one of ${TIMEFRAMES.join(", ")}`);
  const direction = ["long", "short", "both"].includes(raw.direction as string) ? (raw.direction as MemberRules["direction"]) : null;
  if (!direction) errors.push("Direction must be long, short or both");

  const entry: EntryBlock[] = [];
  if (!Array.isArray(raw.entry) || raw.entry.length === 0) errors.push("Add at least one entry block");
  else if (raw.entry.length > 8) errors.push("At most 8 entry blocks");
  else {
    raw.entry.forEach((b, i) => {
      const at = `Entry block ${i + 1}`;
      if (!isObj(b)) return errors.push(`${at}: not a block`);
      switch (b.kind) {
        case "ma_cross": {
          const fast = intIn(b.fast, 2, 200), slow = intIn(b.slow, 3, 400);
          const maType = b.maType === "ema" || b.maType === "sma" ? b.maType : null;
          if (fast === null || slow === null || !maType) return errors.push(`${at} (moving average cross): set fast (2–200), slow (3–400) and EMA or SMA`);
          if (fast >= slow) return errors.push(`${at} (moving average cross): fast must be shorter than slow`);
          return entry.push({ kind: "ma_cross", fast, slow, maType });
        }
        case "breakout": {
          const lookback = intIn(b.lookback, 3, 300);
          if (lookback === null) return errors.push(`${at} (breakout): set a lookback of 3–300 bars`);
          return entry.push({ kind: "breakout", lookback });
        }
        case "opening_range_break": {
          const minutes = b.minutes === 15 || b.minutes === 30 || b.minutes === 60 ? b.minutes : null;
          if (minutes === null) return errors.push(`${at} (opening range break): range must be 15, 30 or 60 minutes`);
          return entry.push({ kind: "opening_range_break", minutes });
        }
        case "playbook": {
          if (!opts.allowPlaybook) return errors.push(`${at}: playbook blocks only come with a greenlit template`);
          if (typeof b.key !== "string" || !templatePlaybookAllowed(b.key)) return errors.push(`${at}: unknown playbook`);
          return entry.push({ kind: "playbook", key: b.key });
        }
        case "rsi": {
          const period = intIn(b.period, 2, 100), level = numIn(b.level, 1, 99);
          const op = b.op === "below" || b.op === "above" ? b.op : null;
          if (period === null || level === null || !op) return errors.push(`${at} (RSI): set period (2–100), above/below and a level (1–99)`);
          return entry.push({ kind: "rsi", period, op, level });
        }
        case "price_vs_ma": {
          const period = intIn(b.period, 2, 400);
          const maType = b.maType === "ema" || b.maType === "sma" ? b.maType : null;
          const position = b.position === "above" || b.position === "below" ? b.position : null;
          if (period === null || !maType || !position) return errors.push(`${at} (price vs moving average): set period (2–400), EMA or SMA, above or below`);
          return entry.push({ kind: "price_vs_ma", period, maType, position });
        }
        case "volume_spike": {
          const lookback = intIn(b.lookback, 3, 200), multiple = numIn(b.multiple, 1, 20);
          if (lookback === null || multiple === null) return errors.push(`${at} (volume spike): set lookback (3–200 bars) and multiple (1–20×)`);
          return entry.push({ kind: "volume_spike", lookback, multiple });
        }
        case "time_window": {
          const start = hhmm(b.start), end = hhmm(b.end);
          if (!start || !end) return errors.push(`${at} (time window): set start and end as HH:MM New York time`);
          if (start >= end) return errors.push(`${at} (time window): start must be before end`);
          return entry.push({ kind: "time_window", start, end });
        }
        default:
          return errors.push(`${at}: unknown block "${String(b.kind)}"`);
      }
    });
    if (entry.length && !entry.some((b) => TRIGGERS.has(b.kind))) {
      errors.push("Add a trigger block (moving average cross, breakout or opening range break) so the strategy fires once per setup");
    }
    if (entry.filter((b) => b.kind === "playbook").length > 1) errors.push("Only one playbook block per strategy");
  }

  let stop: StopBlock | null = null;
  let takeProfit: TakeProfitBlock | undefined;
  let timeExitBars: number | undefined;
  let closeBeforeSessionEnd: boolean | undefined;
  if (!isObj(raw.exits)) errors.push("Exits are required (a stop loss at minimum)");
  else {
    const s = raw.exits.stop;
    if (!isObj(s)) errors.push("A stop loss is required on every strategy");
    else if (s.kind === "atr") {
      const period = intIn(s.period, 2, 100), multiple = numIn(s.multiple, 0.2, 10);
      if (period === null || multiple === null) errors.push("Stop (ATR): set period (2–100) and multiple (0.2–10)");
      else stop = { kind: "atr", period, multiple };
    } else if (s.kind === "pct") {
      const pct = numIn(s.pct, 0.1, 50);
      if (pct === null) errors.push("Stop (percent): set 0.1–50%");
      else stop = { kind: "pct", pct };
    } else if (s.kind === "swing") {
      const lookback = intIn(s.lookback, 2, 100);
      if (lookback === null) errors.push("Stop (swing): set a lookback of 2–100 bars");
      else stop = { kind: "swing", lookback };
    } else if (s.kind === "playbook") {
      if (!entry.some((b) => b.kind === "playbook")) errors.push("Stop (playbook) needs a playbook entry block");
      else stop = { kind: "playbook" };
    } else errors.push("A stop loss is required on every strategy");

    const tp = raw.exits.takeProfit;
    if (tp !== undefined && tp !== null) {
      if (isObj(tp) && tp.kind === "r") {
        const r = numIn(tp.r, 0.5, 20);
        if (r === null) errors.push("Take profit (R multiple): set 0.5–20");
        else takeProfit = { kind: "r", r };
      } else if (isObj(tp) && tp.kind === "pct") {
        const pct = numIn(tp.pct, 0.1, 500);
        if (pct === null) errors.push("Take profit (percent): set 0.1–500%");
        else takeProfit = { kind: "pct", pct };
      } else errors.push("Take profit must be an R multiple or a percent");
    }
    if (raw.exits.timeExitBars !== undefined && raw.exits.timeExitBars !== null) {
      const n = intIn(raw.exits.timeExitBars, 1, 1000);
      if (n === null) errors.push("Time exit: set 1–1000 bars");
      else timeExitBars = n;
    }
    if (raw.exits.closeBeforeSessionEnd !== undefined && raw.exits.closeBeforeSessionEnd !== null) {
      if (typeof raw.exits.closeBeforeSessionEnd !== "boolean") errors.push("Close before session end must be on or off");
      else closeBeforeSessionEnd = raw.exits.closeBeforeSessionEnd;
    }
  }
  if ((timeframe === "1D" || timeframe === "4H") && entry.some((b) => b.kind === "opening_range_break")) {
    errors.push("Opening range break needs the 15m or 1H timeframe");
  }
  if (errors.length || !timeframe || !direction || !stop) return { ok: false, errors: errors.length ? errors : ["Invalid rules"] };
  const exits: MemberRules["exits"] = { stop };
  if (takeProfit) exits.takeProfit = takeProfit;
  if (timeExitBars !== undefined) exits.timeExitBars = timeExitBars;
  if (closeBeforeSessionEnd !== undefined) exits.closeBeforeSessionEnd = closeBeforeSessionEnd;
  return { ok: true, rules: { timeframe, direction, entry, exits } };
}

// ── Plain-language checklist (what the member confirms before adopting) ─────

export interface RuleItem {
  key: string;
  label: string;
}

function blockLabel(b: EntryBlock): string {
  switch (b.kind) {
    case "ma_cross":
      return `${b.maType.toUpperCase()} ${b.fast} crosses ${b.slow} (up for longs, down for shorts)`;
    case "breakout":
      return `Close breaks the ${b.lookback}-bar high (longs) or low (shorts)`;
    case "opening_range_break":
      return `Close breaks the first ${b.minutes} minutes' range after 9:30 ET`;
    case "playbook":
      return `Playbook signal: ${playbookByKey(b.key)?.name ?? b.key}`;
    case "rsi":
      return `RSI(${b.period}) ${b.op} ${b.level} for longs (${b.op === "below" ? "above" : "below"} ${100 - b.level} for shorts)`;
    case "price_vs_ma":
      return `Price ${b.position} the ${b.maType.toUpperCase()} ${b.period} for longs (mirrored for shorts)`;
    case "volume_spike":
      return `Volume at least ${b.multiple}× the ${b.lookback}-bar average`;
    case "time_window":
      return `Only between ${b.start} and ${b.end} New York time`;
  }
}

function stopLabel(s: StopBlock): string {
  switch (s.kind) {
    case "atr":
      return `Stop ${s.multiple}× ATR(${s.period}) from entry`;
    case "pct":
      return `Stop ${s.pct}% from entry`;
    case "swing":
      return `Stop beyond the ${s.lookback}-bar swing low (longs) / high (shorts)`;
    case "playbook":
      return "Stop where the playbook places it";
  }
}

/** One line per rule, in a stable order. The member confirms each before adopting. */
export function ruleChecklist(r: MemberRules): RuleItem[] {
  const items: RuleItem[] = [
    { key: "timeframe", label: `Timeframe: ${r.timeframe} bars` },
    { key: "direction", label: `Direction: ${r.direction === "both" ? "longs and shorts" : `${r.direction}s only`}` },
    ...r.entry.map((b, i) => ({ key: `entry.${i}.${b.kind}`, label: `Entry: ${blockLabel(b)}` })),
    { key: `stop.${r.exits.stop.kind}`, label: stopLabel(r.exits.stop) },
  ];
  const tp = r.exits.takeProfit;
  items.push({
    key: "takeProfit",
    label: tp
      ? tp.kind === "r"
        ? `Take profit at ${tp.r}R (${tp.r}× the stop distance)`
        : `Take profit ${tp.pct}% from entry`
      : r.exits.stop.kind === "playbook"
        ? "Take profit where the playbook places it (its own target, else its reward:risk)"
        : "No fixed take profit: the trailing stop exits",
  });
  if (r.exits.timeExitBars) items.push({ key: "timeExit", label: `Close after ${r.exits.timeExitBars} bars if still open` });
  if (r.exits.closeBeforeSessionEnd) items.push({ key: "sessionEnd", label: "Close before the US session ends (15:55 ET)" });
  items.push({ key: "safety", label: "Platform safety rules: stop to break-even at 20% of the way to target, then trail from the first profit" });
  items.push({ key: "approval", label: "Every order waits for your approval before it is placed" });
  return items;
}

/** True when every checklist key was confirmed. */
export function allConfirmed(r: MemberRules, confirmed: unknown): boolean {
  if (!Array.isArray(confirmed)) return false;
  const set = new Set(confirmed.filter((k): k is string => typeof k === "string"));
  return ruleChecklist(r).every((i) => set.has(i.key));
}

// ── Indicators ───────────────────────────────────────────────────────────────

function smaSeries(values: number[], n: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= n) sum -= values[i - n]!;
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

function maSeries(values: number[], n: number, t: MaType): number[] {
  if (t === "sma") return smaSeries(values, n);
  const e = ema(values, n);
  // ema() returns a value per input; the first n−1 are seeds, treat as unknown.
  return e.map((v, i) => (i < n - 1 ? NaN : v));
}

const nyParts = new Intl.DateTimeFormat("en-US", { timeZone: NY_TZ, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

/** New York calendar day and minutes after midnight for a timestamp. */
export function nyClock(t: number): { day: string; minutes: number } {
  const p = Object.fromEntries(nyParts.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const h = Number(p.hour) % 24;
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: h * 60 + Number(p.minute) };
}

const hhmmToMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
const SESSION_OPEN = 9 * 60 + 30;
const SESSION_CLOSE_EXIT = 15 * 60 + 55;

export function warmupFor(r: MemberRules): number {
  let w = 20;
  for (const b of r.entry) {
    if (b.kind === "ma_cross") w = Math.max(w, b.slow * (b.maType === "ema" ? 3 : 1) + 2);
    if (b.kind === "breakout") w = Math.max(w, b.lookback + 2);
    if (b.kind === "rsi") w = Math.max(w, b.period * 3 + 2);
    if (b.kind === "price_vs_ma") w = Math.max(w, b.period * (b.maType === "ema" ? 3 : 1) + 2);
    if (b.kind === "volume_spike") w = Math.max(w, b.lookback + 2);
    if (b.kind === "playbook") {
      const pb = playbookByKey(b.key);
      if (pb) w = Math.max(w, evaluatorForPlaybook(pb).warmup);
    }
  }
  const s = r.exits.stop;
  if (s.kind === "atr") w = Math.max(w, s.period + 2);
  if (s.kind === "swing") w = Math.max(w, s.lookback + 2);
  return w;
}

// ── Evaluation ───────────────────────────────────────────────────────────────

/** Does the side's reading of one block hold on the last bar? */
function blockHolds(b: EntryBlock, bars: VBar[], side: Side, ctx: { tfMs: number; playbookIdea: TradeIdea | null }): boolean | null {
  const n = bars.length;
  const last = bars[n - 1]!;
  const closes = bars.map((x) => x.c);
  const up = side === "buy";
  switch (b.kind) {
    case "ma_cross": {
      const f = maSeries(closes, b.fast, b.maType), s = maSeries(closes, b.slow, b.maType);
      const f0 = f[n - 2]!, s0 = s[n - 2]!, f1 = f[n - 1]!, s1 = s[n - 1]!;
      if (![f0, s0, f1, s1].every(Number.isFinite)) return null;
      return up ? f0 <= s0 && f1 > s1 : f0 >= s0 && f1 < s1;
    }
    case "breakout": {
      if (n < b.lookback + 2) return null;
      const prior = bars.slice(n - 1 - b.lookback, n - 1);
      const prev = bars[n - 2]!;
      const lvl = up ? Math.max(...prior.map((x) => x.h)) : Math.min(...prior.map((x) => x.l));
      // Fresh break: this bar closes beyond the level, the bar before didn't.
      const prevPrior = bars.slice(Math.max(0, n - 2 - b.lookback), n - 2);
      const prevLvl = prevPrior.length ? (up ? Math.max(...prevPrior.map((x) => x.h)) : Math.min(...prevPrior.map((x) => x.l))) : lvl;
      return up ? last.c > lvl && prev.c <= prevLvl : last.c < lvl && prev.c >= prevLvl;
    }
    case "opening_range_break": {
      const { day, minutes } = nyClock(last.t);
      const rangeEnd = SESSION_OPEN + b.minutes;
      if (minutes < rangeEnd) return false;
      const today = bars.filter((x) => nyClock(x.t).day === day);
      const range = today.filter((x) => {
        const m = nyClock(x.t).minutes;
        return m >= SESSION_OPEN && m + ctx.tfMs / 60_000 <= rangeEnd;
      });
      if (!range.length) return null;
      const hi = Math.max(...range.map((x) => x.h)), lo = Math.min(...range.map((x) => x.l));
      const after = today.filter((x) => nyClock(x.t).minutes >= rangeEnd);
      const idx = after.indexOf(last);
      if (idx < 0) return false;
      // First close outside the range today, on this side.
      const outside = (x: VBar) => (up ? x.c > hi : x.c < lo);
      return outside(last) && !after.slice(0, idx).some(outside);
    }
    case "playbook":
      return ctx.playbookIdea ? ctx.playbookIdea.side === side && ctx.playbookIdea.barTime === last.t : false;
    case "rsi": {
      const r = rsi(closes, b.period);
      const v = r[n - 1];
      if (v === undefined || !Number.isFinite(v)) return null;
      const level = up ? b.level : 100 - b.level;
      const op = up ? b.op : b.op === "below" ? "above" : "below";
      return op === "below" ? v < level : v > level;
    }
    case "price_vs_ma": {
      const m = maSeries(closes, b.period, b.maType)[n - 1]!;
      if (!Number.isFinite(m)) return null;
      const pos = up ? b.position : b.position === "above" ? "below" : "above";
      return pos === "above" ? last.c > m : last.c < m;
    }
    case "volume_spike": {
      const vols = bars.map((x) => x.v ?? 0);
      if (n < b.lookback + 1 || vols.every((v) => v === 0)) return null;
      const avg = vols.slice(n - 1 - b.lookback, n - 1).reduce((a, v) => a + v, 0) / b.lookback;
      return avg > 0 && vols[n - 1]! >= b.multiple * avg;
    }
    case "time_window": {
      const m = nyClock(last.t).minutes;
      return m >= hhmmToMin(b.start) && m < hhmmToMin(b.end);
    }
  }
}

function stopDistanceFor(r: MemberRules, bars: VBar[], side: Side, playbookIdea: TradeIdea | null): number | null {
  const last = bars[bars.length - 1]!;
  const s = r.exits.stop;
  switch (s.kind) {
    case "atr": {
      const a = atr(bars, s.period)[bars.length - 1];
      return a && Number.isFinite(a) ? a * s.multiple : null;
    }
    case "pct":
      return (last.c * s.pct) / 100;
    case "swing": {
      const win = bars.slice(-s.lookback - 1, -1);
      if (!win.length) return null;
      const lvl = side === "buy" ? Math.min(...win.map((x) => x.l)) : Math.max(...win.map((x) => x.h));
      const d = side === "buy" ? last.c - lvl : lvl - last.c;
      return d > 0 ? d : null;
    }
    case "playbook":
      return playbookIdea?.stopDistance ?? null;
  }
}

function targetDistanceFor(r: MemberRules, price: number, stopDistance: number, playbookIdea: TradeIdea | null, playbookRR: number | null): number | undefined {
  const tp = r.exits.takeProfit;
  if (tp?.kind === "r") return tp.r * stopDistance;
  if (tp?.kind === "pct") return (price * tp.pct) / 100;
  // A playbook's own structural target, else its reward:risk (as the admin lanes trade it).
  if (r.exits.stop.kind === "playbook" && playbookIdea) return playbookIdea.targetDistance ?? (playbookRR ? playbookRR * stopDistance : undefined);
  return undefined;
}

/**
 * The strategy's signal on the last closed bar, or null. All entry blocks
 * must hold for the side; at least one trigger fires on this bar.
 */
export function evaluateRules(bars: VBar[], r: MemberRules, symbol = ""): TradeIdea | null {
  if (bars.length < 3) return null;
  const last = bars[bars.length - 1]!;
  const tfMs = TF_MS[r.timeframe];
  const pbBlock = r.entry.find((b): b is Extract<EntryBlock, { kind: "playbook" }> => b.kind === "playbook");
  let playbookIdea: TradeIdea | null = null;
  let playbookRR: number | null = null;
  if (pbBlock) {
    const pb = playbookByKey(pbBlock.key);
    if (pb && pb.type !== "mtf_pattern") {
      playbookIdea = evaluatorForPlaybook(pb, symbol).evaluate(bars);
      playbookRR = pb.rewardRiskRatio;
    }
  }
  const sides: Side[] = r.direction === "both" ? ["buy", "sell"] : r.direction === "long" ? ["buy"] : ["sell"];
  for (const side of sides) {
    const ok = r.entry.every((b) => blockHolds(b, bars, side, { tfMs, playbookIdea }) === true);
    if (!ok) continue;
    const stopDistance = stopDistanceFor(r, bars, side, playbookIdea);
    if (!stopDistance || !(stopDistance > 0)) continue;
    const targetDistance = targetDistanceFor(r, last.c, stopDistance, playbookIdea, playbookRR);
    return {
      side,
      referencePrice: last.c,
      stopDistance,
      ...(targetDistance ? { targetDistance } : {}),
      barTime: last.t,
      reason: `${side === "buy" ? "Long" : "Short"}: ${r.entry.map((b) => blockLabel(b)).join("; ")}`,
    };
  }
  return null;
}

/** True when an open position should close on this bar for a session-end rule. */
export function sessionEndDue(r: MemberRules, barTime: number, tfMs: number): boolean {
  if (!r.exits.closeBeforeSessionEnd) return false;
  const end = nyClock(barTime).minutes + tfMs / 60_000;
  return end >= SESSION_CLOSE_EXIT;
}

// ── Backtest ─────────────────────────────────────────────────────────────────

export interface BacktestResult {
  trades: number;
  stats: LaneStats;
  /** Last few simulated trades for display. */
  recent: SimTrade[];
  from: number | null;
  to: number | null;
  bars: number;
}

/**
 * Replays the rules over bars with the same walk-forward used for the admin
 * lanes (fill at the next bar's open plus half the spread, stop / target /
 * trailing / break-even exactly as live). Simulated results only.
 */
export async function backtestRules(bars: VBar[], r: MemberRules, opts: { symbol?: string; spreadPct?: number; now?: number } = {}): Promise<BacktestResult> {
  const warmup = warmupFor(r);
  const window = Math.max(250, warmup * 2);
  const spread = bars.length ? (bars[bars.length - 1]!.c * (opts.spreadPct ?? 0.05)) / 100 : 0;
  // A big fixed R:R stands in for "no take profit": the trailing stop exits.
  const rr = r.exits.takeProfit?.kind === "r" ? r.exits.takeProfit.r : 50;
  const trades = await simulateLane(
    bars,
    { key: "member", name: "member", type: "ema_cross", timeframe: "15m", rewardRiskRatio: rr },
    {
      spread,
      maxHoldBars: r.exits.timeExitBars ?? 400,
      evaluator: { evaluate: (b) => evaluateRules(b as VBar[], r, opts.symbol), warmup, window },
      symbol: opts.symbol,
    },
  );
  const stats = gradeLane(trades, opts.now ?? Date.now());
  return {
    trades: trades.length,
    stats,
    recent: trades.slice(-10),
    from: bars[warmup]?.t ?? null,
    to: bars[bars.length - 1]?.t ?? null,
    bars: bars.length,
  };
}

// ── Sizing and the order preview ─────────────────────────────────────────────

export const RISK_LEVEL_PCT: Record<string, number> = { low: 0.5, medium: 1, high: 2 };

/** Units for a paper order: balance × risk % ÷ stop distance. Whole units when at least one. */
export function paperQuantity(balance: number, riskLevel: string | null | undefined, stopDistance: number): { quantity: number; riskUsd: number } | null {
  const pct = RISK_LEVEL_PCT[riskLevel ?? ""];
  if (!pct || !(balance > 0) || !(stopDistance > 0)) return null;
  const riskUsd = (balance * pct) / 100;
  let quantity = riskUsd / stopDistance;
  quantity = quantity >= 1 ? Math.floor(quantity) : Number(quantity.toPrecision(3));
  if (!(quantity > 0)) return null;
  return { quantity, riskUsd: Number((quantity * stopDistance).toFixed(2)) };
}

export interface PreviewRow {
  label: string;
  value: number | string;
}

/** Order preview shown on every proposal: target, break-even trigger, entry, stop, trail. */
export function orderPreview(side: Side, entry: number, stopDistance: number, targetDistance?: number): PreviewRow[] {
  const dir = side === "buy" ? 1 : -1;
  const be = breakevenTrigger(side, entry, stopDistance, targetDistance);
  const rows: PreviewRow[] = [];
  if (targetDistance) rows.push({ label: "Target", value: round(entry + dir * targetDistance) });
  rows.push({ label: "Stop to break-even at", value: round(be) });
  rows.push({ label: "Entry (approx.)", value: round(entry) });
  rows.push({ label: "Stop", value: round(entry - dir * stopDistance) });
  rows.push({ label: "Trail", value: "1R behind the best price from the first profit; 0.75R from +2R" });
  return rows;
}

function round(n: number): number {
  const d = Math.abs(n) >= 100 ? 2 : Math.abs(n) >= 1 ? 4 : 6;
  return Number(n.toFixed(d));
}
