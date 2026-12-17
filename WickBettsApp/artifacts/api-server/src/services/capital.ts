// Starting capital for demo / paper trading (e.g. $500 for every bot).
//
// The broker demos (TradeLocker, Tradovate), the crypto paper wallet and the
// Alpaca paper account each hold their own balance. Once capital is set, each
// demo bot ignores that balance for sizing and works from its own account:
//
//   equity = start + realized P&L of trades opened since the reset + open P&L
//
// Sizing (10% risk etc.), the daily loss limit and the goal pacing all use that
// equity, so a $500 start behaves like a real $500 account: when even the
// smallest size risks more than the budget, the trade is skipped and the skip
// is counted (the balances panel shows it; lanes learn from what they could
// actually take). Live accounts never use this (they have their own optional
// bot balance on the account: liveCapitalUsd, set per account in the app), and a reset never touches the
// options live-unlock record: that is judged on the paper trades themselves
// (last 7 days, options/liveReadiness.ts), which a reset neither deletes nor filters.

import { and, eq, gte, inArray, sql } from "drizzle-orm";
import {
  autotradeAccountsTable,
  autotradeEventsTable,
  autotradeGoalsTable,
  autotradeTradesTable,
  cryptoPositionsTable,
  db,
  optionPaperTradesTable,
  paperCapitalTable,
  type AutotradeAccount,
  type PaperCapital,
} from "../lib/db.js";
import { randomUUID } from "node:crypto";
import { logger } from "../lib/logger.js";
import { lossPeriodKey } from "./autotrade/sessions.js";

export const DEFAULT_START_USD = 500;

export type CapitalKey = `account:${string}` | "pumpfun" | "optionslab";
export const accountKey = (id: string): CapitalKey => `account:${id}`;

import { capitalEquity, dayStartFor, isSizeSkip, liveTradingEquity, optionsEntryBudget, parseLiveCapital } from "./capitalMath.js";
export { capitalEquity, dayStartFor, isSizeSkip, liveTradingEquity, optionsEntryBudget, parseLiveCapital };

const cache = new Map<string, { at: number; row: PaperCapital | null }>();

export async function capitalRow(key: CapitalKey): Promise<PaperCapital | null> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 30_000) return hit.row;
  const [row] = (await db.select().from(paperCapitalTable).where(eq(paperCapitalTable.id, key))) as PaperCapital[];
  cache.set(key, { at: Date.now(), row: row ?? null });
  return row ?? null;
}

async function remember(key: CapitalKey, lastEquity: number, brokerEquity: number | null): Promise<void> {
  await db.update(paperCapitalTable).set({ lastEquity, brokerEquity, updatedAt: new Date() }).where(eq(paperCapitalTable.id, key)).catch(() => undefined);
}

/**
 * Equity a demo account trades with: its capital account when one is set,
 * else the broker's figure. openPnl = the broker's open P&L (equity − balance).
 */
export async function accountTradingEquity(
  acct: Pick<AutotradeAccount, "id" | "environment"> & Partial<Pick<AutotradeAccount, "liveCapitalUsd" | "liveCapitalSetAt">>,
  brokerEquity: number,
  openPnl: number | null,
): Promise<number> {
  // LIVE: the broker's real cash plus open P&L, always. No typed "bot balance", no deposit
  // figure: risk, the session loss limit and goals follow what the account actually holds (Dec 15).
  if (acct.environment === "live") return brokerEquity;
  const row = await capitalRow(accountKey(acct.id));
  if (!row) return brokerEquity;
  const [r] = (await db
    .select({ pnl: sql<number>`coalesce(sum(${autotradeTradesTable.pnl}), 0)` })
    .from(autotradeTradesTable)
    .where(and(eq(autotradeTradesTable.accountId, acct.id), gte(autotradeTradesTable.openedAt, row.resetAt)))) as Array<{ pnl: number }>;
  const eqUsd = capitalEquity(row.startUsd, Number(r?.pnl ?? 0), openPnl ?? 0);
  await remember(accountKey(acct.id), eqUsd, brokerEquity);
  return eqUsd;
}

/** The day's starting equity for a demo account, safe across a same-day capital reset. */
export async function accountDayStart(acct: Pick<AutotradeAccount, "id" | "environment" | "dayStartEquity" | "dayStartDate">, today: string, equity: number): Promise<number> {
  const row = acct.environment === "live" ? null : await capitalRow(accountKey(acct.id));
  return dayStartFor({ today, equity, accountDayStart: acct.dayStartEquity, accountDayStartDate: acct.dayStartDate, capital: row ? { startUsd: row.startUsd, resetDate: lossPeriodKey(row.resetAt) } : null });
}

/**
 * Clears a false daily-loss halt caused by a capital reset: a demo account
 * halted within 10 minutes of its reset with an impossible 80%+ "loss" (the
 * old broker balance compared with the new starting capital). Real halts are
 * left alone. Returns the accounts cleared.
 */
export async function clearResetHalts(): Promise<string[]> {
  const accounts = ((await db.select().from(autotradeAccountsTable)) as AutotradeAccount[]).filter((a) => a.environment !== "live" && a.haltedReason);
  const cleared: string[] = [];
  for (const a of accounts) {
    const m = /(?:Session|Daily) loss limit hit: down ([\d.]+)%/.exec(a.haltedReason ?? "");
    const row = await capitalRow(accountKey(a.id));
    const haltedAt = (a as { haltedAt?: Date | null }).haltedAt ?? null;
    if (!m || Number(m[1]) < 80 || !row || !haltedAt || haltedAt.getTime() - row.resetAt.getTime() > 10 * 60_000 || haltedAt.getTime() < row.resetAt.getTime()) continue;
    await db.update(autotradeAccountsTable).set({ haltedReason: null, haltedAt: null, dayStartEquity: row.startUsd, updatedAt: new Date() }).where(eq(autotradeAccountsTable.id, a.id));
    cleared.push(a.label);
  }
  if (cleared.length) logger.info(`[capital] cleared the false daily-loss halt from the capital reset on: ${cleared.join(", ")}`);
  return cleared;
}

/** Crypto paper wallet: SOL to start from and the reset time, when capital is set. */
export async function cryptoPaperCapital(): Promise<{ startSol: number; since: Date; startUsd: number; solUsd: number } | null> {
  const row = await capitalRow("pumpfun");
  const solUsd = Number((row?.meta as { solUsd?: number } | null)?.solUsd);
  if (!row || !(solUsd > 0)) return null;
  return { startSol: row.startUsd / solUsd, since: row.resetAt, startUsd: row.startUsd, solUsd };
}

/** Options lab account: equity (start + closed P&L since reset) and what's tied up in open contracts. */
export async function optionsCapital(): Promise<{ startUsd: number; equity: number; openCost: number; since: Date } | null> {
  const row = await capitalRow("optionslab");
  if (!row) return null;
  const trades = (await db
    .select({ status: optionPaperTradesTable.status, pnlUsd: optionPaperTradesTable.pnlUsd, entryPrice: optionPaperTradesTable.entryPrice, qty: optionPaperTradesTable.qty })
    .from(optionPaperTradesTable)
    .where(and(gte(optionPaperTradesTable.openedAt, row.resetAt), inArray(optionPaperTradesTable.status, ["open", "closed"])))) as Array<{ status: string; pnlUsd: number | null; entryPrice: number | null; qty: number }>;
  const realized = trades.filter((t) => t.status === "closed").reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
  const openCost = trades.filter((t) => t.status === "open").reduce((a, t) => a + (t.entryPrice ?? 0) * 100 * t.qty, 0);
  const equity = capitalEquity(row.startUsd, realized, 0);
  await remember("optionslab", equity, null);
  return { startUsd: row.startUsd, equity, openCost, since: row.resetAt };
}

/** Every demo / paper capital account there can be: each demo broker account, the crypto wallet, the options lab. */
async function allDemoKeys(): Promise<{ keys: CapitalKey[]; accounts: AutotradeAccount[] }> {
  const accounts = ((await db.select().from(autotradeAccountsTable)) as AutotradeAccount[]).filter((a) => a.environment !== "live");
  return { keys: [...accounts.map((a) => accountKey(a.id)), "pumpfun", "optionslab"], accounts };
}

/**
 * Reset demo / paper bots to startUsd from now: every one, or only `only` (owner, Dec 17:
 * each demo starts and resets on its own, at its own amount and time). The day's start and
 * this period's goal are rebased so the daily loss limit and the goal % carry over.
 */
export async function resetCapital(startUsd: number, solUsd: number | null, only?: string[]): Promise<CapitalKey[]> {
  if (!(startUsd >= 50 && startUsd <= 1_000_000)) throw new Error("Starting capital must be $50 – $1,000,000");
  const now = new Date();
  const all = await allDemoKeys();
  const unknown = (only ?? []).filter((k) => !all.keys.includes(k as CapitalKey));
  if (unknown.length) throw new Error(`Not a demo / paper bot: ${unknown.join(", ")}`);
  const keys: CapitalKey[] = only?.length ? all.keys.filter((k) => only.includes(k)) : all.keys;
  const accounts = all.accounts.filter((a) => keys.includes(accountKey(a.id)));
  for (const key of keys) {
    const meta = key === "pumpfun" ? { solUsd } : null;
    await db
      .insert(paperCapitalTable)
      .values({ id: key, startUsd, resetAt: now, lastEquity: startUsd, meta: meta as any, updatedAt: now })
      .onConflictDoUpdate({ target: paperCapitalTable.id, set: { startUsd, resetAt: now, lastEquity: startUsd, meta: meta as any, updatedAt: now } });
    cache.delete(key);
  }
  const today = lossPeriodKey(now);
  for (const a of accounts) {
    await db.update(autotradeAccountsTable).set({ dayStartDate: today, dayStartEquity: startUsd, lastEquity: startUsd }).where(eq(autotradeAccountsTable.id, a.id));
    // Keep the goal's % of the account: a $1,000 goal on $12,800 becomes ~$39 on $500.
    const goals = (await db.select().from(autotradeGoalsTable).where(eq(autotradeGoalsTable.accountId, a.id))) as Array<{ id: string; targetUsd: number; startEquity: number | null }>;
    for (const g of goals) {
      const base = g.startEquity && g.startEquity > 0 ? g.startEquity : a.lastEquity && a.lastEquity > 0 ? a.lastEquity : null;
      const target = base ? Math.max(1, Math.round(((g.targetUsd * startUsd) / base) * 100) / 100) : g.targetUsd;
      await db.update(autotradeGoalsTable).set({ startEquity: startUsd, targetUsd: target, updatedAt: now }).where(eq(autotradeGoalsTable.id, g.id));
    }
  }
  for (const a of accounts) {
    await db.insert(autotradeEventsTable).values({ id: randomUUID(), accountId: a.id, kind: "settings", message: `Demo balance reset to $${startUsd}` } as any).catch(() => undefined);
  }
  logger.info(`[capital] demo / paper bots reset to $${startUsd} (${keys.length} accounts${only?.length ? `: ${keys.join(", ")}` : ""})`);
  return keys;
}

/**
 * Adds money to one demo / paper bot without starting it over (owner, Dec 17): its trades,
 * P&L and reset date stay; the start, its equity and the session's start move up by the
 * amount, so the top-up never shows as profit or trips the loss limit. A negative amount
 * takes money out (never below $50).
 */
export async function addCapital(key: string, amountUsd: number): Promise<{ startUsd: number; equityUsd: number }> {
  if (!Number.isFinite(amountUsd) || amountUsd === 0 || Math.abs(amountUsd) > 1_000_000) throw new Error("Amount must be a non-zero number up to $1,000,000");
  const all = await allDemoKeys();
  if (!all.keys.includes(key as CapitalKey)) throw new Error(`Not a demo / paper bot: ${key}`);
  const row = await capitalRow(key as CapitalKey);
  if (!row) throw new Error("This bot has no demo balance yet: reset it to a starting amount first");
  const startUsd = Math.round((row.startUsd + amountUsd) * 100) / 100;
  const equityUsd = Math.round(((row.lastEquity ?? row.startUsd) + amountUsd) * 100) / 100;
  if (startUsd < 50 || equityUsd < 50) throw new Error("A demo balance can't go below $50");
  const now = new Date();
  await db.update(paperCapitalTable).set({ startUsd, lastEquity: equityUsd, updatedAt: now }).where(eq(paperCapitalTable.id, key));
  cache.delete(key);
  const acct = all.accounts.find((a) => accountKey(a.id) === key);
  if (acct) {
    const dayStart = acct.dayStartEquity !== null && acct.dayStartEquity !== undefined ? acct.dayStartEquity + amountUsd : equityUsd;
    await db.update(autotradeAccountsTable).set({ dayStartEquity: Math.round(dayStart * 100) / 100, lastEquity: equityUsd, updatedAt: now }).where(eq(autotradeAccountsTable.id, acct.id));
    await db.insert(autotradeEventsTable).values({ id: randomUUID(), accountId: acct.id, kind: "cash_flow", message: `Demo balance ${amountUsd > 0 ? "topped up" : "reduced"} by $${Math.abs(amountUsd)} (now starts from $${startUsd}); not counted as profit or loss` } as any).catch(() => undefined);
  }
  logger.info(`[capital] ${key} ${amountUsd > 0 ? "+" : ""}${amountUsd} → start $${startUsd}`);
  return { startUsd, equityUsd };
}

export interface BalanceRow {
  key: CapitalKey;
  bot: "genesisfx" | "tradovate" | "pumpfun" | "optionslab";
  label: string;
  startUsd: number;
  equityUsd: number | null;
  pnlUsd: number | null;
  pnlPct: number | null;
  brokerEquityUsd: number | null;
  trades: number;
  sizeSkips: number;
  resetAt: string;
  note: string;
}

/** Everything the balances panel shows, one row per demo / paper bot. */
export async function balances(): Promise<{ startUsd: number | null; rows: BalanceRow[] }> {
  const caps = (await db.select().from(paperCapitalTable)) as PaperCapital[];
  if (!caps.length) return { startUsd: null, rows: [] };
  const accounts = (await db.select().from(autotradeAccountsTable)) as AutotradeAccount[];
  const rows: BalanceRow[] = [];
  for (const c of caps) {
    const pnl = c.lastEquity !== null ? c.lastEquity - c.startUsd : null;
    const base = { key: c.id as CapitalKey, startUsd: c.startUsd, equityUsd: c.lastEquity, pnlUsd: pnl, pnlPct: pnl !== null ? (pnl / c.startUsd) * 100 : null, resetAt: c.resetAt.toISOString() };
    if (c.id.startsWith("account:")) {
      const a = accounts.find((x) => `account:${x.id}` === c.id);
      if (!a || a.environment === "live") continue;
      const [t] = (await db.select({ n: sql<number>`count(*)` }).from(autotradeTradesTable).where(and(eq(autotradeTradesTable.accountId, a.id), gte(autotradeTradesTable.openedAt, c.resetAt)))) as Array<{ n: number }>;
      const blocks = (await db.select({ message: autotradeEventsTable.message }).from(autotradeEventsTable).where(and(eq(autotradeEventsTable.accountId, a.id), eq(autotradeEventsTable.kind, "risk_block"), gte(autotradeEventsTable.createdAt, c.resetAt)))) as Array<{ message: string }>;
      const skips = blocks.filter((b) => isSizeSkip(b.message)).length;
      const tradovate = a.provider === "tradovate";
      rows.push({
        ...base,
        bot: tradovate ? "tradovate" : "genesisfx",
        label: `${a.propFirm ? "Prop bot" : tradovate ? "Futures · Tradovate" : "Futures"} · ${a.label}`,
        brokerEquityUsd: c.brokerEquity,
        trades: Number(t?.n ?? 0),
        sizeSkips: skips,
        note: skips ? `${skips} setup${skips === 1 ? "" : "s"} skipped: the smallest size risked more than this account allows` : "",
      });
    } else if (c.id === "pumpfun") {
      const pos = (await db.select({ status: cryptoPositionsTable.status, solOut: cryptoPositionsTable.solOut, entrySol: cryptoPositionsTable.entrySol, lastPriceSol: cryptoPositionsTable.lastPriceSol, tokens: cryptoPositionsTable.tokens }).from(cryptoPositionsTable).where(and(eq(cryptoPositionsTable.mode, "paper"), gte(cryptoPositionsTable.openedAt, c.resetAt)))) as Array<{ status: string; solOut: number; entrySol: number; lastPriceSol: number | null; tokens: number | null }>;
      const solUsd = Number((c.meta as { solUsd?: number } | null)?.solUsd) || null;
      const pnlSol = pos.reduce((a, p) => a + p.solOut - p.entrySol + (p.status === "open" ? (p.tokens ?? 0) * (p.lastPriceSol ?? 0) : 0), 0);
      const eqUsd = solUsd ? c.startUsd + pnlSol * solUsd : null;
      rows.push({ ...base, equityUsd: eqUsd, pnlUsd: eqUsd !== null ? eqUsd - c.startUsd : null, pnlPct: eqUsd !== null ? ((eqUsd - c.startUsd) / c.startUsd) * 100 : null, bot: "pumpfun", label: "Crypto · paper wallet", brokerEquityUsd: null, trades: pos.length, sizeSkips: 0, note: solUsd ? `${(c.startUsd / solUsd).toFixed(3)} SOL at $${solUsd.toFixed(2)} when reset` : "" });
    } else if (c.id === "optionslab") {
      const oc = await optionsCapital().catch(() => null);
      const [t] = (await db.select({ n: sql<number>`count(*)` }).from(optionPaperTradesTable).where(and(gte(optionPaperTradesTable.openedAt, c.resetAt), inArray(optionPaperTradesTable.status, ["open", "closed"])))) as Array<{ n: number }>;
      const [s] = (await db.select({ n: sql<number>`count(*)` }).from(optionPaperTradesTable).where(and(gte(optionPaperTradesTable.openedAt, c.resetAt), eq(optionPaperTradesTable.status, "failed"), sql`${optionPaperTradesTable.exitReason} like 'too big for the account%'`))) as Array<{ n: number }>;
      const skips = Number(s?.n ?? 0);
      rows.push({ ...base, equityUsd: oc?.equity ?? c.lastEquity, bot: "optionslab", label: "Options · lab (Alpaca paper)", brokerEquityUsd: c.brokerEquity, trades: Number(t?.n ?? 0), sizeSkips: skips, note: `${oc ? `$${oc.openCost.toFixed(0)} in open contracts${skips ? ` · ${skips} skipped: contract cost over the budget` : ""}. ` : ""}The options bot trades this $${c.startUsd.toFixed(0)} account; Alpaca's own paper balance isn't used for sizing (Alpaca has no API to change it). Robinhood is real money and is never reset.` });
    }
  }
  const order = { genesisfx: 0, tradovate: 1, optionslab: 2, pumpfun: 3 } as const;
  rows.sort((a, b) => order[a.bot] - order[b.bot]);
  // One shared start only while every bot has the same; separate starts show per row.
  const starts = new Set(rows.map((r) => r.startUsd));
  return { startUsd: starts.size === 1 ? rows[0]!.startUsd : null, rows };
}


export interface LiveBalanceRow {
  accountId: string;
  label: string;
  bot: "genesisfx" | "tradovate";
  /** What the bot trades with: cash (credit out), or its bot balance when set. */
  equityUsd: number | null;
  cashUsd: number | null;
  creditUsd: number | null;
  freeMarginUsd: number | null;
  botBalanceUsd: number | null;
  todayPnlUsd: number | null;
  todayPnlPct: number | null;
  tradesToday: number;
  tradesTotal: number;
  realizedUsd: number;
  enabled: boolean;
  halted: string | null;
  updatedAt: string | null;
}

/** Live (real money) accounts for the Balances panel's LIVE view. Never mixed with demo capital. */
export async function liveBalances(): Promise<{ rows: LiveBalanceRow[] }> {
  const accounts = ((await db.select().from(autotradeAccountsTable)) as AutotradeAccount[]).filter((a) => a.environment === "live" && !(a as { propFirm?: string | null }).propFirm);
  const d = new Date();
  const dayStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const rows: LiveBalanceRow[] = [];
  for (const a of accounts) {
    const trades = (await db
      .select({ pnl: autotradeTradesTable.pnl, closedAt: autotradeTradesTable.closedAt, openedAt: autotradeTradesTable.openedAt })
      .from(autotradeTradesTable)
      .where(eq(autotradeTradesTable.accountId, a.id))) as Array<{ pnl: number | null; closedAt: Date | null; openedAt: Date }>;
    const today = a.lastEquity !== null && a.dayStartEquity ? a.lastEquity - a.dayStartEquity : null;
    rows.push({
      accountId: a.id,
      label: a.label,
      bot: a.provider === "tradovate" ? "tradovate" : "genesisfx",
      equityUsd: a.lastEquity,
      cashUsd: a.lastCashBalance ?? null,
      creditUsd: a.lastCredit ?? null,
      freeMarginUsd: a.lastMarginAvailable ?? null,
      botBalanceUsd: a.liveCapitalUsd ?? null,
      todayPnlUsd: today,
      todayPnlPct: today !== null && a.dayStartEquity ? (today / a.dayStartEquity) * 100 : null,
      tradesToday: trades.filter((t) => t.openedAt >= dayStart).length,
      tradesTotal: trades.length,
      realizedUsd: trades.reduce((x, t) => x + (t.pnl ?? 0), 0),
      enabled: a.enabled,
      halted: a.haltedReason,
      updatedAt: a.updatedAt ? new Date(a.updatedAt).toISOString() : null,
    });
  }
  return { rows };
}
