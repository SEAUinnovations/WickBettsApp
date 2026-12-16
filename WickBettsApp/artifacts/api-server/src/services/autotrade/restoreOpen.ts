// After a restart: picks a bot's own open trades back up from the saved list, for
// positions still open at the broker on the same contract and side (Tradovate and
// prop bots). Pure.
export function restoreFrom<T extends { contractId: number; side: "buy" | "sell" }>(
  saved: unknown,
  positions: Array<{ contractId: number; netPos: number }>,
  accountId: string,
  into: Map<string, T>,
): number {
  const list = Array.isArray(saved) ? (saved as T[]) : [];
  let n = 0;
  for (const p of positions) {
    if (p.netPos === 0) continue;
    const k = `${accountId}:${p.contractId}`;
    if (into.has(k)) continue;
    const t = list.find((x) => x && x.contractId === p.contractId && Math.sign(p.netPos) === (x.side === "buy" ? 1 : -1));
    if (t) {
      into.set(k, { ...t });
      n++;
    }
  }
  return n;
}
