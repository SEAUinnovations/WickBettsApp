// Pure: what an account really holds (accountFunds.test.ts).
//
// GenesisFX can add "trade credit" to a live account. Credit adds buying power
// (margin) but can't be withdrawn, and losses come out of the real balance.
// How TradeLocker shows it for GenesisFX: Balance = the real cash, the Credit
// field reads 0, and Equity = balance + credit + open P&L. So by default:
//   credit        = equity − balance − open P&L   (auto; or the broker's credit
//                   field when it's filled; or the amount set on the account)
//   cash          = equity − credit − open P&L    (= the balance)  ← what we protect
//   cash equity   = equity − credit                ← what risk %, the daily loss
//                                                   limit and goals work from
//   free margin   = broker's free margin (credit included), or
//                   equity × leverage − margin in use when not reported
//                                                 ← only caps order size
// Default leverage is 1:500 (GenesisFX).

export const DEFAULT_LEVERAGE = 500;

const CREDIT_KEYS = ["credit", "credits", "creditbalance", "tradecredit", "bonus", "bonusbalance"];
const OPEN_PNL_KEYS = ["opennetpnl", "opengrosspnl", "openpnl", "unrealizedpnl", "unrealizedpl", "floatingpnl"];
/** A derived credit under this is fees / swaps noise, not credit. */
const CREDIT_NOISE_USD = 1;
const FREE_MARGIN_KEYS = ["marginavailable", "availablefunds", "freemargin", "availablemargin"];
const USED_MARGIN_KEYS = ["marginused", "initialmarginreq", "usedmargin", "margin"];

function num(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
}

function find(raw: Record<string, unknown>, keys: string[]): number | null {
  const lower = new Map(Object.entries(raw).map(([k, v]) => [k.toLowerCase(), v]));
  for (const k of keys) {
    const v = num(lower.get(k));
    if (v !== null) return v;
  }
  return null;
}

export interface AccountFunds {
  /** Trade credit, read from the broker (its credit field, or equity − balance − open P&L). Never typed in. */
  credit: number;
  creditSource: "broker" | "auto" | "owner" | "none";
  /** Open P&L used (broker's figure, or the positions' sum), null when unknown. */
  openPnl: number | null;
  cashBalance: number | null;
  /** Cash plus open P&L: the equity the bot risks from. */
  cashEquity: number;
  freeMargin: number | null;
  leverage: number;
}

export function accountFunds(x: {
  balance: number | null;
  equity: number;
  raw: Record<string, unknown>;
  /** Ignored since Dec 15: risk follows the broker's own figures, never a typed credit. */
  manualCredit?: number | null | undefined;
  /**
   * Credit the owner confirmed is inside the broker's Balance (Dec 16: GenesisFX showed
   * a blown live account's leftover credit as Balance, with no credit field). Set from the
   * broker's balance at that moment; a later deposit shows as cash above it.
   */
  ownerCredit?: number | null | undefined;
  leverage: number | null | undefined;
  /** Sum of open positions' P&L, when the caller has it (else read from the broker's state). */
  openPnl?: number | null;
}): AccountFunds {
  // GenesisFX accounts are always 1:500 (owner, Dec 16); a saved leverage is ignored.
  const leverage = DEFAULT_LEVERAGE;
  const reported = find(x.raw, CREDIT_KEYS);
  const openPnl = x.openPnl ?? find(x.raw, OPEN_PNL_KEYS);
  // Auto: what equity holds beyond the balance and the open trades.
  const derived = x.balance !== null && openPnl !== null ? x.equity - x.balance - openPnl : null;
  const auto = derived !== null && derived >= CREDIT_NOISE_USD ? Math.round(derived * 100) / 100 : null;
  const brokerCredit = reported !== null && reported > 0 ? reported : auto ?? 0;
  const owner = x.ownerCredit && x.ownerCredit > 0 ? x.ownerCredit : 0;
  const credit = Math.max(brokerCredit, owner);
  const creditSource = owner > brokerCredit ? "owner" : reported !== null && reported > 0 ? "broker" : auto !== null ? "auto" : "none";
  // Credit the owner marked sits inside Balance (not on top of equity), so cash is Balance less it.
  if (owner > brokerCredit && x.balance !== null) {
    const pnl = openPnl ?? x.equity - x.balance;
    const cashBalance = Math.max(0, x.balance - owner);
    let fm = find(x.raw, FREE_MARGIN_KEYS);
    if (fm === null) {
      const used = find(x.raw, USED_MARGIN_KEYS);
      fm = used !== null ? Math.max(0, x.equity - used) : null;
    }
    return { credit, creditSource, openPnl, cashBalance, cashEquity: Math.max(0, cashBalance + pnl), freeMargin: fm, leverage };
  }
  // Cash never exceeds what the broker shows as Balance (GenesisFX keeps credit out of it).
  const fromCredit = openPnl !== null ? x.equity - credit - openPnl : null;
  const cashBalance =
    fromCredit !== null && x.balance !== null ? Math.max(0, Math.min(x.balance, fromCredit))
    : fromCredit !== null ? Math.max(0, fromCredit)
    : x.balance !== null ? Math.max(0, Math.min(x.balance, x.equity - credit))
    : null;
  const cashEquity = Math.max(0, cashBalance !== null && openPnl !== null ? cashBalance + openPnl : x.equity - credit);
  let freeMargin = find(x.raw, FREE_MARGIN_KEYS);
  if (freeMargin === null) {
    const used = find(x.raw, USED_MARGIN_KEYS);
    // Without a broker figure: equity (credit included) less the margin in use.
    freeMargin = used !== null ? Math.max(0, x.equity - used) : null;
  }
  return { credit, creditSource, openPnl, cashBalance, cashEquity, freeMargin, leverage };
}

/** Margin one lot needs: notional ÷ leverage, in account currency. */
export function marginPerLot(price: number, contractSize: number, quoteToAccount: number, leverage: number): number {
  return (price * contractSize * quoteToAccount) / Math.max(1, leverage);
}

/**
 * Most lots free margin allows (keeping a 10% cushion so the order doesn't
 * land right at a margin call), rounded down to the lot step. null when free
 * margin isn't known (then only risk sizing applies).
 */
export function marginCapLots(x: { freeMargin: number | null; price: number; contractSize: number; quoteToAccount: number; leverage: number; lotStep: number; use?: number }): number | null {
  if (x.freeMargin === null) return null;
  const per = marginPerLot(x.price, x.contractSize, x.quoteToAccount, x.leverage);
  if (!(per > 0)) return null;
  // Default 90% of free margin; the auto risk engine passes 50% to keep a buffer.
  const raw = (x.freeMargin * (x.use ?? 0.9)) / per;
  const step = x.lotStep > 0 ? x.lotStep : 0.01;
  return Math.floor(raw / step + 1e-9) * step;
}

/**
 * Applies the free-margin cap to a risk-based size. Risk is already sized from
 * cash; margin (credit included) only decides whether the account can carry it.
 * Too little margin for even the minimum lot → skip the trade.
 */
export function applyMarginCap(
  sizing: { ok: true; lots: number; riskAmount: number },
  cap: number | null,
  minLot: number,
): { ok: true; lots: number; riskAmount: number; note: string | null } | { ok: false; reason: string } {
  if (cap === null || sizing.lots <= cap + 1e-9) return { ...sizing, note: null };
  if (cap < minLot - 1e-9) return { ok: false, reason: `Not enough free margin for the minimum ${minLot} lots (margin, credit included, allows ${Math.max(0, cap).toFixed(2)})` };
  const lots = Number(cap.toFixed(6));
  return { ok: true, lots, riskAmount: (sizing.riskAmount * lots) / sizing.lots, note: `size cut from ${sizing.lots} to ${lots} lots by free margin` };
}

/**
 * Blown: the real cash is gone. Whatever balance is left is trade credit,
 * which isn't money to trade with, so the account halts and takes no more
 * trades. Null when the account is fine.
 */
export function blownReason(f: Pick<AccountFunds, "cashEquity" | "credit">): string | null {
  if (f.cashEquity > 0) return null;
  return f.credit > 0
    ? `Account blown: the cash is gone; the ${f.credit.toFixed(2)} left in the balance is trade credit only, so no more trades`
    : "Account blown: no cash left, so no more trades";
}

/** Open P&L for the equity math: the broker's / positions' figure, else equity − balance − credit (never the credit itself). */
export function openPnlOf(f: Pick<AccountFunds, "openPnl" | "credit">, state: { balance: number | null; equity: number | null }): number {
  if (f.openPnl !== null) return f.openPnl;
  return state.balance !== null && state.equity !== null ? state.equity - state.balance - f.credit : 0;
}

/** Whether the broker state already carries open P&L (else the caller sums the positions). */
export const stateHasOpenPnl = (raw: Record<string, unknown>) => find(raw, OPEN_PNL_KEYS) !== null;

/**
 * A daily-loss halt caused by trade credit coming out of the equity, not by
 * trading: the "loss" (day start − equity now) is about the credit. Pure.
 */
export function isCreditHalt(a: { haltedReason: string | null; dayStartEquity: number | null; lastEquity: number | null; lastCredit: number | null }): boolean {
  if (!a.haltedReason || !/^(Session|Daily) loss limit hit/.test(a.haltedReason)) return false;
  if (a.dayStartEquity === null || a.lastEquity === null || !a.lastCredit || a.lastCredit < 1) return false;
  const drop = a.dayStartEquity - a.lastEquity;
  return drop > 0 && Math.abs(drop - a.lastCredit) <= Math.max(5, a.lastCredit * 0.1);
}

/** The credit figure moved (set, cleared or changed): the day's start must be rebased to cash. */
export const creditChanged = (before: number | null | undefined, now: number) => Math.abs((before ?? 0) - now) >= 1;
