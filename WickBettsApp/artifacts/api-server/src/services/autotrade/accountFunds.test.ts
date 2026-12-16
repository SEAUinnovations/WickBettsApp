import { test } from "node:test";
import assert from "node:assert/strict";
import { accountFunds, blownReason, isCreditHalt, marginCapLots, marginPerLot } from "./accountFunds.js";
import { liveTradingEquity, parseLiveCapital } from "../capitalMath.js";

test("GenesisFX: credit is in equity, not the balance; found automatically", () => {
  // WICKBOT: balance 194.11, credit field 0, equity 515.39, nothing open → credit 321.28.
  const f = accountFunds({ balance: 194.11, equity: 515.39, raw: { credit: 0, openNetPnL: 0 }, manualCredit: null, leverage: 500 });
  assert.equal(f.credit, 321.28);
  assert.equal(f.creditSource, "auto");
  assert.equal(f.cashBalance, 194.11);
  assert.equal(f.cashEquity, 194.11);
  // With a trade open (+12): credit unchanged, cash equity includes the open P&L.
  const open = accountFunds({ balance: 194.11, equity: 527.39, raw: { openNetPnL: 12 }, manualCredit: null, leverage: 500 });
  assert.equal(open.credit, 321.28);
  assert.equal(Math.round(open.cashEquity * 100) / 100, 206.11);
  assert.equal(Math.round((open.cashBalance ?? 0) * 100) / 100, 194.11);
});

test("broker credit field; a typed credit is ignored; no credit means cash = balance", () => {
  const b = accountFunds({ balance: 1000, equity: 1150, raw: { credit: 100, openNetPnL: 50 }, manualCredit: null, leverage: 500 });
  assert.equal(b.creditSource, "broker");
  assert.equal(b.cashEquity, 1050);
  // A typed credit is ignored: the broker's own figures decide (credit 300 auto, cash = the 1000 balance).
  const typed = accountFunds({ balance: 1000, equity: 1300, raw: { openNetPnL: 0 }, manualCredit: 900, leverage: 500 });
  assert.equal(typed.cashEquity, 1000, "a typed credit never shrinks or grows the cash");
  assert.equal(typed.creditSource, "auto");
  assert.equal(typed.credit, 300);
  const none = accountFunds({ balance: 1000, equity: 990, raw: { openNetPnL: -10 }, manualCredit: null, leverage: null });
  assert.equal(none.credit, 0);
  assert.equal(none.creditSource, "none");
  assert.equal(none.cashEquity, 990);
  assert.equal(none.leverage, 500, "GenesisFX default 1:500");
  // Open P&L unknown: no auto credit, cash = balance.
  const unknown = accountFunds({ balance: 1000, equity: 1300, raw: {}, manualCredit: null, leverage: 500 });
  assert.equal(unknown.creditSource, "none");
  assert.equal(unknown.cashBalance, 1000);
});

test("free margin: broker figure when given (credit included), else from leverage", () => {
  assert.equal(accountFunds({ balance: 1100, equity: 1100, raw: { availableFunds: 1080 }, manualCredit: null, leverage: 500 }).freeMargin, 1080);
  assert.equal(accountFunds({ balance: 1000, equity: 1000, raw: { marginUsed: 200 }, manualCredit: null, leverage: 500 }).freeMargin, 800);
  assert.equal(accountFunds({ balance: 1000, equity: 1000, raw: {}, manualCredit: null, leverage: 500 }).freeMargin, null);
});

test("margin per lot and the lot cap at 1:500", () => {
  // 1 lot of gold (100 oz) at $2,000 = $200,000 notional → $400 margin at 1:500.
  assert.equal(marginPerLot(2000, 100, 1, 500), 400);
  // $1,000 free margin, 10% cushion → $900 → 2.25 lots.
  assert.equal(marginCapLots({ freeMargin: 1000, price: 2000, contractSize: 100, quoteToAccount: 1, leverage: 500, lotStep: 0.01 }), 2.25);
  assert.equal(marginCapLots({ freeMargin: null, price: 2000, contractSize: 100, quoteToAccount: 1, leverage: 500, lotStep: 0.01 }), null);
  // Credit raises free margin, so more size is allowed for the same cash risk.
  const withCredit = marginCapLots({ freeMargin: 2000, price: 2000, contractSize: 100, quoteToAccount: 1, leverage: 500, lotStep: 0.01 })!;
  assert.ok(withCredit > 2.25);
});

test("live bot balance: capped by the broker, follows its own P&L, demo never involved", () => {
  assert.equal(liveTradingEquity(5000, null, 0, 0), 5000);
  assert.equal(liveTradingEquity(5000, 1000, 120, -20), 1100);
  assert.equal(liveTradingEquity(800, 1000, 0, 0), 800, "never more than the broker holds");
  assert.equal(liveTradingEquity(5000, 1000, -2000, 0), 0);
});

test("live bot balance input", () => {
  assert.deepEqual(parseLiveCapital(""), { ok: true, value: null });
  assert.deepEqual(parseLiveCapital(null), { ok: true, value: null });
  assert.deepEqual(parseLiveCapital("1500.456"), { ok: true, value: 1500.46 });
  assert.equal(parseLiveCapital(10).ok, false);
  assert.equal(parseLiveCapital("abc").ok, false);
});

test("margin cap trims size or skips; never raises it", async () => {
  const { applyMarginCap } = await import("./accountFunds.js");
  assert.deepEqual(applyMarginCap({ ok: true, lots: 0.5, riskAmount: 10 }, null, 0.01), { ok: true, lots: 0.5, riskAmount: 10, note: null });
  assert.deepEqual(applyMarginCap({ ok: true, lots: 0.5, riskAmount: 10 }, 2, 0.01), { ok: true, lots: 0.5, riskAmount: 10, note: null });
  const cut = applyMarginCap({ ok: true, lots: 2, riskAmount: 40 }, 0.5, 0.01);
  assert.ok(cut.ok && cut.lots === 0.5 && cut.riskAmount === 10);
  assert.equal(applyMarginCap({ ok: true, lots: 2, riskAmount: 40 }, 0.005, 0.01).ok, false);
});

test("cash gone = blown, even with credit left in the balance", async () => {
  const { accountFunds: af, blownReason } = await import("./accountFunds.js");
  // $500 cash + $100 credit, then $520 lost: equity shows $80, all of it credit.
  const f = af({ balance: 0, equity: 80, raw: { openNetPnL: 0 }, manualCredit: 100, leverage: 500 });
  assert.equal(f.cashEquity, 0);
  assert.match(blownReason(f) ?? "", /trade credit only/);
  assert.equal(blownReason(af({ balance: 500, equity: 590, raw: { openNetPnL: -10 }, manualCredit: 100, leverage: 500 })), null);
  assert.ok(blownReason({ cashEquity: 0, credit: 0 }));
});

test("a daily-loss halt from credit leaving equity is recognised; real losses aren't", async () => {
  const { isCreditHalt, creditChanged } = await import("./accountFunds.js");
  const wick = { haltedReason: "Daily loss limit hit: down 62.09% (limit 30%)", dayStartEquity: 515.39, lastEquity: 195.39, lastCredit: 320 };
  assert.equal(isCreditHalt(wick), true);
  assert.equal(isCreditHalt({ ...wick, lastEquity: 100 }), false, "lost more than the credit: a real loss");
  assert.equal(isCreditHalt({ ...wick, lastCredit: 0 }), false);
  assert.equal(isCreditHalt({ ...wick, haltedReason: "Account blown: no cash left" }), false);
  assert.equal(creditChanged(null, 320), true);
  assert.equal(creditChanged(320, 320.4), false);
});

test("WICKBOT: credit typed as 320 (true 321.28) keeps cash at the broker balance, and the old 515 day start reads as a credit halt", () => {
  const f = accountFunds({ balance: 194.11, equity: 515.39, raw: {}, manualCredit: 320, leverage: 500, openPnl: 0 });
  assert.equal(f.cashBalance, 194.11);
  assert.ok(Math.abs(f.cashEquity - 194.11) < 1e-9);
  const auto = accountFunds({ balance: 194.11, equity: 515.39, raw: {}, manualCredit: null, leverage: 500, openPnl: 0 });
  assert.equal(auto.credit, 321.28);
  assert.ok(Math.abs(auto.cashBalance! - 194.11) < 1e-9);
  assert.equal(isCreditHalt({ haltedReason: "Daily loss limit hit: down 62.09% (limit 30%)", dayStartEquity: 515.39, lastEquity: 195.39, lastCredit: 320 }), true);
  assert.equal(isCreditHalt({ haltedReason: "Daily loss limit hit: down 31% (limit 30%)", dayStartEquity: 280, lastEquity: 193, lastCredit: 320 }), false, "a real loss stays halted");
});

test("owner-confirmed credit inside Balance: a blown account shows no cash", () => {
  const f = accountFunds({ balance: 319.76, equity: 319.76, raw: {}, leverage: 500, openPnl: 0, ownerCredit: 319.76 });
  assert.equal(f.cashBalance, 0);
  assert.equal(f.cashEquity, 0);
  assert.equal(f.credit, 319.76);
  assert.equal(f.creditSource, "owner");
  assert.match(blownReason(f)!, /trade credit only/);
  // A later deposit of 200 shows as cash above the credit.
  const g = accountFunds({ balance: 519.76, equity: 519.76, raw: {}, leverage: 500, openPnl: 0, ownerCredit: 319.76 });
  assert.equal(Number(g.cashBalance!.toFixed(2)), 200);
});
