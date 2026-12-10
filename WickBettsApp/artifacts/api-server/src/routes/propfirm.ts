// /api/admin/autotrade/prop — the prop firm bot (services/autotrade/propfirm).
// Admin-only (mounted after requireAdmin in autotrade.ts).
//
//   GET  /catalog                 Lucid plans, phases, sizes, options + how to connect
//   GET  /                        every prop account: rules, live status, lanes with pass odds
//   PUT  /accounts/:id            mark a Tradovate account as a Lucid account (or clear it)
//   POST /accounts/:id/payout     a payout was paid: new cycle, MLL locked
//   GET  /lanes                   all prop lanes (1:2 / 1:3 / 1:4)
//   POST /lanes/grade             re-grade the lanes now (background)

import { Router, type Request, type Response } from "express";
import { eq } from "drizzle-orm";
import { db, autotradeAccountsTable, type AutotradeAccount } from "../lib/db.js";
import { logEvent } from "../services/autotrade/runner.js";
import { LUCID_VERIFIED_AT, isLucidPlan, isSize, lucidCatalog, lucidRules, type PropOptions } from "../services/autotrade/propfirm/lucid.js";
import { SAFETY, initialState, recordPayout, status, type PropState } from "../services/autotrade/propfirm/guard.js";
import { PROP_RRS, allPropLanes, gradePropLanes, propGradingStatus, tradableLanes } from "../services/autotrade/propfirm/lanes.js";
import { currentPropState, forgetPropState, propRulesOf, propStatusOf, settingsOf, trackedFor, type PropSettings } from "../services/autotrade/propfirm/runner.js";

const router = Router();

const CONNECT = {
  platforms: [
    {
      key: "tradovate",
      label: "Tradovate (CQG)",
      ready: true,
      how:
        "Buy the Lucid account on Tradovate/CQG. In this app connect it with Sign in with Tradovate (Demo), using the Tradovate username and password Lucid emails you. " +
        "Prop accounts live in Tradovate's demo environment and can't use a personal API key, so the OAuth sign-in is the only route.",
    },
    {
      key: "rithmic",
      label: "Rithmic",
      ready: false,
      how: "Not supported: WickBetts connects Lucid accounts through Tradovate only. Pick Tradovate (CQG) at Lucid checkout; Rithmic-based platforms such as Tradesea can't be traded by the bot.",
    },
  ],
  notTradelocker: "Lucid doesn't offer TradeLocker; GenesisFX stays on TradeLocker.",
};

const plain = (n: number) => (Number.isFinite(n) ? n : null);

router.get("/catalog", (_req: Request, res: Response) => {
  res.json({
    firms: [{ key: "lucid", label: "Lucid Trading", plans: lucidCatalog(), verifiedAt: LUCID_VERIFIED_AT }],
    connect: CONNECT,
    rrs: PROP_RRS,
    bot: {
      minHoldSecDefault: SAFETY.minHoldSecDefault,
      flattenEt: SAFETY.flattenEt,
      lastEntryEt: SAFETY.lastEntryEt,
      maxEntriesPerDay: SAFETY.maxEntriesPerDay,
      minEntryGapMin: SAFETY.minEntryGapMin,
      dllUse: SAFETY.dllUse,
      mllCushion: SAFETY.mllCushion,
      capUse: SAFETY.capUse,
    },
  });
});

function rulesJson(r: ReturnType<typeof lucidRules>) {
  return { ...r, payout: r.payout ? { ...r.payout, maxPayout: { first: plain(r.payout.maxPayout.first), later: plain(r.payout.maxPayout.later) } } : null };
}

router.get("/", async (_req: Request, res: Response) => {
  const all = (await db.select().from(autotradeAccountsTable)) as AutotradeAccount[];
  const lanes = await allPropLanes();
  const out = all
    .filter((a) => a.provider === "tradovate")
    .map((a) => {
      const rules = propRulesOf(a);
      if (!rules) return { id: a.id, label: a.label, environment: a.environment, prop: null };
      const st = (a.propState as PropState | null) ?? initialState(rules, a.lastEquity ?? rules.startBalance);
      const live = propStatusOf(a.id);
      const eq = a.lastEquity ?? st.dayStartBalance;
      const s = live?.status ?? status(rules, st, { balance: eq, equity: eq, nowMs: Date.now() });
      const set = settingsOf(a);
      return {
        id: a.id,
        label: a.label,
        environment: a.environment,
        enabled: a.enabled,
        haltedReason: a.haltedReason,
        lastError: a.lastError,
        prop: {
          firm: a.propFirm,
          plan: a.propPlan,
          phase: rules.phase,
          size: a.propSize,
          options: a.propOptions,
          settings: set,
          rules: rulesJson(rules),
          status: { ...s, dll: s.dll, dayCap: s.dayCap },
          statusAt: live?.at ?? null,
          days: st.days,
          payouts: st.payouts,
          open: trackedFor(a.id).map((t) => ({ contract: t.contract, side: t.side, qty: t.qty, entry: t.entry, stop: t.stop, target: t.target, targetSet: t.targetSet, rr: t.rr, openedAt: t.openedAt, holdUntil: t.holdUntil })),
          lanes: tradableLanes(lanes, rules.phase, set.rrs).length,
        },
      };
    });
  res.json({ accounts: out, grading: propGradingStatus(), verifiedAt: LUCID_VERIFIED_AT });
});

router.put("/accounts/:id", async (req: Request, res: Response) => {
  const [a] = (await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, String(req.params.id)))) as AutotradeAccount[];
  if (!a) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  if (a.provider !== "tradovate") {
    res.status(400).json({ error: "Lucid accounts run on Tradovate or Rithmic. Connect the Lucid account with Sign in with Tradovate first." });
    return;
  }
  const r = await setLucid(a, req.body ?? {});
  if (!r.ok) {
    res.status(400).json({ error: r.error });
    return;
  }
  res.json(r.rules ? { ok: true, rules: rulesJson(r.rules) } : { ok: true });
});

/**
 * Marks a Tradovate account as a Lucid account (plan, phase, size, checkout
 * options, bot settings), or clears it with { firm: null }. Shared by this
 * route and the account picker after Sign in with Tradovate.
 */
export async function setLucid(a: AutotradeAccount, b: any): Promise<{ ok: true; rules: ReturnType<typeof lucidRules> | null } | { ok: false; error: string }> {
  if (b.firm === null) {
    await db.update(autotradeAccountsTable).set({ propFirm: null, propPlan: null, propPhase: null, propSize: null, propState: null, updatedAt: new Date() }).where(eq(autotradeAccountsTable.id, a.id));
    forgetPropState(a.id);
    await logEvent({ accountId: a.id, kind: "config", message: "No longer a prop firm account: the regular Tradovate bot trades it" });
    return { ok: true as const, rules: null };
  }
  if (b.firm !== "lucid" || !isLucidPlan(b.plan) || !isSize(b.size)) {
    return { ok: false as const, error: "Pick Lucid, a plan (flex, pro, direct, daily) and a size (25000, 50000, 100000, 150000)." };
  }
  const phase = b.plan === "direct" ? "funded" : b.phase === "funded" ? "funded" : "eval";
  const options: PropOptions = {
    ...(typeof b.options?.dll === "boolean" ? { dll: b.options.dll } : {}),
    ...(b.options?.consistency50 === true ? { consistency50: true } : {}),
    ...(b.options?.drawdown === "eod" || b.options?.drawdown === "intraday" ? { drawdown: b.options.drawdown } : {}),
  };
  let rules;
  try {
    rules = lucidRules(b.plan, phase, Number(b.size) as never, options);
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
  }
  const s = (b.settings ?? {}) as PropSettings;
  const settings: PropSettings = {
    ...(Number(s.minHoldSec) > 0 ? { minHoldSec: Math.round(Number(s.minHoldSec)) } : {}),
    ...(s.stopMode === "after_hold" || s.stopMode === "immediate" ? { stopMode: s.stopMode } : {}),
    ...(Number(s.maxEntriesPerDay) > 0 ? { maxEntriesPerDay: Math.round(Number(s.maxEntriesPerDay)) } : {}),
    ...(Array.isArray(s.rrs) ? { rrs: s.rrs.map(Number).filter((r) => (PROP_RRS as readonly number[]).includes(r)) } : {}),
    ...(Number(s.maxRiskUsd) > 0 ? { maxRiskUsd: Number(s.maxRiskUsd) } : {}),
  };
  // Plan, size or phase changed → fresh rule bookkeeping (eval → funded starts the payout cycle).
  const changed = a.propPlan !== b.plan || a.propSize !== Number(b.size) || a.propPhase !== phase || a.propFirm !== "lucid";
  const balance = a.lastEquity ?? rules.startBalance;
  const startBal = Math.abs(balance - rules.startBalance) <= rules.mll.amount * 2 ? balance : rules.startBalance;
  await db
    .update(autotradeAccountsTable)
    .set({
      propFirm: "lucid",
      propPlan: b.plan,
      propPhase: phase,
      propSize: Number(b.size),
      propOptions: options as any,
      propSettings: settings as any,
      ...(changed ? { propState: initialState(rules, startBal) as any } : {}),
      // Prop accounts trade micros sized by the guard; this is only a runaway cap.
      maxLotsPerOrder: rules.maxMinis * 10,
      updatedAt: new Date(),
    })
    .where(eq(autotradeAccountsTable.id, a.id));
  if (changed) forgetPropState(a.id);
  await logEvent({ accountId: a.id, kind: "config", message: `Prop firm: ${rules.label}${changed ? " (rule tracking restarted)" : ""}. Hold ≥ ${settingsOf({ ...a, propSettings: settings } as AutotradeAccount).minHoldSec}s, flat by 4:40 PM ET.` });
  return { ok: true as const, rules };
}

router.post("/accounts/:id/payout", async (req: Request, res: Response) => {
  const [a] = (await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, String(req.params.id)))) as AutotradeAccount[];
  const rules = a ? propRulesOf(a) : null;
  if (!a || !rules || rules.phase !== "funded") {
    res.status(400).json({ error: "Only a funded prop account can record a payout" });
    return;
  }
  const amount = Number(req.body?.amount);
  if (!(amount >= rules.payout!.minRequest)) {
    res.status(400).json({ error: `Enter the payout amount (Lucid's minimum is $${rules.payout!.minRequest})` });
    return;
  }
  const st = currentPropState(a) ?? initialState(rules, a.lastEquity ?? rules.startBalance);
  const next = recordPayout(st, amount);
  await db.update(autotradeAccountsTable).set({ propState: next as any, updatedAt: new Date() }).where(eq(autotradeAccountsTable.id, a.id));
  forgetPropState(a.id);
  await logEvent({ accountId: a.id, kind: "prop_payout", message: `Payout ${next.payouts} recorded ($${amount.toFixed(0)}): new cycle from $${next.cycleStartBalance.toFixed(0)}; MLL locked at $${rules.mll.lockedAt}` });
  res.json({ ok: true });
});

router.get("/lanes", async (_req: Request, res: Response) => {
  const lanes = await allPropLanes();
  res.json({
    grading: propGradingStatus(),
    lanes: lanes
      .map((l) => ({ id: l.id, playbook: l.playbook, symbol: l.symbol, rr: l.rr, stage: l.stage, why: l.stageReason, stats: l.stats, tradesPerDay: l.tradesPerDay, historyDays: l.historyDays, gradedAt: l.gradedAt }))
      .sort((x, y) => ((y.stats as { score?: number } | null)?.score ?? -9) - ((x.stats as { score?: number } | null)?.score ?? -9)),
  });
});

router.post("/lanes/grade", (_req: Request, res: Response) => {
  void gradePropLanes(true);
  res.json({ ok: true, started: true });
});

export default router;
