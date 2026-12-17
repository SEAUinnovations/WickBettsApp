// Sprint risk level (owner, Dec 17 2026): the owner's own way of growing a $100 account,
// risk ~$25 to make ~$50, twice a day. DEMO ONLY until its demo record is reviewed.
//
//   risk        25% of cash per trade, 1:2 (lanes paying at least 2R), stepping down as the
//               balance grows from where the sprint started (SPRINT_STEPS):
//                 under 2.5× the start   25%, 2 trades a day, done after 1 win
//                 2.5× to 5×             15%, 3 trades a day, done after 2 wins
//                 5× or more             graduates: the sprint switches itself off and the
//                                        account goes back to its normal risk (auto risk /
//                                        small account mode), more trades at normal size
//   per day     stops for the day after 1 win or 2 losses; one trade open at a time
//   setups      the entry agent (20 / 50 SMA pullbacks, smaEntry.ts) and the trend pullback
//               (scalp.ts PULLBACK) only, with a backtest edge
//   checks      1H trend, chart-pattern / AI-read vetoes, market-context vetoes, spreads and the
//               setup-edge bar (+0 / EV +0.10R); the SMA stack only where the lane proved it
//   trailing    small account trail: break-even at +0.4R, then 0.6R behind the best price
//
// Math (10 trades a week, 1:2, 25% of the balance each): reaching 5× needs about 7 wins of 10.
// Simulated: at a 45% win rate ~10% of weeks reach $500 and ~27% end at half or less; at 55%,
// ~27% and ~10%. That's why it's opt-in, per account, and demo first. Pure (sprint.test.ts).

import type { EdgeGate } from "./setupScore.js";

export const SPRINT = {
  riskPct: 25,
  minRR: 2,
  maxTradesPerDay: 2,
  stopAfterWins: 1,
  stopAfterLosses: 2,
  maxOpen: 1,
  playbooks: ["sma_entry_5m", "sma_entry_15m", "pullback_5m", "pullback_15m"] as string[],
  minTrades: 20,
  minProfitFactor: 1.1,
  minRecordTrades: 8,
  edge: { minE: 0, minEV: 0.1 } as EdgeGate,
} as const;

/** Steps by growth from the sprint's starting cash (multiple ≥ from). The last one graduates. */
export const SPRINT_STEPS: Array<{ from: number; riskPct: number; tradesPerDay: number; winsPerDay: number; graduate?: true }> = [
  { from: 0, riskPct: 25, tradesPerDay: 2, winsPerDay: 1 },
  { from: 2.5, riskPct: 15, tradesPerDay: 3, winsPerDay: 2 },
  { from: 5, riskPct: 0, tradesPerDay: 0, winsPerDay: 0, graduate: true },
];

export interface SprintState {
  on?: boolean;
  /** Cash when the sprint was switched on (its growth is measured from here). */
  startCash?: number;
  at?: string;
  graduatedAt?: string;
}

export function sprintStateOf(v: unknown): SprintState {
  return v && typeof v === "object" ? (v as SprintState) : {};
}

export function sprintOn(v: unknown, environment: string): boolean {
  if (environment === "live") return false; // demo only for now
  return sprintStateOf(v).on === true;
}

/** The step for this cash: risk %, trades a day, or graduated. */
export function sprintStep(cash: number, startCash: number | null | undefined): { riskPct: number; tradesPerDay: number; winsPerDay: number; graduate: boolean; multiple: number; note: string } {
  const start = startCash && startCash > 0 ? startCash : cash;
  const multiple = start > 0 ? cash / start : 1;
  let step = SPRINT_STEPS[0]!;
  for (const s of SPRINT_STEPS) if (multiple >= s.from) step = s;
  const x = `${multiple.toFixed(2)}× the ${start.toFixed(2)} start`;
  if (step.graduate) return { riskPct: 0, tradesPerDay: 0, winsPerDay: 0, graduate: true, multiple, note: `Sprint graduated at ${x}: back to normal risk` };
  return { riskPct: step.riskPct, tradesPerDay: step.tradesPerDay, winsPerDay: step.winsPerDay, graduate: false, multiple, note: `sprint ${step.riskPct}% a trade, ${step.tradesPerDay} a day (${x})` };
}

/** Why the sprint takes no more entries today, or null when it may. */
export function sprintDayBlock(x: { entriesToday: number; winsToday: number; lossesToday: number; open: number; maxTrades?: number; maxWins?: number }): string | null {
  const max = x.maxTrades ?? SPRINT.maxTradesPerDay;
  if (x.winsToday >= (x.maxWins ?? SPRINT.stopAfterWins)) return `Sprint: done for the day after ${x.winsToday} win${x.winsToday > 1 ? "s" : ""}`;
  if (x.lossesToday >= SPRINT.stopAfterLosses) return `Sprint: stopped for the day after ${x.lossesToday} losses`;
  if (x.entriesToday >= max) return `Sprint: ${x.entriesToday} trades today (max ${max})`;
  if (x.open >= SPRINT.maxOpen) return "Sprint: one trade at a time";
  return null;
}

/** Whether a lane may take sprint trades (stage = the lane's own grade). */
export function sprintLaneQualifies(
  playbook: string | null | undefined,
  stage: string,
  stats: { trades?: number; avgR?: number; profitFactor?: number | null; record?: { n: number; avgR: number } | null } | null | undefined,
  rr: number,
): { ok: true } | { ok: false; reason: string } {
  if (!playbook || !SPRINT.playbooks.includes(playbook)) return { ok: false, reason: "not a sprint setup (entry agent or trend pullback only)" };
  if (!["active", "probation", "learning"].includes(stage)) return { ok: false, reason: `${stage} lane` };
  if (rr < SPRINT.minRR - 1e-9) return { ok: false, reason: `pays ${rr.toFixed(2)}R (needs ${SPRINT.minRR}R)` };
  const s = stats ?? {};
  if ((s.trades ?? 0) < SPRINT.minTrades) return { ok: false, reason: `${s.trades ?? 0} backtest trades (needs ${SPRINT.minTrades})` };
  if (!((s.avgR ?? 0) > 0)) return { ok: false, reason: "no backtest edge" };
  if (s.profitFactor !== null && s.profitFactor !== undefined && s.profitFactor < SPRINT.minProfitFactor) return { ok: false, reason: `profit factor ${s.profitFactor.toFixed(2)}` };
  if (s.record && s.record.n >= SPRINT.minRecordTrades && s.record.avgR < 0) return { ok: false, reason: "its real record loses" };
  return { ok: true };
}

/** Start of the New York calendar day containing `now` (to the minute). */
export function nyDayStart(now: Date, nyMinutes: number): Date {
  return new Date(Math.floor(now.getTime() / 60_000) * 60_000 - nyMinutes * 60_000);
}
