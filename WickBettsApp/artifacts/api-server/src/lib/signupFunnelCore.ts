// The member sign-up funnel (admin Subscribers screen): how many people who
// signed up reached each step, in the order the getting-started tour walks.
// Pure; the database reads are in signupFunnel.ts.

export const FUNNEL_STAGES = [
  { key: "signedUp", label: "Signed up" },
  { key: "paid", label: "Started a plan" },
  { key: "unlocked", label: "Unlocked the Auto Trader" },
  { key: "built", label: "Built their bot" },
  { key: "signed", label: "Signed the agreement" },
  { key: "adopted", label: "Adopted a strategy" },
  { key: "placed", label: "Put it on a ticker" },
  { key: "approved", label: "Approved an order" },
] as const;

export type FunnelKey = (typeof FUNNEL_STAGES)[number]["key"];

export interface FunnelRow {
  key: FunnelKey;
  label: string;
  count: number;
  /** Share of sign-ups, 0–100. */
  pctOfSignups: number;
  /** Share of the step before, 0–100 (100 for the first). */
  pctOfPrevious: number;
}

/**
 * Counts for a cohort of member ids. A member counts at a step when they
 * reached it, whether or not the server saw every earlier step (e.g. a plan
 * bought before the funnel was tracked).
 */
export function buildFunnel(cohort: string[], reached: Partial<Record<FunnelKey, Iterable<string>>>): FunnelRow[] {
  const ids = new Set(cohort);
  const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);
  let prev = ids.size;
  return FUNNEL_STAGES.map((st, i) => {
    const count = st.key === "signedUp" ? ids.size : [...new Set(reached[st.key] ?? [])].filter((id) => ids.has(id)).length;
    const row = { key: st.key, label: st.label, count, pctOfSignups: pct(count, ids.size), pctOfPrevious: i === 0 ? 100 : pct(count, prev) };
    prev = count;
    return row;
  });
}

/** The step where the most people stop (largest drop from the step before), or null. */
export function biggestDrop(rows: FunnelRow[]): FunnelKey | null {
  let best: { key: FunnelKey; lost: number } | null = null;
  for (let i = 1; i < rows.length; i++) {
    const lost = rows[i - 1].count - rows[i].count;
    if (lost > 0 && (!best || lost > best.lost)) best = { key: rows[i].key, lost };
  }
  return best?.key ?? null;
}
