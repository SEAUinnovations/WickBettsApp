import { test } from "node:test";
import assert from "node:assert/strict";
import { canEnter, cryptoContext, curveProgressFromPrice, exitDecision, positionPnl, screenNewLaunch, screenTrending, validateCryptoSettings } from "./strategy.js";
import { parsePair, type DexPair } from "./dexscreener.js";
import { parseFeedMessage } from "./pumpportal.js";
import { effectFromTransaction } from "./rpc.js";
import { reservesFromPrice } from "./curve.js";

const NOW = Date.UTC(2026, 11, 7, 15);
const MIN = 60_000;

function pair(over: Partial<DexPair> = {}): DexPair {
  return {
    chainId: "solana", dexId: "pumpfun", pairAddress: "P", baseToken: { address: "Mintpump", name: "Test", symbol: "TST" },
    quoteToken: { address: "So11111111111111111111111111111111111111112", symbol: "SOL" },
    // A price ~40% up the curve.
    priceNative: priceAtProgress(40), priceUsd: null,
    txns: { m5: { buys: 45, sells: 20 }, h1: { buys: 60, sells: 25 }, h24: { buys: 60, sells: 25 } },
    volume: { m5: 9_000, h1: 12_000, h6: 12_000, h24: 12_000 },
    priceChange: { m5: 35, h1: 60, h6: 60, h24: 60 },
    liquidityUsd: null, liquiditySol: null, marketCap: 25_000, pairCreatedAt: NOW - 8 * MIN, socials: 1, websites: 0, boosts: 0,
    ...over,
  };
}

function priceAtProgress(pct: number): number {
  // vTokens for that progress, then price = k / vTokens².
  const vTokens = 1_073_000_000 - (793_100_000 * pct) / 100;
  const vSol = (30 * 1_073_000_000) / vTokens;
  return vSol / vTokens;
}

test("curve progress from price matches the curve", () => {
  assert.ok(Math.abs(curveProgressFromPrice(priceAtProgress(40)) - 40) < 0.2);
  const r = reservesFromPrice(priceAtProgress(0));
  assert.ok(Math.abs(r.vSol - 30) < 1e-6);
});

test("new launch screen: passes broad early buying, rejects the usual traps", () => {
  const launch = { at: NOW - 8 * MIN, initialBuySol: 0.5 };
  const ok = screenNewLaunch(pair(), launch, NOW);
  assert.ok(ok.ok, ok.reject ?? "");
  assert.ok(ok.score > 0.4 && ok.score <= 1);
  assert.match(screenNewLaunch(pair(), { ...launch, at: NOW - 1 * MIN }, NOW).reject!, /too new/);
  assert.match(screenNewLaunch(pair(), { ...launch, initialBuySol: 5 }, NOW).reject!, /creator bought/);
  assert.match(screenNewLaunch(pair({ txns: { ...pair().txns, m5: { buys: 30, sells: 40 } } }), launch, NOW).reject!, /buys\/sells/);
  assert.match(screenNewLaunch(pair({ priceChange: { ...pair().priceChange, m5: 300 } }), launch, NOW).reject!, /chasing/);
  assert.match(screenNewLaunch(pair({ priceNative: priceAtProgress(95) }), launch, NOW).reject!, /late/);
  // v2: the final stretch and a flat 5m with buyers ahead now pass.
  assert.ok(screenNewLaunch(pair({ priceNative: priceAtProgress(85) }), { ...launch, at: NOW - 40 * MIN }, NOW).ok);
  assert.ok(screenNewLaunch(pair({ priceChange: { ...pair().priceChange, m5: 0 }, txns: { ...pair().txns, m5: { buys: 15, sells: 12 } }, volume: { ...pair().volume, m5: 2_000 } }), launch, NOW).ok);
});

test("trending screen: liquid, still bid, not parabolic", () => {
  const t = pair({
    dexId: "pumpswap", liquidityUsd: 120_000, marketCap: 900_000, pairCreatedAt: NOW - 6 * 60 * MIN,
    volume: { m5: 20_000, h1: 150_000, h6: 400_000, h24: 900_000 },
    txns: { m5: { buys: 60, sells: 40 }, h1: { buys: 600, sells: 450 }, h24: { buys: 5000, sells: 4000 } },
    priceChange: { m5: 2, h1: 25, h6: 40, h24: 90 },
  });
  assert.ok(screenTrending(t, NOW).ok, screenTrending(t, NOW).reject ?? "");
  assert.match(screenTrending({ ...t, dexId: "pumpfun" }, NOW).reject!, /bonding curve/);
  assert.match(screenTrending({ ...t, liquidityUsd: 5_000 }, NOW).reject!, /liquidity/);
  assert.ok(screenTrending({ ...t, priceChange: { ...t.priceChange, m5: -1 } }, NOW).ok); // small pullback is fine now
  assert.match(screenTrending({ ...t, priceChange: { ...t.priceChange, m5: -8 } }, NOW).reject!, /fading/);
  assert.match(screenTrending({ ...t, liquidityUsd: 40_000, marketCap: 900_000 }, NOW).reject!, /of market cap/);
  assert.match(screenTrending({ ...t, priceChange: { ...t.priceChange, h1: 300 } }, NOW).reject!, /chasing/);
  assert.ok(screenTrending({ ...t, liquidityUsd: 15_000, marketCap: 120_000, pairCreatedAt: NOW - 15 * MIN, volume: { ...t.volume, h1: 12_000 }, txns: { ...t.txns, h1: { buys: 60, sells: 50 } } }, NOW).ok);
});

test("exits: stop, partial take-profit, trailing, time stop", () => {
  const base = { strategy: "new_launch" as const, entryPriceSol: 1, highPriceSol: 1, tp1Done: false, openedAt: NOW - 5 * MIN };
  assert.deepEqual(exitDecision(base, 1.1, NOW), { action: "hold" });
  assert.equal((exitDecision(base, 0.74, NOW) as { reason: string }).reason.startsWith("stop"), true);
  const tp1 = exitDecision(base, 1.55, NOW);
  assert.equal(tp1.action, "sell");
  assert.equal((tp1 as { fraction: number }).fraction, 0.5);
  assert.equal((exitDecision({ ...base, tp1Done: true }, 2.3, NOW) as { fraction: number }).fraction, 1);
  assert.match((exitDecision({ ...base, tp1Done: true, highPriceSol: 2 }, 1.35, NOW) as { reason: string }).reason, /trailing/);
  assert.match((exitDecision({ ...base, openedAt: NOW - 25 * MIN }, 1.05, NOW) as { reason: string }).reason, /time stop/);
  // Trailing in profit before TP1: up 35% at the high, now back to +1% → out; still +20% → hold.
  assert.match((exitDecision({ ...base, highPriceSol: 1.35 }, 1.01, NOW) as { reason: string }).reason, /break-even stop|trailing stop in profit/);
  assert.deepEqual(exitDecision({ ...base, highPriceSol: 1.35 }, 1.2, NOW), { action: "hold" });
  // The break-even stop sits above round-trip costs: up 22%, back to +7% → out (a profit), +10% → hold.
  assert.match((exitDecision({ ...base, highPriceSol: 1.22 }, 1.07, NOW) as { reason: string }).reason, /break-even stop/);
  assert.deepEqual(exitDecision({ ...base, highPriceSol: 1.22 }, 1.1, NOW), { action: "hold" });
  // Trending arms its floor at +15% and keeps +5%.
  assert.match((exitDecision({ ...base, strategy: "trending", highPriceSol: 1.16 }, 1.04, NOW) as { reason: string }).reason, /break-even stop/);
  // Trending has more room.
  assert.deepEqual(exitDecision({ ...base, strategy: "trending" }, 0.9, NOW), { action: "hold" });
});

test("context: BTC/SOL dumping pauses launches; strong tape allows full size", () => {
  const off = cryptoContext({ btcChange24hPct: -5, solChange24hPct: -8, btcTrend: -0.6, nasdaqBias: -0.5, vixScore: -0.6 });
  assert.equal(off.label, "risk-off");
  assert.equal(off.size.trending, 0);
  const cautious = cryptoContext({ btcChange24hPct: -2.5, solChange24hPct: 0, btcTrend: 0, nasdaqBias: null, vixScore: null });
  assert.deepEqual(cautious.size, { new_launch: 0.35, trending: 0.5 });
  const on = cryptoContext({ btcChange24hPct: 3, solChange24hPct: 4, btcTrend: 0.6, nasdaqBias: 0.3, vixScore: 0.2 });
  assert.equal(on.label, "risk-on");
  assert.equal(on.size.new_launch, 1);
});

test("entry gate and P&L", () => {
  const g = { enabled: true, halted: null, openPositions: 1, maxOpenPositions: 3, tradesToday: 2, maxTradesPerDay: 20, pnlTodaySol: -0.5, maxDailyLossSol: 2, freeSol: 5, sizeSol: 0.25, holdsMint: false, tradedMintRecently: false };
  assert.deepEqual(canEnter(g), { ok: true });
  assert.match((canEnter({ ...g, sizeSol: 1.5 }) as { reason: string }).reason, /cap/);
  assert.match((canEnter({ ...g, pnlTodaySol: -2 }) as { reason: string }).reason, /daily loss/);
  assert.match((canEnter({ ...g, freeSol: 0.26 }) as { reason: string }).reason, /free/);
  assert.match((canEnter({ ...g, openPositions: 3 }) as { reason: string }).reason, /open/);
  const pnl = positionPnl({ entrySol: 0.5, tokens: 1000, solOut: 0.3 }, 0.0004);
  assert.ok(Math.abs(pnl.pnlSol - 0.2) < 1e-9 && Math.abs(pnl.pnlPct - 40) < 1e-9);
  assert.deepEqual(validateCryptoSettings({ tradeSizeSol: 0.25, maxOpenPositions: 3, maxTradesPerDay: 20, maxDailyLossSol: 2, slippagePct: 15, priorityFeeSol: 0.0005, paperStartSol: 10 }), []);
  assert.equal(validateCryptoSettings({ tradeSizeSol: 2, maxOpenPositions: 3, maxTradesPerDay: 20, maxDailyLossSol: 2, slippagePct: 15, priorityFeeSol: 0.0005, paperStartSol: 10 }).length, 1);
});

test("parses PumpPortal events, DexScreener pairs, and on-chain fills", () => {
  const created = parseFeedMessage(JSON.stringify({ mint: "Abcpump", txType: "create", name: "Dog", symbol: "DOG", traderPublicKey: "Dev", solAmount: 0.8, vTokensInBondingCurve: 1_073_000_000 - 79_310_000, marketCapSol: 31 }), NOW);
  assert.equal(created?.kind, "new");
  if (created?.kind === "new") {
    assert.equal(created.token.initialBuySol, 0.8);
    assert.equal(created.token.bondingPct, 10);
  }
  assert.equal(parseFeedMessage(JSON.stringify({ mint: "Abcpump", txType: "migrate", pool: "pump-amm" }), NOW)?.kind, "migration");
  assert.equal(parseFeedMessage("not json", NOW), null);
  assert.equal(parseFeedMessage(JSON.stringify({ message: "Successfully subscribed" }), NOW), null);

  const p = parsePair({
    chainId: "solana", dexId: "pumpswap", pairAddress: "X", baseToken: { address: "M", name: "N", symbol: "S" },
    quoteToken: { address: "So11111111111111111111111111111111111111112", symbol: "SOL" }, priceNative: "0.0000012", priceUsd: "0.00021",
    txns: { m5: { buys: 3, sells: 1 } }, volume: { h1: 1000 }, priceChange: { m5: 1.5 }, liquidity: { usd: 50000, quote: 140 }, marketCap: 210000,
    info: { socials: [{}, {}] },
  });
  assert.ok(p);
  assert.equal(p!.priceNative, 0.0000012);
  assert.equal(p!.liquiditySol, 140);
  assert.equal(p!.txns.h1.buys, 0);
  assert.equal(p!.socials, 2);
  assert.equal(parsePair({ pairAddress: "x" }), null);

  const fx = effectFromTransaction(
    {
      meta: {
        preBalances: [2_000_000_000, 0], postBalances: [1_499_000_000, 0],
        preTokenBalances: [], postTokenBalances: [{ mint: "M", owner: "W", uiTokenAmount: { uiAmount: 123456 } }],
      },
      transaction: { message: { accountKeys: [{ pubkey: "W" }, "Other"] } },
    },
    "W",
    "M",
  );
  assert.ok(fx && Math.abs(fx.solDelta + 0.501) < 1e-9 && fx.tokenDelta === 123456);
});
