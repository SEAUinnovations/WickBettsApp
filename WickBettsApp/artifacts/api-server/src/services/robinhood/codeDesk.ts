// The live options desk, run in code (Dec 15): follows the options lab's PROVEN lanes onto Robinhood.
// When a proven lane opens a paper trade on Alpaca, the desk buys the same contract in the Robinhood
// Agentic account; when that paper trade closes (target, stop, trail, time), the desk sells to close.
// Every order goes review_option_order → place_option_order, as Robinhood's tools ask. No AI in the
// loop, so it runs without Anthropic credits; Claude stays in the research side (analyst views).
//
// Gates: Options on LIVE, the desk on, the horizon's live unlock passed, the Agentic account found with
// option_level_2+, buying power, the per-trade premium cap, entries per day, open positions, and the
// cross-bot desk check. In "propose" mode each order waits for Approve; in "auto" it's placed at once
// (and Robinhood may still ask you to approve it in its app).

import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { db, brokerConnectionsTable, optionLanesTable, optionPaperTradesTable, optionProposalsTable, type OptionPaperTrade, type OptionProposal } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { notifyAdmins } from "../../utils/adminAlerts.js";
import { getBotMode } from "../botMode.js";
import { deskCheck, report } from "../deskBus.js";
import { liveReadiness } from "../alpaca/lab.js";
import { horizonForDte } from "../options/liveReadiness.js";
import { nyClock } from "../autotrade/sessions.js";
import { loadConnection } from "./connection.js";
import { callTool } from "./mcpTools.js";
import { agenticStatus } from "./agentic.js";
import { contractsFor, instrumentId, limitFor, parseOcc, quoteOf, reviewVerdict, spreadTooWide, type Occ } from "./codeDeskMath.js";

type Settings = { enabled: boolean; mode: "propose" | "auto"; maxPremiumUsd: number; maxNewPerDay: number; maxOpen: number };

export interface DeskState { lastTickAt: number | null; lastAction: string | null; lastError: string | null; mirrored: number }
export const deskState: DeskState = { lastTickAt: null, lastAction: null, lastError: null, mirrored: 0 };

const nyDay = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const autoAllowed = () => process.env.ROBINHOOD_AGENT_ALLOW_AUTO === "true";

async function settings(): Promise<Settings> {
  const { settingsOf } = await import("./optionsAgents.js");
  return settingsOf((await loadConnection()).settings) as Settings;
}

/** Instrument id and live quote for a contract (two MCP calls; cached per contract for 20 s). */
const quoteCache = new Map<string, { at: number; id: string; bid: number; ask: number }>();
async function liveQuote(contract: string, occ: Occ): Promise<{ id: string; bid: number; ask: number }> {
  const c = quoteCache.get(contract);
  if (c && Date.now() - c.at < 20_000) return c;
  const chain = occ.underlying === "SPXW" ? "SPX" : occ.underlying;
  const inst = await callTool("get_option_instruments", { chain_symbol: chain, expiration_dates: occ.expiration, strike_price: String(occ.strike), type: occ.type, state: "active" });
  const id = instrumentId(inst, occ);
  if (!id) throw new Error(`${contract}: not found on Robinhood`);
  const q = quoteOf(await callTool("get_option_quotes", { instrument_ids: id }));
  if (!q) throw new Error(`${contract}: no Robinhood quote`);
  const v = { at: Date.now(), id, ...q };
  quoteCache.set(contract, v);
  return v;
}

/** Places one proposal on Robinhood (review, then place). Used by Approve and by auto mode. */
export async function executeInCode(p: OptionProposal): Promise<{ placed: boolean; detail: string; approvalInApp?: boolean }> {
  const d = p.data as Record<string, any>;
  const occ = parseOcc(String(d.contract ?? ""));
  if (!occ) throw new Error(`Can't read the contract ${d.contract}`);
  const acct = await agenticStatus();
  if (!acct.ok || !acct.accountNumber) throw new Error(acct.error ?? "Robinhood Agentic account not found");
  const q = await liveQuote(String(d.contract), occ);
  const side = p.action === "open" ? "buy" : "sell";
  const limit = limitFor(side, q.bid, q.ask);
  if (limit === null) throw new Error(`${d.contract}: no usable quote`);
  // Don't chase: a buy whose price ran more than 10% past the proposal is skipped.
  if (side === "buy" && d.limitPrice && limit > Number(d.limitPrice) * 1.1) throw new Error(`${d.contract} moved: ask now ${q.ask.toFixed(2)} vs ${Number(d.limitPrice).toFixed(2)} proposed`);
  const qty = Number(d.quantity) || 1;
  const args = {
    account_number: acct.accountNumber,
    legs: [{ option_id: q.id, side, position_effect: p.action === "open" ? "open" : "close", ratio_quantity: 1 }],
    quantity: qty,
    type: "limit",
    price: limit.toFixed(2),
    time_in_force: "gfd",
  };
  const review = await callTool("review_option_order", args);
  const v = reviewVerdict(review);
  if (!v.ok) return { placed: false, detail: v.why };
  const placed = await callTool("place_option_order", { ...args, ref_id: p.id });
  const orderId = (placed && typeof placed === "object" ? ((placed as any).id ?? (placed as any).order_id ?? (placed as any).order?.id) : null) ?? null;
  return { placed: true, approvalInApp: v.approvalInApp, detail: `${side === "buy" ? "Buy" : "Sell"} ${qty}× ${d.contract} limit $${limit.toFixed(2)}${orderId ? ` (order ${String(orderId).slice(0, 8)})` : ""}. ${v.approvalInApp ? "Approve it in the Robinhood app." : ""}`.trim() };
}

async function decide(p: OptionProposal, s: Settings): Promise<void> {
  if (s.mode !== "auto" || !autoAllowed()) {
    notifyAdmins({ level: "warning", email: true, title: `Options: approve ${p.action === "open" ? "BUY" : "SELL TO CLOSE"} ${(p.data as any).quantity}× ${(p.data as any).contract}?`, body: String((p.data as any).reason ?? "").slice(0, 300), live: true, dedupeKey: `option-prop:${p.id}`, nySessionOnly: true });
    return;
  }
  const { executeProposal } = await import("./optionsAgents.js");
  await executeProposal(p.id).catch((err) => logger.warn(`[options-desk] auto ${p.id}: ${err instanceof Error ? err.message : String(err)}`));
}

/** One pass: mirror new proven-lane paper entries, and close live positions whose paper trade closed. */
export async function mirrorTick(now = new Date()): Promise<void> {
  deskState.lastTickAt = now.getTime();
  const conn = await loadConnection();
  if (!conn.tokenCiphertext) return;
  const s = await settings();
  if (!s.enabled) return;
  if ((await getBotMode("options").catch(() => "demo")) !== "live") return;
  const { minutes, weekday } = nyClock(now);
  if (weekday < 1 || weekday > 5 || minutes < 9 * 60 + 45 || minutes > 15 * 60 + 55) return;

  const day = nyDay(now);
  const recent = (await db.select().from(optionProposalsTable).where(gte(optionProposalsTable.createdAt, new Date(now.getTime() - 3 * 86_400_000))).orderBy(desc(optionProposalsTable.createdAt))) as OptionProposal[];
  const byPaper = new Map<string, OptionProposal[]>();
  for (const p of recent) {
    const id = (p.data as any)?.paperTradeId;
    if (id) byPaper.set(id, [...(byPaper.get(id) ?? []), p]);
  }

  // Exits first: live positions follow their paper trade out (stops and expiries never wait).
  const placedOpens = recent.filter((p) => p.action === "open" && p.status === "placed" && (p.data as any)?.paperTradeId);
  if (placedOpens.length) {
    const paper = (await db.select().from(optionPaperTradesTable).where(inArray(optionPaperTradesTable.id, placedOpens.map((p) => (p.data as any).paperTradeId)))) as OptionPaperTrade[];
    for (const p of placedOpens) {
      const pt = paper.find((x) => x.id === (p.data as any).paperTradeId);
      if (!pt || pt.status !== "closed") continue;
      if ((byPaper.get(pt.id) ?? []).some((x) => x.action === "close")) continue;
      const prop = await saveDeskProposal("close", pt, { quantity: (p.data as any).quantity, reason: `Paper trade closed (${pt.exitReason ?? "exit"}): selling the live position too.`, limitPrice: null });
      deskState.lastAction = `close ${pt.contract}`;
      await decide(prop, s);
    }
  }

  // Entries: paper trades opened in the last 3 minutes by PROVEN lanes.
  const fresh = (await db.select().from(optionPaperTradesTable).where(and(eq(optionPaperTradesTable.day, day), eq(optionPaperTradesTable.status, "open"), gte(optionPaperTradesTable.openedAt, new Date(now.getTime() - 3 * 60_000))))) as OptionPaperTrade[];
  if (!fresh.length) return;
  const lanes = (await db.select().from(optionLanesTable).where(inArray(optionLanesTable.id, fresh.map((t) => t.laneId)))) as Array<{ id: string; stage: string }>;
  const proven = new Set(lanes.filter((l) => l.stage === "proven").map((l) => l.id));
  const todayOpens = recent.filter((p) => p.action === "open" && ["placed", "pending"].includes(p.status) && nyDay(p.createdAt) === day).length;
  const openNow = placedOpens.length - recent.filter((p) => p.action === "close" && p.status === "placed").length;
  const readiness = await liveReadiness().catch(() => null);
  for (const t of fresh) {
    if (!proven.has(t.laneId) || byPaper.has(t.id)) continue;
    const occ = parseOcc(t.contract);
    if (!occ) continue;
    const skip = (why: string) => {
      deskState.lastAction = `skipped ${t.contract}: ${why}`;
      logger.info(`[options-desk] ${t.contract}: ${why}`);
    };
    const dte = Math.round((new Date(`${occ.expiration}T20:00:00Z`).getTime() - now.getTime()) / 86_400_000);
    const horizon = horizonForDte(Math.max(0, dte));
    if (readiness && !readiness[horizon]?.ready) { skip(`${horizon} not unlocked for live: ${readiness[horizon]?.summary ?? ""}`); continue; }
    if (todayOpens >= s.maxNewPerDay) { skip(`already ${s.maxNewPerDay} entries today`); continue; }
    if (openNow >= s.maxOpen) { skip(`already ${s.maxOpen} open`); continue; }
    try {
      const acct = await agenticStatus();
      if (!acct.ok) { skip(acct.error ?? "no Agentic account"); continue; }
      const q = await liveQuote(t.contract, occ);
      if (spreadTooWide(q.bid, q.ask)) { skip(`spread ${q.bid.toFixed(2)}–${q.ask.toFixed(2)} too wide`); continue; }
      const limit = limitFor("buy", q.bid, q.ask)!;
      const qty = contractsFor(limit, s.maxPremiumUsd, acct.buyingPower);
      if (qty < 1) { skip(`$${(limit * 100).toFixed(0)} per contract doesn't fit the $${s.maxPremiumUsd} cap / $${(acct.buyingPower ?? 0).toFixed(0)} buying power`); continue; }
      const desk = deskCheck({ bot: "options", accountId: "robinhood", live: true, symbol: occ.underlying, dir: occ.type === "call" ? "long" : "short" });
      if (!desk.ok) { skip(desk.reason); continue; }
      const prop = await saveDeskProposal("open", t, { quantity: qty, limitPrice: limit, reason: `Proven lab lane opened ${t.contract} on paper: buying ${qty} on Robinhood at ~$${limit.toFixed(2)} ($${(limit * 100 * qty).toFixed(0)} premium, the most this trade can lose).` });
      deskState.mirrored++;
      deskState.lastAction = `${s.mode === "auto" ? "buying" : "proposed"} ${qty}× ${t.contract}`;
      await decide(prop, s);
    } catch (err) {
      skip(err instanceof Error ? err.message : String(err));
    }
  }
}

async function saveDeskProposal(action: "open" | "close", t: OptionPaperTrade, x: { quantity: number; limitPrice: number | null; reason: string }): Promise<OptionProposal> {
  const id = randomUUID();
  const occ = parseOcc(t.contract);
  const row = {
    id,
    action,
    symbol: t.underlying,
    status: "pending",
    data: { source: "lab-mirror", paperTradeId: t.id, laneId: t.laneId, contract: t.contract, quantity: x.quantity, limitPrice: x.limitPrice, reason: x.reason, kind: occ && occ.expiration === nyDay() ? "0dte" : "lane", candidate: { type: occ?.type }, position: { type: occ?.type } },
  };
  await db.insert(optionProposalsTable).values(row as any);
  return { ...row, result: null, createdAt: new Date(), decidedAt: null } as unknown as OptionProposal;
}

let started = false;
export function startCodeDesk(): void {
  if (started) return;
  started = true;
  setInterval(() => {
    void mirrorTick().catch((err) => {
      deskState.lastError = err instanceof Error ? err.message : String(err);
      logger.warn(`[options-desk] ${deskState.lastError}`);
    });
  }, 60_000).unref?.();
  void brokerConnectionsTable;
}
