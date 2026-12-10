// Lucid Trading rulebook, per plan, phase and size. Pure data + lookups.
//
// Source of truth: Lucid's help center (support.lucidtrading.com), read
// 2026-12-10. Lucid changes rules often: every rule set carries its sources,
// and LUCID_VERIFIED_AT is shown in the app so a stale rulebook is visible.
// When Lucid changes a number, change it here; the bot, the lane odds and the
// app all read these tables.
//
// Platforms: Lucid accounts run on Tradovate (CQG) or Rithmic. There is no
// TradeLocker route. The bot trades Lucid accounts through Tradovate
// ("Sign in with Tradovate" with the Tradovate login Lucid issues; prop
// accounts live in Tradovate's demo environment). Rithmic needs Rithmic's own
// API approval (R|Protocol conformance) before it can be connected.

export const LUCID_VERIFIED_AT = "2026-12-10";

export type PropFirm = "lucid";
export type LucidPlan = "flex" | "pro" | "direct" | "daily";
export type PropPhase = "eval" | "funded";
export type AccountSize = 25_000 | 50_000 | 100_000 | 150_000;
export const ACCOUNT_SIZES: AccountSize[] = [25_000, 50_000, 100_000, 150_000];

/** Choices made at checkout that change the rules. */
export interface PropOptions {
  /** Daily loss limit switched on (Flex and Daily: optional; Pro funded: optional). */
  dll?: boolean;
  /** LucidFlex evaluation: 50% consistency add-on instead of 40%. */
  consistency50?: boolean;
  /** LucidDaily: drawdown type chosen at checkout (funded default intraday). */
  drawdown?: "eod" | "intraday";
}

export interface ScalingTier {
  /** Applies from this much closed simulated profit. */
  fromProfit: number;
  minis: number;
}

export interface PayoutRules {
  /** Profit the cycle needs before a payout can be asked for (first cycle / later cycles). */
  goalProfit: { first: number; later: number };
  /** Days that must each close with at least minDayProfit (LucidFlex). */
  qualifyingDays: number | null;
  minDayProfit: number | null;
  /** Balance profits must exceed before any payout (Initial Max Loss + $100). */
  bufferBalance: number | null;
  minRequest: number;
  /** Largest payout per request (first / later). */
  maxPayout: { first: number; later: number };
  split: number;
}

export interface PropRuleSet {
  firm: PropFirm;
  plan: LucidPlan;
  phase: PropPhase;
  size: AccountSize;
  label: string;
  startBalance: number;
  /** Max Loss Limit: trails the peak balance (EOD close or intraday), then locks. */
  mll: {
    amount: number;
    type: "eod" | "intraday";
    /** Peak balance at which the MLL stops trailing ("Initial Trail Balance"). */
    trailUntil: number;
    /** Where the MLL sits once locked (start + $100). */
    lockedAt: number;
  };
  /** Daily loss limit: always a soft breach at Lucid (no new trades until next session). */
  dll: {
    fixed: number | null;
    /** Funded Pro/Direct after closing above trailUntil: 60% of peak EOD profit, never lower. */
    scalingPctOfPeakProfit: number | null;
  } | null;
  /** Max position in minis (1 mini = 10 micros). */
  maxMinis: number;
  /** LucidFlex funded: max size grows with profit, updated at session end. */
  scaling: ScalingTier[] | null;
  /** Evaluation profit target. */
  profitTarget: number | null;
  /** Largest single day ÷ total profit must be ≤ this (eval: to pass; funded: to request a payout). */
  consistencyPct: number | null;
  /** Minimum trading days to pass an evaluation. */
  minDays: number | null;
  payout: PayoutRules | null;
  /** Daily funded only: reaching this in one day moves the account to live (not a breach). */
  maxDailyProfit: number | null;
  /** Flat-by time, US Eastern. Lucid auto-closes at 4:45 PM ET. */
  flatByEt: string;
  /** Trading high-impact USD news is a hard breach (flat from 1 min before to 1 min after). */
  newsIsHardBreach: boolean;
  /** Microscalping flag: more than this share of profit from trades held ≤ holdSec. */
  microscalp: { maxShare: number; holdSec: number };
  /** Opposite positions in correlated markets across accounts are prohibited. */
  hedgingBanned: true;
  /** No closed trade with ≥ $1 net in this many days → account deleted. */
  inactivityDays: number;
  sources: string[];
}

const S = (n: number) => `https://support.lucidtrading.com/en/articles/${n}`;
const RULES_SOURCES = [S(11404742), S(11404734), S(11404736), S(11404729), S(11404728), S(11404632)];

type BySize<T> = Record<AccountSize, T>;
const by = <T,>(a: T, b: T, c: T, d: T): BySize<T> => ({ 25_000: a, 50_000: b, 100_000: c, 150_000: d });

const TARGET = by(1_250, 3_000, 6_000, 9_000);
const MLL = by(1_000, 2_000, 3_000, 4_500);
const MLL_DIRECT = by(1_000, 2_000, 3_500, 5_000);
const MINIS = by(2, 4, 6, 10);
const DLL_STD = by(600, 1_200, 1_800, 2_700);
const DLL_PRO_EVAL = by<number | null>(null, 1_200, 1_800, 2_700);
const DLL_DIRECT = by<number | null>(null, 1_200, 2_100, 3_000);

const FLEX_SCALING: BySize<ScalingTier[]> = {
  25_000: [{ fromProfit: 0, minis: 1 }, { fromProfit: 1_000, minis: 2 }],
  50_000: [{ fromProfit: 0, minis: 2 }, { fromProfit: 1_000, minis: 3 }, { fromProfit: 2_000, minis: 4 }],
  100_000: [{ fromProfit: 0, minis: 3 }, { fromProfit: 1_000, minis: 4 }, { fromProfit: 2_000, minis: 5 }, { fromProfit: 3_000, minis: 6 }],
  150_000: [{ fromProfit: 0, minis: 4 }, { fromProfit: 1_000, minis: 5 }, { fromProfit: 2_000, minis: 6 }, { fromProfit: 3_000, minis: 8 }, { fromProfit: 4_500, minis: 10 }],
};

const PLAN_LABEL: Record<LucidPlan, string> = { flex: "LucidFlex", pro: "LucidPro", direct: "LucidDirect", daily: "LucidDaily" };

function mllFor(size: AccountSize, amount: number, type: "eod" | "intraday") {
  // Initial Trail Balance = start + MLL + $100; the MLL then locks at start + $100.
  return { amount, type, trailUntil: size + amount + 100, lockedAt: size + 100 };
}

/** Which plan/phase combinations exist (LucidDirect has no evaluation). */
export function lucidPhases(plan: LucidPlan): PropPhase[] {
  return plan === "direct" ? ["funded"] : ["eval", "funded"];
}

/** The rule set for one Lucid account. Throws on a combination Lucid doesn't sell. */
export function lucidRules(plan: LucidPlan, phase: PropPhase, size: AccountSize, opts: PropOptions = {}): PropRuleSet {
  if (!ACCOUNT_SIZES.includes(size)) throw new Error(`Lucid sizes are 25K, 50K, 100K and 150K (got ${size})`);
  if (!lucidPhases(plan).includes(phase)) throw new Error(`${PLAN_LABEL[plan]} has no ${phase} phase`);
  const base = {
    firm: "lucid" as const,
    plan,
    phase,
    size,
    label: `${PLAN_LABEL[plan]} ${size / 1000}K ${phase === "eval" ? "evaluation" : "funded"}`,
    startBalance: size,
    maxMinis: MINIS[size],
    flatByEt: "16:45",
    microscalp: { maxShare: 0.5, holdSec: 5 },
    hedgingBanned: true as const,
    inactivityDays: 30,
    scaling: null,
    profitTarget: null,
    consistencyPct: null,
    minDays: null,
    payout: null,
    maxDailyProfit: null,
    newsIsHardBreach: false,
  };

  if (plan === "flex") {
    if (phase === "eval") {
      return {
        ...base,
        mll: mllFor(size, MLL[size], "eod"),
        dll: opts.dll ? { fixed: DLL_STD[size], scalingPctOfPeakProfit: null } : null,
        profitTarget: TARGET[size],
        consistencyPct: opts.consistency50 ? 0.5 : 0.4,
        minDays: opts.consistency50 ? 2 : 3,
        sources: [S(12945790), S(12945805), S(12945815), ...RULES_SOURCES],
      };
    }
    return {
      ...base,
      mll: mllFor(size, MLL[size], "eod"),
      dll: opts.dll ? { fixed: DLL_STD[size], scalingPctOfPeakProfit: null } : null,
      scaling: FLEX_SCALING[size],
      payout: {
        // Full payout = 50% of profit up to the cap, so the cap needs 2× in profit.
        goalProfit: { first: 2 * by(1_000, 2_000, 2_500, 3_000)[size], later: 2 * by(1_000, 2_000, 2_500, 3_000)[size] },
        qualifyingDays: 5,
        minDayProfit: by(100, 150, 200, 250)[size],
        bufferBalance: null,
        minRequest: 500,
        maxPayout: { first: by(1_000, 2_000, 2_500, 3_000)[size], later: by(1_000, 2_000, 2_500, 3_000)[size] },
        split: 0.9,
      },
      sources: [S(12945795), S(12945796), S(12945808), S(12945815), ...RULES_SOURCES],
    };
  }

  if (plan === "pro") {
    if (phase === "eval") {
      const fixed = DLL_PRO_EVAL[size];
      return {
        ...base,
        mll: mllFor(size, MLL[size], "eod"),
        dll: fixed !== null ? { fixed, scalingPctOfPeakProfit: null } : null,
        profitTarget: TARGET[size],
        sources: [S(12890029), S(12890122), S(12890136), ...RULES_SOURCES],
      };
    }
    const buffer = size + MLL[size] + 100;
    const first = by(1_000, 2_000, 2_500, 3_000)[size];
    const later = by(1_500, 2_500, 3_000, 3_500)[size];
    return {
      ...base,
      mll: mllFor(size, MLL[size], "eod"),
      // The DLL page lists none on 25K; the funded page offers $600. The bot keeps the limit (safer).
      dll: opts.dll === false ? null : { fixed: DLL_STD[size], scalingPctOfPeakProfit: 0.6 },
      consistencyPct: 0.4,
      payout: {
        // A payout of P needs balance ≥ buffer + P.
        goalProfit: { first: buffer - size + first, later: later },
        qualifyingDays: null,
        minDayProfit: null,
        bufferBalance: buffer,
        minRequest: 500,
        maxPayout: { first, later },
        split: 0.9,
      },
      sources: [S(12890069), S(12890092), S(12890109), S(12890122), S(12890136), ...RULES_SOURCES],
    };
  }

  if (plan === "direct") {
    const fixed = DLL_DIRECT[size];
    return {
      ...base,
      mll: mllFor(size, MLL_DIRECT[size], "eod"),
      dll: fixed !== null ? { fixed, scalingPctOfPeakProfit: 0.6 } : null,
      consistencyPct: 0.2,
      payout: {
        goalProfit: { first: by(1_500, 3_000, 6_000, 9_000)[size], later: by(1_250, 2_500, 3_500, 4_500)[size] },
        qualifyingDays: null,
        minDayProfit: null,
        bufferBalance: null,
        minRequest: 500,
        maxPayout: { first: by(1_000, 2_000, 2_500, 3_000)[size], later: by(1_000, 2_500, 3_000, 3_500)[size] },
        split: 0.9,
      },
      sources: [S(12890148), S(12890164), S(12890178), S(12890185), S(12890192), ...RULES_SOURCES],
    };
  }

  // LucidDaily
  const dd = opts.drawdown ?? (phase === "funded" ? "intraday" : "eod");
  if (phase === "eval") {
    return {
      ...base,
      mll: mllFor(size, MLL[size], dd),
      dll: opts.dll ? { fixed: DLL_STD[size], scalingPctOfPeakProfit: null } : null,
      profitTarget: TARGET[size],
      consistencyPct: 0.5,
      minDays: 2,
      sources: [S(15996664), S(15998336), S(15998425), S(16085900), ...RULES_SOURCES],
    };
  }
  const buffer = size + MLL[size] + 100;
  return {
    ...base,
    mll: mllFor(size, MLL[size], dd),
    dll: opts.dll ? { fixed: DLL_STD[size], scalingPctOfPeakProfit: null } : null,
    newsIsHardBreach: true,
    maxDailyProfit: by(6_000, 8_000, 10_000, 12_000)[size],
    payout: {
      goalProfit: { first: buffer - size + 500, later: 500 },
      qualifyingDays: null,
      minDayProfit: null,
      bufferBalance: buffer,
      minRequest: 500,
      // Daily payouts: anything built above the buffer.
      maxPayout: { first: Infinity, later: Infinity },
      split: 0.9,
    },
    sources: [S(15997244), S(15997266), S(15998425), S(16085900), ...RULES_SOURCES],
  };
}

/** Every account Lucid sells, for the app's picker. */
export function lucidCatalog() {
  const plans: LucidPlan[] = ["flex", "pro", "direct", "daily"];
  return plans.map((plan) => ({
    plan,
    label: PLAN_LABEL[plan],
    phases: lucidPhases(plan),
    sizes: ACCOUNT_SIZES,
    options: {
      dll: plan === "flex" || plan === "daily" ? "optional" : plan === "pro" ? "optional on funded" : "always",
      consistency50: plan === "flex" ? "eval add-on" : null,
      drawdown: plan === "daily" ? ["intraday", "eod"] : null,
    },
    blurb:
      plan === "flex"
        ? "No consistency once funded, no DLL unless chosen; funded size scales with profit; 5 profit days per payout."
        : plan === "pro"
          ? "No consistency in the evaluation; 40% consistency and a buffer for payouts; full size from day one."
          : plan === "direct"
            ? "Straight to funded. Tightest rules: 20% consistency and a daily loss limit."
            : "Daily payouts above the buffer. Intraday drawdown by default; trading red-folder USD news breaches the funded account.",
  }));
}

export function isLucidPlan(v: unknown): v is LucidPlan {
  return v === "flex" || v === "pro" || v === "direct" || v === "daily";
}
export function isSize(v: unknown): v is AccountSize {
  return ACCOUNT_SIZES.includes(Number(v) as AccountSize);
}
