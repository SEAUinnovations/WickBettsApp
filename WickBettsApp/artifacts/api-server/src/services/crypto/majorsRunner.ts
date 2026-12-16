// Majors playbook runner (rules in majors.ts).
//
// Every minute: prices open majors positions (Coinbase ticker) and runs the
// stop / break-even. When a 4h bar has closed: refreshes candles, runs the
// channel trail, then looks for new breakouts while BTC's regime is up.
//
// Positions live in crypto_positions with strategy "majors" so the bot's
// P&L, daily loss limit, paper balance and LIVE checks all include them.
// Units: entryPriceSol / lastPriceSol / highPriceSol hold the coin's USD
// price, and `tokens` is entrySol ÷ entry USD price, so tokens × price is the
// position's value in SOL at the USD return (positionPnl works unchanged).
// The real coin amount (live) is kept in meta.qty / meta.qtyRaw.
//
// Paper: fills at the Coinbase price ± 0.15% per side.
// Live: Jupiter swaps USDC → coin and back, signed by the bot wallet. The
// wallet needs USDC for majors; without it, live entries are skipped.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, cryptoPositionsTable, type CryptoBotSettings, type CryptoPosition } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { decryptSecret } from "../../lib/secretBox.js";
import { confirmTransaction, getSolBalance, getTokenBalance, getTransactionEffect, sendTransaction } from "./rpc.js";
import { keypairFromSecret, signTransaction } from "./solana.js";
import { MAX_SOL_PER_TRADE } from "./strategy.js";
import { playbookRow } from "./shadow.js";
import { cryptoPlaybookBasis } from "../tradeBasis.js";
import {
  MAJORS,
  MAJORS_RULES,
  USDC_MINT,
  WSOL_MINT,
  btcRegimeUp,
  channelLow,
  clampMaxOpen,
  clampRiskPct,
  majorsEntry,
  majorsExit,
  majorsPlan,
  majorsSizeSol,
  pickSignals,
  slippagePct,
  toFourHour,
  type Candle,
  type MajorAsset,
  type MajorSymbol,
} from "./majors.js";
import { edgeEngage, edgeScore } from "../autotrade/setupScore.js";

export const MAJORS_STRATEGY = "majors";
export const majorsEnabled = () => process.env.CRYPTO_MAJORS_ENABLED !== "false";

const H = 3_600_000;
const BAR_MS = MAJORS_RULES.barHours * H;
const COINBASE = "https://api.exchange.coinbase.com";

type Logger = (kind: string, message: string, extra?: { mint?: string; symbol?: string; payload?: unknown }) => Promise<void>;

export interface MajorsDeps {
  settings: CryptoBotSettings;
  /** Bot on and allowed to open trades in this mode. */
  on: boolean;
  stage: "study" | "test" | "active";
  stageMult: number;
  solUsd: number | null;
  freeSol: number;
  pnlTodaySol: number;
  log: Logger;
  alert: (title: string, body: string, rows: Array<[string, string]>, dedupeKey: string) => void;
}

interface PosMeta {
  majors: true;
  coin: MajorSymbol;
  coinbase: string;
  stop: number;
  risk: number;
  atr: number;
  breakoutLevel: number;
  volumeRatio: number;
  qty?: number;
  usdcIn?: number;
  lastBarChecked?: number;
  stage?: string;
  /** Paper test trade opened by hand (excluded from the record, the stage and the slots). */
  test?: boolean;
  /** Paper copy of a live trade on the same signal (for comparing live with paper). */
  twinOf?: string;
}

const isTest = (p: CryptoPosition) => Boolean((p.meta as PosMeta | null)?.test);

// ── Market data (Coinbase Exchange, no key) ─────────────────────────────────

const candleCache = new Map<string, { at: number; bars: Candle[] }>();

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { "User-Agent": "WickBetts/1.0" }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url.replace(COINBASE, "coinbase")}`);
  return (await res.json()) as T;
}

/** Hourly candles for the last `hours` (≤ 300 per request). */
/** 4h candles fetched per coin: enough for the breakout rules and for price action (60+). */
const EDGE_HISTORY_BARS = 80;
/** Majors engage at the moderate bar: a non-negative edge and +0.10R expected. */
export const MAJORS_EDGE_GATE = { minE: 0, minEV: 0.1 } as const;

export async function coinbaseHourly(product: string, hours: number, now = Date.now()): Promise<Candle[]> {
  const key = `${product}:${hours}`;
  const hit = candleCache.get(key);
  const lastClosedBar = Math.floor(now / BAR_MS) * BAR_MS;
  if (hit && hit.at >= lastClosedBar && hit.bars.length) return hit.bars;
  const end = Math.floor(now / H) * H;
  const out = new Map<number, Candle>();
  for (let e = end; e > end - hours * H; e -= 300 * H) {
    const s = Math.max(e - 300 * H, end - hours * H);
    const rows = await getJson<number[][]>(`${COINBASE}/products/${product}/candles?granularity=3600&start=${new Date(s).toISOString()}&end=${new Date(e).toISOString()}`);
    // Coinbase rows: [time s, low, high, open, close, volume]
    for (const r of rows) out.set(r[0]! * 1000, { t: r[0]! * 1000, l: r[1]!, h: r[2]!, o: r[3]!, c: r[4]!, v: r[5]! });
    await new Promise((res) => setTimeout(res, 150));
  }
  const bars = [...out.values()].sort((a, b) => a.t - b.t);
  if (bars.length < 100) throw new Error(`only ${bars.length} hourly candles for ${product}`);
  candleCache.set(key, { at: now, bars });
  return bars;
}

export async function coinbasePrice(product: string): Promise<number | null> {
  try {
    const t = await getJson<{ price?: string }>(`${COINBASE}/products/${product}/ticker`);
    const p = Number(t.price);
    return p > 0 ? p : null;
  } catch {
    return null;
  }
}

// ── Execution ────────────────────────────────────────────────────────────────

function walletOf(settings: CryptoBotSettings) {
  if (!settings.walletSecretCiphertext) throw new Error("No bot wallet connected");
  const kp = keypairFromSecret(decryptSecret(settings.walletSecretCiphertext));
  if (settings.walletPublicKey && kp.publicKey !== settings.walletPublicKey) throw new Error("Stored wallet key doesn't match its public key");
  return kp;
}

const JUP = "https://lite-api.jup.ag/swap/v1";

async function jupiterSwap(settings: CryptoBotSettings, inputMint: string, outputMint: string, amountRaw: bigint, slippageBps: number): Promise<string> {
  const kp = walletOf(settings);
  const q = await fetch(`${JUP}/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountRaw.toString()}&slippageBps=${slippageBps}&restrictIntermediateTokens=true`, { signal: AbortSignal.timeout(10_000) });
  if (!q.ok) throw new Error(`Jupiter quote ${q.status}: ${(await q.text().catch(() => "")).slice(0, 160)}`);
  const quote = await q.json();
  const s = await fetch(`${JUP}/swap`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey: kp.publicKey,
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: Math.round(settings.priorityFeeSol * 1e9),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!s.ok) throw new Error(`Jupiter swap ${s.status}: ${(await s.text().catch(() => "")).slice(0, 160)}`);
  const { swapTransaction } = (await s.json()) as { swapTransaction?: string };
  if (!swapTransaction) throw new Error("Jupiter returned no transaction");
  const { signed } = signTransaction(new Uint8Array(Buffer.from(swapTransaction, "base64")), kp);
  const sig = await sendTransaction(signed);
  const conf = await confirmTransaction(sig);
  if (!conf.ok) throw new Error(`Swap not confirmed: ${conf.error}`);
  return sig;
}

/** Live: spend `usdc` on the coin. Returns the coin amount received. */
async function liveBuy(settings: CryptoBotSettings, a: MajorAsset, usdc: number): Promise<{ qty: number; usdcIn: number; signature: string }> {
  const kp = walletOf(settings);
  const sig = await jupiterSwap(settings, USDC_MINT, a.mint, BigInt(Math.floor(usdc * 1e6)), 50);
  const usdcFx = await getTransactionEffect(sig, kp.publicKey, USDC_MINT);
  const coinFx = await getTransactionEffect(sig, kp.publicKey, a.mint);
  const qty = a.mint === WSOL_MINT ? Math.max(0, coinFx?.solDelta ?? 0) : Math.max(0, coinFx?.tokenDelta ?? 0);
  if (!(qty > 0)) throw new Error(`Swap confirmed but no ${a.symbol} arrived (tx ${sig})`);
  return { qty, usdcIn: Math.max(0, -(usdcFx?.tokenDelta ?? -usdc)), signature: sig };
}

const DECIMALS: Record<MajorSymbol, number> = { BTC: 8, ETH: 8, SOL: 9, BONK: 5, WIF: 6, JTO: 9, RAY: 6, PYTH: 6, RENDER: 8 };

/** Live: sell the position's coins back to USDC. Returns USDC received. */
async function liveSell(settings: CryptoBotSettings, a: MajorAsset, qty: number): Promise<{ usdcOut: number; signature: string }> {
  const kp = walletOf(settings);
  const held = a.mint === WSOL_MINT ? Math.max(0, (await getSolBalance(kp.publicKey)) - 0.02) : await getTokenBalance(kp.publicKey, a.mint);
  const sell = Math.min(qty, held);
  if (!(sell > 0)) throw new Error(`Wallet holds no ${a.symbol} to sell`);
  // Exits get more slippage room than entries: getting out matters more.
  const sig = await jupiterSwap(settings, a.mint, USDC_MINT, BigInt(Math.floor(sell * 10 ** DECIMALS[a.symbol])), 100);
  const usdcFx = await getTransactionEffect(sig, kp.publicKey, USDC_MINT);
  return { usdcOut: Math.max(0, usdcFx?.tokenDelta ?? 0), signature: sig };
}

// ── Positions ────────────────────────────────────────────────────────────────

const assetOf = (coin: string) => MAJORS.find((m) => m.symbol === coin) ?? null;

/** Closes a majors position at `priceUsd` (paper) or by swapping back to USDC (live). */
export async function closeMajor(settings: CryptoBotSettings, pos: CryptoPosition, reason: string, priceUsd: number | null, log: Logger): Promise<void> {
  const meta = pos.meta as PosMeta;
  const a = assetOf(meta.coin);
  if (!a) throw new Error(`Unknown majors coin ${meta.coin}`);
  const price = priceUsd ?? (await coinbasePrice(a.coinbase)) ?? pos.lastPriceSol;
  let solOut: number;
  let signature: string | null = null;
  if (pos.mode === "paper") {
    const fill = price * (1 - MAJORS_RULES.costPerSidePct / 100);
    solOut = pos.tokens * fill;
  } else {
    const r = await liveSell(settings, a, meta.qty ?? 0);
    signature = r.signature;
    solOut = meta.usdcIn && meta.usdcIn > 0 ? pos.entrySol * (r.usdcOut / meta.usdcIn) : pos.tokens * price;
  }
  await db
    .update(cryptoPositionsTable)
    .set({ status: "closed", tokens: 0, solOut, lastPriceSol: price, exitReason: reason, closedAt: new Date(), sellSignatures: signature ? [...(pos.sellSignatures ?? []), signature] : pos.sellSignatures, updatedAt: new Date() })
    .where(eq(cryptoPositionsTable.id, pos.id));
  const pnl = solOut - pos.entrySol;
  const r = meta.risk > 0 ? (price - pos.entryPriceSol) / meta.risk : 0;
  await log("sell", `Sold ${a.symbol} at $${price} (${reason}); P&L ${pnl >= 0 ? "+" : ""}${pnl.toFixed(4)} SOL (${((pnl / pos.entrySol) * 100).toFixed(1)}%, ${r >= 0 ? "+" : ""}${r.toFixed(2)}R)`, {
    mint: a.mint,
    symbol: a.symbol,
    payload: { strategy: MAJORS_STRATEGY, reason, priceUsd: price, signature, r },
  });
}

/** Every minute: price open majors positions, move stops, run the 4h channel trail. Runs with the bot off too. */
export async function manageMajors(settings: CryptoBotSettings, log: Logger, now = Date.now()): Promise<void> {
  const open = ((await db.select().from(cryptoPositionsTable).where(and(eq(cryptoPositionsTable.status, "open"), eq(cryptoPositionsTable.strategy, MAJORS_STRATEGY)))) as CryptoPosition[]);
  const lastClosed = Math.floor(now / BAR_MS) * BAR_MS - BAR_MS;
  for (const pos of open) {
    const meta = pos.meta as PosMeta;
    const a = assetOf(meta.coin);
    if (!a) continue;
    const price = await coinbasePrice(a.coinbase);
    if (price === null) continue;
    const high = Math.max(pos.highPriceSol, price);
    // A new 4h bar closed since the last check: run the channel trail on it.
    let closedBar: { close: number; channelLow: number | null } | undefined;
    if ((meta.lastBarChecked ?? 0) < lastClosed && now - lastClosed > 2 * 60_000) {
      try {
        const bars = toFourHour(await coinbaseHourly(a.coinbase, 24 * 6, now), now);
        const last = bars[bars.length - 1];
        if (last && last.t === lastClosed) closedBar = { close: last.c, channelLow: channelLow(bars) };
      } catch (err) {
        logger.warn(`[crypto] majors candles ${a.symbol}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const d = majorsExit({ entry: pos.entryPriceSol, stop: meta.stop, risk: meta.risk, high }, price, closedBar);
    const nextMeta: PosMeta = { ...meta, stop: d.stop, lastBarChecked: closedBar ? lastClosed : meta.lastBarChecked };
    await db.update(cryptoPositionsTable).set({ lastPriceSol: price, highPriceSol: high, meta: nextMeta as any, updatedAt: new Date() }).where(eq(cryptoPositionsTable.id, pos.id));
    if (d.stop > meta.stop && meta.stop < pos.entryPriceSol && d.stop >= pos.entryPriceSol)
      await log("trail", `${a.symbol}: up ${MAJORS_RULES.breakevenR}R, stop moved to break-even $${d.stop.toPrecision(6)}`, { mint: a.mint, symbol: a.symbol });
    if (d.action === "sell") await closeMajor(settings, { ...pos, lastPriceSol: price, highPriceSol: high, meta: nextMeta as any }, d.reason, price, log).catch((err) => log("sell_failed", `Sell ${a.symbol} failed: ${err instanceof Error ? err.message : String(err)}`, { mint: a.mint, symbol: a.symbol }));
  }
}

let lastEntryScanBar = 0;
export const majorsStatus = { lastScanAt: 0, regime: null as null | { up: boolean; close: number | null; average: number | null }, signals: [] as Array<{ symbol: string; ok: boolean; reason: string }>, error: null as string | null };

/** After each 4h close: look for breakouts and open trades within the caps. */
export async function scanMajors(d: MajorsDeps, now = Date.now()): Promise<void> {
  const lastClosed = Math.floor(now / BAR_MS) * BAR_MS - BAR_MS;
  // Once per bar, a couple of minutes after the close so Coinbase has the candle.
  if (lastEntryScanBar >= lastClosed || now - (lastClosed + BAR_MS) < 2 * 60_000) return;
  if (!d.on || !majorsEnabled()) return;
  lastEntryScanBar = lastClosed;
  majorsStatus.lastScanAt = now;
  majorsStatus.error = null;
  try {
    const hours = (MAJORS_RULES.regimeBars + 10) * MAJORS_RULES.barHours;
    const btc = toFourHour(await coinbaseHourly("BTC-USD", hours, now), now);
    const regime = btcRegimeUp(btc);
    majorsStatus.regime = regime;
    if (!regime.up) {
      majorsStatus.signals = [];
      await d.log("skip", `Majors: BTC 4h ${regime.close ?? "?"} is below its 200-bar average ${regime.average?.toFixed(0) ?? "?"}: in cash, no new entries`);
      return;
    }
    const open = (await db.select().from(cryptoPositionsTable).where(and(eq(cryptoPositionsTable.status, "open"), eq(cryptoPositionsTable.strategy, MAJORS_STRATEGY)))) as CryptoPosition[];
    const real = open.filter((p) => !isTest(p) && p.mode === d.settings.mode);
    const held = new Set(real.map((p) => (p.meta as PosMeta).coin));
    const hits: Array<{ symbol: MajorSymbol; a: MajorAsset; sig: ReturnType<typeof majorsEntry> }> = [];
    majorsStatus.signals = [];
    for (const a of MAJORS) {
      if (held.has(a.symbol)) continue;
      try {
        const bars = a.symbol === "BTC" ? btc : toFourHour(await coinbaseHourly(a.coinbase, EDGE_HISTORY_BARS * MAJORS_RULES.barHours, now), now);
        if (bars[bars.length - 1]?.t !== lastClosed) continue;
        const sig = majorsEntry(bars);
        majorsStatus.signals.push({ symbol: a.symbol, ok: sig.ok, reason: sig.reason });
        // The setup-edge equation (setupScore.ts) on the 4h candles: a breakout also needs price
        // action, order flow and volume behind it (trend-following exit, so ~2R is the yardstick).
        if (sig.ok) {
          const edge = edgeScore(bars, "buy", { rr: 2 });
          const eg = edgeEngage(edge, MAJORS_EDGE_GATE);
          majorsStatus.signals[majorsStatus.signals.length - 1] = { symbol: a.symbol, ok: eg.ok, reason: eg.ok ? `${sig.reason}; ${edge.note}` : `breakout, but ${eg.reason}` };
          if (eg.ok) hits.push({ symbol: a.symbol, a, sig });
        }
      } catch (err) {
        majorsStatus.signals.push({ symbol: a.symbol, ok: false, reason: err instanceof Error ? err.message : String(err) });
      }
    }
    if (d.pnlTodaySol <= -d.settings.maxDailyLossSol) return;
    const equitySol = d.freeSol + real.reduce((s, p) => s + p.tokens * p.lastPriceSol, 0);
    let freeSol = d.freeSol;
    const riskPct = clampRiskPct(d.settings.majorsRiskPct ?? MAJORS_RULES.riskPct);
    const maxOpen = clampMaxOpen(d.settings.majorsMaxOpen ?? MAJORS_RULES.maxOpen);
    for (const h of pickSignals(hits, real.length, maxOpen)) {
      const price = (await coinbasePrice(h.a.coinbase)) ?? h.sig.close!;
      const fill = d.settings.mode === "paper" ? price * (1 + MAJORS_RULES.costPerSidePct / 100) : price;
      const plan = majorsPlan(fill, h.sig.atr!);
      const sizeSol = majorsSizeSol({ equitySol, entry: fill, stop: plan.stop, maxSol: MAX_SOL_PER_TRADE, freeSol, stageMult: d.stageMult, riskPct });
      if (sizeSol <= 0) {
        await d.log("skip", `Majors ${h.symbol}: breakout, but no size (free ${freeSol.toFixed(3)} SOL)`, { mint: h.a.mint, symbol: h.symbol });
        continue;
      }
      let entrySol = sizeSol;
      let entryUsd = fill;
      let qty: number | undefined;
      let usdcIn: number | undefined;
      let signature: string | null = null;
      try {
        if (d.settings.mode === "live") {
          if (!d.solUsd) throw new Error("no SOL price to size the trade");
          const kp = walletOf(d.settings);
          const usdcFree = await getTokenBalance(kp.publicKey, USDC_MINT);
          const usdc = Math.min(sizeSol * d.solUsd, usdcFree - 0.5);
          if (!(usdc >= 5)) throw new Error(`the bot wallet has ${usdcFree.toFixed(2)} USDC; majors trade from USDC, so fund it with USDC`);
          const r = await liveBuy(d.settings, h.a, usdc);
          qty = r.qty;
          usdcIn = r.usdcIn;
          signature = r.signature;
          entryUsd = r.usdcIn / r.qty;
          entrySol = r.usdcIn / d.solUsd;
        }
      } catch (err) {
        await d.log("buy_failed", `Majors buy ${h.symbol} failed: ${err instanceof Error ? err.message : String(err)}`, { mint: h.a.mint, symbol: h.symbol });
        continue;
      }
      const livePlan = majorsPlan(entryUsd, h.sig.atr!);
      const meta: PosMeta = { majors: true, coin: h.symbol, coinbase: h.a.coinbase, stop: livePlan.stop, risk: livePlan.risk, atr: h.sig.atr!, breakoutLevel: h.sig.breakoutLevel!, volumeRatio: h.sig.volumeRatio!, qty, usdcIn, lastBarChecked: lastClosed, stage: d.stage };
      const positionId = randomUUID();
      // The majors playbook's stat card as it stood when it bought, plus the breakout that fired (tradeBasis.ts).
      const basis = cryptoPlaybookBasis(MAJORS_STRATEGY, await playbookRow(MAJORS_STRATEGY).catch(() => null), h.sig.reason);
      await db.insert(cryptoPositionsTable).values({
        id: positionId,
        mode: d.settings.mode,
        strategy: MAJORS_STRATEGY,
        mint: h.a.mint,
        symbol: h.symbol,
        name: h.a.name,
        venue: "jupiter",
        status: "open",
        entrySol,
        tokensBought: entrySol / entryUsd,
        tokens: entrySol / entryUsd,
        entryPriceSol: entryUsd,
        lastPriceSol: price,
        highPriceSol: Math.max(entryUsd, price),
        solUsdAtEntry: d.solUsd,
        buySignature: signature,
        sellSignatures: [],
        meta: { ...meta, v3: true, unit: "usd-price", regime, basis } as any,
      });
      freeSol -= entrySol;
      // Live pilot: a paper twin on the same signal, to compare fills and exits with paper.
      if (d.settings.mode === "live") {
        const twinFill = price * (1 + MAJORS_RULES.costPerSidePct / 100);
        const twinPlan = majorsPlan(twinFill, h.sig.atr!);
        await db
          .insert(cryptoPositionsTable)
          .values({
            id: randomUUID(),
            mode: "paper",
            strategy: MAJORS_STRATEGY,
            mint: h.a.mint,
            symbol: h.symbol,
            name: h.a.name,
            venue: "jupiter",
            status: "open",
            entrySol,
            tokensBought: entrySol / twinFill,
            tokens: entrySol / twinFill,
            entryPriceSol: twinFill,
            lastPriceSol: price,
            highPriceSol: Math.max(twinFill, price),
            solUsdAtEntry: d.solUsd,
            buySignature: null,
            sellSignatures: [],
            meta: { ...meta, stop: twinPlan.stop, risk: twinPlan.risk, qty: undefined, usdcIn: undefined, twinOf: positionId, v3: true, unit: "usd-price", regime, basis } as any,
          })
          .catch((err: unknown) => logger.warn(`[crypto] majors paper twin: ${err instanceof Error ? err.message : String(err)}`));
      }
      const riskPctOfPrice = (livePlan.risk / entryUsd) * 100;
      const msg = `${d.settings.mode === "paper" ? "Paper-bought" : "Bought"} ${h.symbol} at $${entryUsd.toPrecision(6)} for ${entrySol.toFixed(4)} SOL (majors): ${h.sig.reason}; BTC above its 200-bar average`;
      await d.log("buy", msg, { mint: h.a.mint, symbol: h.symbol, payload: { strategy: MAJORS_STRATEGY, signature, sizeSol: entrySol } });
      d.alert(
        `${d.settings.mode === "paper" ? "Paper " : ""}BUY ${h.symbol}: ${entrySol.toFixed(3)} SOL (majors)`,
        `4h trend breakout. Stop −${riskPctOfPrice.toFixed(1)}% (−1R), break-even after +${(riskPctOfPrice * MAJORS_RULES.breakevenR).toFixed(1)}%, then trails on the 10-bar 4h low. No fixed target.`,
        [
          ["Coin", `${h.a.name} (${h.symbol})`],
          ["Mode", d.settings.mode === "paper" ? "Paper (simulated)" : "LIVE (USDC → coin via Jupiter)"],
          ["Size", `${entrySol.toFixed(4)} SOL${d.solUsd ? ` (~$${(entrySol * d.solUsd).toFixed(2)})` : ""}, risking ~${(entrySol * riskPctOfPrice / 100).toFixed(4)} SOL`],
          ["Entry", `$${entryUsd.toPrecision(6)}`],
          ["Stop", `$${livePlan.stop.toPrecision(6)} (3 × ATR ${h.sig.atr!.toPrecision(4)})`],
          ["Break-even", `stop to $${livePlan.breakevenStop.toPrecision(6)} once price reaches $${livePlan.breakevenAt.toPrecision(6)}`],
          ["Trail", "sell on a 4h close below the prior 10 bars' low"],
          ["Target", "none fixed (trend exit); backtest average win +2.7R"],
          ["Playbook stage", `${d.stage} (${d.stageMult === 1 ? "full" : d.stageMult === 0.5 ? "half" : "quarter"} size)`],
        ],
        `crypto-majors-buy:${h.symbol}:${lastClosed}`,
      );
    }
  } catch (err) {
    majorsStatus.error = err instanceof Error ? err.message : String(err);
    logger.warn(`[crypto] majors scan: ${majorsStatus.error}`);
  }
}

// ── Testing tools (test plan Phases 1 and 3) ─────────────────────────────────

/**
 * Paper-only test trade: opens a small majors position on a coin at the live
 * price, with a stop `stopPct` below (default: the normal 3 × ATR stop). It
 * runs through the real exit loop, alerts, dashboard and close buttons, but is
 * marked `test`: it never counts toward the record, the stage or the slots.
 */
export async function openTestTrade(settings: CryptoBotSettings, coin: string, stopPct: number | null, log: Logger): Promise<CryptoPosition> {
  if (settings.mode !== "paper") throw new Error("Test trades are paper only: switch Crypto to DEMO first.");
  const a = MAJORS.find((m) => m.symbol === coin.toUpperCase());
  if (!a) throw new Error(`Unknown coin ${coin}; use one of ${MAJORS.map((m) => m.symbol).join(", ")}`);
  const open = (await db.select().from(cryptoPositionsTable).where(and(eq(cryptoPositionsTable.status, "open"), eq(cryptoPositionsTable.strategy, MAJORS_STRATEGY)))) as CryptoPosition[];
  if (open.filter(isTest).length >= 3) throw new Error("Three test trades are already open: close one first.");
  const price = await coinbasePrice(a.coinbase);
  if (!price) throw new Error(`No live price for ${a.symbol} from Coinbase right now.`);
  const fill = price * (1 + MAJORS_RULES.costPerSidePct / 100);
  let risk: number;
  let atr = 0;
  if (stopPct !== null) {
    if (!(stopPct >= 0.2 && stopPct <= 20)) throw new Error("Test stop must be 0.2–20% below entry.");
    risk = fill * (stopPct / 100);
  } else {
    const bars = toFourHour(await coinbaseHourly(a.coinbase, 40 * MAJORS_RULES.barHours), Date.now());
    const sig = majorsEntry(bars);
    if (!sig.atr) throw new Error(`Not enough 4h candles for ${a.symbol} to size a normal stop.`);
    atr = sig.atr;
    risk = majorsPlan(fill, atr).risk;
  }
  const entrySol = 0.05; // small and fixed: this tests the plumbing, not the strategy
  const lastClosed = Math.floor(Date.now() / BAR_MS) * BAR_MS - BAR_MS;
  const meta: PosMeta = { majors: true, coin: a.symbol, coinbase: a.coinbase, stop: fill - risk, risk, atr, breakoutLevel: 0, volumeRatio: 0, lastBarChecked: lastClosed, stage: "test-trade", test: true };
  const id = randomUUID();
  await db.insert(cryptoPositionsTable).values({
    id,
    mode: "paper",
    strategy: MAJORS_STRATEGY,
    mint: a.mint,
    symbol: a.symbol,
    name: a.name,
    venue: "jupiter",
    status: "open",
    entrySol,
    tokensBought: entrySol / fill,
    tokens: entrySol / fill,
    entryPriceSol: fill,
    lastPriceSol: price,
    highPriceSol: fill,
    solUsdAtEntry: null,
    buySignature: null,
    sellSignatures: [],
    meta: { ...meta, v3: true, unit: "usd-price" } as any,
  });
  await log("buy", `TEST trade (paper): bought ${a.symbol} at $${fill.toPrecision(6)} for ${entrySol} SOL; stop $${(fill - risk).toPrecision(6)} (−${((risk / fill) * 100).toFixed(2)}%), break-even at +${((MAJORS_RULES.breakevenR * risk / fill) * 100).toFixed(2)}%. Not counted in the record.`, {
    mint: a.mint,
    symbol: a.symbol,
    payload: { strategy: MAJORS_STRATEGY, test: true },
  });
  const [row] = (await db.select().from(cryptoPositionsTable).where(eq(cryptoPositionsTable.id, id))) as CryptoPosition[];
  return row!;
}

export interface SmokeTestReport {
  ok: boolean;
  usdcIn: number;
  solReceived: number;
  usdcBack: number;
  /** Round-trip cost in USDC and %, fees and slippage together. */
  costUsdc: number;
  costPct: number;
  /** Each leg's fill vs the Coinbase SOL price at the time, % (positive = worse). */
  buySlippagePct: number | null;
  sellSlippagePct: number | null;
  signatures: string[];
  verdict: string;
}

/**
 * Live smoke test: swaps `usd` of USDC to SOL and straight back through
 * Jupiter from the bot wallet, and reports fills, cost and slippage. Real
 * money (a few dollars); run by hand only.
 */
export async function smokeTest(settings: CryptoBotSettings, usd: number, log: Logger): Promise<SmokeTestReport> {
  if (!(usd >= 2 && usd <= 10)) throw new Error("Smoke test amount must be $2–$10.");
  const kp = walletOf(settings);
  const usdcFree = await getTokenBalance(kp.publicKey, USDC_MINT);
  if (usdcFree < usd + 0.5) throw new Error(`The bot wallet has ${usdcFree.toFixed(2)} USDC; send at least $${(usd + 1).toFixed(0)} of USDC to run the test.`);
  const sol = MAJORS.find((m) => m.symbol === "SOL")!;
  const ref1 = await coinbasePrice("SOL-USD");
  const buy = await liveBuy(settings, sol, usd);
  const ref2 = await coinbasePrice("SOL-USD");
  // Sell back what arrived (wrapped SOL is unwrapped by Jupiter, so sell exactly that amount).
  const sig2 = await jupiterSwap(settings, WSOL_MINT, USDC_MINT, BigInt(Math.floor(buy.qty * 1e9)), 100);
  const back = await getTransactionEffect(sig2, kp.publicKey, USDC_MINT);
  const usdcBack = Math.max(0, back?.tokenDelta ?? 0);
  const costUsdc = buy.usdcIn - usdcBack;
  const buySlip = slippagePct("buy", buy.usdcIn / buy.qty, ref1);
  const sellSlip = slippagePct("sell", usdcBack / buy.qty, ref2);
  const costPct = buy.usdcIn > 0 ? (costUsdc / buy.usdcIn) * 100 : 0;
  const ok = usdcBack > 0 && (buySlip ?? 0) < 0.3 && (sellSlip ?? 0) < 0.3;
  const verdict = ok
    ? `Passed: both swaps confirmed, round trip cost ${costPct.toFixed(2)}% ($${costUsdc.toFixed(4)}).`
    : usdcBack > 0
      ? `Swaps worked, but slippage is above the 0.3% plan limit (buy ${buySlip ?? "?"}%, sell ${sellSlip ?? "?"}%). Check the RPC and priority fee before a pilot.`
      : "The sell leg returned no USDC: check the wallet on Solscan.";
  await log("settings", `Live smoke test: $${buy.usdcIn.toFixed(2)} USDC → ${buy.qty.toFixed(6)} SOL → $${usdcBack.toFixed(2)} USDC; ${verdict}`, { payload: { signatures: [buy.signature, sig2], buySlip, sellSlip, costUsdc } });
  return { ok, usdcIn: buy.usdcIn, solReceived: buy.qty, usdcBack, costUsdc, costPct, buySlippagePct: buySlip, sellSlippagePct: sellSlip, signatures: [buy.signature, sig2], verdict };
}

/** Live trades and their paper twins, side by side (test plan Phase 4). */
export async function twinReport(): Promise<{ pairs: Array<{ coin: string; liveR: number | null; paperR: number | null; entryGapPct: number | null; liveExit: string | null; paperExit: string | null; openedAt: string }>; avgGapR: number | null }> {
  const rows = (await db.select().from(cryptoPositionsTable).where(eq(cryptoPositionsTable.strategy, MAJORS_STRATEGY))) as CryptoPosition[];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const rOf = (p: CryptoPosition) => {
    const m = p.meta as PosMeta;
    return p.status === "closed" && m.risk > 0 && p.entrySol > 0 ? (((p.solOut - p.entrySol) / p.entrySol) * p.entryPriceSol) / m.risk : null;
  };
  const pairs = rows
    .filter((p) => (p.meta as PosMeta | null)?.twinOf && byId.has((p.meta as PosMeta).twinOf!))
    .map((twin) => {
      const live = byId.get((twin.meta as PosMeta).twinOf!)!;
      return {
        coin: (twin.meta as PosMeta).coin,
        liveR: rOf(live),
        paperR: rOf(twin),
        entryGapPct: twin.entryPriceSol > 0 ? Math.round((live.entryPriceSol / twin.entryPriceSol - 1) * 10_000) / 100 : null,
        liveExit: live.exitReason,
        paperExit: twin.exitReason,
        openedAt: live.openedAt.toISOString(),
      };
    })
    .sort((a, b) => b.openedAt.localeCompare(a.openedAt));
  const closed = pairs.filter((p) => p.liveR !== null && p.paperR !== null);
  const avgGapR = closed.length ? closed.reduce((s, p) => s + (p.liveR! - p.paperR!), 0) / closed.length : null;
  return { pairs, avgGapR };
}
