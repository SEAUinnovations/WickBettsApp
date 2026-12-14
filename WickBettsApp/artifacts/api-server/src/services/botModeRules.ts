// Pure rules for the DEMO ↔ LIVE switch (see botMode.ts).

export type BotMode = "demo" | "live";

export interface SideReadiness {
  ready: boolean;
  reason: string | null;
}

/** What LIVE would mean for each side, given what's configured. Pure. */
export function liveReadiness(i: {
  futuresAllowLive: boolean;
  liveAccounts: number;
  cryptoAllowLive: boolean;
  walletConnected: boolean;
}): { futures: SideReadiness; crypto: SideReadiness; anyReady: boolean } {
  const futures: SideReadiness = !i.liveAccounts
    ? { ready: false, reason: "no live GenesisFX account connected" }
    : !i.futuresAllowLive
      ? { ready: false, reason: "AUTOTRADE_ALLOW_LIVE=true isn't set in Railway" }
      : { ready: true, reason: null };
  const crypto: SideReadiness = !i.walletConnected
    ? { ready: false, reason: "no bot wallet connected" }
    : !i.cryptoAllowLive
      ? { ready: false, reason: "CRYPTO_ALLOW_LIVE=true isn't set in Railway" }
      : { ready: true, reason: null };
  return { futures, crypto, anyReady: futures.ready || crypto.ready };
}

/** Which GenesisFX accounts may trade in a mode (if their bot is on). LIVE also lets a demo you switched back on test new lanes. */
export const accountTradesIn = (environment: string, mode: BotMode) => (mode === "live" ? true : environment === "demo");

// ── Track-record checks ("bubbles") before LIVE unlocks ──────────────────────
// LIVE stays locked for a side until its demo/paper record proves itself.
// Each check is a bubble in the app that fills in as it's met.

export interface ReadinessCheck {
  key: string;
  label: string;
  /** Current value, human-readable ("18 / 30"). */
  value: string;
  done: boolean;
  /** 0..1 for the bubble fill. */
  progress: number;
}

export const READINESS = {
  futures: { minTrades: 30, minDays: 5, minWinRate: 0.4, minProfitFactor: 1.3, maxDrawdownPct: 10, minActiveLanes: 1 },
  crypto: { minTrades: 50, minDays: 7, minProfitFactor: 1.2, maxDrawdownPct: 25 },
  prop: { minTrades: 20, minDays: 5, minProfitFactor: 1.2, maxDrawdownPct: 3 },
} as const;

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);

/** Peak-to-trough drop of cumulative P&L, as % of the starting balance. */
export function maxDrawdownPct(pnls: number[], start: number): number {
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const p of pnls) {
    eq += p;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return start > 0 ? (dd / start) * 100 : 0;
}

function common(pnls: number[], firstAt: number | null, now: number, start: number, r: { minTrades: number; minDays: number; minProfitFactor: number; maxDrawdownPct: number }) {
  const n = pnls.length;
  const gross = pnls.filter((p) => p > 0).reduce((a, b) => a + b, 0);
  const loss = -pnls.filter((p) => p < 0).reduce((a, b) => a + b, 0);
  const pf = loss > 0 ? gross / loss : gross > 0 ? Infinity : 0;
  const net = gross - loss;
  const days = firstAt ? (now - firstAt) / 86_400_000 : 0;
  const dd = maxDrawdownPct(pnls, start);
  const checks: ReadinessCheck[] = [
    { key: "trades", label: "Closed trades", value: `${n} / ${r.minTrades}`, done: n >= r.minTrades, progress: clamp01(n / r.minTrades) },
    { key: "days", label: "Days of record", value: `${Math.floor(days)} / ${r.minDays}`, done: days >= r.minDays, progress: clamp01(days / r.minDays) },
    { key: "net", label: "Net profit", value: `${net >= 0 ? "+" : ""}${net.toFixed(2)}`, done: n > 0 && net > 0, progress: n > 0 && net > 0 ? 1 : 0 },
    {
      key: "pf",
      label: "Profit factor",
      value: `${pf === Infinity ? "∞" : pf.toFixed(2)} / ${r.minProfitFactor}`,
      done: n > 0 && pf >= r.minProfitFactor,
      progress: clamp01(pf === Infinity ? 1 : pf / r.minProfitFactor),
    },
    {
      key: "dd",
      label: "Max drawdown",
      value: `${dd.toFixed(1)}% (max ${r.maxDrawdownPct}%)`,
      done: n > 0 && dd <= r.maxDrawdownPct,
      progress: n === 0 ? 0 : dd <= r.maxDrawdownPct ? 1 : clamp01(r.maxDrawdownPct / dd),
    },
  ];
  return { checks, n };
}

/** Owner-adjusted thresholds (liveGates.ts); missing keys use READINESS. minWinRate is in %. */
export type GateValues = Record<string, number>;

export function futuresChecks(trades: { pnl: number | null; closedAt: Date }[], startEquity: number, activeLanes: number, now = Date.now(), v: GateValues = {}): ReadinessCheck[] {
  const d = READINESS.futures;
  const r = {
    minTrades: v.minTrades ?? d.minTrades,
    minDays: v.minDays ?? d.minDays,
    minWinRate: v.minWinRate !== undefined ? v.minWinRate / 100 : d.minWinRate,
    minProfitFactor: v.minProfitFactor ?? d.minProfitFactor,
    maxDrawdownPct: v.maxDrawdownPct ?? d.maxDrawdownPct,
    minActiveLanes: v.minActiveLanes ?? d.minActiveLanes,
  };
  const sorted = [...trades].filter((t) => t.pnl !== null).sort((a, b) => a.closedAt.getTime() - b.closedAt.getTime());
  const pnls = sorted.map((t) => t.pnl as number);
  const { checks, n } = common(pnls, sorted[0]?.closedAt.getTime() ?? null, now, startEquity, r);
  const wins = pnls.filter((p) => p > 0).length;
  const wr = n ? wins / n : 0;
  checks.splice(2, 0, { key: "winrate", label: "Win rate", value: `${Math.round(wr * 100)}% / ${Math.round(r.minWinRate * 100)}%`, done: n > 0 && wr >= r.minWinRate, progress: clamp01(wr / r.minWinRate) });
  checks.push({ key: "lanes", label: "Proven strategies (ACTIVE)", value: `${activeLanes} / ${r.minActiveLanes}`, done: activeLanes >= r.minActiveLanes, progress: clamp01(activeLanes / r.minActiveLanes) });
  return checks;
}

/**
 * v5 (Dec 2026): the crypto LIVE record counts only the playbooks that can go
 * live under the current rules. The memecoin playbooks were sent back to study
 * on a negative record (66 trades, −9.5%/trade), so their old losses no longer
 * count against the majors playbook that replaced them.
 */
export const CRYPTO_RECORD_STRATEGIES = ["majors"] as const;

export function cryptoRecordRows<T extends { strategy: string; meta?: unknown }>(rows: T[]): T[] {
  // Hand-opened test trades (majors "Test trade") never count.
  return rows.filter((r) => (CRYPTO_RECORD_STRATEGIES as readonly string[]).includes(r.strategy) && !(r.meta as { test?: boolean } | null | undefined)?.test);
}

export function cryptoChecks(positions: { entrySol: number; solOut: number; closedAt: Date }[], paperStartSol: number, now = Date.now(), v: GateValues = {}): ReadinessCheck[] {
  const sorted = [...positions].sort((a, b) => a.closedAt.getTime() - b.closedAt.getTime());
  const d = READINESS.crypto;
  return common(
    sorted.map((p) => p.solOut - p.entrySol),
    sorted[0]?.closedAt.getTime() ?? null,
    now,
    paperStartSol,
    { minTrades: v.minTrades ?? d.minTrades, minDays: v.minDays ?? d.minDays, minProfitFactor: v.minProfitFactor ?? d.minProfitFactor, maxDrawdownPct: v.maxDrawdownPct ?? d.maxDrawdownPct },
  ).checks;
}

/**
 * Prop bot: its record on Lucid EVALUATION accounts (demo mode) must pass
 * before it may trade FUNDED accounts (live mode). Drawdown is % of the
 * evaluation balance.
 */
export function propChecks(trades: { pnl: number | null; closedAt: Date }[], evalBalance: number, now = Date.now(), v: GateValues = {}): ReadinessCheck[] {
  const d = READINESS.prop;
  const sorted = [...trades].filter((t) => t.pnl !== null).sort((a, b) => a.closedAt.getTime() - b.closedAt.getTime());
  return common(
    sorted.map((t) => t.pnl as number),
    sorted[0]?.closedAt.getTime() ?? null,
    now,
    evalBalance,
    { minTrades: v.minTrades ?? d.minTrades, minDays: v.minDays ?? d.minDays, minProfitFactor: v.minProfitFactor ?? d.minProfitFactor, maxDrawdownPct: v.maxDrawdownPct ?? d.maxDrawdownPct },
  ).checks;
}

/** Adds the track record to a side's readiness: setup alone no longer unlocks LIVE. */
export function withTrackRecord(side: SideReadiness, checks: ReadinessCheck[], what: string): SideReadiness & { checks: ReadinessCheck[]; recordReady: boolean } {
  const missing = checks.filter((c) => !c.done);
  const recordReady = missing.length === 0;
  if (!recordReady) return { ready: false, reason: `${what} record not proven yet (${missing.map((c) => c.label.toLowerCase()).join(", ")})`, checks, recordReady };
  return { ...side, checks, recordReady };
}
