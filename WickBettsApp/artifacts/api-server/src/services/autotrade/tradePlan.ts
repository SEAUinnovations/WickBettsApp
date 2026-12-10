// The full trade plan and market biases, laid out for alert emails.
// Pure: builds EmailSection blocks; utils/emailNotifications.ts renders them
// as HTML tables (and plain text). Used for order alerts, the daily brief and
// new options ideas.

import type { EmailSection } from "../../utils/emailNotifications.js";
import type { AnalystPlan, AnalystReport } from "./analyst.js";
import type { OptionIdea } from "./sectorScan.js";
import { BREAKEVEN, breakevenTrigger, TRAIL } from "./trailing.js";

export interface PlanContext {
  /** Coordinator bias −1 … +1 for this symbol and its confidence 0–1. */
  bias: number;
  confidence: number;
  drivers: string[];
  /** e.g. "context bias +0.42: full size". */
  sizeNote: string;
  intermarket?: {
    vix: number | null;
    vixChange24hPct: number | null;
    dollarIndex: number | null;
    dollarChange24hPct: number | null;
    yield10y: number | null;
    yieldChange5dBps: number | null;
  } | null;
  relationships?: Array<{ label: string; status: string }>;
  analyst?: {
    at: number;
    regime: string;
    bias: number;
    confidence: number;
    rationale: string;
    keyLevels: string;
    plan?: AnalystPlan;
  } | null;
  nextEvent?: { name: string; at: number } | null;
}

export interface TradePlan {
  account: string;
  live: boolean;
  symbol: string;
  side: "buy" | "sell";
  lots: number;
  currency: string;
  entry: number;
  stopLoss: number;
  takeProfit: number;
  equity: number;
  /** Money lost if the stop is hit (account currency). */
  riskAmount: number;
  strategy: { label: string; timeframe: string; reason: string };
  /** Nearest support / resistance from the strategy's own bars. */
  levels?: { support: number[]; resistance: number[] };
  context?: PlanContext | null;
  /** 20/50/100 SMA confluence on 15m, 1H, 4H, 1D when the strategy uses it. */
  sma?: {
    score: number;
    verdict: string;
    states: Array<{ tf: string; label: string; sma20: number | null; sma50: number | null; sma100: number | null }>;
  } | null;
}

// ── Formatting ───────────────────────────────────────────────────────────────

export function fmtPrice(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const d = Math.abs(n) >= 1000 ? 2 : Math.abs(n) >= 10 ? 3 : 5;
  return n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}

const money = (n: number, ccy: string) =>
  `${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${ccy}`;
const pct = (n: number, d = 2) => `${n.toFixed(d)}%`;
const signed = (n: number, d = 2) => `${n >= 0 ? "+" : ""}${n.toFixed(d)}`;

export function biasLabel(b: number): string {
  if (b >= 0.5) return "Strongly bullish";
  if (b >= 0.15) return "Bullish";
  if (b > -0.15) return "Neutral";
  if (b > -0.5) return "Bearish";
  return "Strongly bearish";
}

const biasText = (b: number, conf: number) => `${biasLabel(b)} (${signed(b)}, ${Math.round(conf * 100)}% confidence)`;

function utc(t: number): string {
  return new Date(t).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

// ── Order plan ───────────────────────────────────────────────────────────────

export interface PlanNumbers {
  stopDistance: number;
  stopPct: number;
  targetDistance: number;
  targetPct: number;
  rewardRisk: number;
  /** Price where the trade is up one times its risk. */
  oneR: number;
  riskPctOfEquity: number;
  rewardAmount: number;
}

export function planNumbers(p: TradePlan): PlanNumbers {
  const dir = p.side === "buy" ? 1 : -1;
  const stopDistance = Math.abs(p.entry - p.stopLoss);
  const targetDistance = Math.abs(p.takeProfit - p.entry);
  const rewardRisk = stopDistance > 0 ? targetDistance / stopDistance : 0;
  return {
    stopDistance,
    stopPct: (stopDistance / p.entry) * 100,
    targetDistance,
    targetPct: (targetDistance / p.entry) * 100,
    rewardRisk,
    oneR: p.entry + dir * stopDistance,
    riskPctOfEquity: p.equity > 0 ? (p.riskAmount / p.equity) * 100 : 0,
    rewardAmount: p.riskAmount * rewardRisk,
  };
}

function analystPlanRows(plan: AnalystPlan | undefined): Array<[string, string]> {
  if (!plan) return [];
  if (plan.direction === "stand aside") return [["AI plan", "Stand aside"]];
  const zone =
    plan.entryLow !== null && plan.entryHigh !== null
      ? plan.entryLow === plan.entryHigh
        ? fmtPrice(plan.entryLow)
        : `${fmtPrice(plan.entryLow)} – ${fmtPrice(plan.entryHigh)}`
      : "—";
  return [
    ["AI plan", plan.direction === "long" ? "Long" : "Short"],
    ["AI entry zone", zone],
    ["AI stop", fmtPrice(plan.stop)],
    ["AI target 1", fmtPrice(plan.target1)],
    ["AI target 2", fmtPrice(plan.target2)],
  ];
}

function intermarketRows(im: PlanContext["intermarket"]): Array<[string, string]> {
  if (!im) return [];
  const rows: Array<[string, string]> = [];
  if (im.vix !== null) rows.push(["VIX", `${im.vix.toFixed(2)}${im.vixChange24hPct !== null ? ` (${signed(im.vixChange24hPct, 1)}% 24h)` : ""}`]);
  if (im.dollarIndex !== null)
    rows.push(["Dollar index", `${im.dollarIndex.toFixed(2)}${im.dollarChange24hPct !== null ? ` (${signed(im.dollarChange24hPct, 2)}% 24h)` : ""}`]);
  if (im.yield10y !== null)
    rows.push(["10-year yield", `${im.yield10y.toFixed(2)}%${im.yieldChange5dBps !== null ? ` (${signed(im.yieldChange5dBps, 0)} bps 5d)` : ""}`]);
  return rows;
}

/**
 * The order preview: every level the trade will be managed by, in price
 * order, so you can see before it matters where it gets out. Shown first in
 * every order alert (email and push).
 */
export function orderPreview(p: TradePlan): { rows: Array<[string, string]>; beAt: number; trailNote: string } {
  const n = planNumbers(p);
  const beAt = breakevenTrigger(p.side, p.entry, n.stopDistance, n.targetDistance);
  const bePrice = p.entry + (p.side === "buy" ? 1 : -1) * BREAKEVEN.bufferR * n.stopDistance;
  const trailNote = `follows the best price ${fmtPrice(TRAIL.distR * n.stopDistance)} behind once in profit, ${fmtPrice(TRAIL.tightDistR * n.stopDistance)} behind from +${TRAIL.tightenAtR}R`;
  const lv: Array<[number, string, string]> = [
    [p.takeProfit, "Target (take profit)", `${fmtPrice(p.takeProfit)} · +${n.rewardRisk.toFixed(1)}R · ${money(n.rewardAmount, p.currency)}`],
    [beAt, "Break-even trigger", `at ${fmtPrice(beAt)} (${BREAKEVEN.atTargetPct}% of the way to the target) the stop moves to ${fmtPrice(bePrice)}`],
    [p.entry, "Entry", `${fmtPrice(p.entry)} · ${p.side === "buy" ? "BUY" : "SELL"} ${p.lots} lots`],
    [p.stopLoss, "Stop loss (at the broker)", `${fmtPrice(p.stopLoss)} · −1R · −${money(p.riskAmount, p.currency)}`],
  ];
  // Highest price first, as the levels sit on the chart (a short's stop is on top).
  lv.sort((a, b) => b[0] - a[0]);
  return {
    rows: [...lv.map(([, k, v]) => [k, v] as [string, string]), ["Trailing stop", trailNote], ["Bot-side check", "the bot also closes at market if price reaches the stop and the broker's stop hasn't fired"]],
    beAt,
    trailNote,
  };
}

/** Email sections for a placed (or failed) order. */
export function orderPlanSections(p: TradePlan): EmailSection[] {
  const n = planNumbers(p);
  const sideWord = p.side === "buy" ? "Long (buy)" : "Short (sell)";
  const sections: EmailSection[] = [
    { heading: "Order preview", rows: orderPreview(p).rows },
    {
      heading: "Trade plan",
      rows: [
        ["Account", `${p.account}${p.live ? " (LIVE)" : " (demo)"}`],
        ["Instrument", p.symbol],
        ["Direction", sideWord],
        ["Size", `${p.lots} lots`],
        ["Entry", fmtPrice(p.entry)],
        ["Stop loss", `${fmtPrice(p.stopLoss)} (${fmtPrice(n.stopDistance)} pts, ${pct(n.stopPct)})`],
        ["1R checkpoint", fmtPrice(n.oneR)],
        ["Target (take profit)", `${fmtPrice(p.takeProfit)} (${fmtPrice(n.targetDistance)} pts, ${pct(n.targetPct)})`],
        ["Reward : risk", `${n.rewardRisk.toFixed(2)} : 1`],
        ["Risk if stopped", `${money(p.riskAmount, p.currency)} (${pct(n.riskPctOfEquity)} of equity)`],
        ["Reward at target", money(n.rewardAmount, p.currency)],
        ["Account equity", money(p.equity, p.currency)],
      ],
    },
    {
      heading: "Why",
      rows: [
        ["Strategy", `${p.strategy.label}, ${p.strategy.timeframe}`],
      ],
      paragraphs: [p.strategy.reason],
    },
  ];

  if (p.sma) {
    sections.push({
      heading: "Moving averages (20 / 50 / 100 SMA)",
      rows: p.sma.states.map((st) => [st.tf, `${st.label} · ${fmtPrice(st.sma20)} / ${fmtPrice(st.sma50)} / ${fmtPrice(st.sma100)}`] as [string, string]),
      paragraphs: [p.sma.verdict],
    });
  }

  if (p.levels && (p.levels.support.length || p.levels.resistance.length)) {
    sections.push({
      heading: "Nearby levels",
      rows: [
        ["Resistance", p.levels.resistance.length ? p.levels.resistance.map(fmtPrice).join(", ") : "—"],
        ["Support", p.levels.support.length ? p.levels.support.map(fmtPrice).join(", ") : "—"],
      ],
    });
  }

  const c = p.context;
  if (c) {
    const rows: Array<[string, string]> = [
      ["Market-context bias", biasText(c.bias, c.confidence)],
      ["Sizing", c.sizeNote],
      ...intermarketRows(c.intermarket),
    ];
    if (c.relationships?.length) rows.push(["Relationships", c.relationships.map((r) => `${r.label}: ${r.status}`).join("; ")]);
    if (c.nextEvent) rows.push(["Next big news", `${c.nextEvent.name}, ${utc(c.nextEvent.at)}`]);
    sections.push({ heading: "Biases and market context", rows, paragraphs: c.drivers.length ? [`Drivers: ${c.drivers.join("; ")}`] : undefined });

    if (c.analyst) {
      const a = c.analyst;
      sections.push({
        heading: `AI analyst view (${utc(a.at)})`,
        rows: [
          ["Regime", a.regime],
          ["Bias", biasText(a.bias, a.confidence)],
          ...analystPlanRows(a.plan),
          ...(a.keyLevels ? ([["Key levels", a.keyLevels]] as Array<[string, string]>) : []),
        ],
        paragraphs: a.rationale ? [a.rationale] : undefined,
      });
    }
  } else {
    sections.push({ heading: "Biases and market context", paragraphs: ["This strategy doesn't use the market-context agents."] });
  }
  return sections;
}

/** One-line push body for an order. */
export function orderPushBody(p: TradePlan): string {
  const n = planNumbers(p);
  const pv = orderPreview(p);
  return `Entry ${fmtPrice(p.entry)}, stop ${fmtPrice(p.stopLoss)}, break-even at ${fmtPrice(pv.beAt)}, trail ${fmtPrice(TRAIL.distR * n.stopDistance)} behind, target ${fmtPrice(p.takeProfit)} (${n.rewardRisk.toFixed(1)}R), risk ${money(p.riskAmount, p.currency)}`;
}

// ── Daily brief ──────────────────────────────────────────────────────────────

export interface BriefExtras {
  /** Coordinator (rule-based) bias per symbol. */
  coordinator?: Partial<Record<string, { bias: number; confidence: number }>>;
  events?: Array<{ name: string; at: number; approximate: boolean }>;
  ideas?: OptionIdea[];
  sectorHeadline?: string | null;
}

export function briefSections(r: AnalystReport, x: BriefExtras = {}): EmailSection[] {
  const sections: EmailSection[] = [
    { heading: `Market regime: ${r.regime}`, paragraphs: [r.summary, ...(r.relationships ? [r.relationships] : [])] },
  ];

  // Bias table first, so the whole picture fits on one screen.
  const symbols = Object.keys(r.symbols) as Array<keyof AnalystReport["symbols"]>;
  sections.push({
    heading: "Biases",
    rows: symbols.map((s) => {
      const v = r.symbols[s]!;
      const coord = x.coordinator?.[s];
      return [s, `${biasText(v.bias, v.confidence)}${coord ? `; rules ${signed(coord.bias)}` : ""}`] as [string, string];
    }),
  });

  for (const s of symbols) {
    const v = r.symbols[s]!;
    const lv = r.levels?.[s];
    const rows: Array<[string, string]> = [];
    if (lv) rows.push(["Price", fmtPrice(lv.price)]);
    rows.push(...analystPlanRows(v.plan));
    if (lv?.resistance.length) rows.push(["Resistance", lv.resistance.map(fmtPrice).join(", ")]);
    if (lv?.support.length) rows.push(["Support", lv.support.map(fmtPrice).join(", ")]);
    if (v.keyLevels) rows.push(["Key levels", v.keyLevels]);
    sections.push({ heading: `${s}: ${biasLabel(v.bias)}`, rows, paragraphs: v.rationale ? [v.rationale] : undefined });
  }

  if (r.risks.length) sections.push({ heading: "Risks", paragraphs: r.risks.map((k) => `• ${k}`) });

  if (x.events?.length) {
    sections.push({
      heading: "Big news ahead",
      rows: x.events.slice(0, 8).map((e) => [utc(e.at), `${e.name}${e.approximate ? " (estimated date)" : ""}`] as [string, string]),
    });
  }

  if (x.ideas?.length || x.sectorHeadline) {
    sections.push(...ideaSections(x.ideas ?? [], x.sectorHeadline ?? null));
  }
  return sections;
}

// ── Options ideas ────────────────────────────────────────────────────────────

export function ideaSections(ideas: OptionIdea[], headline: string | null, max = 5): EmailSection[] {
  const out: EmailSection[] = [];
  if (headline) out.push({ heading: "Sector leadership", paragraphs: [headline] });
  for (const i of [...ideas].sort((a, b) => b.score - a.score).slice(0, max)) {
    out.push({
      heading: `${i.ticker} ${i.optionType} ${i.strike} exp ${i.expiration} (${i.direction})`,
      rows: [
        ["Contract", i.contract],
        ["Premium", `$${i.premium.toFixed(2)} (bid ${i.bid.toFixed(2)} / ask ${i.ask.toFixed(2)}), ${i.dte} days`],
        ["Underlying", `$${i.underlying.price.toFixed(2)}`],
        ["Underlying target", `$${i.underlying.target.toFixed(2)}`],
        ["Underlying stop", `$${i.underlying.stop.toFixed(2)}`],
        ["Option target", `$${i.option.target.toFixed(2)}`],
        ["Option stop", `$${i.option.stop.toFixed(2)}`],
        ["Delta / IV", `${i.delta.toFixed(2)} / ${(i.iv * 100).toFixed(0)}%`],
        ...(i.group ? ([["Sector", i.group]] as Array<[string, string]>) : []),
      ],
      paragraphs: [...i.reasons, ...(i.contextNote ? [i.contextNote] : [])],
    });
  }
  return out;
}
