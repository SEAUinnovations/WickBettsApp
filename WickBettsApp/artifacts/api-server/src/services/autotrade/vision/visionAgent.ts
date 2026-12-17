// Vision chart agent (Dec 2026): one more agent in the multi-agent loop. After
// every 4H close it takes pictures of each market's daily and 4H charts, asks a
// vision model (Claude) for the chart patterns it sees, with the exact candles that
// draw them, then checks every claim against the bars and draws the survivors back
// over the chart. Long-term ideas, not scalps:
//
//   1. picture   daily + 4H candles (chartImage.ts), numbered bars, price axis
//   2. read      Claude names patterns from the pattern book (patternBook.ts) with
//                anchor points (bar number + price), lines, breakout, invalidation, target
//   3. check     (code, not the model) points must sit on real candles; levels in order;
//                breakout = a real close beyond the line; then the bot's own detector
//                or the setup edge must agree, the other timeframe must not disagree,
//                and the pattern's measured probability must be at least 50%
//   4. draw      confirmed / watched patterns over the chart, with entry / stop / target
//   5. score     every confirmed pattern tracked to target or stop (patternStats.ts),
//                so each pattern's probability is ours, not a textbook's
//   6. use       a per-market bias (visionBiasFor) feeds the setup-edge equation's
//                chart-pattern term, the bots don't trade against a confirmed daily / 4H
//                pattern, and confirmed breakouts go out as long-term trade ideas.
//
// Env: ANTHROPIC_API_KEY (required), ANTHROPIC_VISION_MODEL (default claude-sonnet-5-5),
// VISION_ENABLED=false to stop it, VISION_SYMBOLS=XAUUSD,NAS100,... to limit markets.

import { randomUUID } from "node:crypto";
import { desc, eq, inArray, lt } from "drizzle-orm";
import { claudeJson, hasAnthropicKey } from "../../../lib/anthropic.js";
import { db, chartPatternOutcomesTable, visionChartsTable, type ChartPatternOutcome } from "../../../lib/db.js";
import { logger } from "../../../lib/logger.js";
import { notifyAdmins } from "../../../utils/adminAlerts.js";
import { hourlyBars, type SeriesKey } from "../../marketData.js";
import type { Bar, Side } from "../strategy.js";
import { ALLOWED_SYMBOLS } from "../symbols.js";
import { chartPng, rollUp } from "./chartImage.js";
import { runChartReads } from "./chartRead.js";
import { PATTERN_BOOK, PATTERN_KEYS, type PatternKey } from "./patternBook.js";
import { biasOf, checkPattern, fmt, overlaysFor, parseModel, remapToWindow, SYSTEM, VISION, type CheckedPattern, type RawPattern, type VisionBias } from "./patternCheck.js";
import { MAX_HOLD_BARS, TF_MS, patternProbability, recordOf, resolveOutcome, scanDetector, type HistEvent, type PatternProb, type Tf } from "./patternStats.js";

export * from "./patternCheck.js";

const model = () => process.env.ANTHROPIC_VISION_MODEL || "claude-sonnet-5-5";
// ── State, stats, storage ───────────────────────────────────────────────────

interface MarketRead {
  at: number;
  bias: VisionBias;
  patterns: CheckedPattern[];
}
const latest = new Map<string, MarketRead>();
/** Detector replay per market and timeframe, refreshed once a day. */
const history = new Map<string, { day: string; events: HistEvent[] }>();
let liveRows: ChartPatternOutcome[] = [];
const status = { running: false, lastRunAt: 0 as number, lastMode: null as "full" | "4H" | null, lastError: null as string | null, markets: 0, confirmed: 0 };
/** Last 4H candle each market was read on (no new candle → no call). */
const lastBar = new Map<string, number>();

/** The market's latest pattern read (for the bots and the setup-edge equation). */
export function visionBiasFor(symbol: string, now = Date.now()): (VisionBias & { patterns: CheckedPattern[] }) | null {
  const r = latest.get(symbol);
  // Stale after a day and a half (a missed run shouldn't steer trades forever).
  if (!r || now - r.at > 36 * 3_600_000) return null;
  return { ...r.bias, patterns: r.patterns };
}

export function visionStatus() {
  return { ...status, enabled: visionEnabled(), model: model() };
}

const visionEnabled = () => hasAnthropicKey() && process.env.VISION_ENABLED !== "false";
const symbolsToRead = (): string[] => {
  const env = (process.env.VISION_SYMBOLS ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  return (env.length ? env : [...ALLOWED_SYMBOLS]).filter((s) => (ALLOWED_SYMBOLS as readonly string[]).includes(s));
};

/** Probability of each pattern on a timeframe, pooled across markets: prior + detector history + live outcomes. */
export function patternProbOf(kind: PatternKey, tf: Tf): PatternProb {
  const hist = [...history.entries()].filter(([k]) => k.endsWith(`|${tf}`)).flatMap(([, v]) => v.events.filter((e) => e.kind === kind));
  const live = liveRows.filter((r) => r.kind === kind && r.tf === tf).map((r) => ({ outcome: r.outcome as HistEvent["outcome"], baseline: r.baseline }));
  return patternProbability(kind, tf, recordOf(hist), recordOf(live));
}

/** The whole book with its numbers (for the app). */
export function patternBookStats() {
  return PATTERN_KEYS.map((k) => ({ ...PATTERN_BOOK[k], stats: { "1D": patternProbOf(k, "1D"), "4H": patternProbOf(k, "4H") } }));
}

// ── One market ──────────────────────────────────────────────────────────────

interface MarketBars {
  byTf: Record<Tf, Bar[]>;
  wins: Record<Tf, Bar[]>;
  tfs: Tf[];
}

async function loadBars(symbol: string, now: number): Promise<MarketBars | null> {
  const { bars: hourly } = await hourlyBars(symbol as SeriesKey, VISION.historyDays);
  const byTf: Record<Tf, Bar[]> = { "1D": rollUp(hourly as Bar[], TF_MS["1D"], now), "4H": rollUp(hourly as Bar[], TF_MS["4H"], now) };
  const tfs = (["1D", "4H"] as const).filter((tf) => byTf[tf].length >= 60);
  if (!tfs.length) return null;
  return { byTf, wins: { "1D": byTf["1D"].slice(-VISION.windowBars), "4H": byTf["4H"].slice(-VISION.windowBars) }, tfs: [...tfs] };
}

/** Checks the patterns (daily first, so the 4H check sees the daily read), draws and stores the pictures, tracks confirmed ones. */
async function settle(symbol: string, m: MarketBars, raw: RawPattern[], now: number, keep: CheckedPattern[] = []): Promise<MarketRead> {
  const checked: CheckedPattern[] = [...keep];
  for (const tf of m.tfs) {
    for (const r of raw.filter((p) => p.tf === tf).slice(0, VISION.maxPatternsPerTf)) {
      const other = checked.filter((c) => c.tf !== tf).map((c) => ({ side: c.side, status: c.status }));
      const c = checkPattern(r, symbol, m.wins[tf], m.byTf[tf], patternProbOf, other);
      if (c) checked.push(c);
    }
  }
  const bias = biasOf(checked);
  for (const tf of m.tfs) {
    const mine = checked.filter((c) => c.tf === tf && c.status !== "rejected");
    const subtitle = mine.length
      ? mine.map((c) => `${c.name} ${c.side === "buy" ? "▲" : "▼"} ${c.status.toUpperCase()} · ${Math.round(c.prob.p * 100)}% · 1:${c.rr.toFixed(1)}`).join("   ")
      : "no pattern";
    const png = await chartPng(m.wins[tf], { title: `${symbol} · ${tf === "1D" ? "Daily" : "4H"} · bias ${bias.side === "buy" ? "LONG" : bias.side === "sell" ? "SHORT" : "none"}`, subtitle, overlays: mine.flatMap(overlaysFor) });
    await db.insert(visionChartsTable).values({ id: randomUUID(), symbol, tf, image: png.toString("base64"), patterns: checked.filter((c) => c.tf === tf) as any, bias: bias as any, model: model() });
  }
  for (const c of checked.filter((x) => x.status === "confirmed" && x.breakoutAt !== null)) {
    const inserted = await db
      .insert(chartPatternOutcomesTable)
      .values({ id: c.id, symbol, tf: c.tf, kind: c.kind, side: c.side, entry: c.entry, stop: c.stop, target: c.target, breakoutAt: new Date(c.breakoutAt!), outcome: "open" })
      .onConflictDoNothing()
      .returning({ id: chartPatternOutcomesTable.id });
    if (inserted.length) {
      const msg = `${symbol} ${c.tf === "1D" ? "daily" : "4H"} ${c.name} confirmed ${c.side === "buy" ? "LONG" : "SHORT"}: entry ~${fmt(c.entry)}, stop ${fmt(c.stop)}, target ${fmt(c.target)} (1:${c.rr.toFixed(1)}), ${Math.round(c.prob.p * 100)}% measured odds`;
      notifyAdmins({ level: "info", title: `Long-term idea: ${symbol} ${c.name}`, body: msg, details: [c.why, ...c.checks.map((k) => `${k.ok ? "✓" : "✗"} ${k.label}`)], dedupeKey: `vision:${c.id}` });
      logger.info(`[vision] ${msg}`);
    }
  }
  return { at: now, bias, patterns: checked };
}

/**
 * The model's read. "full" (after a daily close): daily + 4H charts in one call.
 * "4H" (after every other 4H close): the 4H chart only, with the day's daily read
 * passed as text; daily patterns being watched are re-checked on the new bars in code.
 * Null when there's no new candle since the last read (market closed): no call.
 */
async function readMarket(symbol: string, now: number, mode: "full" | "4H", force = false): Promise<MarketRead | null> {
  const m = await loadBars(symbol, now);
  if (!m) return null;
  const prev = latest.get(symbol);
  if (!force && prev && lastBar.get(symbol) === m.byTf["4H"].at(-1)?.t) return null;
  const full = mode === "full" || !prev;
  const tfs: Tf[] = full ? m.tfs : m.tfs.filter((t) => t === "4H");
  if (!tfs.length) return null;
  // Detector replay for the stats, once a day per market and timeframe.
  const day = new Date(now).toISOString().slice(0, 10);
  for (const tf of m.tfs) {
    const key = `${symbol}|${tf}`;
    if (history.get(key)?.day !== day) {
      await new Promise((r) => setImmediate(r));
      history.set(key, { day, events: scanDetector(m.byTf[tf], tf) });
    }
  }
  const dailyNow = full ? [] : (prev?.patterns ?? []).filter((p) => p.tf === "1D" && p.status !== "rejected");
  const context = dailyNow.length
    ? ` The daily chart (read earlier today) shows: ${dailyNow.map((p) => `${p.name} ${p.side === "buy" ? "long" : "short"} (${p.status}, breakout ${fmt(p.breakout)}, target ${fmt(p.target)})`).join("; ")}.`
    : full ? "" : " The daily chart showed no clear pattern today.";
  const sub = "bar numbers along the bottom · prices on the right";
  const pngs = await Promise.all(tfs.map((tf) => chartPng(m.wins[tf], { title: `${symbol} · ${tf === "1D" ? "Daily" : "4H"}`, subtitle: sub })));
  const reply = await claudeJson({
    model: model(),
    system: SYSTEM,
    user: `${symbol}. Chart${tfs.length > 1 ? "s" : ""}: ${tfs.map((tf) => (tf === "1D" ? "DAILY" : "4H")).join(" then ")}${full ? "" : " only (report 4H patterns only)"}. Last close ${m.wins[tfs[0]!].at(-1)!.c}.${context}`,
    maxTokens: 3000,
    timeoutMs: 90_000,
    images: pngs.map((b) => ({ mediaType: "image/png" as const, data: b.toString("base64") })),
  });
  lastBar.set(symbol, m.byTf["4H"].at(-1)?.t ?? 0);
  const raw = parseModel(reply).filter((p) => tfs.includes(p.tf));
  if (full) return settle(symbol, m, raw, now);
  // 4H read: daily confirmed patterns stay (until resolved); daily watched ones re-checked on the new bars.
  const resolved = new Set(liveRows.filter((r) => r.outcome !== "open").map((r) => r.id));
  const keep = dailyNow.filter((p) => p.status === "confirmed" && !resolved.has(p.id));
  const dailyRaw = dailyNow.filter((p) => p.status === "watch").flatMap((p) => remapToWindow(p, m.wins["1D"]) ?? []);
  return settle(symbol, m, [...dailyRaw, ...raw], now, keep);
}

/** Resolves open outcomes on fresh bars (target or stop first; expired after the hold limit). */
async function resolveOpen(now: number): Promise<void> {
  const open = (await db.select().from(chartPatternOutcomesTable).where(eq(chartPatternOutcomesTable.outcome, "open"))) as ChartPatternOutcome[];
  const bySym = new Map<string, ChartPatternOutcome[]>();
  for (const o of open) (bySym.get(o.symbol) ?? bySym.set(o.symbol, []).get(o.symbol)!).push(o);
  for (const [symbol, rows] of bySym) {
    const { bars: hourly } = await hourlyBars(symbol as SeriesKey, VISION.historyDays).catch(() => ({ bars: [] as Bar[] }));
    for (const o of rows) {
      const tf = o.tf as Tf;
      const bars = rollUp(hourly as Bar[], TF_MS[tf], now).filter((b) => b.t > o.breakoutAt.getTime());
      const r = resolveOutcome(o.side as Side, o.stop, o.target, bars, MAX_HOLD_BARS[tf]);
      if (r.outcome === "open") continue;
      await db.update(chartPatternOutcomesTable).set({ outcome: r.outcome, resolvedAt: new Date() }).where(eq(chartPatternOutcomesTable.id, o.id));
    }
  }
  liveRows = (await db.select().from(chartPatternOutcomesTable)) as ChartPatternOutcome[];
}

/** Reads every market: "full" after a daily close (or on demand), "4H" after the other 4H closes. */
export async function runVision(opts: { force?: boolean; mode?: "full" | "4H" } = {}): Promise<typeof status> {
  if (status.running || (!visionEnabled() && !opts.force)) return status;
  if (!hasAnthropicKey()) {
    status.lastError = "ANTHROPIC_API_KEY is not set";
    return status;
  }
  status.running = true;
  const now = Date.now();
  const mode = opts.mode ?? "full";
  try {
    await resolveOpen(now).catch((err) => logger.warn(`[vision] outcomes: ${err instanceof Error ? err.message : String(err)}`));
    let markets = 0;
    const errors: string[] = [];
    for (const symbol of symbolsToRead()) {
      try {
        const r = await readMarket(symbol, now, mode, !!opts.force);
        if (r) {
          latest.set(symbol, r);
          markets++;
          await new Promise((res) => setTimeout(res, 1500));
        }
      } catch (err) {
        errors.push(`${symbol}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const confirmed = [...latest.values()].reduce((n, r) => n + r.patterns.filter((p) => p.status === "confirmed").length, 0);
    await db.delete(visionChartsTable).where(lt(visionChartsTable.createdAt, new Date(now - VISION.keepDays * 86_400_000)));
    Object.assign(status, { lastRunAt: now, lastMode: mode, markets, confirmed, lastError: errors.length ? errors.slice(0, 4).join("; ") : null });
    logger.info(`[vision] ${mode} read: ${markets} markets, ${confirmed} confirmed patterns${errors.length ? `; errors: ${errors.join("; ")}` : ""}`);
  } finally {
    status.running = false;
  }
  return status;
}

/** Loads the last read of each market from storage (after a restart), without the pictures. */
async function warmStart(): Promise<void> {
  const rows = (await db
    .select({ symbol: visionChartsTable.symbol, tf: visionChartsTable.tf, patterns: visionChartsTable.patterns, createdAt: visionChartsTable.createdAt })
    .from(visionChartsTable)
    .where(inArray(visionChartsTable.symbol, [...ALLOWED_SYMBOLS]))
    .orderBy(desc(visionChartsTable.createdAt))
    .limit(200)) as Array<{ symbol: string; tf: string; patterns: unknown; createdAt: Date }>;
  const seen = new Set<string>();
  for (const r of rows) {
    const k = `${r.symbol}|${r.tf}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const cur = latest.get(r.symbol);
    const pats = [...(cur?.patterns.filter((p) => p.tf !== r.tf) ?? []), ...((r.patterns as CheckedPattern[]) ?? [])];
    latest.set(r.symbol, { at: Math.max(cur?.at ?? 0, r.createdAt.getTime()), bias: biasOf(pats), patterns: pats });
  }
  liveRows = (await db.select().from(chartPatternOutcomesTable)) as ChartPatternOutcome[];
  status.lastRunAt = rows[0]?.createdAt.getTime() ?? 0;
}

let timer: ReturnType<typeof setInterval> | null = null;
/**
 * After each daily close: daily + 4H read. After every other 4H close: 4H read.
 * Markets with no new candle are skipped (no call), so weekends cost nothing.
 */
export function startVisionAgent(): void {
  if (timer) return;
  const bucketOf = (tf: Tf) => Math.floor((Date.now() - VISION.graceMs) / TF_MS[tf]);
  let day = bucketOf("1D");
  let h4 = bucketOf("4H");
  void warmStart()
    .then(() => {
      // Nothing read in the last 4 hours (first boot, or the server was down): read now.
      if (visionEnabled() && Date.now() - status.lastRunAt > TF_MS["4H"]) void runVision({ mode: Date.now() - status.lastRunAt > TF_MS["1D"] ? "full" : "4H" });
    })
    .catch((err) => logger.warn(`[vision] warm start: ${err instanceof Error ? err.message : String(err)}`));
  timer = setInterval(() => {
    // AI chart reads (chartRead.ts): every hour of the sessions, per market.
    if (visionEnabled()) void runChartReads(symbolsToRead()).catch((err) => logger.warn(`[vision] chart reads: ${err instanceof Error ? err.message : String(err)}`));
    if (!visionEnabled() || status.running) return;
    const d = bucketOf("1D");
    const h = bucketOf("4H");
    const job = d > day ? runVision({ mode: "full" }) : h > h4 ? runVision({ mode: "4H" }) : null;
    day = d;
    h4 = h;
    void job?.catch((err) => {
      status.lastError = err instanceof Error ? err.message : String(err);
      logger.warn(`[vision] ${status.lastError}`);
    });
  }, VISION.checkEveryMs);
  timer.unref?.();
}

/** The latest picture per market and timeframe (base64 PNG) for the app. */
export async function latestPictures(symbol?: string): Promise<Array<{ id: string; symbol: string; tf: string; createdAt: Date; patterns: unknown; bias: unknown }>> {
  const rows = (await db
    .select({ id: visionChartsTable.id, symbol: visionChartsTable.symbol, tf: visionChartsTable.tf, createdAt: visionChartsTable.createdAt, patterns: visionChartsTable.patterns, bias: visionChartsTable.bias })
    .from(visionChartsTable)
    .where(symbol ? eq(visionChartsTable.symbol, symbol) : undefined)
    .orderBy(desc(visionChartsTable.createdAt))
    .limit(symbol ? 10 : 120)) as Array<{ id: string; symbol: string; tf: string; createdAt: Date; patterns: unknown; bias: unknown }>;
  const seen = new Set<string>();
  return rows.filter((r) => {
    const k = `${r.symbol}|${r.tf}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export async function pictureById(id: string): Promise<string | null> {
  const [r] = (await db.select({ image: visionChartsTable.image }).from(visionChartsTable).where(eq(visionChartsTable.id, id)).limit(1)) as Array<{ image: string }>;
  return r?.image ?? null;
}


/** Markets whose patterns stand in for another's (options underlyings, crypto majors). */
const PROXY: Record<string, string> = { SPY: "SPX500", SPX: "SPX500", QQQ: "NAS100", NDX: "NAS100", DIA: "US30", BTC: "BTCUSD", ETH: "ETHUSD", SOL: "SOLUSD", GLD: "XAUUSD" };
/** A confirmed pattern this strong against a trade blocks it. */
export const AGAINST_PATTERN_MIN_P = 0.55;

/**
 * What the chart patterns say about a trade: the pattern input for the setup-edge
 * equation (the market's bias, when it has one), and a confirmed daily / 4H pattern
 * against the trade (≥ AGAINST_PATTERN_MIN_P), which blocks it.
 */
export function patternInputFor(symbol: string, side: Side, now = Date.now()): { pattern: { side: Side; p: number } | null; against: CheckedPattern | null } {
  const vb = visionBiasFor(PROXY[symbol] ?? symbol, now);
  if (!vb) return { pattern: null, against: null };
  const against = vb.patterns.filter((p) => p.status === "confirmed" && p.side !== side && p.prob.p >= AGAINST_PATTERN_MIN_P).sort((a, b) => (a.tf === "1D" ? -1 : 1) - (b.tf === "1D" ? -1 : 1))[0] ?? null;
  return { pattern: vb.side && vb.p !== null ? { side: vb.side, p: vb.p } : null, against };
}

export const againstText = (p: CheckedPattern) => `against the ${p.tf === "1D" ? "daily" : "4H"} ${p.name} (${p.side === "buy" ? "long" : "short"}, ${Math.round(p.prob.p * 100)}% measured odds, target ${fmt(p.target)})`;
