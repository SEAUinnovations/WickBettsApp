// Put / call walls (Dec 2026): the strikes where open interest piles up act as
// support (put wall, below price) and resistance (call wall, above price): dealers
// hedging those positions lean against price there, and moves often stall or pin.
// An entry confluence for the options lab:
//
//   call (long):  blocked when the call wall sits between price and the target
//                 (the move has to break the biggest resistance first);
//                 backed when it's clear to the target and a put wall sits below.
//   put (short):  the mirror.
//
// A strike counts as a wall only when its open interest is ≥ 1.5× the average of
// the strikes around price (one big strike, not a flat chain). No open-interest
// data (SPX model chains, a failed fetch) → no read, no block. Pure.

export const WALLS = {
  /** Strikes considered: within this fraction of price. */
  rangePct: 0.1,
  /** A wall's open interest vs the average strike in range. */
  minVsAvg: 1.5,
} as const;

export interface Wall {
  strike: number;
  oi: number;
}

export interface WallRead {
  callWall: Wall | null;
  putWall: Wall | null;
  /** true: walls back the trade; false: a wall is in the way; null: no read. */
  tag: boolean | null;
  ok: boolean;
  reason: string;
}

function wallOf(oi: Map<number, number>, spot: number, above: boolean): Wall | null {
  const inRange = [...oi].filter(([k]) => Math.abs(k - spot) <= spot * WALLS.rangePct);
  if (inRange.length < 3) return null;
  const avg = inRange.reduce((a, [, v]) => a + v, 0) / inRange.length;
  const side = inRange.filter(([k]) => (above ? k > spot : k < spot));
  if (!side.length) return null;
  const [strike, top] = side.reduce((a, b) => (b[1] > a[1] ? b : a));
  return top >= WALLS.minVsAvg * avg && top > 0 ? { strike, oi: top } : null;
}

/** The walls around price, and what they say about a call / put entry aiming at `target`. */
export function wallConfluence(side: "call" | "put", spot: number, target: number | null, callOi: Map<number, number>, putOi: Map<number, number>): WallRead {
  const callWall = wallOf(callOi, spot, true);
  const putWall = wallOf(putOi, spot, false);
  const fmt = (w: Wall | null, name: string) => (w ? `${name} ${w.strike} (${w.oi.toLocaleString("en-US")} OI)` : null);
  const where = [fmt(callWall, "call wall"), fmt(putWall, "put wall")].filter(Boolean).join(", ");
  if (!callWall && !putWall) return { callWall, putWall, tag: null, ok: true, reason: callOi.size || putOi.size ? "no put / call wall stands out" : "no open-interest data" };
  if (side === "call") {
    if (callWall && target !== null && callWall.strike < target) {
      return { callWall, putWall, tag: false, ok: false, reason: `call wall at ${callWall.strike} stands between price ${spot.toFixed(2)} and the target ${target.toFixed(2)} (${callWall.oi.toLocaleString("en-US")} OI): the move likely stalls there` };
    }
    return { callWall, putWall, tag: !!putWall, ok: true, reason: `clear to the target; ${where}` };
  }
  if (putWall && target !== null && putWall.strike > target) {
    return { callWall, putWall, tag: false, ok: false, reason: `put wall at ${putWall.strike} stands between price ${spot.toFixed(2)} and the target ${target.toFixed(2)} (${putWall.oi.toLocaleString("en-US")} OI): the drop likely stalls there` };
  }
  return { callWall, putWall, tag: !!callWall, ok: true, reason: `clear to the target; ${where}` };
}
