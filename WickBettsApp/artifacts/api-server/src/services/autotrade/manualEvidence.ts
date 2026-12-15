// Latest study of the owner's hand trades (manualStudy.ts): lane evidence pooled into
// grading, and the setup report for the app. In memory; the study re-runs after boot.
import type { SetupSummary } from "./manualSetup.js";

export interface ManualStudy {
  at: string;
  days: number;
  accounts: string[];
  handTrades: number;
  setups: SetupSummary[];
  /** "playbook|symbol" → hand trades that playbook's signal matched, in that lane's R. */
  evidence: Record<string, Array<{ pnl: number; r: number }>>;
}

let latest: ManualStudy | null = null;

export function setManualStudy(s: ManualStudy): void {
  latest = s;
}

export function manualStudy(): ManualStudy | null {
  return latest;
}

/** Hand-trade results for a lane (playbook + symbol), oldest first. */
export function manualEvidenceFor(playbook: string | null, symbol: string): Array<{ pnl: number; r: number }> {
  return (playbook && latest?.evidence[`${playbook}|${symbol}`]) || [];
}
