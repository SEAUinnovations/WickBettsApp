// The desk bus: how the bots work together.
//
// Every bot reports what it does here (signals, orders, closes), and each one
// reads it before acting:
//   - one market, one view: a bot won't open against a position another bot
//     holds on the same market (GenesisFX NAS100 long vs Tradovate MNQ short vs
//     a QQQ put), so you never pay twice to be flat;
//   - concentration: at most MAX_PER_MARKET positions on one market across all
//     bots (at 10% a trade, three bots long the Nasdaq is one 30% bet);
//   - hand-offs: futures orders and signals become theses for the options desk
//     (NAS100 long → QQQ calls), with the futures entry, stop and target.
// In memory (one server process); positions are rebuilt from the bots' own
// order and close events and expire after a day in case a close was missed.

export type DeskBot = "genesisfx" | "tradovate" | "prop" | "options" | "zerodte";
export type Dir = "long" | "short";

/** Symbols that are the same market. */
const MARKET_OF: Record<string, string> = {
  NAS100: "nasdaq", MNQ: "nasdaq", NQ: "nasdaq", QQQ: "nasdaq",
  SPX500: "sp500", MES: "sp500", ES: "sp500", SPY: "sp500", SPX: "sp500", XSP: "sp500",
  US30: "dow", MYM: "dow", YM: "dow", DIA: "dow",
  XAUUSD: "gold", MGC: "gold", GC: "gold", GLD: "gold",
  XAGUSD: "silver", SIL: "silver", SLV: "silver",
  BTCUSD: "bitcoin", ETHUSD: "ether", SOLUSD: "solana", GBPJPY: "gbpjpy",
  EURUSD: "eurusd", GBPUSD: "gbpusd", USDJPY: "usdjpy", AUDUSD: "audusd", USDCAD: "usdcad", USDCHF: "usdchf", NZDUSD: "nzdusd",
};
export const MARKET_LABEL: Record<string, string> = { nasdaq: "Nasdaq", sp500: "S&P 500", dow: "Dow", gold: "gold", silver: "silver", bitcoin: "bitcoin", ether: "ether", solana: "solana", gbpjpy: "GBP/JPY", eurusd: "EUR/USD", gbpusd: "GBP/USD", usdjpy: "USD/JPY", audusd: "AUD/USD", usdcad: "USD/CAD", usdchf: "USD/CHF", nzdusd: "NZD/USD" };
/** Options-desk ETF for each futures market. */
export const ETF_OF: Record<string, string> = { nasdaq: "QQQ", sp500: "SPY", dow: "DIA", gold: "GLD", silver: "SLV" };
export const MAX_PER_MARKET = 2;

export function marketOf(symbol: string | null | undefined): string | null {
  if (!symbol) return null;
  const s = symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (MARKET_OF[s]) return MARKET_OF[s]!;
  // Futures contracts like MNQZ6 / MESH7.
  const root = s.replace(/[FGHJKMNQUVXZ]\d{1,2}$/, "");
  return MARKET_OF[root] ?? null;
}

export interface DeskPosition {
  bot: DeskBot;
  accountId: string;
  live: boolean;
  symbol: string;
  market: string;
  dir: Dir;
  at: number;
}

export interface DeskNote {
  bot: DeskBot;
  accountId: string;
  live: boolean;
  kind: "signal" | "order" | "close";
  symbol: string;
  market: string;
  dir: Dir | null;
  entry?: number | null;
  stop?: number | null;
  target?: number | null;
  reason: string;
  at: number;
}

const positions: DeskPosition[] = [];
const notes: DeskNote[] = [];
const DAY = 86_400_000;

export function dirOf(side: string | null | undefined): Dir | null {
  if (!side) return null;
  return /^(buy|long|call)/i.test(side) ? "long" : /^(sell|short|put)/i.test(side) ? "short" : null;
}

function prune(now: number): void {
  for (let i = positions.length - 1; i >= 0; i--) if (now - positions[i]!.at > DAY) positions.splice(i, 1);
  while (notes.length > 300 || (notes[0] && now - notes[0].at > DAY)) notes.shift();
}

/** A bot reports what it did. Orders add a position, closes remove it. */
export function report(n: Omit<DeskNote, "market" | "at"> & { at?: number }): void {
  const market = marketOf(n.symbol);
  if (!market) return;
  const at = n.at ?? Date.now();
  prune(at);
  notes.push({ ...n, market, at });
  if (n.kind === "order" && n.dir) positions.push({ bot: n.bot, accountId: n.accountId, live: n.live, symbol: n.symbol, market, dir: n.dir, at });
  if (n.kind === "close") {
    const i = positions.findIndex((p) => p.accountId === n.accountId && p.market === market && (p.symbol === n.symbol || !n.dir || p.dir === n.dir));
    if (i >= 0) positions.splice(i, 1);
  }
}

/**
 * Before a bot opens: does another bot already hold this market the other
 * way, or is the market already carrying MAX_PER_MARKET positions?
 * Only positions in the same environment (demo with demo, live with live) count.
 */
export function deskCheck(q: { bot: DeskBot; accountId: string; live: boolean; symbol: string; dir: Dir; now?: number }): { ok: true; note: string } | { ok: false; reason: string } {
  const market = marketOf(q.symbol);
  if (!market) return { ok: true, note: "" };
  prune(q.now ?? Date.now());
  const same = positions.filter((p) => p.market === market && p.live === q.live);
  const against = same.find((p) => p.dir !== q.dir);
  const label = MARKET_LABEL[market] ?? market;
  if (against) {
    return { ok: false, reason: `Desk: ${botName(against.bot)} holds ${label} ${against.dir} (${against.symbol}); not opening ${q.dir} against our own position` };
  }
  if (same.length >= MAX_PER_MARKET) {
    return { ok: false, reason: `Desk: already ${same.length} ${label} ${q.dir} positions across the bots (${same.map((p) => `${botName(p.bot)} ${p.symbol}`).join(", ")}); one market, one bet` };
  }
  const now = q.now ?? Date.now();
  const recent = notes.filter((n) => n.market === market && n.live === q.live && n.bot !== q.bot && n.dir === q.dir && now - n.at < 3 * 3_600_000);
  return { ok: true, note: same.length ? `desk: ${same.map((p) => `${botName(p.bot)} also ${p.dir} ${p.symbol}`).join(", ")}` : recent.length ? `desk: agrees with ${botName(recent[recent.length - 1]!.bot)}'s ${recent[recent.length - 1]!.kind}` : "" };
}

/** A runner's view of its own open positions replaces what the desk had for that account. */
export function syncAccount(bot: DeskBot, accountId: string, live: boolean, open: Array<{ symbol: string; dir: Dir }>, now = Date.now()): void {
  for (let i = positions.length - 1; i >= 0; i--) if (positions[i]!.accountId === accountId) positions.splice(i, 1);
  for (const o of open) {
    const market = marketOf(o.symbol);
    if (market) positions.push({ bot, accountId, live, symbol: o.symbol, market, dir: o.dir, at: now });
  }
}

/** Futures ideas handed to the options desk (last few hours, same environment). */
export function handoffs(sinceMs: number, live: boolean): DeskNote[] {
  return notes.filter((n) => (n.bot === "genesisfx" || n.bot === "tradovate") && n.kind !== "close" && n.at >= sinceMs && n.live === live && ETF_OF[n.market]);
}

export function deskSnapshot(): { positions: DeskPosition[]; notes: DeskNote[] } {
  prune(Date.now());
  return { positions: [...positions], notes: notes.slice(-60).reverse() };
}

export function botName(b: DeskBot): string {
  return b === "genesisfx" ? "Futures" : b === "tradovate" ? "Futures · Tradovate" : b === "prop" ? "Prop bot" : b === "zerodte" ? "Options · 0DTE" : "Options";
}

/** Tests only. */
export function _resetDesk(): void {
  positions.length = 0;
  notes.length = 0;
}
