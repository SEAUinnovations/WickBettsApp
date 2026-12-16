import { test } from "node:test";
import assert from "node:assert/strict";
import { restoreFrom } from "./restoreOpen.js";

const t = (contractId: number, side: "buy" | "sell") => ({ laneId: "l", symbol: "NAS100", contract: "MNQZ6", contractId, side, qty: 1, entry: 100, risk: 10, initialStop: 90, stop: 95, target: 130, best: 110, openedAt: 1, why: "x" });

test("after a restart, open positions pick their saved trade back up (same contract and side only)", () => {
  const into = new Map<string, ReturnType<typeof t>>();
  const saved = [t(1, "buy"), t(2, "sell"), t(3, "buy")];
  const n = restoreFrom(saved, [{ contractId: 1, netPos: 2 }, { contractId: 2, netPos: 1 }, { contractId: 4, netPos: 1 }, { contractId: 3, netPos: 0 }], "acc", into);
  assert.equal(n, 1); // 2 flipped side, 4 not saved, 3 closed
  assert.equal(into.get("acc:1")!.stop, 95, "keeps the trailed stop");
  assert.equal(restoreFrom(saved, [{ contractId: 1, netPos: 2 }], "acc", into), 0, "already tracked");
  assert.equal(restoreFrom(null, [{ contractId: 1, netPos: 2 }], "other", new Map()), 0);
});
