import { test } from "node:test";
import assert from "node:assert/strict";
import { copySignals, roundTrips, scoreWallet, swapFromTransaction, tooLate, type WalletSwap } from "./smartMoney.js";

const W = "Wallet1111111111111111111111111111111111111";
const MIN = 60_000;

test("swapFromTransaction reads a buy and a sell from balance changes", () => {
  const tx = (preSol: number, postSol: number, preTok: number, postTok: number) => ({
    blockTime: 1_800_000_000,
    meta: {
      preBalances: [preSol * 1e9],
      postBalances: [postSol * 1e9],
      preTokenBalances: [{ mint: "MintAbcpump", owner: W, uiTokenAmount: { uiAmount: preTok } }],
      postTokenBalances: [{ mint: "MintAbcpump", owner: W, uiTokenAmount: { uiAmount: postTok } }],
    },
    transaction: { signatures: ["sig"], message: { accountKeys: [W] } },
  });
  assert.deepEqual(swapFromTransaction(tx(10, 9, 0, 1000), W), { wallet: W, mint: "MintAbcpump", side: "buy", sol: 1, tokens: 1000, at: 1_800_000_000_000, signature: "sig" });
  assert.equal(swapFromTransaction(tx(9, 10.5, 1000, 0), W)!.side, "sell");
  assert.equal(swapFromTransaction(tx(10, 10, 0, 1000), W), null, "airdrop/transfer is not a swap");
});

const sw = (mint: string, side: "buy" | "sell", sol: number, tokens: number, at: number, wallet = W): WalletSwap => ({ wallet, mint, side, sol, tokens, at, signature: `${mint}${at}` });

test("round trips close when ~all tokens are sold", () => {
  const trips = roundTrips([sw("A", "buy", 1, 100, 0), sw("A", "sell", 0.8, 50, 5 * MIN), sw("A", "sell", 1.0, 45, 9 * MIN), sw("B", "buy", 1, 10, 0)]);
  assert.equal(trips.length, 1);
  assert.ok(Math.abs(trips[0]!.ret - 0.8) < 1e-9);
});

test("a wallet is verified only by observed, better-than-luck returns", () => {
  const trip = (ret: number, i: number) => ({ mint: `m${i}`, solIn: 1, solOut: 1 + ret, ret, openedAt: i * 100 * MIN, closedAt: i * 100 * MIN + 30 * MIN });
  assert.equal(scoreWallet([trip(0.5, 1), trip(0.4, 2)]).status, "watching");
  const good = scoreWallet([0.4, 0.3, -0.2, 0.6, 0.5, 0.2, -0.1, 0.7, 0.3, 0.4].map(trip));
  assert.equal(good.status, "verified");
  const luck = scoreWallet([2, -0.6, -0.7, -0.5, -0.8, 1.5, -0.6, -0.4].map(trip));
  assert.equal(luck.status, "watching");
  const loser = scoreWallet(Array.from({ length: 16 }, (_, i) => trip(i % 4 === 0 ? 0.2 : -0.3, i)));
  assert.equal(loser.status, "rejected");
});

test("copy signals: one verified wallet or two watched wallets; snipers and stale buys ignored", () => {
  const now = 100 * MIN;
  const status = new Map([["V", "verified" as const], ["A", "watching" as const], ["B", "watching" as const], ["R", "rejected" as const]]);
  const sigs = copySignals(
    [sw("X", "buy", 1, 100, now - MIN, "V"), sw("Y", "buy", 1, 100, now - MIN, "A"), sw("Y", "buy", 1, 100, now - 2 * MIN, "B"), sw("Z", "buy", 1, 100, now - MIN, "A"), sw("S", "buy", 1, 100, now - MIN, "V"), sw("Q", "buy", 1, 100, now - 30 * MIN, "V"), sw("R1", "buy", 1, 100, now - MIN, "R")],
    status,
    { now, launchedAt: new Map([["S", now - MIN - 5_000]]) },
  );
  assert.deepEqual(sigs.map((s) => s.mint).sort(), ["X", "Y"]);
  assert.ok(tooLate(sigs.find((s) => s.mint === "X")!, 0.0131 * 1.01 + 0.0)); // entry 0.01/token → 1.32x is too late
});
