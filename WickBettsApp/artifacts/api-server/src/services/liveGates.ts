// Per-bot LIVE gates (Dec 2026). Pure; tested in liveGates.test.ts.
//
// Each bot (Futures, Prop, Crypto, Options) has its own DEMO ↔ LIVE switch and
// its own evaluation: LIVE unlocks only when that bot's demo/paper record
// passes every threshold below. Owners may adjust the thresholds a little:
//   - stricter is always allowed (up to a sane ceiling)
//   - looser only down to a floor, so no evaluation can be switched off
// The server clamps and validates; the app only shows the allowed range.

import { STANDARDS, type Horizon, type Standards } from "./options/liveReadiness.js";

export type BotId = "futures" | "prop" | "crypto" | "options";
export const BOTS: BotId[] = ["futures", "prop", "crypto", "options"];
export const BOT_NAMES: Record<BotId, string> = { futures: "Futures", prop: "Prop bot", crypto: "Crypto", options: "Options" };

export interface RuleSpec {
  key: string;
  label: string;
  /** "min": the record must be at least this; "max": at most this. */
  kind: "min" | "max";
  default: number;
  /** Allowed range. For "min" rules the floor is the loosest; for "max" rules the ceiling is. */
  low: number;
  high: number;
  step: number;
  unit?: "%" | "R" | "days" | "trades" | "lanes" | "";
}

const spec = (key: string, label: string, kind: "min" | "max", d: number, low: number, high: number, step: number, unit: RuleSpec["unit"] = ""): RuleSpec => ({ key, label, kind, default: d, low, high, step, unit });

/** Options standards per horizon become rules keyed "0dte.minTrades" etc. Only the main five are adjustable. */
function optionsSpecs(): RuleSpec[] {
  const out: RuleSpec[] = [];
  const name: Record<Horizon, string> = { "0dte": "0DTE", day: "Day", swing: "Swing" };
  for (const h of ["0dte", "day", "swing"] as const) {
    const s = STANDARDS[h];
    out.push(
      spec(`${h}.minTrades`, `${name[h]}: paper trades`, "min", s.minTrades, Math.ceil(s.minTrades * 0.75), s.minTrades * 4, 1, "trades"),
      spec(`${h}.minDays`, `${name[h]}: trading days`, "min", s.minDays, Math.max(3, s.minDays - 2), 30, 1, "days"),
      spec(`${h}.minExpectancyR`, `${name[h]}: average per trade`, "min", s.minExpectancyR, round2(Math.max(0.05, s.minExpectancyR / 2)), 1, 0.01, "R"),
      spec(`${h}.minProfitFactor`, `${name[h]}: profit factor`, "min", s.minProfitFactor, round2(1 + (s.minProfitFactor - 1) / 2), 3, 0.05),
      spec(`${h}.maxDrawdownR`, `${name[h]}: worst drawdown`, "max", s.maxDrawdownR, 1, round2(s.maxDrawdownR * 1.25), 0.5, "R"),
    );
  }
  return out;
}

export const RULE_SPECS: Record<BotId, RuleSpec[]> = {
  futures: [
    spec("minTrades", "Closed demo trades", "min", 30, 20, 300, 1, "trades"),
    spec("minDays", "Days of record", "min", 5, 3, 90, 1, "days"),
    spec("minWinRate", "Win rate", "min", 40, 30, 80, 1, "%"),
    spec("minProfitFactor", "Profit factor", "min", 1.3, 1.15, 3, 0.05),
    spec("maxDrawdownPct", "Max drawdown", "max", 10, 2, 15, 0.5, "%"),
    spec("minActiveLanes", "Proven strategies (active)", "min", 1, 1, 10, 1, "lanes"),
  ],
  prop: [
    spec("minTrades", "Closed evaluation trades", "min", 20, 15, 300, 1, "trades"),
    spec("minDays", "Days of record", "min", 5, 3, 90, 1, "days"),
    spec("minProfitFactor", "Profit factor", "min", 1.2, 1.1, 3, 0.05),
    spec("maxDrawdownPct", "Max drawdown (of evaluation balance)", "max", 3, 1, 4, 0.25, "%"),
  ],
  crypto: [
    spec("minTrades", "Closed paper trades (majors)", "min", 50, 30, 300, 1, "trades"),
    spec("minDays", "Days of record", "min", 7, 5, 180, 1, "days"),
    spec("minProfitFactor", "Profit factor", "min", 1.2, 1.1, 3, 0.05),
    spec("maxDrawdownPct", "Max drawdown", "max", 25, 5, 30, 1, "%"),
  ],
  options: optionsSpecs(),
};

function round2(x: number) {
  return Math.round(x * 100) / 100;
}

const snap = (x: number, s: RuleSpec) => {
  const n = Math.round((x - s.low) / s.step) * s.step + s.low;
  return Math.round(n * 1e6) / 1e6;
};

export type RuleValues = Record<string, number>;

export interface ResolvedRules {
  values: RuleValues;
  /** Keys set by the owner (differ from the default). */
  custom: string[];
  specs: RuleSpec[];
}

/** Defaults merged with the owner's values, each clamped into its allowed range. Unknown keys are ignored. */
export function resolveRules(bot: BotId, saved: unknown): ResolvedRules {
  const specs = RULE_SPECS[bot];
  const src = saved && typeof saved === "object" ? (saved as Record<string, unknown>) : {};
  const values: RuleValues = {};
  const custom: string[] = [];
  for (const s of specs) {
    const raw = src[s.key];
    const v = typeof raw === "number" && Number.isFinite(raw) ? snap(Math.min(s.high, Math.max(s.low, raw)), s) : s.default;
    values[s.key] = v;
    if (Math.abs(v - s.default) > 1e-9) custom.push(s.key);
  }
  return { values, custom, specs };
}

/**
 * Checks an owner's edit. Returns plain-English problems (empty when fine).
 * `null` for a key resets it to the default.
 */
export function validateRules(bot: BotId, patch: Record<string, unknown>): { problems: string[]; clean: Record<string, number | null> } {
  const specs = new Map(RULE_SPECS[bot].map((s) => [s.key, s]));
  const problems: string[] = [];
  const clean: Record<string, number | null> = {};
  for (const [k, v] of Object.entries(patch)) {
    const s = specs.get(k);
    if (!s) {
      problems.push(`${k} isn't an evaluation setting for ${BOT_NAMES[bot]}`);
      continue;
    }
    if (v === null) {
      clean[k] = null;
      continue;
    }
    if (typeof v !== "number" || !Number.isFinite(v)) {
      problems.push(`${s.label} must be a number`);
      continue;
    }
    if (v < s.low - 1e-9 || v > s.high + 1e-9) {
      const loosest = s.kind === "min" ? s.low : s.high;
      problems.push(`${s.label} must be between ${s.low} and ${s.high}${s.unit ? ` ${s.unit}` : ""} (it can't be looser than ${loosest})`);
      continue;
    }
    clean[k] = snap(v, s);
  }
  return { problems, clean };
}

/** Saved values after applying a validated patch (nulls removed = back to default). */
export function applyRulePatch(saved: unknown, clean: Record<string, number | null>): RuleValues {
  const out: RuleValues = { ...(saved && typeof saved === "object" ? (saved as RuleValues) : {}) };
  for (const [k, v] of Object.entries(clean)) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

/** Options standards per horizon with the owner's values applied. */
export function optionsStandards(values: RuleValues): Record<Horizon, Standards> {
  const out = {} as Record<Horizon, Standards>;
  for (const h of ["0dte", "day", "swing"] as const) {
    out[h] = {
      ...STANDARDS[h],
      minTrades: values[`${h}.minTrades`] ?? STANDARDS[h].minTrades,
      minDays: values[`${h}.minDays`] ?? STANDARDS[h].minDays,
      minExpectancyR: values[`${h}.minExpectancyR`] ?? STANDARDS[h].minExpectancyR,
      minProfitFactor: values[`${h}.minProfitFactor`] ?? STANDARDS[h].minProfitFactor,
      maxDrawdownR: values[`${h}.maxDrawdownR`] ?? STANDARDS[h].maxDrawdownR,
    };
  }
  return out;
}

// ── Which accounts trade in a bot's mode ────────────────────────────────────

/**
 * Futures (GenesisFX and plain Tradovate): DEMO trades demo-environment
 * accounts, LIVE trades live-environment accounts.
 * Prop (Lucid, all in Tradovate's demo environment): DEMO trades evaluation
 * accounts only; LIVE also trades funded accounts (real payouts).
 */
export function accountTradesInMode(a: { environment: string; propFirm?: string | null; propPhase?: string | null; propPlan?: string | null }, modes: { futures: "demo" | "live"; prop: "demo" | "live" }): boolean {
  if (a.propFirm) {
    const funded = a.propPhase === "funded" || a.propPlan === "direct";
    return modes.prop === "live" || !funded;
  }
  // LIVE: live accounts trade, and a demo you switched back on keeps testing new
  // lanes on demo money (going live turns the demo off by default). DEMO: demo only.
  return modes.futures === "live" ? true : a.environment === "demo";
}
