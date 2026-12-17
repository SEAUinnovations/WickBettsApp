// Trade reviews (owner, Dec 17 2026): the journal GenesisFX shows in its Insights (emotion tags
// like Impatience / Revenge trading / FOMO, a strategy tag, notes, "What drove your trades" and a
// CSV of closed positions), kept in our own journal. TradeLocker's API doesn't expose that journal,
// so reviews are written here and stored on the trade (autotrade_trades.meta.review).
// Pure (tradeReview.test.ts); routes/journal.ts wires it.

export const EMOTIONS = ["Followed my plan", "Patience", "Confident", "Impatience", "Revenge trading", "FOMO", "Fear", "Greed", "Overconfidence", "Boredom", "Hesitation", "Overtrading"] as const;

export interface TradeReview {
  emotions: string[];
  strategy: string | null;
  note: string;
  reviewedAt: string;
}

const clean = (s: unknown, max: number) => (typeof s === "string" ? s.trim().replace(/\s+/g, " ").slice(0, max) : "");

/** Validates a review from the app. Up to 5 tags (known emotions or your own words), a strategy, a note. */
export function parseReview(body: unknown, now = new Date()): { ok: true; review: TradeReview } | { ok: false; error: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const raw = Array.isArray(b.emotions) ? b.emotions : [];
  const emotions = [...new Set(raw.map((e) => clean(e, 30)).filter(Boolean))].slice(0, 5);
  const strategy = clean(b.strategy, 60) || null;
  const note = typeof b.note === "string" ? b.note.trim().slice(0, 2000) : "";
  if (!emotions.length && !strategy && !note) return { ok: false, error: "Add a tag, a strategy or a note" };
  return { ok: true, review: { emotions, strategy, note, reviewedAt: now.toISOString() } };
}

export function reviewOf(meta: unknown): TradeReview | null {
  const r = meta && typeof meta === "object" ? (meta as { review?: unknown }).review : null;
  if (!r || typeof r !== "object") return null;
  const v = r as Partial<TradeReview>;
  return { emotions: Array.isArray(v.emotions) ? v.emotions.map(String) : [], strategy: v.strategy ?? null, note: v.note ?? "", reviewedAt: v.reviewedAt ?? "" };
}

export interface DriverRow {
  tag: string;
  trades: number;
  pnlUsd: number;
}

/** "What drove your trades": P&L and count per emotion tag and per strategy, biggest loss first. */
export function drivers(entries: Array<{ pnlUsd: number | null; strategyTag: string | null; tradeReview: TradeReview | null }>): { emotions: DriverRow[]; strategy: DriverRow[] } {
  const add = (m: Map<string, DriverRow>, tag: string, pnl: number) => {
    const r = m.get(tag) ?? { tag, trades: 0, pnlUsd: 0 };
    r.trades++;
    r.pnlUsd = Math.round((r.pnlUsd + pnl) * 100) / 100;
    m.set(tag, r);
  };
  const em = new Map<string, DriverRow>();
  const st = new Map<string, DriverRow>();
  for (const e of entries) {
    const pnl = e.pnlUsd ?? 0;
    for (const t of e.tradeReview?.emotions ?? []) add(em, t, pnl);
    if (e.strategyTag) add(st, e.strategyTag, pnl);
  }
  const sort = (m: Map<string, DriverRow>) => [...m.values()].sort((a, b) => a.pnlUsd - b.pnlUsd || b.trades - a.trades);
  return { emotions: sort(em), strategy: sort(st) };
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Closed positions as CSV (like GenesisFX's export, plus our review columns). */
export function journalCsv(rows: Array<Record<string, unknown>>): string {
  const cols = ["closedAt", "openedAt", "account", "live", "symbol", "side", "lots", "entry", "exit", "stop", "target", "points", "r", "pnlUsd", "holdMinutes", "exitReason", "strategy", "emotions", "note"];
  return [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\n") + "\n";
}
