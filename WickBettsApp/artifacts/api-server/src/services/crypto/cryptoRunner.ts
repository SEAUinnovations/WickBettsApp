// Crypto bot runner (docs/adr/0013-crypto-bot.md).
//
// Every 15s while the bot is on:
//   1. marks open positions to DexScreener prices and runs the exit rules
//      (stop, take-profit in two steps, trailing stop, time stop)
//   2. screens fresh pump.fun launches (from PumpPortal's live feed) and
//      graduated/trending pump.fun tokens (migrations + DexScreener lists)
//   3. asks the crypto specialist (Claude) about the best candidates
//   4. enters within the risk caps: ≤ 1 SOL per trade, max open positions,
//      max trades per day, daily loss limit, market context
// Paper mode simulates fills against the real pool math; live mode signs
// PumpPortal-built transactions with the bot wallet and sends them.
//
// Kill switches: CRYPTO_BOT_ENABLED=false (server), the bot's on/off in the
// app, CRYPTO_ALLOW_LIVE=true required for live mode, and the daily loss halt.

import { cryptoPaperCapital } from "../capital.js";
import { randomUUID } from "node:crypto";
import { and, desc, eq, gte } from "drizzle-orm";
import { db, cryptoBotSettingsTable, cryptoEventsTable, cryptoPositionsTable, type CryptoBotSettings, type CryptoPosition } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { decryptSecret } from "../../lib/secretBox.js";
import { notifyAdmins, type AdminAlert } from "../../utils/adminAlerts.js";
import { cryptoPaperOrLive } from "../botMode.js";
import { describeTickError } from "./tickError.js";
import { hourlyBars } from "../marketData.js";
import { indexTrendScores } from "../autotrade/context.js";
import { latestContext } from "../autotrade/contextAgents.js";
import type { Bar } from "../autotrade/strategy.js";
import { isPumpMint, pairsForMints, trendingSolanaMints, type DexPair } from "./dexscreener.js";
import { currentCopySignals, maybePollWallets, walletLabels } from "./walletTracker.js";
import { tooLate, type CopySignal } from "./smartMoney.js";
import { checkTokenRumors, maybeDiscoverWallets, maybeRunDigest, rumorBlocks } from "./research.js";
import { PumpFeed, buildTrade, type NewToken } from "./pumpportal.js";
import { confirmTransaction, getSolBalance, getTransactionEffect, sendTransaction } from "./rpc.js";
import { keypairFromSecret, signTransaction } from "./solana.js";
import { simulateBuy, simulateSell } from "./curve.js";
import { forget, highSince, originOf, recordOrigin, recordTrade, streamPrice, tradesOf, devSold } from "./tape.js";
import { checkEntry, jupiterPricesSol, type EntryFeatures } from "./entryChecks.js";
import { evaluatePlaybooks, playbookRow, playbookStage, pruneShadows, recordShadow, stageSize, trackShadows } from "./shadow.js";
import { cryptoPlaybookBasis } from "../tradeBasis.js";
import { reviewCandidate } from "./specialist.js";
import { MAJORS_STRATEGY, closeMajor, majorsEnabled, manageMajors, scanMajors } from "./majorsRunner.js";
import {
  MAX_SOL_PER_TRADE,
  canEnter,
  cryptoContext,
  exitDecision,
  positionPnl,
  screenNewLaunch,
  screenTrending,
  type CryptoContext,
  type CryptoStrategy,
  type Screen,
} from "./strategy.js";

const TICK_MS = 15_000;
const DAILY_HALT_PREFIX = "Daily loss limit:";

/**
 * UTC day (YYYY-MM-DD) a daily-loss halt was set, or null for other halts.
 * New halts carry "on YYYY-MM-DD"; older ones fall back to the settings row's updatedAt.
 */
export function dailyHaltDay(reason: string | null | undefined, updatedAt: Date | null | undefined): string | null {
  if (!reason?.startsWith(DAILY_HALT_PREFIX)) return null;
  const m = / on (\d{4}-\d{2}-\d{2})$/.exec(reason);
  if (m) return m[1]!;
  return updatedAt ? updatedAt.toISOString().slice(0, 10) : null;
}
const SETTINGS_ID = "default";
const HOUR = 3_600_000;

export const cryptoBotServerEnabled = () => process.env.CRYPTO_BOT_ENABLED !== "false";
export const cryptoLiveAllowed = () => process.env.CRYPTO_ALLOW_LIVE === "true";

// ── Settings & events ───────────────────────────────────────────────────────

export async function loadCryptoSettings(): Promise<CryptoBotSettings> {
  const [row] = await db.select().from(cryptoBotSettingsTable).where(eq(cryptoBotSettingsTable.id, SETTINGS_ID));
  if (row) return row;
  await db.insert(cryptoBotSettingsTable).values({ id: SETTINGS_ID }).onConflictDoNothing();
  const [fresh] = await db.select().from(cryptoBotSettingsTable).where(eq(cryptoBotSettingsTable.id, SETTINGS_ID));
  return fresh!;
}

export async function logCryptoEvent(kind: string, message: string, extra: { mint?: string; symbol?: string; payload?: unknown } = {}): Promise<void> {
  // Mirror to the server log so bot activity is visible in Railway.
  logger.info(`[crypto] ${kind}: ${message}`);
  try {
    await db.insert(cryptoEventsTable).values({
      id: randomUUID(),
      kind,
      message,
      mint: extra.mint ?? null,
      symbol: extra.symbol ?? null,
      payload: (extra.payload ?? null) as any,
    });
  } catch (err) {
    logger.warn({ err }, "[crypto] could not log event");
  }
}

function alert(settings: CryptoBotSettings, a: AdminAlert): void {
  const live = settings.mode === "live";
  if (!live && process.env.CRYPTO_ALERT_PAPER === "false") return;
  // Every trade emails, paper included (CRYPTO_ALERT_PAPER_EMAIL=false turns paper email off).
  notifyAdmins({ ...a, email: live || process.env.CRYPTO_ALERT_PAPER_EMAIL !== "false" ? a.email : false });
}

// ── Market memory ────────────────────────────────────────────────────────────

/** Fresh launches from the feed (kept 45 min). */
const launches = new Map<string, NewToken>();
/** Graduations from the feed (kept 24h). */
const migrations = new Map<string, number>();
/** Last time a mint was screened, so each is looked at about once a minute. */
const lastScreened = new Map<string, number>();
let lastTrendingScanAt = 0;
let lastTrendingList: string[] = [];

export const scannerStats = {
  launchesSeen: 0,
  migrationsSeen: 0,
  screened: 0,
  passedRules: 0,
  specialistVetoes: 0,
  lastCandidates: [] as Array<{ at: number; mint: string; symbol: string; strategy: CryptoStrategy; ok: boolean; note: string }>,
  /** Which rule rejected coins, counted since the last status line (numbers stripped). */
  rejects: new Map<string, number>(),
  /** Where screened candidates stopped after the rules, since the last status line. */
  funnel: { candidates: 0, timing: 0, rug: 0, stage: 0, gate: 0, factCheck: 0, specialist: 0, bought: 0, buyFailed: 0 },
};

function resetFunnel() {
  for (const k of Object.keys(scannerStats.funnel) as Array<keyof typeof scannerStats.funnel>) scannerStats.funnel[k] = 0;
}

/** "only 7 buys in 5m" → "only N buys in 5m", so the same rule counts together. */
export function rejectKey(strategy: string, reject: string | null): string {
  return `${strategy === "new_launch" ? "launch" : "trending"}: ${(reject ?? "?").replace(/\(.*?\)/g, "").replace(/[-+]?\$?[\d,.]+%?/g, "N").replace(/\s+/g, " ").trim()}`;
}

function countReject(strategy: string, reject: string | null) {
  const k = rejectKey(strategy, reject);
  scannerStats.rejects.set(k, (scannerStats.rejects.get(k) ?? 0) + 1);
}

function remember(c: (typeof scannerStats.lastCandidates)[number]) {
  scannerStats.lastCandidates.unshift(c);
  scannerStats.lastCandidates.length = Math.min(scannerStats.lastCandidates.length, 25);
}

const feed = new PumpFeed(
  (t) => {
    launches.set(t.mint, t);
    scannerStats.launchesSeen++;
    // Follow every fresh launch's trades for its first 25 minutes: candles,
    // distinct buyers, bundles and dev sells for the entry checks.
    recordOrigin(t.mint, t.creator, t.at);
    launchWatch.set(t.mint, t.at);
    feed.watch([t.mint]);
    if (launches.size > 3000) {
      const oldest = [...launches.keys()].slice(0, 500);
      for (const k of oldest) launches.delete(k);
    }
  },
  (m) => {
    migrations.set(m.mint, m.at);
    scannerStats.migrationsSeen++;
  },
);

feed.setTradeHandler((tr) => recordTrade(tr));

/** Launches being followed on the trade stream (mint → created at). */
const launchWatch = new Map<string, number>();
/** Mints held right now (always followed). */
let heldMints = new Set<string>();
const MAX_LAUNCH_WATCH = 250;

function pruneWatch(now: number) {
  const drop: string[] = [];
  for (const [m, at] of launchWatch) if (now - at > 25 * 60_000 && !heldMints.has(m)) drop.push(m);
  const extra = launchWatch.size - drop.length - MAX_LAUNCH_WATCH;
  if (extra > 0) drop.push(...[...launchWatch.keys()].filter((m) => !drop.includes(m) && !heldMints.has(m)).slice(0, extra));
  for (const m of drop) {
    launchWatch.delete(m);
    forget(m);
  }
  if (drop.length) feed.unwatch(drop);
}

/** Last "Test connection" result, so the setup guide can tick the pump.fun step while the bot is off. */
let lastConnectionTest: { at: number; ok: boolean } | null = null;
export function recordConnectionTest(ok: boolean): void {
  lastConnectionTest = { at: Date.now(), ok };
}
export function connectionTestStatus(): { at: number; ok: boolean } | null {
  return lastConnectionTest;
}

/** Newest launch seen on the stream (for the connection test), or null. */
export function recentLaunchMint(): string | null {
  let best: NewToken | null = null;
  for (const t of launches.values()) if (!best || t.at > best.at) best = t;
  return best?.mint ?? null;
}

export function feedStatus() {
  return { connected: feed.connected, connectedAt: feed.connectedAt, lastMessageAt: feed.lastMessageAt, lastError: feed.lastError, watching: feed.watching(), tradesSeen: feed.tradesSeen };
}

function prune(now: number) {
  pruneWatch(now);
  for (const [k, t] of launches) if (now - t.at > 45 * 60_000) launches.delete(k);
  for (const [k, at] of migrations) if (now - at > 24 * HOUR) migrations.delete(k);
  for (const [k, at] of lastScreened) if (now - at > 2 * HOUR) lastScreened.delete(k);
}

// ── Context ──────────────────────────────────────────────────────────────────

let ctxCache: { at: number; ctx: CryptoContext; solUsd: number | null } | null = null;

function change24h(bars: Bar[]): number | null {
  const last = bars.at(-1);
  const prev = bars.at(-25);
  return last && prev && prev.c > 0 ? (last.c / prev.c - 1) * 100 : null;
}

export async function currentCryptoContext(): Promise<{ ctx: CryptoContext; solUsd: number | null }> {
  if (ctxCache && Date.now() - ctxCache.at < 5 * 60_000) return ctxCache;
  const [btc, sol] = await Promise.all([
    hourlyBars("BTCUSD", 10).then((r) => r.bars as Bar[]).catch(() => [] as Bar[]),
    hourlyBars("SOLUSD", 10).then((r) => r.bars as Bar[]).catch(() => [] as Bar[]),
  ]);
  const snap = latestContext();
  const btcTrend = btc.length > 60 ? indexTrendScores(btc).at(-1) ?? null : null;
  const ctx = cryptoContext({
    btcChange24hPct: change24h(btc),
    solChange24hPct: change24h(sol),
    btcTrend: btcTrend !== null && Number.isFinite(btcTrend) ? btcTrend : null,
    nasdaqBias: snap?.symbols.NAS100?.bias ?? null,
    vixScore: snap?.intermarket?.scores.vix ?? null,
  });
  ctxCache = { at: Date.now(), ctx, solUsd: sol.at(-1)?.c ?? null };
  return ctxCache;
}

// ── Balances & day stats ─────────────────────────────────────────────────────

const utcDayStart = (now: number) => {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

/** Paper balance: start + everything taken out − everything put in. */
export async function paperFreeSol(settings: CryptoBotSettings): Promise<number> {
  // Starting capital (e.g. $500 in SOL at the reset price) replaces the SOL setting, counting from the reset.
  const cap = await cryptoPaperCapital().catch(() => null);
  const rows = (await db.select().from(cryptoPositionsTable).where(eq(cryptoPositionsTable.mode, "paper"))) as CryptoPosition[];
  const counted = cap ? rows.filter((p) => p.openedAt.getTime() >= cap.since.getTime()) : rows;
  return (cap ? cap.startSol : settings.paperStartSol) + counted.reduce((s: number, p: CryptoPosition) => s + p.solOut - p.entrySol, 0);
}

export async function dayStats(mode: string, now: number) {
  const since = utcDayStart(now);
  const opened = await db
    .select()
    .from(cryptoPositionsTable)
    .where(and(eq(cryptoPositionsTable.mode, mode), gte(cryptoPositionsTable.openedAt, since)));
  const closedToday = await db
    .select()
    .from(cryptoPositionsTable)
    .where(and(eq(cryptoPositionsTable.mode, mode), gte(cryptoPositionsTable.closedAt, since)));
  const open = await db.select().from(cryptoPositionsTable).where(and(eq(cryptoPositionsTable.mode, mode), eq(cryptoPositionsTable.status, "open")));
  const realized = closedToday.reduce((s: number, p: CryptoPosition) => s + (p.solOut - p.entrySol), 0);
  const unrealized = open.reduce((s: number, p: CryptoPosition) => s + positionPnl(p, p.lastPriceSol).pnlSol, 0);
  return { tradesToday: opened.length, realizedTodaySol: realized, unrealizedSol: unrealized, pnlTodaySol: realized + unrealized, open };
}

// ── Execution ────────────────────────────────────────────────────────────────

function walletOf(settings: CryptoBotSettings) {
  if (!settings.walletSecretCiphertext) throw new Error("No bot wallet connected");
  const kp = keypairFromSecret(decryptSecret(settings.walletSecretCiphertext));
  if (settings.walletPublicKey && kp.publicKey !== settings.walletPublicKey) throw new Error("Stored wallet key doesn't match its public key");
  return kp;
}

const venueOf = (pair: DexPair): "curve" | "amm" => (pair.dexId === "pumpfun" ? "curve" : "amm");

async function executeBuy(settings: CryptoBotSettings, pair: DexPair, sizeSol: number): Promise<{ entrySol: number; tokens: number; signature: string | null }> {
  if (settings.mode === "paper") {
    const fill = simulateBuy(
      sizeSol,
      pair.priceNative,
      venueOf(pair) === "curve" ? { kind: "curve" } : { kind: "amm", solLiquidity: pair.liquiditySol ?? (pair.liquidityUsd ?? 0) / 150 },
      settings.priorityFeeSol,
    );
    return { entrySol: fill.sol, tokens: fill.tokens, signature: null };
  }
  const kp = walletOf(settings);
  const tx = await buildTrade({
    publicKey: kp.publicKey,
    action: "buy",
    mint: pair.baseToken.address,
    amount: sizeSol,
    denominatedInSol: true,
    slippagePct: settings.slippagePct,
    priorityFeeSol: settings.priorityFeeSol,
    pool: "auto",
  });
  const { signed } = signTransaction(tx, kp);
  const signature = await sendTransaction(signed);
  const conf = await confirmTransaction(signature);
  if (!conf.ok) throw new Error(`Buy not confirmed: ${conf.error}`);
  const fx = await getTransactionEffect(signature, kp.publicKey, pair.baseToken.address);
  if (!fx || fx.tokenDelta <= 0) throw new Error(`Buy confirmed but no tokens arrived (tx ${signature})`);
  return { entrySol: -fx.solDelta, tokens: fx.tokenDelta, signature };
}

async function executeSell(
  settings: CryptoBotSettings,
  pos: CryptoPosition,
  fraction: number,
  pair: DexPair | null,
): Promise<{ solOut: number; tokensSold: number; signature: string | null }> {
  const tokensToSell = fraction >= 0.999 ? pos.tokens : pos.tokens * fraction;
  if (pos.mode === "paper") {
    const price = pair?.priceNative ?? pos.lastPriceSol;
    const venue = pair ? venueOf(pair) : (pos.venue as "curve" | "amm");
    const fill = simulateSell(
      tokensToSell,
      price,
      venue === "curve" ? { kind: "curve" } : { kind: "amm", solLiquidity: pair?.liquiditySol ?? (pair?.liquidityUsd ?? 0) / 150 },
      settings.priorityFeeSol,
    );
    return { solOut: fill.sol, tokensSold: tokensToSell, signature: null };
  }
  const kp = walletOf(settings);
  const tx = await buildTrade({
    publicKey: kp.publicKey,
    action: "sell",
    mint: pos.mint,
    amount: fraction >= 0.999 ? "100%" : `${Math.round(fraction * 100)}%`,
    denominatedInSol: false,
    // Exits get extra slippage room: getting out matters more than price.
    slippagePct: Math.min(50, settings.slippagePct * 1.5),
    priorityFeeSol: settings.priorityFeeSol * 2,
    pool: "auto",
  });
  const { signed } = signTransaction(tx, kp);
  const signature = await sendTransaction(signed);
  const conf = await confirmTransaction(signature);
  if (!conf.ok) throw new Error(`Sell not confirmed: ${conf.error}`);
  const fx = await getTransactionEffect(signature, kp.publicKey, pos.mint);
  if (!fx) throw new Error(`Sell confirmed but couldn't read the fill (tx ${signature})`);
  return { solOut: Math.max(0, fx.solDelta), tokensSold: Math.max(0, -fx.tokenDelta), signature };
}

const sellFailures = new Map<string, number>();

/** Sells part or all of a position and records it. Exported for the "Close" button. */
export async function sellPosition(settings: CryptoBotSettings, pos: CryptoPosition, fraction: number, reason: string, pair: DexPair | null): Promise<void> {
  try {
    const r = await executeSell(settings, pos, fraction, pair);
    const tokensLeft = Math.max(0, pos.tokens - r.tokensSold);
    const closing = fraction >= 0.999 || tokensLeft <= pos.tokensBought * 0.001;
    const solOut = pos.solOut + r.solOut;
    await db
      .update(cryptoPositionsTable)
      .set({
        tokens: closing ? 0 : tokensLeft,
        solOut,
        tp1Done: pos.tp1Done || !closing,
        status: closing ? "closed" : "open",
        exitReason: closing ? reason : pos.exitReason,
        closedAt: closing ? new Date() : null,
        sellSignatures: r.signature ? [...(pos.sellSignatures ?? []), r.signature] : pos.sellSignatures,
        updatedAt: new Date(),
      })
      .where(eq(cryptoPositionsTable.id, pos.id));
    sellFailures.delete(pos.id);
    const pnl = solOut + (closing ? 0 : tokensLeft * pos.lastPriceSol) - pos.entrySol;
    const msg = `${closing ? "Sold" : `Sold ${Math.round(fraction * 100)}% of`} ${pos.symbol} for ${r.solOut.toFixed(4)} SOL (${reason}); ${closing ? "P&L" : "P&L so far"} ${pnl >= 0 ? "+" : ""}${pnl.toFixed(4)} SOL (${((pnl / pos.entrySol) * 100).toFixed(1)}%)`;
    await logCryptoEvent("sell", msg, { mint: pos.mint, symbol: pos.symbol, payload: { reason, solOut: r.solOut, signature: r.signature, priceSol: r.tokensSold > 0 ? r.solOut / r.tokensSold : pos.lastPriceSol } });
    alert(settings, {
      level: "info",
      title: `${pos.mode === "live" ? "" : "Paper "}${closing ? "Closed" : "Took profit on"} ${pos.symbol}: ${pnl >= 0 ? "+" : ""}${pnl.toFixed(3)} SOL`,
      body: msg,
      email: true,
      ...(pos.mode === "live" ? { live: true } : { digest: true }),
      dedupeKey: `crypto-sell:${pos.id}:${closing ? "close" : "tp1"}`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const n = (sellFailures.get(pos.id) ?? 0) + 1;
    sellFailures.set(pos.id, n);
    await logCryptoEvent("sell_failed", `Sell ${pos.symbol} failed (try ${n}): ${message}`, { mint: pos.mint, symbol: pos.symbol });
    if (n === 3) {
      notifyAdmins({
        level: "critical",
        title: `Can't sell ${pos.symbol}`,
        body: `Three sell attempts failed (${reason}). Last error: ${message}. The bot keeps trying; you can also sell it in your wallet.`,
        dedupeKey: `crypto-sell-fail:${pos.id}`,
      });
    }
    throw err;
  }
}

// ── Tick ─────────────────────────────────────────────────────────────────────

let running = false;

let lastCryptoStatusAt = 0;

export async function runCryptoTick(now = Date.now()): Promise<void> {
  if (running) return;
  running = true;
  let failed = false;
  try {
    // The DEMO ↔ LIVE switch decides paper vs real SOL.
    const stored = await loadCryptoSettings();
    const settings = { ...stored, mode: await cryptoPaperOrLive() };
    const on =
      settings.enabled &&
      cryptoBotServerEnabled() &&
      (settings.mode === "paper" || (cryptoLiveAllowed() && Boolean(settings.walletSecretCiphertext)));
    if (on) feed.start();
    else feed.stop();
    // Research side jobs (each self-throttled): watch smart-money wallets, daily edge digest.
    void maybePollWallets();
    void maybeRunDigest().catch(() => undefined);
    void maybeDiscoverWallets((kind, message) => logCryptoEvent(kind, message)).catch(() => undefined);
    if (now - lastCryptoStatusAt > 10 * 60_000) {
      lastCryptoStatusAt = now;
      logger.info(
        `[crypto] status: ${on ? `ON (${settings.mode})` : `OFF (${!settings.enabled ? "turned off" : !cryptoBotServerEnabled() ? "disabled on server" : settings.mode === "live" ? "live needs CRYPTO_ALLOW_LIVE and a wallet" : "?"})`}` +
          `; launches seen ${scannerStats.launchesSeen}, screened ${scannerStats.screened}, passed rules ${scannerStats.passedRules}, specialist passes ${scannerStats.specialistVetoes}` +
          `${settings.haltedReason ? `; halted: ${settings.haltedReason}` : ""}` +
          (scannerStats.rejects.size
            ? `; top rejects: ${[...scannerStats.rejects.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, n]) => `${k} ×${n}`).join(" | ")}`
            : "") +
          `; funnel (10 min): ${Object.entries(scannerStats.funnel).map(([k, n]) => `${k} ${n}`).join(", ")}`,
      );
      scannerStats.rejects.clear();
      resetFunnel();
    }
    prune(now);

    // 1. Open positions: mark, then exits. Runs even when the bot is off, so
    // turning it off never strands a position without its stop.
    // Majors positions have their own loop (majorsRunner.ts, every minute).
    const open = ((await db.select().from(cryptoPositionsTable).where(eq(cryptoPositionsTable.status, "open"))) as CryptoPosition[]).filter((p) => p.strategy !== MAJORS_STRATEGY);
    heldMints = new Set(open.map((p: CryptoPosition) => p.mint));
    if (open.length) feed.watch([...heldMints]);
    if (open.length) {
      const pairs = await pairsForMints(open.map((p: CryptoPosition) => p.mint));
      for (const [m, pr] of pairs) lastPairs.set(m, pr);
      for (const pos of open as CryptoPosition[]) {
        const pair = pairs.get(pos.mint) ?? null;
        if (!pair) continue;
        // The trade stream is fresher than DexScreener when we have it.
        const price = streamPrice(pos.mint, now) ?? pair.priceNative;
        const high = Math.max(pos.highPriceSol, price, highSince(pos.mint, pos.updatedAt.getTime()) ?? 0);
        const venue = venueOf(pair);
        await db
          .update(cryptoPositionsTable)
          .set({ lastPriceSol: price, highPriceSol: high, venue, updatedAt: new Date() })
          .where(eq(cryptoPositionsTable.id, pos.id));
        const fresh = { ...pos, lastPriceSol: price, highPriceSol: high, venue };
        const d = exitDecision(
          { strategy: pos.strategy as CryptoStrategy, entryPriceSol: pos.entryPriceSol, highPriceSol: high, tp1Done: pos.tp1Done, openedAt: pos.openedAt.getTime() },
          price,
          now,
        );
        // Exits run for every position, paper or live, whatever the current mode
        // (skipped while the 2-second loop is mid-run, so a position is never sold twice).
        if (d.action === "sell" && !fastBusy) {
          await sellPosition(settings, fresh, d.fraction, d.reason, pair).catch(() => undefined);
        }
      }
    }

    if (!on) return;

    // 2. Daily loss halt. v4: a daily-loss halt ends at the next UTC day (it
    // used to stay on until someone pressed "clear halt", so one bad day
    // silently stopped every day after it). Other halts still need a person.
    const haltDay = dailyHaltDay(settings.haltedReason, settings.updatedAt);
    if (haltDay && haltDay < utcDayStart(now).toISOString().slice(0, 10)) {
      await db.update(cryptoBotSettingsTable).set({ haltedReason: null, updatedAt: new Date() }).where(eq(cryptoBotSettingsTable.id, SETTINGS_ID));
      await logCryptoEvent("resume", `New day: daily-loss halt from ${haltDay} cleared`);
      settings.haltedReason = null;
    }
    const stats = await dayStats(settings.mode, now);
    if (!settings.haltedReason && stats.pnlTodaySol <= -settings.maxDailyLossSol) {
      const reason = `${DAILY_HALT_PREFIX} ${stats.pnlTodaySol.toFixed(3)} SOL (limit ${settings.maxDailyLossSol}) on ${utcDayStart(now).toISOString().slice(0, 10)}`;
      await db.update(cryptoBotSettingsTable).set({ haltedReason: reason, updatedAt: new Date() }).where(eq(cryptoBotSettingsTable.id, SETTINGS_ID));
      await logCryptoEvent("halt", `${reason}. No new entries until the next UTC day (or until you clear the halt); open positions keep their exits.`);
      notifyAdmins({ level: "critical", title: "Crypto bot halted: daily loss limit", body: reason, dedupeKey: `crypto-halt:${utcDayStart(now).toISOString()}` });
      return;
    }
    if (settings.haltedReason) return;

    // 3. Candidates.
    const { ctx, solUsd } = await currentCryptoContext();

    // 3a. Majors (v5): 4h trend breakouts on BTC, ETH, SOL and Solana blue chips. Scans once per 4h bar.
    if (majorsEnabled()) {
      const mStage = await playbookStage("majors");
      const mMode = settings.mode as "paper" | "live";
      const mMult = mMode === "live" && mStage !== "active" ? 0 : stageSize(mStage, mMode, "majors");
      await scanMajors({
        settings,
        on: mMult > 0,
        stage: mStage,
        stageMult: mMult,
        solUsd,
        freeSol: settings.mode === "paper" ? await paperFreeSol(settings) : 0,
        pnlTodaySol: stats.pnlTodaySol,
        log: logCryptoEvent,
        alert: (title, body, rows, dedupeKey) =>
          alert(settings, { level: "info", title, body, sections: [{ heading: "Trade plan", rows }], email: true, ...(settings.mode === "paper" ? { digest: true } : { live: true }), dedupeKey }),
      }, now).catch((err) => logger.warn(`[crypto] majors: ${err instanceof Error ? err.message : String(err)}`));
    }
    const candidates: Array<{ strategy: CryptoStrategy; pair: DexPair; screen: Screen; launch?: NewToken; copy?: CopySignal }> = [];

    if (settings.newLaunches && ctx.size.new_launch > 0) {
      const due = [...launches.values()]
        .filter((t) => now - t.at >= 3 * 60_000 && now - t.at <= 25 * 60_000 && now - (lastScreened.get(t.mint) ?? 0) > 45_000)
        .sort((a, b) => b.at - a.at)
        .slice(0, 60);
      if (due.length) {
        const pairs = await pairsForMints(due.map((t) => t.mint));
        for (const t of due) {
          lastScreened.set(t.mint, now);
          const pair = pairs.get(t.mint);
          if (!pair) continue;
          scannerStats.screened++;
          const sc = screenNewLaunch(pair, t, now);
          if (sc.ok) candidates.push({ strategy: "new_launch", pair, screen: sc, launch: t });
          else countReject("new_launch", sc.reject);
        }
      }
    }

    if (settings.trending && ctx.size.trending > 0) {
      if (now - lastTrendingScanAt > 2 * 60_000) {
        lastTrendingScanAt = now;
        const listed = await trendingSolanaMints().catch(() => [] as string[]);
        lastTrendingList = [...new Set([...migrations.keys(), ...listed.filter(isPumpMint)])].slice(0, 90);
        const pairs = await pairsForMints(lastTrendingList);
        for (const mint of lastTrendingList) {
          const pair = pairs.get(mint);
          if (!pair) continue;
          scannerStats.screened++;
          const sc = screenTrending(pair, now);
          if (sc.ok) candidates.push({ strategy: "trending", pair, screen: sc });
          else countReject("trending", sc.reject);
        }
      }
    }

    // Smart money: tokens tracked wallets just bought. A verified wallet (or two
    // watched wallets agreeing) makes a token a candidate even if our own
    // screens missed it, but it still has to pass basic liquidity and must not
    // have run more than 30% past their entry.
    try {
      const launchedAt = new Map([...launches.values()].map((t) => [t.mint, t.at]));
      const signals = (await currentCopySignals(launchedAt)).filter((sg) => isPumpMint(sg.mint)).slice(0, 8);
      if (signals.length) {
        const pairs = await pairsForMints(signals.map((sg) => sg.mint));
        const labels = await walletLabels(signals.flatMap((sg) => sg.wallets));
        for (const sg of signals) {
          const pair = pairs.get(sg.mint);
          if (!pair) continue;
          const who = sg.wallets.map((w) => labels.get(w) ?? w.slice(0, 4)).join(", ");
          const existing = candidates.find((c) => c.pair.baseToken.address === sg.mint);
          if (existing) {
            existing.copy = sg;
            existing.screen = { ...existing.screen, score: existing.screen.score + 20, reasons: [`smart money: ${sg.reason} (${who})`, ...existing.screen.reasons] };
            continue;
          }
          if (tooLate(sg, pair.priceNative)) {
            remember({ at: now, mint: sg.mint, symbol: pair.baseToken.symbol, strategy: "trending", ok: false, note: "smart-money buy, but price already ran >30% past their entry" });
            continue;
          }
          const young = launches.has(sg.mint) || (pair.pairCreatedAt ? now - pair.pairCreatedAt < 60 * 60_000 : false);
          const strategy: CryptoStrategy = young ? "new_launch" : "trending";
          const launch = launches.get(sg.mint);
          const sc = young && launch ? screenNewLaunch(pair, launch, now) : screenTrending(pair, now);
          if (sc.ok || (sg.verified > 0 && (pair.liquidityUsd ?? 0) >= 8_000)) {
            candidates.push({
              strategy,
              pair,
              launch,
              copy: sg,
              screen: { ok: true, score: (sc.ok ? sc.score : 50) + 20, reasons: [`smart money: ${sg.reason} (${who})`, ...(sc.ok ? sc.reasons : [])], reject: null },
            });
          }
        }
      }
    } catch (err) {
      logger.warn(`[crypto] copy signals: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (!candidates.length) return;
    scannerStats.passedRules += candidates.length;
    scannerStats.funnel.candidates += candidates.length;
    candidates.sort((a, b) => b.screen.score - a.screen.score);

    // 4. Entries.
    const recent = await db
      .select({ mint: cryptoPositionsTable.mint })
      .from(cryptoPositionsTable)
      .where(gte(cryptoPositionsTable.openedAt, new Date(now - 24 * HOUR)));
    const recentMints = new Set(recent.map((r: { mint: string }) => r.mint));
    let openCount = stats.open.filter((p: CryptoPosition) => p.strategy !== MAJORS_STRATEGY).length;
    let tradesToday = stats.tradesToday;
    let freeSol = settings.mode === "paper" ? await paperFreeSol(settings) : await getSolBalance(walletOf(settings).publicKey);

    for (const c of candidates.slice(0, 4)) {
      // v3: timing (pullback, not spike), rug checks; every candidate is recorded as a shadow trade.
      const feat: EntryFeatures = await checkEntry(c.pair, now);
      await recordShadow(c.strategy, c.pair, feat, now).catch(() => undefined);
      const symv3 = c.pair.baseToken.symbol || c.pair.baseToken.address.slice(0, 6);
      if (!feat.timingOk || !feat.rugOk) {
        if (!feat.rugOk) scannerStats.funnel.rug++;
        else scannerStats.funnel.timing++;
        remember({ at: now, mint: c.pair.baseToken.address, symbol: symv3, strategy: c.strategy, ok: false, note: !feat.rugOk ? `rug check: ${feat.rug}` : `timing: ${feat.timing}` });
        continue;
      }
      const stage = await playbookStage(c.strategy);
      const mode = settings.mode as "paper" | "live";
      if (stageSize(stage, mode, c.strategy) === 0 || (mode === "live" && stage !== "active")) {
        scannerStats.funnel.stage++;
        remember({ at: now, mint: c.pair.baseToken.address, symbol: symv3, strategy: c.strategy, ok: false, note: stage === "study" ? "playbook in study: shadow trade only" : `playbook in ${stage}: live needs active` });
        continue;
      }
      const stageMult = stageSize(stage, mode, c.strategy) * (feat.top10Share === null ? 0.5 : 1);
      const sizeSol = Math.min(MAX_SOL_PER_TRADE, Number((settings.tradeSizeSol * ctx.size[c.strategy] * stageMult).toFixed(4)));
      const gate = canEnter({
        enabled: true,
        halted: null,
        openPositions: openCount,
        maxOpenPositions: settings.maxOpenPositions,
        tradesToday,
        maxTradesPerDay: settings.maxTradesPerDay,
        pnlTodaySol: stats.pnlTodaySol,
        maxDailyLossSol: settings.maxDailyLossSol,
        freeSol,
        sizeSol,
        holdsMint: stats.open.some((p: CryptoPosition) => p.mint === c.pair.baseToken.address),
        tradedMintRecently: recentMints.has(c.pair.baseToken.address),
      });
      const sym = c.pair.baseToken.symbol || c.pair.baseToken.address.slice(0, 6);
      if (!gate.ok) {
        scannerStats.funnel.gate++;
        remember({ at: now, mint: c.pair.baseToken.address, symbol: sym, strategy: c.strategy, ok: false, note: gate.reason });
        if (/positions open|trades today|daily loss|SOL free/.test(gate.reason)) break;
        continue;
      }
      // Fact-check the chatter about it (budgeted). Rumors can block a buy, never make one.
      const rumor = await checkTokenRumors({ mint: c.pair.baseToken.address, name: c.pair.baseToken.name, symbol: sym }).catch(() => null);
      const blocked = rumorBlocks(rumor);
      if (blocked) {
        scannerStats.funnel.factCheck++;
        remember({ at: now, mint: c.pair.baseToken.address, symbol: sym, strategy: c.strategy, ok: false, note: `fact-check: ${blocked}` });
        await logCryptoEvent("skip", `Fact-check blocked ${sym}: ${blocked}`, { mint: c.pair.baseToken.address, symbol: sym });
        continue;
      }
      const read = await reviewCandidate({
        strategy: c.strategy,
        pair: c.pair,
        screen: c.screen,
        context: ctx,
        // Paper mode: an AI outage falls back to the rules instead of skipping (live still fails closed).
        failOpen: settings.mode === "paper",
        extra: {
          ...(c.launch ? { launchAgeMin: Math.round((now - c.launch.at) / 60_000), creatorBuySol: c.launch.initialBuySol } : {}),
          ...(c.copy ? { smartMoney: { reason: c.copy.reason, wallets: c.copy.wallets.length, verified: c.copy.verified, minutesAgo: Math.round((now - c.copy.firstBuyAt) / 60_000) } } : {}),
          ...(rumor ? { rumorCheck: { verdict: rumor.verdict, summary: rumor.summary, claims: rumor.claims.slice(0, 4).map((x) => `${x.status}: ${x.claim}`) } } : {}),
        },
      });
      if (!read.take) {
        scannerStats.specialistVetoes++;
        scannerStats.funnel.specialist++;
        remember({ at: now, mint: c.pair.baseToken.address, symbol: sym, strategy: c.strategy, ok: false, note: `specialist: ${read.reason}` });
        await logCryptoEvent("skip", `Specialist passed on ${sym} (${c.strategy.replace("_", " ")}): ${read.reason}`, { mint: c.pair.baseToken.address, symbol: sym });
        continue;
      }

      try {
        // The playbook's stat card as it stood at entry, plus why this token passed (tradeBasis.ts).
        const basis = cryptoPlaybookBasis(c.strategy, await playbookRow(c.strategy).catch(() => null), [...c.screen.reasons.slice(0, 3), `specialist: ${read.reason}`].join("; "));
        const fill = await executeBuy(settings, c.pair, sizeSol);
        const entryPrice = fill.entrySol / fill.tokens;
        await db.insert(cryptoPositionsTable).values({
          id: randomUUID(),
          mode: settings.mode,
          strategy: c.strategy,
          mint: c.pair.baseToken.address,
          symbol: sym.slice(0, 20),
          name: c.pair.baseToken.name.slice(0, 80) || sym,
          venue: venueOf(c.pair),
          status: "open",
          entrySol: fill.entrySol,
          tokensBought: fill.tokens,
          tokens: fill.tokens,
          entryPriceSol: entryPrice,
          lastPriceSol: c.pair.priceNative,
          highPriceSol: Math.max(entryPrice, c.pair.priceNative),
          solUsdAtEntry: solUsd,
          buySignature: fill.signature,
          sellSignatures: [],
          meta: {
            v3: true,
            entry: feat,
            stage,
            basis,
            screen: c.screen,
            specialist: read,
            context: { label: ctx.label, notes: ctx.notes },
            marketCapUsd: c.pair.marketCap,
            liquidityUsd: c.pair.liquidityUsd,
            dexId: c.pair.dexId,
            ...(c.copy ? { copiedFrom: { wallets: c.copy.wallets, verified: c.copy.verified, reason: c.copy.reason } } : {}),
            ...(rumor ? { rumor: { verdict: rumor.verdict, summary: rumor.summary } } : {}),
          } as any,
        });
        scannerStats.funnel.bought++;
        openCount++;
        tradesToday++;
        freeSol -= fill.entrySol;
        recentMints.add(c.pair.baseToken.address);
        remember({ at: now, mint: c.pair.baseToken.address, symbol: sym, strategy: c.strategy, ok: true, note: `bought ${fill.entrySol.toFixed(3)} SOL` });
        const ex = c.strategy === "new_launch" ? "stop −20%, take half at +35%, lock +8% after +20%, rest at +120%, trail 25%" : "stop −12%, take half at +20%, lock +5% after +15%, rest at +70%, trail 18%";
        const msg = `${settings.mode === "paper" ? "Paper-bought" : "Bought"} ${sym} for ${fill.entrySol.toFixed(4)} SOL (${c.strategy.replace("_", " ")}): ${c.screen.reasons.join("; ")}. Specialist: ${read.reason}`;
        await logCryptoEvent("buy", msg, { mint: c.pair.baseToken.address, symbol: sym, payload: { signature: fill.signature, sizeSol } });
        alert(settings, {
          level: "info",
          title: `${settings.mode === "paper" ? "Paper " : ""}BUY ${sym}: ${fill.entrySol.toFixed(3)} SOL`,
          body: `${c.strategy === "new_launch" ? "New launch" : "Trending"} at mcap $${Math.round(c.pair.marketCap ?? 0).toLocaleString("en-US")}. Plan: ${ex}.`,
          sections: [
            {
              heading: "Trade plan",
              rows: [
                ["Token", `${c.pair.baseToken.name} (${sym})`],
                ["Mint", c.pair.baseToken.address],
                ["Mode", settings.mode === "paper" ? "Paper (simulated)" : "LIVE"],
                ["Size", `${fill.entrySol.toFixed(4)} SOL${solUsd ? ` (~$${(fill.entrySol * solUsd).toFixed(2)})` : ""}`],
                ["Entry price", `${entryPrice.toExponential(4)} SOL`],
                ["Stop", `${(entryPrice * (1 - (c.strategy === "new_launch" ? 0.2 : 0.12))).toExponential(4)} SOL`],
                ["Target 1 (sell half)", `${(entryPrice * (c.strategy === "new_launch" ? 1.35 : 1.2)).toExponential(4)} SOL`],
                ["Target 2 (sell rest)", `${(entryPrice * (c.strategy === "new_launch" ? 2.2 : 1.7)).toExponential(4)} SOL`],
                ["Entry checks", `${feat.timing}; ${feat.rug}`],
                ["Playbook stage", `${stage} (${stageSize(stage, mode, c.strategy) === 1 ? "full" : stageSize(stage, mode, c.strategy) === 0.5 ? "half" : "quarter"} size)`],
                ["Market context", `${ctx.label}: ${ctx.notes.join(", ")}`],
              ],
              paragraphs: [...c.screen.reasons, `Specialist: ${read.reason}`],
            },
          ],
          email: true,
          ...(settings.mode === "paper" ? { digest: true } : { live: true }),
          dedupeKey: `crypto-buy:${c.pair.baseToken.address}`,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        scannerStats.funnel.buyFailed++;
        await logCryptoEvent("buy_failed", `Buy ${sym} failed: ${message}`, { mint: c.pair.baseToken.address, symbol: sym });
        recentMints.add(c.pair.baseToken.address);
      }
    }
  } catch (err) {
    failed = true;
    logger.error({ err }, "[crypto] tick failed");
    await db.update(cryptoBotSettingsTable).set({ lastError: describeTickError(err) }).where(eq(cryptoBotSettingsTable.id, SETTINGS_ID)).catch(() => undefined);
  } finally {
    // A good tick clears the card's "Last error": it only shows a problem that is still happening.
    await db
      .update(cryptoBotSettingsTable)
      .set(failed ? { lastTickAt: new Date() } : { lastTickAt: new Date(), lastError: null })
      .where(eq(cryptoBotSettingsTable.id, SETTINGS_ID))
      .catch(() => undefined);
    running = false;
  }
}

/** Manual close of a majors position (the "Close" / close-all buttons). */
export async function closeMajorPosition(pos: CryptoPosition, reason: string): Promise<void> {
  await closeMajor(await loadCryptoSettings(), pos, reason, null, logCryptoEvent);
}

export async function recentCryptoEvents(limit = 60) {
  return db.select().from(cryptoEventsTable).orderBy(desc(cryptoEventsTable.createdAt)).limit(limit);
}

/** Last DexScreener pair per held mint (liquidity for paper fills between ticks). */
const lastPairs = new Map<string, DexPair>();
let fastBusy = false;

/**
 * Every 2 seconds: open positions priced from the trade stream (curve and,
 * with an API key, PumpSwap) or Jupiter, so stops and targets fire within
 * seconds instead of 15+. Exits run whatever the bot's on/off state.
 */
async function fastExits(now = Date.now()): Promise<void> {
  if (fastBusy || running) return;
  fastBusy = true;
  try {
    const open = ((await db.select().from(cryptoPositionsTable).where(eq(cryptoPositionsTable.status, "open"))) as CryptoPosition[]).filter((p) => p.strategy !== MAJORS_STRATEGY);
    if (!open.length) return;
    heldMints = new Set(open.map((p) => p.mint));
    feed.watch([...heldMints]);
    const need = open.filter((p) => streamPrice(p.mint, now, 10_000) === null).map((p) => p.mint);
    const solUsd = ctxCache?.solUsd ?? null;
    const jup = need.length ? await jupiterPricesSol(need, solUsd) : new Map<string, number>();
    const settings = await loadCryptoSettings();
    for (const pos of open) {
      const price = streamPrice(pos.mint, now, 10_000) ?? jup.get(pos.mint) ?? null;
      if (price === null || !(price > 0)) continue;
      const high = Math.max(pos.highPriceSol, price, highSince(pos.mint, pos.updatedAt.getTime()) ?? 0);
      await db.update(cryptoPositionsTable).set({ lastPriceSol: price, highPriceSol: high, updatedAt: new Date() }).where(eq(cryptoPositionsTable.id, pos.id));
      const o = originOf(pos.mint);
      const dumped = o ? devSold(tradesOf(pos.mint), o.creator) : false;
      const d = dumped
        ? ({ action: "sell", fraction: 1, reason: "the dev wallet sold" } as const)
        : exitDecision({ strategy: pos.strategy as CryptoStrategy, entryPriceSol: pos.entryPriceSol, highPriceSol: high, tp1Done: pos.tp1Done, openedAt: pos.openedAt.getTime() }, price, now);
      if (d.action === "sell") {
        const base = lastPairs.get(pos.mint) ?? null;
        await sellPosition(settings, { ...pos, lastPriceSol: price, highPriceSol: high }, d.fraction, d.reason, base ? { ...base, priceNative: price } : null).catch(() => undefined);
      }
    }
  } catch (err) {
    logger.warn(`[crypto] fast exits: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    fastBusy = false;
  }
}

let started = false;
export function startCryptoRunner(): void {
  if (started) return;
  started = true;
  setInterval(() => void fastExits(), 2_000).unref?.();
  // Majors stops, break-even and 4h trail: every minute, bot on or off (a position is never left without its stop).
  let majorsBusy = false;
  setInterval(() => {
    if (majorsBusy) return;
    majorsBusy = true;
    void loadCryptoSettings()
      .then((s) => manageMajors(s, logCryptoEvent))
      .catch((err) => logger.warn(`[crypto] majors exits: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => (majorsBusy = false));
  }, 60_000).unref?.();
  setInterval(() => void trackShadows().catch(() => undefined), 60_000).unref?.();
  setInterval(() => void evaluatePlaybooks().catch((err) => logger.warn(`[crypto] playbooks: ${err instanceof Error ? err.message : String(err)}`)), 30 * 60_000).unref?.();
  setInterval(() => void pruneShadows().catch(() => undefined), 6 * 3600_000).unref?.();
  setTimeout(() => void evaluatePlaybooks().catch(() => undefined), 120_000).unref?.();
  const t = setInterval(() => {
    void runCryptoTick().catch((err) => logger.error({ err }, "[crypto] tick crashed"));
  }, TICK_MS);
  t.unref?.();
}

startCryptoRunner();
