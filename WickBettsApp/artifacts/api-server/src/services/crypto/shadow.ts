// Shadow trades and playbook stages (v3), the I/O side of playbooks.ts.
//
// Every coin that passes a playbook's screen is recorded with its entry
// features and followed for a few hours (whether or not the bot bought it).
// Its price path is the evidence: the playbook's exits are replayed on it, and
// only coins that also passed the entry rules (timing, rug checks) count
// toward the playbook's record. Stages are re-evaluated every 30 minutes.

import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db, cryptoPlaybooksTable, cryptoPositionsTable, cryptoShadowTable, type CryptoPlaybook, type CryptoPosition, type CryptoShadow } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { notifyAdmins } from "../../utils/adminAlerts.js";
import { pairsForMints, type DexPair } from "./dexscreener.js";
import { streamPrice } from "./tape.js";
import { nextPlaybookStage, playbookStats, replayPath, STAGE_SIZE, studyPaperSize, type PlaybookId, type PlaybookStage, type PlaybookStats } from "./playbooks.js";
import type { CryptoStrategy } from "./strategy.js";
import type { EntryFeatures } from "./entryChecks.js";

/** How long a shadow trade is followed. */
const HORIZON_SEC: Record<CryptoStrategy, number> = { new_launch: 2 * 3600, trending: 6 * 3600 };
const MAX_TRACKING = 200;

export async function recordShadow(strategy: CryptoStrategy, pair: DexPair, features: EntryFeatures, now = Date.now()): Promise<void> {
  const mint = pair.baseToken.address;
  const [dup] = (await db.select({ id: cryptoShadowTable.id }).from(cryptoShadowTable).where(and(eq(cryptoShadowTable.mint, mint), eq(cryptoShadowTable.strategy, strategy), gte(cryptoShadowTable.createdAt, new Date(now - 2 * 3600_000)))).limit(1)) as Array<{ id: string }>;
  if (dup) return;
  const [{ n }] = (await db.select({ n: sql<number>`count(*)` }).from(cryptoShadowTable).where(eq(cryptoShadowTable.status, "tracking"))) as Array<{ n: number }>;
  if (Number(n) >= MAX_TRACKING) return;
  await db.insert(cryptoShadowTable).values({
    id: randomUUID(),
    mint,
    symbol: (pair.baseToken.symbol || mint.slice(0, 6)).slice(0, 20),
    strategy,
    passed: features.timingOk && features.rugOk,
    pairAddress: pair.pairAddress,
    entryPriceSol: pair.priceNative,
    path: [[0, pair.priceNative]] as any,
    features: { ...features, marketCapUsd: pair.marketCap, liquidityUsd: pair.liquidityUsd, dexId: pair.dexId } as any,
  });
}

let tracking = false;
/** Every minute: append the latest price to each shadow trade; finish and score it when done. */
export async function trackShadows(now = Date.now()): Promise<void> {
  if (tracking) return;
  tracking = true;
  try {
    const rows = (await db.select().from(cryptoShadowTable).where(eq(cryptoShadowTable.status, "tracking"))) as CryptoShadow[];
    if (!rows.length) return;
    const pairs = await pairsForMints(rows.filter((r) => streamPrice(r.mint, now) === null).map((r) => r.mint));
    for (const r of rows) {
      const price = streamPrice(r.mint, now) ?? pairs.get(r.mint)?.priceNative ?? null;
      const sec = Math.round((now - r.createdAt.getTime()) / 1000);
      const path = ((r.path as Array<[number, number]>) ?? []).slice();
      if (price !== null && price > 0) path.push([sec, price]);
      const over = sec >= HORIZON_SEC[r.strategy as CryptoStrategy];
      // A coin that vanished from DexScreener for 30 minutes is treated as dead at its last price.
      const lastSec = path[path.length - 1]?.[0] ?? 0;
      const gone = price === null && sec - lastSec > 1800;
      const early = replayPath(r.strategy as CryptoStrategy, r.entryPriceSol, path, false);
      const done = over || gone || !!early;
      const result = done ? (early ?? replayPath(r.strategy as CryptoStrategy, r.entryPriceSol, path, true)) : null;
      await db.update(cryptoShadowTable).set({ path: path as any, status: done ? "done" : "tracking", result: result as any, updatedAt: new Date() }).where(eq(cryptoShadowTable.id, r.id));
    }
  } catch (err) {
    logger.warn(`[crypto] shadow tracking: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    tracking = false;
  }
}

const stageCache = new Map<string, { at: number; stage: PlaybookStage }>();

export async function playbookStage(strategy: PlaybookId): Promise<PlaybookStage> {
  const hit = stageCache.get(strategy);
  if (hit && Date.now() - hit.at < 60_000) return hit.stage;
  const [row] = (await db.select().from(cryptoPlaybooksTable).where(eq(cryptoPlaybooksTable.id, strategy))) as CryptoPlaybook[];
  const stage = (row?.stage as PlaybookStage) ?? (strategy === "new_launch" ? "study" : "test");
  stageCache.set(strategy, { at: Date.now(), stage });
  return stage;
}

/** A playbook's stored row (stage, note, stats), for a trade's stat card. */
export async function playbookRow(strategy: string): Promise<CryptoPlaybook | null> {
  const [row] = (await db.select().from(cryptoPlaybooksTable).where(eq(cryptoPlaybooksTable.id, strategy))) as CryptoPlaybook[];
  return row ?? null;
}

/** Size multiplier for a stage; paper mode trades study at a quarter size (live never trades below "active"). */
export const stageSize = (s: PlaybookStage, mode: "paper" | "live" = "live", id: PlaybookId = "trending") => (mode === "paper" && s === "study" ? studyPaperSize(id) : STAGE_SIZE[s]);

/** Paper results of v3 positions for one playbook. */
async function paperRows(strategy: PlaybookId, since: Date): Promise<Array<{ pnlPct: number; at: number }>> {
  const rows = (await db.select().from(cryptoPositionsTable).where(and(eq(cryptoPositionsTable.strategy, strategy), eq(cryptoPositionsTable.mode, "paper"), eq(cryptoPositionsTable.status, "closed"), gte(cryptoPositionsTable.openedAt, since)))) as CryptoPosition[];
  return rows
    .filter((p) => (p.meta as { v3?: boolean } | null)?.v3 && !(p.meta as { test?: boolean } | null)?.test)
    .sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime())
    .map((p) => ({ pnlPct: p.entrySol > 0 ? ((p.solOut - p.entrySol) / p.entrySol) * 100 : 0, at: p.openedAt.getTime() }));
}

/** Every 30 minutes: score each playbook and move it up or down a stage. */
export async function evaluatePlaybooks(now = Date.now()): Promise<void> {
  const since = new Date(now - 14 * 86_400_000);
  for (const strategy of ["new_launch", "trending", "majors"] as const) {
    // Majors has no shadow trades (it trades every signal on paper); its record is its paper trades.
    const sh = strategy === "majors" ? [] : (await db.select({ result: cryptoShadowTable.result, createdAt: cryptoShadowTable.createdAt }).from(cryptoShadowTable).where(and(eq(cryptoShadowTable.strategy, strategy), eq(cryptoShadowTable.passed, true), eq(cryptoShadowTable.status, "done"), gte(cryptoShadowTable.createdAt, since)))) as Array<{ result: { pnlPct: number } | null; createdAt: Date }>;
    const shadow = playbookStats(sh.filter((r) => r.result).map((r) => ({ pnlPct: r.result!.pnlPct, at: r.createdAt.getTime() })));
    // Majors trades a few times a week, so its record is judged over 90 days, not 14.
    const paperAll = await paperRows(strategy, strategy === "majors" ? new Date(now - 90 * 86_400_000) : since);
    const paper = playbookStats(paperAll);
    const recent = playbookStats(paperAll.slice(-15));
    const stage = await playbookStage(strategy);
    const next = nextPlaybookStage(stage, shadow, paper, recent);
    await db
      .insert(cryptoPlaybooksTable)
      .values({ id: strategy, stage: next.stage, stats: { shadow, paper, recent } as any, note: next.why, updatedAt: new Date() })
      .onConflictDoUpdate({ target: cryptoPlaybooksTable.id, set: { stage: next.stage, stats: { shadow, paper, recent } as any, note: next.why, updatedAt: new Date() } });
    stageCache.delete(strategy);
    if (next.stage !== stage) {
      notifyAdmins({ level: "info", title: `Crypto playbook ${strategy.replace("_", " ")}: ${stage} → ${next.stage}`, body: next.why, dedupeKey: `crypto-stage:${strategy}:${next.stage}` });
    }
  }
}

/** For the app: each playbook's stage and record, plus recent shadow trades (no paths). */
export async function playbooksSnapshot(): Promise<{ playbooks: Array<{ id: string; stage: string; note: string | null; stats: { shadow?: PlaybookStats; paper?: PlaybookStats } | null; size: number }>; shadows: Array<Omit<CryptoShadow, "path">> }> {
  const pbs = (await db.select().from(cryptoPlaybooksTable)) as CryptoPlaybook[];
  const rows = (await db.select().from(cryptoShadowTable).orderBy(desc(cryptoShadowTable.createdAt)).limit(60)) as CryptoShadow[];
  return {
    playbooks: pbs.map((p) => ({ id: p.id, stage: p.stage, note: p.note, stats: p.stats as any, size: STAGE_SIZE[(p.stage as PlaybookStage) ?? "study"] ?? 0 })),
    shadows: rows.map(({ path: _p, ...r }) => r),
  };
}

export async function shadowDetail(id: string): Promise<CryptoShadow | null> {
  const [r] = (await db.select().from(cryptoShadowTable).where(eq(cryptoShadowTable.id, id))) as CryptoShadow[];
  return r ?? null;
}

/** Old finished shadow trades are pruned after 30 days. */
export async function pruneShadows(now = Date.now()): Promise<void> {
  const old = (await db.select({ id: cryptoShadowTable.id }).from(cryptoShadowTable).where(and(eq(cryptoShadowTable.status, "done"), sql`${cryptoShadowTable.createdAt} < ${new Date(now - 30 * 86_400_000)}`)).limit(500)) as Array<{ id: string }>;
  if (old.length) await db.delete(cryptoShadowTable).where(inArray(cryptoShadowTable.id, old.map((o) => o.id)));
}
