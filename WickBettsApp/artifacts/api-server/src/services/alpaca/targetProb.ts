// The options entry probability model. Pure (targetProb.test.ts).
//
// One equation, every factor. Work in log price, measured toward the trade
// (up for a call, down for a put), in 5-minute steps:
//
//   X(t) = signed log return,  dX = μ dt + σ dW
//
// The chance X reaches a level a > 0 within T steps (first passage of a
// Brownian motion with drift) is
//
//   P(a) = Φ((μT − a) / (σ√T)) + e^(2μa/σ²) · Φ((−a − μT) / (σ√T))
//
// The factors set its inputs:
//   σ   volatility per 5-minute step: the stock's realized 5-minute volatility
//       blended 50/50 with the option's implied volatility (IV, the vega
//       side), converted to 5 minutes: IV / √(252·78)
//   T   5-minute steps left until the lane's time stop
//   μ   drift from the tape, per step:  μ = κ·σ·S·A
//         S = d·(0.6·F + 0.4·C)   (−1 … +1; d = +1 call, −1 put)
//           F order flow: volume-weighted close position of the last six
//             candles, −1 (all selling) … +1 (all buying)
//           C price action: where the signal candle closed in its range,
//             −1 (at the low) … +1 (at the high)
//         A volume amplifier = clamp(1 + ln(rvol), 0.5, 2)
//           rvol = signal-candle volume vs. the same slot on prior days
//         κ = 0.15, so the strongest tape adds at most 0.3σ of drift a step
//   a   log distance to the level, shortened by open interest: heavy OI at a
//       strike next to the level pins/pulls price toward it
//         a_eff = a · (1 − 0.15·R),  R = that strike's OI percentile (0…1)
//
// Two levels are evaluated:
//   1. the liquidity target (next swing high/low pool): P_target
//   2. what the OPTION needs (the Greeks): the stock move x* at which
//        |Δ|·x + ½Γ·x² − |Θ|·h = TP · premium
//      (h = expected days held: half the time to the time stop), i.e.
//        x* = (−|Δ| + √(Δ² + 2Γ·K)) / Γ,  K = TP·premium + |Θ|·h
//      then P_option = P(ln(1 + x*/spot))
// and the trade's expected value, in % of the premium:
//        EV = P_option·TP% − (1 − P_option)·SL%
//
// No Greeks (backtests, the modeled SPX chain) → P_option is left out and
// P_target decides.

export const PROB = {
  kappa: 0.15,
  flowWeight: 0.6,
  closeWeight: 0.4,
  oiPull: 0.15,
  ivBlend: 0.5,
  stepsPerYear: 252 * 78,
} as const;

/** Standard normal CDF (Abramowitz–Stegun 7.1.26 erf). */
export function normCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + (x >= 0 ? erf : -erf));
}

/** First passage: chance a drifted Brownian motion (μ, σ per step) reaches a > 0 within T steps. */
export function firstPassage(a: number, mu: number, sigma: number, T: number): number {
  if (!(a > 0)) return 1;
  if (!(sigma > 0) || !(T > 0)) return 0;
  const s = sigma * Math.sqrt(T);
  const first = normCdf((mu * T - a) / s);
  // e^(2μa/σ²)·Φ(·), computed so a large exponent can't overflow.
  const expo = (2 * mu * a) / (sigma * sigma);
  const tail = normCdf((-a - mu * T) / s);
  const second = tail > 0 ? Math.exp(Math.min(700, expo + Math.log(tail))) : 0;
  return Math.max(0, Math.min(1, first + second));
}

export interface Evidence {
  /** Order flow, −1 (selling) … +1 (buying); null = no volume data. Market direction, not trade direction. */
  flow: number | null;
  /** Signal candle close, −1 (at its low) … +1 (at its high). */
  close: number;
  /** Signal-candle volume vs. the same slot on prior days. */
  rvol: number | null;
  /** OI percentile (0…1) of the strike nearest the level; null = no OI data. */
  oiRank?: number | null;
}

export interface OptionGreeks {
  premium: number;
  delta: number | null;
  gamma: number | null;
  /** Per calendar day ($ per share). */
  theta: number | null;
  /** Annualized implied volatility (0.35 = 35%). */
  iv: number | null;
}

export interface ProbResult {
  sigma: number;
  mu: number;
  steps: number;
  /** Tape score S and volume amplifier A. */
  S: number;
  A: number;
  pTarget: number;
  /** Stock move ($) the option needs for its take-profit, from Δ, Γ, Θ. */
  moveForTp: number | null;
  pOption: number | null;
  /** Expected value per trade, % of the premium. */
  evPct: number | null;
  explain: string;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Stock move x* (in $, toward the trade) at which the option gains `gain` ($/share) after `thetaCost`. */
export function moveForGain(delta: number, gamma: number | null, gain: number, thetaCost: number): number | null {
  const d = Math.abs(delta);
  const K = gain + Math.max(0, thetaCost);
  if (!(d > 0.01)) return null;
  const g = gamma && gamma > 1e-6 ? gamma : 0;
  return g > 0 ? (-d + Math.sqrt(d * d + 2 * g * K)) / g : K / d;
}

/**
 * The probability model. spot/target in $; side sets the direction;
 * sigma5m = realized 5-minute volatility (log); minutesLeft to the time stop.
 */
export function targetProbability(x: {
  spot: number;
  target: number;
  side: "call" | "put";
  sigma5m: number;
  minutesLeft: number;
  evidence: Evidence;
  option?: OptionGreeks | null;
  tpPct?: number;
  slPct?: number;
}): ProbResult {
  const T = Math.max(1, Math.floor(x.minutesLeft / 5));
  const ivStep = x.option?.iv && x.option.iv > 0 ? x.option.iv / Math.sqrt(PROB.stepsPerYear) : null;
  const sigma = ivStep !== null ? (1 - PROB.ivBlend) * x.sigma5m + PROB.ivBlend * ivStep : x.sigma5m;
  const e = x.evidence;
  const dir = x.side === "call" ? 1 : -1;
  const F = e.flow ?? 0;
  // The tape, read toward the trade: buying helps a call and hurts a put.
  const S = dir * clamp(e.flow === null ? e.close : PROB.flowWeight * F + PROB.closeWeight * e.close, -1, 1);
  const A = e.rvol !== null && e.rvol > 0 ? clamp(1 + Math.log(e.rvol), 0.5, 2) : 1;
  const mu = PROB.kappa * sigma * S * A;
  const aRaw = Math.max(0, dir * Math.log(x.target / x.spot));
  const a = aRaw * (1 - PROB.oiPull * clamp(e.oiRank ?? 0, 0, 1));
  const pTarget = firstPassage(a, mu, sigma, T);

  let moveForTp: number | null = null;
  let pOption: number | null = null;
  let evPct: number | null = null;
  const o = x.option;
  if (o && o.delta !== null && o.premium > 0 && x.tpPct) {
    const heldDays = x.minutesLeft / 2 / 390;
    moveForTp = moveForGain(o.delta, o.gamma, (x.tpPct / 100) * o.premium, Math.abs(o.theta ?? 0) * heldDays);
    if (moveForTp !== null) {
      const aOpt = Math.log(1 + moveForTp / x.spot);
      pOption = firstPassage(aOpt, mu, sigma, T);
      if (x.slPct) evPct = pOption * x.tpPct - (1 - pOption) * x.slPct;
    }
  }
  const pct = (p: number) => `${Math.round(p * 100)}%`;
  const explain =
    `P(target) ${pct(pTarget)} [σ ${(sigma * 100).toFixed(2)}%/5m${ivStep !== null ? " incl. IV" : ""}, ${T} steps, tape S ${S >= 0 ? "+" : ""}${S.toFixed(2)} × vol ${A.toFixed(2)}${e.oiRank ? `, OI pull ${pct(e.oiRank)}` : ""}]` +
    (pOption !== null && moveForTp !== null ? `; option TP needs ${moveForTp.toFixed(2)} (Δ/Γ/Θ) → P(TP) ${pct(pOption)}${evPct !== null ? `, EV ${evPct >= 0 ? "+" : ""}${evPct.toFixed(0)}%` : ""}` : "");
  return { sigma, mu, steps: T, S, A, pTarget, moveForTp, pOption, evPct, explain };
}

// ── Projection over time (an open trade's "Estimate profits") ───────────────
//
// For checkpoints from now to the time stop, with the same μ, σ and Greeks:
//   P(TP by m)    first passage to the stock move x* at which the option is
//                 worth its take-profit price (Δ, Γ; Θ paid over half of m)
//   P(stop by m)  first passage the other way (drift reversed) to the move y
//                 at which it's worth its stop price: |Δ|·y = loss − Θ-paid
//   hold value    E[V(m)] ≈ V₀ + |Δ|·E[ΔS] + ½Γ·Var[ΔS] − |Θ|·m/390, with
//                 E[ΔS] = S·(e^(μm/5) − 1) toward the trade, Var = (Sσ)²·m/5
//   expected P&L  P(TP)·(TP − entry) + P(stop)·(stop − entry)
//                 + (1 − P(TP) − P(stop))·(E[V] − entry), × 100 × contracts

export interface ProjectionPoint {
  /** Minutes from now. */
  min: number;
  pTp: number;
  pStop: number;
  /** Expected contract price if still held, $/share. */
  holdValue: number;
  /** Expected P&L in $, counting the target and stop exits. */
  expPnlUsd: number;
}

export function projectOverTime(x: {
  side: "call" | "put";
  spot: number;
  /** Contract price now (mid), entry, take-profit and stop prices, $/share. */
  now: number;
  entry: number;
  tpPrice: number;
  stopPrice: number;
  qty: number;
  delta: number;
  gamma: number | null;
  theta: number | null;
  iv: number | null;
  sigma5m: number;
  evidence: Evidence;
  minutesLeft: number;
  points?: number;
}): { points: ProjectionPoint[]; mu: number; sigma: number } {
  const ivStep = x.iv && x.iv > 0 ? x.iv / Math.sqrt(PROB.stepsPerYear) : null;
  const sigma = ivStep !== null ? (1 - PROB.ivBlend) * x.sigma5m + PROB.ivBlend * ivStep : x.sigma5m;
  const dir = x.side === "call" ? 1 : -1;
  const e = x.evidence;
  const S = dir * clamp(e.flow === null ? e.close : PROB.flowWeight * (e.flow ?? 0) + PROB.closeWeight * e.close, -1, 1);
  const A = e.rvol !== null && e.rvol > 0 ? clamp(1 + Math.log(e.rvol), 0.5, 2) : 1;
  const mu = PROB.kappa * sigma * S * A;
  const d = Math.abs(x.delta);
  const g = x.gamma && x.gamma > 0 ? x.gamma : 0;
  const th = Math.abs(x.theta ?? 0);
  const n = Math.max(2, x.points ?? 8);
  const total = Math.max(5, x.minutesLeft);
  const out: ProjectionPoint[] = [];
  for (let k = 1; k <= n; k++) {
    const m = Math.max(5, Math.round((total * k) / n / 5) * 5);
    const steps = m / 5;
    const thetaPaid = th * (m / 2 / 390);
    // Take-profit: the move that lifts the contract from now to the TP price.
    const need = x.tpPrice - x.now;
    const xTp = need <= 0 ? 0 : moveForGain(d, g, need, thetaPaid);
    let pTp = xTp === null ? 0 : xTp <= 0 ? 1 : firstPassage(Math.log(1 + xTp / x.spot), mu, sigma, steps);
    // Stop: the move against that drops it to the stop price (theta helps it get there).
    const loss = x.now - x.stopPrice;
    const yStop = loss <= thetaPaid ? 0 : d > 0.01 ? (loss - thetaPaid) / d : null;
    let pStop = yStop === null ? 0 : yStop <= 0 ? 1 : firstPassage(Math.log(1 + yStop / x.spot), -mu, sigma, steps);
    // Already at an exit price: that exit happens now.
    if (pTp === 1) pStop = 0;
    else if (pStop === 1) pTp = 0;
    if (pTp + pStop > 1) {
      const s = pTp + pStop;
      pTp /= s;
      pStop /= s;
    }
    const dS = x.spot * (Math.exp(mu * steps) - 1);
    const varS = (x.spot * sigma) ** 2 * steps;
    const holdValue = Math.max(0, x.now + d * dS + 0.5 * g * varS - th * (m / 390));
    const per = pTp * (x.tpPrice - x.entry) + pStop * (x.stopPrice - x.entry) + (1 - pTp - pStop) * (holdValue - x.entry);
    out.push({ min: m, pTp, pStop, holdValue, expPnlUsd: per * 100 * x.qty });
  }
  return { points: out, mu, sigma };
}
