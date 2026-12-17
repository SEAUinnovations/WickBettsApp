// The Tradovate bot: trades CME micro futures (MNQ, MES, MYM, MGC, SIL) on a
// Tradovate account, with signals computed on real futures bars from
// Databento. It doesn't grade its own lanes: it trades the playbooks the
// strategy pipeline has already proven on the index/metal CFDs (active
// lanes; demo also tests probation lanes), mapped to the matching micro.
// Everything else is the same as the GenesisFX bot: sessions + 90% rule,
// SMA / volume / market-context gates, risk % sizing, daily loss limit,
// weekly goal multiplier, trailing stop from the first profit, journal.

import { restoreFrom } from "./restoreOpen.js";
import { entryChecks } from "./entryChecks.js";
import { approvalChart } from "./approvalChart.js";
import { needsHuman, requestApproval, staleReason, waitFor } from "./tradeApprovals.js";
import { accountDayStart, accountTradingEquity } from "../capital.js";
import { deskCheck, syncAccount } from "../deskBus.js";
import { customSettings } from "./autoRisk.js";
import { RISK_PROFILES, floorRisk, laneQualifies, profileOf, type GateStats, type LaneGate } from "./riskProfile.js";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db, autotradeAccountsTable, autotradeStrategiesTable, autotradeTradesTable, type AutotradeAccount, type AutotradeStrategy } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { decryptSecret, encryptSecret } from "../../lib/secretBox.js";
import { closedBars, timeframeMs, type Bar } from "./strategy.js";
import { detectThesis } from "./patterns.js";
import { evaluateOrbRetest } from "./orb.js";
import { trailStop } from "./trailing.js";
import { mtfEntry, orbParams } from "./pipeline.js";
import { SMA_TFS, SMA_TF_MS, maConfluence, maSeries, maStateAt, smaGate, smaSettings } from "./sma.js";
import { volumeBlocks, volumeConfluence } from "./volume.js";
import { blackoutAt, contextVerdict, intermarketVeto, symbolView } from "./context.js";
import { inputsAt, latestContext } from "./contextAgents.js";
import { effectiveRiskPct, evaluatorFor } from "./execution.js";
import { checkEntry, dailyDrawdownPct, dailyLossBreached, utcDate } from "./risk.js";
import { LOSS_LIMIT_HALT, lossHaltExpired, OFF_SESSION_MIN_WINRATE, SESSION_LABEL, lossPeriodKey, lossPeriodLabel, sessionWindowStart, type SessionName } from "./sessions.js";
import { goalMultiplier, updateGoal } from "./goalsRunner.js";
import { RISK_LIMITS } from "./risk.js";
import type { CanonSymbol } from "./symbols.js";
import { FUTURES_ROOT, contractFor, futuresBars, lastFuturesPrice, startDatabento } from "./databento.js";
import { TradovateClient, contractsFor, toTick, type TvEnvironment, type TvPosition } from "./tradovate.js";
import { countTradesSince, logEvent, rulesOf } from "./runner.js";
import { strategyBasis, type TradeBasis } from "../tradeBasis.js";
import { edgeEngage, edgeScore, learnedWeights } from "./setupScore.js";
import { againstText, patternInputFor } from "./vision/visionAgent.js";
import { liveTrendGate } from "./htfTrendLive.js";
/** Target distance in points for an idea (its own, or the lane's reward:risk). */
const targetPtsFor = (idea: { targetDistance?: number | null }, stopPts: number, rr: number) => idea.targetDistance ?? stopPts * rr;

// ── Clients ─────────────────────────────────────────────────────────────────

const clients = new Map<string, { key: string; client: TradovateClient }>();

export function tradovateClientFor(acct: AutotradeAccount): TradovateClient {
  const oauth = !acct.apiKeyId;
  // Accounts from one Sign in with Tradovate share one client, so one token is renewed (once) for all of them.
  const group = oauth && (acct as { loginGroup?: string | null }).loginGroup ? `group:${(acct as { loginGroup?: string | null }).loginGroup}` : acct.id;
  const key = `${acct.environment}|${acct.email}|${acct.passwordCiphertext}|${acct.apiKeyId}|${acct.apiSecretCiphertext}|${oauth ? acct.sessionCiphertext : ""}`;
  const hit = clients.get(group);
  if (hit && hit.key === key) return hit.client;
  let token: { accessToken: string; expiresAt: number } | null = null;
  if (oauth) {
    if (!acct.sessionCiphertext) throw new Error("Signed out of Tradovate: tap Sign in with Tradovate on this account");
    try {
      token = JSON.parse(decryptSecret(acct.sessionCiphertext));
    } catch {
      throw new Error("Tradovate sign-in is unreadable: sign in again");
    }
  }
  const loginGroup = (acct as { loginGroup?: string | null }).loginGroup ?? null;
  const client = new TradovateClient({
    environment: acct.environment as TvEnvironment,
    username: acct.email,
    password: oauth ? "" : decryptSecret(acct.passwordCiphertext),
    cid: Number(acct.apiKeyId ?? 0),
    sec: acct.apiSecretCiphertext ? decryptSecret(acct.apiSecretCiphertext) : "",
    deviceId: `wickbetts-${loginGroup ?? acct.id}`,
    token,
    // Keep renewed OAuth tokens across restarts, on every account of this sign-in.
    onToken: oauth
      ? (t) => {
          const cipher = encryptSecret(JSON.stringify(t));
          void db
            .update(autotradeAccountsTable)
            .set({ sessionCiphertext: cipher, updatedAt: new Date() })
            .where(loginGroup ? eq((autotradeAccountsTable as any).loginGroup, loginGroup) : eq(autotradeAccountsTable.id, acct.id));
          // The rows now hold the new token; keep this client for them.
          const cur = clients.get(group);
          if (cur && cur.client === client) cur.key = `${acct.environment}|${acct.email}|${acct.passwordCiphertext}|${acct.apiKeyId}|${acct.apiSecretCiphertext}|${cipher}`;
        }
      : undefined,
  });
  clients.set(group, { key, client });
  return client;
}

export function forgetTradovateClient(id: string): void {
  clients.delete(id);
  // Shared sign-ins rebuild from the saved token on the next use.
  for (const k of [...clients.keys()]) if (k.startsWith("group:")) clients.delete(k);
}

// ── Open-trade tracking (trailing + journal) ───────────────────────────────

interface Tracked {
  laneId: string | null;
  symbol: CanonSymbol;
  contract: string;
  contractId: number;
  side: "buy" | "sell";
  qty: number;
  entry: number;
  risk: number;
  initialStop: number;
  stop: number;
  target: number;
  best: number;
  openedAt: number;
  why: string;
  /** The lane and its stat card behind the entry (tradeBasis.ts). */
  basis?: TradeBasis | null;
}
const tracked = new Map<string, Tracked>(); // `${acctId}:${contractId}`

/** The lane behind one open contract (key "<accountId>:<contractId>"). */
export function trackedTradovateInfo(key: string): { laneId: string | null; why: string; basis: TradeBasis | null } | null {
  const t = tracked.get(key);
  return t ? { laneId: t.laneId, why: t.why, basis: t.basis ?? null } : null;
}
const lastSignal = new Map<string, number>(); // `${acctId}:${laneId}` → bar time

// ── Open trades survive restarts (Dec 16) ────────────────────────────────────
// Tracked trades lived only in memory: after a deploy, open positions lost their
// trailing stop and their closes were never journaled (so learning never saw them).
// Saved on the account row (prop_state.tradovateOpen; Tradovate bot accounts don't
// use prop_state otherwise) and picked back up for positions still open at the broker.
const lastSaved = new Map<string, string>();

function trackedOf(accountId: string): Tracked[] {
  return [...tracked.entries()].filter(([k]) => k.startsWith(`${accountId}:`)).map(([, t]) => t);
}

function restoreTracked(acct: AutotradeAccount, positions: TvPosition[]): void {
  const saved = ((acct as { propState?: unknown }).propState as { tradovateOpen?: unknown } | null)?.tradovateOpen;
  const n = restoreFrom(saved, positions, acct.id, tracked);
  if (n) logger.info(`[tradovate] ${acct.label}: picked ${n} open trade${n === 1 ? "" : "s"} back up after a restart`);
}

async function saveTracked(acct: AutotradeAccount): Promise<void> {
  const open = trackedOf(acct.id);
  const json = JSON.stringify(open);
  if (lastSaved.get(acct.id) === json) return;
  const state = { ...(((acct as { propState?: unknown }).propState as Record<string, unknown> | null) ?? {}), tradovateOpen: open };
  await db.update(autotradeAccountsTable).set({ propState: state as any }).where(eq(autotradeAccountsTable.id, acct.id));
  (acct as { propState?: unknown }).propState = state;
  lastSaved.set(acct.id, json);
}
const playedTheses = new Map<string, number>();

/** Lanes this account trades: proven playbooks on symbols that have a CME micro. */
async function lanesFor(env: TvEnvironment, gate?: LaneGate): Promise<AutotradeStrategy[]> {
  const rows = (await db
    .select()
    .from(autotradeStrategiesTable)
    .where(and(eq(autotradeStrategiesTable.managed, true), eq(autotradeStrategiesTable.enabled, true), inArray(autotradeStrategiesTable.symbol, Object.keys(FUTURES_ROOT))))) as AutotradeStrategy[];
  // LIVE: only lanes the live account's grading approved, which includes the demo proof
  // (consistent and profitable real demo trades, pipeline.ts demoProof). Demo tests from any account.
  let pool = rows;
  if (env === "live") {
    const liveIds = new Set(((await db.select({ id: autotradeAccountsTable.id }).from(autotradeAccountsTable).where(eq(autotradeAccountsTable.environment, "live"))) as Array<{ id: string }>).map((a) => a.id));
    pool = rows.filter((l) => liveIds.has(l.accountId));
  }
  // A gated profile (aggressive) takes high-probability lanes only.
  const ok = pool.filter((l) => (gate ? laneQualifies(l.stage, l.stats as GateStats | null, gate).ok : l.stage === "active" || (env === "demo" && l.stage === "probation")));
  const seen = new Set<string>();
  return ok.filter((l) => {
    const k = `${l.playbook}|${l.symbol}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** SMA confluence on futures bars. */
const smaCache = new Map<string, { at: number; bars: Bar[] }>();
export async function smaConfluenceFutures(sym: CanonSymbol, nowMs: number) {
  const states = await Promise.all(
    SMA_TFS.map(async (tf) => {
      const len = SMA_TF_MS[tf];
      const k = `${sym}:${tf}`;
      const hit = smaCache.get(k);
      let bars = hit && nowMs - hit.at < Math.min(7_200_000, Math.max(120_000, len / 2)) ? hit.bars : null;
      if (!bars) {
        try {
          bars = await futuresBars(sym, len, nowMs - (tf === "1D" ? 170 : 115) * len, nowMs);
          smaCache.set(k, { at: nowMs, bars });
        } catch {
          bars = hit?.bars ?? [];
        }
      }
      return maStateAt(maSeries(tf, bars), nowMs);
    }),
  );
  return maConfluence(states);
}

// ── Tick ────────────────────────────────────────────────────────────────────

export async function tickTradovateAccount(acct: AutotradeAccount, now: Date, session: SessionName | null): Promise<void> {
  if (acct.environment === "live" && process.env.AUTOTRADE_ALLOW_LIVE !== "true") {
    throw new Error("Live account skipped: set AUTOTRADE_ALLOW_LIVE=true to trade live");
  }
  startDatabento();
  const client = tradovateClientFor(acct);
  const rules = rulesOf(acct);
  const accountId = Number(acct.brokerAccountId);

  const broker = await client.getEquity(accountId);
  if (broker.equity === null) throw new Error("Could not read account equity from Tradovate");
  // Demo accounts with starting capital (e.g. $500) size and pace from that, not the broker's demo balance.
  const equity = await accountTradingEquity(acct, broker.equity, broker.openPnl);
  // Loss limit per trading session (see runner.ts): a new session starts it fresh.
  const today = lossPeriodKey(now);
  if (lossHaltExpired(acct.haltedReason, (acct as { haltedAt?: Date | null }).haltedAt, now)) {
    await db.update(autotradeAccountsTable).set({ haltedReason: null, haltedAt: null } as any).where(eq(autotradeAccountsTable.id, acct.id));
    await logEvent({ accountId: acct.id, kind: "resume", message: `New ${lossPeriodLabel(now)}: the loss limit starts fresh, halt lifted` });
    acct.haltedReason = null;
  }
  // Same-session capital resets start the period at the reset amount (capitalMath.dayStartFor).
  const dayStartEquity = await accountDayStart(acct, today, equity);
  await db
    .update(autotradeAccountsTable)
    .set({ dayStartDate: today, dayStartEquity, lastEquity: equity, lastTickAt: now, lastError: null })
    .where(eq(autotradeAccountsTable.id, acct.id));

  let positions = await client.getPositions(accountId);
  // Tell the desk bus what this account holds (MNQZ6 → NAS100 etc.).
  try {
    const held: Array<{ symbol: string; dir: "long" | "short" }> = [];
    for (const p of positions.filter((x) => x.netPos !== 0)) {
      const name = await client.contractName(p.contractId);
      const sym = Object.entries(FUTURES_ROOT).find(([, f]) => name.startsWith(f!.root))?.[0];
      if (sym) held.push({ symbol: sym, dir: p.netPos > 0 ? "long" : "short" });
    }
    syncAccount("tradovate", acct.id, acct.environment === "live", held);
  } catch {
    /* desk view only; trading continues */
  }
  // After a restart: pick the bot's own open trades back up (trailing, journaling, the lane card).
  restoreTracked(acct, positions);
  await manageOpen(acct, client, positions);
  await saveTracked(acct);

  if (!acct.haltedReason && dailyLossBreached(rules, equity, dayStartEquity)) {
    const dd = dailyDrawdownPct(equity, dayStartEquity).toFixed(2);
    await flattenTradovate(acct, `Session loss limit hit: down ${dd}% this ${lossPeriodLabel(now)} (limit ${rules.maxDailyLossPct}%)`);
    return;
  }
  if (acct.haltedReason) return;

  await updateGoal(acct, equity, rules.maxDailyLossPct, now, (e) => logEvent(e)).catch(() => undefined);

  const lanes = await lanesFor(acct.environment as TvEnvironment, RISK_PROFILES[profileOf((acct as { riskProfile?: string }).riskProfile)].laneGate);
  const nowMs = now.getTime();
  let tradesToday = 0;
  // Orders this session (counted for the status line; no cap).
  let sessionTrades = await countTradesSince(acct.id, sessionWindowStart(now));
  const placed = new Set<string>();
  for (const lane of lanes) {
    try {
      const did = await tickLane(acct, client, lane, { now, nowMs, equity, dayStartEquity, positions, tradesToday, sessionTrades, session, placed, rules });
      if (did) {
        tradesToday++;
        sessionTrades++;
        positions = await client.getPositions(accountId);
        await saveTracked(acct);
      }
    } catch (err) {
      logger.warn(`[tradovate] ${acct.label} ${lane.symbol} ${lane.playbook}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

async function tickLane(
  acct: AutotradeAccount,
  client: TradovateClient,
  lane: AutotradeStrategy,
  ctx: { now: Date; nowMs: number; equity: number; dayStartEquity: number; positions: TvPosition[]; tradesToday: number; sessionTrades: number; session: SessionName | null; placed: Set<string>; rules: ReturnType<typeof rulesOf> },
): Promise<boolean> {
  const sym = lane.symbol as CanonSymbol;
  const fut = FUTURES_ROOT[sym];
  if (!fut) return false;
  const tfMs = timeframeMs(lane.timeframe);
  if (!tfMs) return false;
  const params = (lane.params as Record<string, unknown> | null) ?? {};
  const { nowMs } = ctx;

  let evaluate: (b: Bar[]) => ReturnType<ReturnType<typeof evaluatorFor>["evaluate"]>;
  let window = 200;
  if (lane.type === "mtf_pattern") {
    const thesisTf = String(params.thesisTf ?? "1H");
    const htfMs = timeframeMs(thesisTf) ?? 3_600_000;
    const htf = closedBars(await futuresBars(sym, htfMs, nowMs - 320 * htfMs, nowMs), htfMs, nowMs);
    const thesis = detectThesis(htf.slice(-300), htfMs);
    const entry = params.entry === "orb" ? "orb" : "bos";
    const orbMinutes = Number(params.orbMinutes) || undefined;
    evaluate = (ltf) => (thesis ? mtfEntry(thesis, ltf, entry, sym, orbMinutes) : null);
  } else if (lane.type === "orb_retest") {
    window = 150;
    evaluate = (b) => evaluateOrbRetest(b, sym, orbParams(Number(params.orbMinutes) || 15));
  } else {
    const ev = evaluatorFor(lane);
    window = ev.window;
    evaluate = ev.evaluate;
  }
  const bars = await futuresBars(sym, tfMs, nowMs - (window + 20) * tfMs * 2, nowMs);
  const closed = closedBars(bars, tfMs, nowMs).slice(-window);
  const idea = evaluate(closed);
  if (!idea) return false;

  const sigKey = `${acct.id}:${lane.id}`;
  if ((lastSignal.get(sigKey) ?? 0) >= idea.barTime) return false;
  lastSignal.set(sigKey, idea.barTime);
  if (lane.type === "mtf_pattern") {
    const k = `${acct.id}:${lane.id}:${idea.reason.slice(0, 80)}`;
    if (playedTheses.has(k)) return false;
    playedTheses.set(k, nowMs);
  }
  if (nowMs - (idea.barTime + tfMs) > tfMs) return false; // stale (restart/outage)

  const base = { accountId: acct.id, strategyId: lane.id, symbol: sym, side: idea.side };
  const contract = contractFor(fut.root);
  if (!contract) {
    await logEvent({ ...base, kind: "risk_block", message: `${fut.root}: no front contract from Databento yet` });
    return false;
  }
  await logEvent({ ...base, kind: "signal", message: `[${contract}] ${idea.reason}`, entryPrice: idea.referencePrice });

  // Sessions: outside NY/Asia only 90%+ lanes trade; the rest become suggestions.
  if (ctx.session === null) {
    const wr = Number((lane.stats as { winRate?: number } | null)?.winRate ?? 0);
    if (!(wr >= OFF_SESSION_MIN_WINRATE)) {
      await logEvent({ ...base, kind: "suggestion", message: `Off-session suggestion on ${contract}: ${idea.side.toUpperCase()} ~${idea.referencePrice}, stop distance ${idea.stopDistance.toFixed(2)} pts. ${idea.reason}` });
      return false;
    }
  }

  const desk = deskCheck({ bot: "tradovate", accountId: acct.id, live: acct.environment === "live", symbol: sym, dir: idea.side === "buy" ? "long" : "short" });
  if (!desk.ok) {
    await logEvent({ ...base, kind: "risk_block", message: desk.reason });
    return false;
  }
  // No trades-per-session cap (owner, Dec 16): scalping lanes may need many entries; the daily loss limit guards the downside.
  const contractId = await client.contractId(contract);
  const onSymbol = ctx.positions.filter((p) => p.contractId === contractId).length + (ctx.placed.has(contract) ? 1 : 0);
  const riskPct = Math.min(effectiveRiskPct(acct, lane, ctx.equity) * goalMultiplier(acct.id), RISK_LIMITS.maxRiskPerTradePct);
  const verdict = checkEntry({ ...ctx.rules, riskPerTradePct: riskPct }, { equity: ctx.equity, dayStartEquity: ctx.dayStartEquity, openPositions: ctx.positions.length, openPositionsOnSymbol: onSymbol, tradesToday: ctx.tradesToday, halted: !!acct.haltedReason }, ctx.now, { trades247: false, ignoreHours: true });
  if (!verdict.ok) {
    await logEvent({ ...base, kind: "risk_block", message: verdict.reason });
    return false;
  }

  const smaCfg = smaSettings(lane.params);
  let smaTagLive: boolean | null = null;
  if (smaCfg.enabled && lane.type !== "mtf_pattern") {
    const v = smaGate(await smaConfluenceFutures(sym, nowMs), idea.side, smaCfg.minScore);
    if (!v.ok) {
      await logEvent({ ...base, kind: "risk_block", message: v.reason });
      return false;
    }
    smaTagLive = true;
  }
  const vol = volumeConfluence(closed, idea.side);
  const vb = volumeBlocks(vol);
  if (vb) {
    await logEvent({ ...base, kind: "risk_block", message: vb });
    return false;
  }
  const laneStats = lane.stats as { winRate?: number; avgR?: number } | null;
  const prof = RISK_PROFILES[profileOf((acct as { riskProfile?: string }).riskProfile)];
  // The checks every futures bot shares (entryChecks.ts): aggressive's lane gate, proven
  // confluences, mixed lanes, the 1H trend, chart patterns and the setup-edge equation.
  const ec = await entryChecks({
    symbol: sym,
    side: idea.side,
    bars: closed,
    tfMs,
    nowMs,
    trendKey: `fut:${sym}`,
    fetch1h: (from, to) => futuresBars(sym, 3_600_000, from, to),
    lane,
    profile: prof,
    rr: targetPtsFor(idea, idea.stopDistance, lane.rewardRiskRatio) / idea.stopDistance,
    sma: smaTagLive,
    inSession: ctx.session !== null,
  });
  if (!ec.ok) {
    await logEvent({ ...base, kind: "risk_block", message: ec.reason });
    return false;
  }
  const edge = ec.edge;
  let sizeMult = 1;
  const snap = latestContext();
  if (lane.useMarketContext && snap) {
    const inputs = inputsAt(snap, nowMs);
    const hard = intermarketVeto(sym, idea.side, inputs.intermarket);
    if (hard) {
      await logEvent({ ...base, kind: "risk_block", message: hard });
      return false;
    }
    const cv = contextVerdict(symbolView(sym, inputs), idea.side, blackoutAt(nowMs, snap.events, sym));
    if (!cv.ok) {
      await logEvent({ ...base, kind: "risk_block", message: cv.reason });
      return false;
    }
    // Aggressive waits for a setup the market context fully backs, instead of taking it smaller.
    if (prof.requireFullContext && cv.sizeMultiplier < 1) {
      await logEvent({ ...base, kind: "risk_block", message: `Aggressive takes full-conviction setups only; market context only partly agrees (${cv.reason})` });
      return false;
    }
    sizeMult = cv.sizeMultiplier;
  }

  // Size in whole micro contracts: risk $ / (stop points × $ per point).
  const last = lastFuturesPrice(sym)?.price ?? closed.at(-1)!.c;
  const stopPts = Math.max(idea.stopDistance, fut.tick * 4);
  // A risk you set yourself isn't raised to the profile's floor (autoRisk.ts customSettings).
  const ownRisk = customSettings(acct as typeof acct & { riskPerTradeAmount?: number | null }, RISK_PROFILES[profileOf((acct as { riskProfile?: string }).riskProfile)]).riskPct;
  sizeMult = floorRisk(riskPct * sizeMult, (acct as { riskProfile?: string }).riskProfile, RISK_LIMITS.maxRiskPerTradePct, ownRisk) / riskPct;
  const qty = contractsFor(ctx.equity * (riskPct * sizeMult) / 100, stopPts, fut.pointValue, Math.max(1, Math.floor(ctx.rules.maxLotsPerOrder)));
  if (qty < 1) {
    await logEvent({ ...base, kind: "risk_block", message: `1 ${contract} risks $${(stopPts * fut.pointValue).toFixed(0)}, over the ${(riskPct * sizeMult).toFixed(2)}% budget ($${((ctx.equity * riskPct * sizeMult) / 100).toFixed(0)})` });
    return false;
  }
  const targetPts = idea.targetDistance ?? stopPts * lane.rewardRiskRatio;
  const dir = idea.side === "buy" ? 1 : -1;
  const stop = toTick(last - dir * stopPts, fut.tick);
  const target = toTick(last + dir * targetPts, fut.tick);
  const placeNow = async (extraNote = ""): Promise<boolean> => {
    try {
      const r = await client.placeBracket({ accountId: Number(acct.brokerAccountId), accountSpec: acct.brokerAccNum, contract, side: idea.side, qty, stop, target });
      const basis = strategyBasis(lane, idea.reason);
      tracked.set(`${acct.id}:${contractId}`, { laneId: lane.id, symbol: sym, contract, contractId, side: idea.side, qty, entry: last, risk: stopPts, initialStop: stop, stop, target, best: last, openedAt: nowMs, why: idea.reason, basis });
      ctx.placed.add(contract);
      await logEvent({
        ...base,
        kind: "order_placed",
        lots: qty,
        entryPrice: last,
        stopLoss: stop,
        takeProfit: target,
        brokerOrderId: r.orderId !== null ? String(r.orderId) : null,
        message: `${idea.side.toUpperCase()} ${qty} ${contract} @ ~${last}, stop ${stop}, target ${target}, risking ~$${(qty * stopPts * fut.pointValue).toFixed(0)}; ${vol.note}; ${edge.note}${extraNote}`,
        payload: { order: r.raw, basis } as any,
      });
      return true;
    } catch (err) {
      await logEvent({ ...base, kind: "order_failed", lots: qty, entryPrice: last, stopLoss: stop, takeProfit: target, message: err instanceof Error ? err.message : String(err) });
      return false;
    }
  };

  // LIVE + a proven lane that wins under 40% of the time: ask a human first (tradeApprovals.ts).
  if (needsHuman(acct.environment === "live", laneStats?.winRate)) {
    const snapshot = await approvalChart(closed, { symbol: contract, side: idea.side, entry: last, stop, target, lane: strategyBasis(lane).title, tfLabel: lane.timeframe, why: idea.reason }).catch(() => null);
    const req = requestApproval(
      `${lane.id}:${idea.barTime}`,
      {
        bot: "tradovate",
        accountId: acct.id,
        accountLabel: acct.label,
        symbol: contract,
        side: idea.side,
        size: qty,
        entry: last,
        stop,
        target,
        riskAmount: qty * stopPts * fut.pointValue,
        currency: "USD",
        lane: strategyBasis(lane).title,
        laneWinRate: laneStats!.winRate!,
        laneAvgR: (laneStats as { avgR?: number } | null)?.avgR ?? null,
        edgeP: edge.p,
        edgeEv: edge.ev,
        why: idea.reason,
        expiresAt: Date.now() + waitFor(tfMs),
      },
      async () => {
        const px = lastFuturesPrice(sym)?.price ?? last;
        const stale = staleReason({ side: idea.side, entry: last, stop, target }, px);
        if (stale) throw new Error(`Not placed: ${stale}`);
        if (tracked.has(`${acct.id}:${contractId}`)) throw new Error(`Not placed: a ${contract} position is already open`);
        const ok = await placeNow("; approved by you");
        if (!ok) throw new Error("The broker rejected the order (see the bot log)");
        return `Placed ${idea.side.toUpperCase()} ${qty} ${contract} @ ~${px}`;
      },
      snapshot,
    );
    if (req) await logEvent({ ...base, kind: "suggestion", entryPrice: last, stopLoss: stop, takeProfit: target, lots: qty, message: `Waiting for your approval (LIVE): ${Math.round(laneStats!.winRate! * 100)}% win-rate lane; ${edge.note}. Expires in ${Math.round(waitFor(tfMs) / 60_000)} min.` });
    return false;
  }
  return placeNow();
}

/** Trail stops on open trades from the first profit; journal the ones that closed. */
async function manageOpen(acct: AutotradeAccount, client: TradovateClient, positions: TvPosition[]): Promise<void> {
  const accountId = Number(acct.brokerAccountId);
  const open = new Set(positions.map((p) => `${acct.id}:${p.contractId}`));
  for (const [k, t] of tracked) {
    if (!k.startsWith(`${acct.id}:`)) continue;
    const f = FUTURES_ROOT[t.symbol]!;
    const px = lastFuturesPrice(t.symbol)?.price ?? null;
    if (!open.has(k)) {
      tracked.delete(k);
      const exit = px ?? t.stop;
      const dir = t.side === "buy" ? 1 : -1;
      const pnl = (exit - t.entry) * dir * t.qty * f.pointValue;
      const reason = Math.abs(exit - t.target) <= f.tick * 4 ? "target" : t.stop !== t.initialStop ? "trail" : Math.abs(exit - t.stop) <= f.tick * 8 ? "stop" : "closed";
      try {
        await db.insert(autotradeTradesTable).values({
          id: randomUUID(),
          accountId: acct.id,
          strategyId: t.laneId,
          positionId: String(t.contractId),
          symbol: t.symbol,
          side: t.side,
          lots: t.qty,
          entryPrice: t.entry,
          stopLoss: t.initialStop,
          takeProfit: t.target,
          exitPrice: exit,
          risk: t.risk * t.qty * f.pointValue,
          pnl,
          currency: "USD",
          exitReason: reason,
          estimated: true,
          why: `[${t.contract}] ${t.why}`,
          ...(t.basis ? { meta: { basis: t.basis } } : {}),
          openedAt: new Date(t.openedAt),
          closedAt: new Date(),
        } as any);
      } catch (err) {
        logger.warn(`[tradovate] journal: ${err instanceof Error ? err.message : String(err)}`);
      }
      await logEvent({ accountId: acct.id, strategyId: t.laneId, symbol: t.symbol, side: t.side, kind: "position_closed", message: `${t.contract} closed (${reason}) ~${exit.toFixed(2)}, ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)} (estimated from the last price)` });
      continue;
    }
    if (px === null) continue;
    t.best = t.side === "buy" ? Math.max(t.best, px) : Math.min(t.best, px);
    const next = trailStop(t.side, t.entry, t.risk, t.best, t.stop, Math.abs(t.target - t.entry));
    if (next === null) continue;
    const ns = toTick(next, f.tick);
    if (ns === t.stop) continue;
    try {
      const w = await client.workingStop(accountId, t.contractId);
      if (!w) continue;
      await client.moveStop(w.id, w.qty, ns);
      t.stop = ns;
      await logEvent({ accountId: acct.id, strategyId: t.laneId, symbol: t.symbol, side: t.side, kind: "trail", message: `${t.contract} stop trailed to ${ns}` });
    } catch (err) {
      logger.warn(`[tradovate] trail ${t.contract}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export async function flattenTradovate(acct: AutotradeAccount, reason: string): Promise<void> {
  await db.update(autotradeAccountsTable).set({ haltedReason: reason, haltedAt: new Date(), updatedAt: new Date() }).where(eq(autotradeAccountsTable.id, acct.id));
  await logEvent({ accountId: acct.id, kind: "halt", message: reason });
  const client = tradovateClientFor(acct);
  const accountId = Number(acct.brokerAccountId);
  for (const p of await client.getPositions(accountId)) {
    try {
      await client.closePosition(accountId, p.contractId);
    } catch (err) {
      await logEvent({ accountId: acct.id, kind: "error", message: `close-all failed on contract ${p.contractId}: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  await logEvent({ accountId: acct.id, kind: "flatten", message: "All Tradovate positions closed" });
}
