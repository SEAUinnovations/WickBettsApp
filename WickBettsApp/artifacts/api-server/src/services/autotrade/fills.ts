// Real fills for a closed TradeLocker position, from the account's orders
// history (GET /trade/accounts/{id}/ordersHistory). Pure; fills.test.ts.
//
// TradeLocker opens a position with an order whose isOpen is true and closes
// it with one or more orders (market close, stop, target) whose isOpen is
// false. Every filled order carries the positionId it belongs to.

export interface HistoryOrder {
  id: string;
  positionId: string | null;
  tradableInstrumentId: number | null;
  side: string;
  status: string;
  filledQty: number;
  avgPrice: number | null;
  isOpen: boolean | null;
  /** ms since epoch, when known. */
  lastModified: number | null;
}

export interface PositionFills {
  entry: number;
  exit: number;
  qty: number;
  closedAt: number | null;
}

/** Column order from TradeLocker's docs example, used when /trade/config has no ordersHistoryConfig. */
export const DEFAULT_ORDER_HISTORY_COLUMNS = [
  "id", "tradableInstrumentId", "routeId", "qty", "side", "type", "status", "filledQty", "avgPrice", "price", "stopPrice",
  "validity", "expireDate", "createdDate", "lastModified", "isOpen", "positionId", "stopLoss", "stopLossType", "takeProfit", "takeProfitType", "strategyId",
];

const num = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};

export function parseHistoryRow(cols: string[], row: unknown[]): HistoryOrder {
  const r: Record<string, unknown> = {};
  cols.forEach((c, i) => (r[c] = row[i]));
  const open = r.isOpen;
  return {
    id: String(r.id ?? ""),
    positionId: r.positionId === null || r.positionId === undefined || r.positionId === "" ? null : String(r.positionId),
    tradableInstrumentId: num(r.tradableInstrumentId),
    side: String(r.side ?? ""),
    status: String(r.status ?? ""),
    filledQty: num(r.filledQty) ?? 0,
    avgPrice: num(r.avgPrice),
    isOpen: open === true || open === "true" ? true : open === false || open === "false" ? false : null,
    lastModified: num(r.lastModified),
  };
}

function vwap(orders: HistoryOrder[]): { price: number; qty: number } | null {
  let q = 0;
  let pq = 0;
  for (const o of orders) {
    // TradeLocker sometimes reports a filled order's avgPrice as 0: that's "unknown", not a price.
    if (!(o.filledQty > 0) || o.avgPrice === null || !(o.avgPrice > 0)) continue;
    q += o.filledQty;
    pq += o.filledQty * o.avgPrice;
  }
  return q > 0 ? { price: pq / q, qty: q } : null;
}

/**
 * Entry and exit fills of one position. Null until both sides are in the
 * history (the closing order can show up a little after the position goes).
 */
export function fillsForPosition(orders: HistoryOrder[], positionId: string): PositionFills | null {
  const mine = orders.filter((o) => o.positionId === positionId && /^filled$/i.test(o.status) && o.filledQty > 0);
  const opening = mine.filter((o) => o.isOpen === true);
  const closing = mine.filter((o) => o.isOpen === false);
  const e = vwap(opening);
  const x = vwap(closing);
  if (!e || !x) return null;
  const closedAt = closing.reduce<number | null>((m, o) => (o.lastModified !== null && (m === null || o.lastModified > m) ? o.lastModified : m), null);
  return { entry: e.price, exit: x.price, qty: x.qty, closedAt };
}

/** P&L in account currency from real fills (before commission and swap). */
export function fillPnl(x: { side: string; entry: number; exit: number; qty: number; contractSize: number; quoteToAccount: number }): number {
  const dir = /sell|short/i.test(x.side) ? -1 : 1;
  return dir * (x.exit - x.entry) * x.qty * x.contractSize * x.quoteToAccount;
}

/**
 * The bot's estimate and the fill-based P&L far apart (more than 2x and $2)
 * usually means the contract size the bot sizes with doesn't match the broker's.
 */
export function contractMismatch(fillBased: number, brokerScaled: number | null): boolean {
  if (brokerScaled === null || !Number.isFinite(brokerScaled)) return false;
  const a = Math.abs(fillBased);
  const b = Math.abs(brokerScaled);
  if (Math.abs(a - b) < 2) return false;
  const lo = Math.min(a, b);
  return lo === 0 ? Math.max(a, b) >= 2 : Math.max(a, b) / lo > 2;
}

export interface ClosedFromHistory extends PositionFills {
  positionId: string;
  tradableInstrumentId: number | null;
  /** Side of the opening order (buy = long). */
  side: string;
  openedAt: number | null;
}

/** Every position in the history with both an opening and a closing fill. */
export function closedPositions(orders: HistoryOrder[]): ClosedFromHistory[] {
  const ids = new Set(orders.map((o) => o.positionId).filter((p): p is string => !!p));
  const out: ClosedFromHistory[] = [];
  for (const id of ids) {
    const f = fillsForPosition(orders, id);
    if (!f) continue;
    const open = orders.find((o) => o.positionId === id && o.isOpen === true && /^filled$/i.test(o.status));
    if (!open) continue;
    out.push({ ...f, positionId: id, tradableInstrumentId: open.tradableInstrumentId, side: open.side, openedAt: open.lastModified });
  }
  return out;
}
