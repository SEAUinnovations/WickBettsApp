// Options math for the options agents: Black-Scholes pricing and Greeks,
// implied volatility, and a projection grid of the contract's value day by day
// (theta decay) across underlying scenarios. Deterministic, so the agents'
// profit projections are reproducible and testable; the AI agents decide, this
// does the arithmetic.

export type OptType = "call" | "put";

const SQRT2PI = Math.sqrt(2 * Math.PI);
const pdf = (x: number) => Math.exp(-0.5 * x * x) / SQRT2PI;
/** Normal CDF (Abramowitz–Stegun 7.1.26, |err| < 1.5e-7). */
export function cdf(x: number): number {
  // Φ(x) = ½(1 + erf(x/√2)); erf by A&S 7.1.26.
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

export interface BsInput {
  type: OptType;
  /** Underlying price. */
  s: number;
  k: number;
  /** Years to expiry. */
  t: number;
  /** Implied volatility (0.25 = 25%). */
  iv: number;
  /** Risk-free rate. */
  r?: number;
  /** Dividend yield. */
  q?: number;
}

export interface BsOut {
  price: number;
  delta: number;
  gamma: number;
  /** Per calendar day, in $ per share. */
  theta: number;
  /** Per 1 vol point (0.01), in $ per share. */
  vega: number;
}

export function blackScholes({ type, s, k, t, iv, r = 0.04, q = 0 }: BsInput): BsOut {
  if (t <= 0 || iv <= 0) {
    const intrinsic = Math.max(0, type === "call" ? s - k : k - s);
    return { price: intrinsic, delta: intrinsic > 0 ? (type === "call" ? 1 : -1) : 0, gamma: 0, theta: 0, vega: 0 };
  }
  const st = Math.sqrt(t);
  const d1 = (Math.log(s / k) + (r - q + 0.5 * iv * iv) * t) / (iv * st);
  const d2 = d1 - iv * st;
  const dq = Math.exp(-q * t);
  const dr = Math.exp(-r * t);
  const price = type === "call" ? s * dq * cdf(d1) - k * dr * cdf(d2) : k * dr * cdf(-d2) - s * dq * cdf(-d1);
  const delta = type === "call" ? dq * cdf(d1) : dq * (cdf(d1) - 1);
  const gamma = (dq * pdf(d1)) / (s * iv * st);
  const vega = (s * dq * pdf(d1) * st) / 100;
  const common = (-s * dq * pdf(d1) * iv) / (2 * st);
  const thetaYear = type === "call" ? common - r * k * dr * cdf(d2) + q * s * dq * cdf(d1) : common + r * k * dr * cdf(-d2) - q * s * dq * cdf(-d1);
  return { price: Math.max(0, price), delta, gamma, theta: thetaYear / 365, vega };
}

/** Implied volatility from a price (bisection; null when the price is outside model bounds). */
export function impliedVol(type: OptType, price: number, s: number, k: number, t: number, r = 0.04): number | null {
  let lo = 0.01;
  let hi = 5;
  const f = (v: number) => blackScholes({ type, s, k, t, iv: v, r }).price - price;
  if (f(lo) > 0 || f(hi) < 0) return null;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) > 0) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

// ── Projection ─────────────────────────────────────────────────────────────

export interface Contract {
  type: OptType;
  strike: number;
  /** Calendar days to expiry today. */
  dte: number;
  /** Mid/mark premium per share now (×100 per contract). */
  premium: number;
  iv: number;
  /** Optional broker Greeks, for cross-checking. */
  delta?: number;
  theta?: number;
}

export interface Thesis {
  direction: "bull" | "bear";
  /** Underlying now. */
  spot: number;
  /** Where the thesis says price goes, and where it's wrong. */
  target: number;
  stop: number;
  /** Trading days the move should take. */
  horizonDays: number;
  /** 0..1: chance the target is hit before the stop. */
  probability: number;
}

export interface ProjectionRow {
  day: number;
  /** Option value per share at the target / flat / stop underlying on that day. */
  atTarget: number;
  flat: number;
  atStop: number;
  /** Value lost to time alone that day (flat underlying). */
  thetaBurn: number;
}

export interface Projection {
  premium: number;
  /** Per contract (×100). */
  costPerContract: number;
  rows: ProjectionRow[];
  /** P&L % if the target is hit on the thesis horizon day. */
  pnlAtTargetPct: number;
  /** P&L % if the stop is hit halfway through the horizon. */
  pnlAtStopPct: number;
  /** P&L % if the underlying goes nowhere for the horizon (pure decay). */
  pnlFlatPct: number;
  /** Expected % return: p × target + (1 − p) × stop. */
  expectedPct: number;
  /** Underlying price needed at the horizon to break even. */
  breakevenAtHorizon: number;
  /** Underlying move needed by expiry to break even, % from spot. */
  breakevenAtExpiryMovePct: number;
  /** Today's theta as % of the premium. */
  thetaPctPerDay: number;
  /** First day the daily decay reaches 4% of the remaining value (decay accelerating), or null. */
  decayAccelDay: number | null;
  greeks: BsOut;
}

const YEAR = 365;

/** Option value per share at underlying s after d calendar days (IV held constant). */
export function valueAt(c: Contract, s: number, d: number, r = 0.04): number {
  return blackScholes({ type: c.type, s, k: c.strike, t: Math.max(0, c.dte - d) / YEAR, iv: c.iv, r }).price;
}

/** Trading days → calendar days (5 trading days per 7). */
export const calendarDays = (tradingDays: number) => Math.round((tradingDays * 7) / 5);

export function project(c: Contract, th: Thesis, r = 0.04): Projection {
  const horizonCal = Math.min(c.dte, calendarDays(th.horizonDays));
  const rows: ProjectionRow[] = [];
  let decayAccelDay: number | null = null;
  for (let d = 0; d <= c.dte; d++) {
    // Linear path to target/stop over the horizon; held there afterwards.
    const f = Math.min(1, horizonCal > 0 ? d / horizonCal : 1);
    const flat = valueAt(c, th.spot, d, r);
    const next = valueAt(c, th.spot, Math.min(c.dte, d + 1), r);
    const burn = flat - next;
    if (decayAccelDay === null && flat > 0.01 && burn / flat >= 0.04) decayAccelDay = d;
    rows.push({
      day: d,
      atTarget: valueAt(c, th.spot + (th.target - th.spot) * f, d, r),
      flat,
      atStop: valueAt(c, th.spot + (th.stop - th.spot) * f, d, r),
      thetaBurn: burn,
    });
  }
  const p0 = c.premium > 0 ? c.premium : valueAt(c, th.spot, 0, r);
  const pct = (v: number) => ((v - p0) / p0) * 100;
  const atHorizon = rows[Math.min(rows.length - 1, horizonCal)]!;
  const stopDay = Math.min(rows.length - 1, Math.max(0, Math.round(horizonCal / 2)));
  const stopVal = valueAt(c, th.stop, stopDay, r);
  const pnlAtTargetPct = pct(atHorizon.atTarget);
  const pnlAtStopPct = pct(stopVal);
  const p = Math.max(0, Math.min(1, th.probability));

  // Breakeven at the horizon: underlying where the option is worth what we paid.
  let lo = th.spot * 0.5;
  let hi = th.spot * 1.5;
  const g = (s: number) => valueAt(c, s, horizonCal, r) - p0;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if ((c.type === "call" ? g(mid) > 0 : g(mid) < 0)) hi = mid;
    else lo = mid;
  }
  const breakevenAtHorizon = (lo + hi) / 2;
  const beExpiry = c.type === "call" ? c.strike + p0 : c.strike - p0;
  const greeks = blackScholes({ type: c.type, s: th.spot, k: c.strike, t: c.dte / YEAR, iv: c.iv, r });
  return {
    premium: p0,
    costPerContract: p0 * 100,
    rows,
    pnlAtTargetPct,
    pnlAtStopPct,
    pnlFlatPct: pct(atHorizon.flat),
    expectedPct: p * pnlAtTargetPct + (1 - p) * pnlAtStopPct,
    breakevenAtHorizon,
    breakevenAtExpiryMovePct: ((beExpiry - th.spot) / th.spot) * 100,
    thetaPctPerDay: p0 > 0 ? (-greeks.theta / p0) * 100 : 0,
    decayAccelDay,
    greeks,
  };
}

// ── Screening rules for single-leg buys ─────────────────────────────────────

export const OPTION_RULES = {
  minDte: 14,
  maxDte: 60,
  /** |delta| band: enough leverage without paying for lottery tickets. */
  minDelta: 0.3,
  maxDelta: 0.7,
  /** Bid/ask spread as % of mid. */
  maxSpreadPct: 10,
  minOpenInterest: 300,
  /** Daily time decay as % of premium today. */
  maxThetaPctPerDay: 2.5,
  /** Expected return must be positive and at least this (%). */
  minExpectedPct: 10,
  /** The contract must still have this much value left (%) if price stalls for the horizon. */
  minFlatValuePct: 60,
  /** Theta must not start accelerating before the horizon ends. */
  requireDecayAfterHorizon: true,
} as const;

export interface Candidate extends Contract {
  symbol: string;
  bid: number;
  ask: number;
  openInterest: number;
  expiration: string;
  /** Broker id/symbol for the order. */
  ref?: string;
}

/** Why a candidate fails the rules, or null if it passes. Pure. */
export function ruleCheck(c: Candidate, proj: Projection, th: Thesis): string | null {
  const R = OPTION_RULES;
  if (c.dte < R.minDte || c.dte > R.maxDte) return `${c.dte} DTE (wants ${R.minDte}–${R.maxDte})`;
  const d = Math.abs(proj.greeks.delta);
  if (d < R.minDelta || d > R.maxDelta) return `delta ${d.toFixed(2)} (wants ${R.minDelta}–${R.maxDelta})`;
  const mid = (c.bid + c.ask) / 2;
  if (mid <= 0) return "no market";
  const spread = ((c.ask - c.bid) / mid) * 100;
  if (spread > R.maxSpreadPct) return `spread ${spread.toFixed(1)}% of mid`;
  if (c.openInterest < R.minOpenInterest) return `open interest ${c.openInterest}`;
  if (proj.thetaPctPerDay > R.maxThetaPctPerDay) return `theta burns ${proj.thetaPctPerDay.toFixed(1)}%/day`;
  if (100 + proj.pnlFlatPct < R.minFlatValuePct) return `stalling ${th.horizonDays}d leaves ${(100 + proj.pnlFlatPct).toFixed(0)}% of the premium`;
  if (R.requireDecayAfterHorizon && proj.decayAccelDay !== null && proj.decayAccelDay < calendarDays(th.horizonDays)) return `theta accelerates on day ${proj.decayAccelDay}, before the ${th.horizonDays}-day thesis plays out`;
  if (proj.expectedPct < R.minExpectedPct) return `expected return ${proj.expectedPct.toFixed(0)}% (needs ${R.minExpectedPct}%)`;
  return null;
}

/** Exit check for an open long option. Pure. */
export function exitAdvice(a: { entry: number; mark: number; dte: number; thetaPctPerDay: number; horizonPassed: boolean }): string | null {
  const pnl = ((a.mark - a.entry) / a.entry) * 100;
  if (pnl >= 60) return `take profit: +${pnl.toFixed(0)}%`;
  if (pnl <= -50) return `stop: ${pnl.toFixed(0)}%`;
  if (a.dte <= 10) return `time stop: ${a.dte} DTE, theta accelerating`;
  if (a.thetaPctPerDay >= 4) return `theta burning ${a.thetaPctPerDay.toFixed(1)}%/day`;
  if (a.horizonPassed && pnl < 15) return "thesis horizon passed without the move";
  return null;
}
