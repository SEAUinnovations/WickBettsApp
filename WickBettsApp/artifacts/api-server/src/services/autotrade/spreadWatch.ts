// Wide-spread guard (Dec 14: SOLUSD stops inside a ~0.4 spread lost 0.57 each).
// Learns each market's normal spread per account from the quotes the bot reads,
// and blocks new entries while the spread is well above normal, or in the daily
// rollover window when FX / metals / index spreads blow out. Pure state + rules;
// spreadWatch.test.ts.

export const SPREAD_RULES = {
  /** Block when the spread is more than this many times the normal (median) spread. */
  maxOfNormal: 2,
  /** Samples needed before "normal" is trusted. */
  minSamples: 10,
  /** Samples kept per market (oldest dropped). */
  keep: 120,
  /** Samples older than this don't count. */
  maxAgeMs: 24 * 3_600_000,
  /** Daily rollover (UTC minutes): 21:50–22:20, non-crypto only. */
  rollover: { from: 21 * 60 + 50, to: 22 * 60 + 20 },
} as const;

const samples = new Map<string, Array<{ s: number; at: number }>>();

export function recordSpread(key: string, spread: number, at = Date.now()): void {
  if (!(spread >= 0) || !Number.isFinite(spread)) return;
  const list = samples.get(key) ?? [];
  list.push({ s: spread, at });
  while (list.length > SPREAD_RULES.keep) list.shift();
  samples.set(key, list);
}

/** Median spread over the last 24h, or null until there are enough samples. */
export function normalSpread(key: string, now = Date.now()): number | null {
  const list = (samples.get(key) ?? []).filter((x) => now - x.at <= SPREAD_RULES.maxAgeMs).map((x) => x.s);
  if (list.length < SPREAD_RULES.minSamples) return null;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function inRollover(now: Date): boolean {
  const m = now.getUTCHours() * 60 + now.getUTCMinutes();
  return m >= SPREAD_RULES.rollover.from && m < SPREAD_RULES.rollover.to;
}

export function wideSpreadCheck(x: { key: string; symbol: string; spread: number; crypto: boolean; now: Date }): { ok: true; note: string } | { ok: false; reason: string } {
  if (!x.crypto && inRollover(x.now)) return { ok: false, reason: `Daily rollover (21:50–22:20 UTC): spreads widen, no new ${x.symbol} trades` };
  const normal = normalSpread(x.key, x.now.getTime());
  if (normal === null || !(normal > 0)) return { ok: true, note: "" };
  const ratio = x.spread / normal;
  if (ratio > SPREAD_RULES.maxOfNormal) {
    return { ok: false, reason: `${x.symbol} spread ${fmt(x.spread)} is ${ratio.toFixed(1)}× its normal ${fmt(normal)} (max ${SPREAD_RULES.maxOfNormal}×), skipped` };
  }
  return { ok: true, note: `spread ${fmt(x.spread)} (normal ${fmt(normal)})` };
}

/** For tests. */
export function resetSpreads(): void {
  samples.clear();
}

function fmt(n: number): string {
  return Number(n.toPrecision(3)).toString();
}
