// The chart-pattern book (Dec 2026): every pattern the vision agent may report,
// documented with how it's drawn, how it's confirmed, where the target and the
// invalidation sit, and the published success rate we start from.
//
// Published rates are only used where there's a named, dated study behind them:
//   TechCharts (Peter Brandt's team), 2017–2021: share of patterns that reached
//   their price objective. Head & shoulders bottom 73.0%, rectangle 67.7%.
// Widely shared tables quoting 75–83% for most patterns give no source and are
// not used. Every other pattern starts at a neutral 50% and is measured by us
// (patternStats.ts): replayed on our own markets' daily / 4H history where the
// bot's detector can find it, and tracked live from every pattern the vision
// agent reports. A prior counts as PRIOR_TRADES trades of evidence, so our own
// results take over quickly.

export type PatternKey =
  | "double_bottom" | "double_top" | "triple_bottom" | "triple_top"
  | "inverse_head_shoulders" | "head_shoulders"
  | "ascending_triangle" | "descending_triangle" | "symmetrical_triangle"
  | "falling_wedge" | "rising_wedge"
  | "bull_flag" | "bear_flag" | "bull_pennant" | "bear_pennant"
  | "cup_handle" | "inverse_cup_handle"
  | "rectangle" | "ascending_channel" | "descending_channel";

export interface PatternDoc {
  key: PatternKey;
  name: string;
  /** bullish / bearish, or bilateral (side set by the breakout direction). */
  bias: "bullish" | "bearish" | "bilateral";
  type: "reversal" | "continuation";
  /** Anchor points the vision model must give (peaks, troughs, touches). */
  minPoints: number;
  drawn: string;
  confirm: string;
  target: string;
  invalidation: string;
  published: { rate: number; source: string } | null;
  /** The bot's own detector for this pattern (patterns.ts), when it has one. */
  detector: "double_bottom" | "double_top" | "inverse_head_shoulders" | "head_shoulders" | "cup_handle" | "inverse_cup_handle" | null;
}

/** How many trades of evidence a prior is worth. */
export const PRIOR_TRADES = 10;

const TECHCHARTS = "TechCharts 2017–2021 study (share reaching the price objective)";

export const PATTERN_BOOK: Record<PatternKey, PatternDoc> = {
  double_bottom: {
    key: "double_bottom", name: "Double bottom", bias: "bullish", type: "reversal", minPoints: 3,
    drawn: "Two troughs at about the same price (within ~0.5 ATR) after a decline, the neckline across the peak between them.",
    confirm: "A close above the neckline.",
    target: "Neckline + (neckline − lowest trough).",
    invalidation: "Below the lower trough.",
    published: null, detector: "double_bottom",
  },
  double_top: {
    key: "double_top", name: "Double top", bias: "bearish", type: "reversal", minPoints: 3,
    drawn: "Two peaks at about the same price after an advance, the neckline across the trough between them.",
    confirm: "A close below the neckline.",
    target: "Neckline − (highest peak − neckline).",
    invalidation: "Above the higher peak.",
    published: null, detector: "double_top",
  },
  triple_bottom: {
    key: "triple_bottom", name: "Triple bottom", bias: "bullish", type: "reversal", minPoints: 5,
    drawn: "Three troughs near one price, the neckline across the two peaks between them.",
    confirm: "A close above the neckline.",
    target: "Neckline + (neckline − lowest trough).",
    invalidation: "Below the lowest trough.",
    published: null, detector: null,
  },
  triple_top: {
    key: "triple_top", name: "Triple top", bias: "bearish", type: "reversal", minPoints: 5,
    drawn: "Three peaks near one price, the neckline across the two troughs between them.",
    confirm: "A close below the neckline.",
    target: "Neckline − (highest peak − neckline).",
    invalidation: "Above the highest peak.",
    published: null, detector: null,
  },
  inverse_head_shoulders: {
    key: "inverse_head_shoulders", name: "Inverse head & shoulders (H&S bottom)", bias: "bullish", type: "reversal", minPoints: 5,
    drawn: "Left shoulder low, a deeper head low, a higher right-shoulder low; the neckline joins the two peaks between them.",
    confirm: "A close above the neckline.",
    target: "Neckline + (neckline − head).",
    invalidation: "Below the right shoulder (conservative) or the head.",
    published: { rate: 0.73, source: TECHCHARTS }, detector: "inverse_head_shoulders",
  },
  head_shoulders: {
    key: "head_shoulders", name: "Head & shoulders (top)", bias: "bearish", type: "reversal", minPoints: 5,
    drawn: "Left shoulder high, a higher head, a lower right-shoulder high; the neckline joins the two troughs between them.",
    confirm: "A close below the neckline.",
    target: "Neckline − (head − neckline).",
    invalidation: "Above the right shoulder (conservative) or the head.",
    published: null, detector: "head_shoulders",
  },
  ascending_triangle: {
    key: "ascending_triangle", name: "Ascending triangle", bias: "bullish", type: "continuation", minPoints: 4,
    drawn: "A flat resistance touched 2+ times and a rising support line of higher lows.",
    confirm: "A close above the flat resistance.",
    target: "Breakout + the triangle's height at its widest.",
    invalidation: "Below the last higher low.",
    published: null, detector: null,
  },
  descending_triangle: {
    key: "descending_triangle", name: "Descending triangle", bias: "bearish", type: "continuation", minPoints: 4,
    drawn: "A flat support touched 2+ times and a falling resistance line of lower highs.",
    confirm: "A close below the flat support.",
    target: "Breakout − the triangle's height at its widest.",
    invalidation: "Above the last lower high.",
    published: null, detector: null,
  },
  symmetrical_triangle: {
    key: "symmetrical_triangle", name: "Symmetrical triangle", bias: "bilateral", type: "continuation", minPoints: 4,
    drawn: "Lower highs and higher lows converging (2+ touches on each line).",
    confirm: "A close outside either line; the side is the breakout's direction.",
    target: "Breakout ± the triangle's height at its widest.",
    invalidation: "Back inside, past the opposite line's last touch.",
    published: null, detector: null,
  },
  falling_wedge: {
    key: "falling_wedge", name: "Falling wedge", bias: "bullish", type: "reversal", minPoints: 4,
    drawn: "Two falling lines converging, the lower one flatter (selling losing steam).",
    confirm: "A close above the upper line.",
    target: "Back to the wedge's start (its highest point).",
    invalidation: "Below the wedge's last low.",
    published: null, detector: null,
  },
  rising_wedge: {
    key: "rising_wedge", name: "Rising wedge", bias: "bearish", type: "reversal", minPoints: 4,
    drawn: "Two rising lines converging, the upper one flatter (buying losing steam).",
    confirm: "A close below the lower line.",
    target: "Back to the wedge's start (its lowest point).",
    invalidation: "Above the wedge's last high.",
    published: null, detector: null,
  },
  bull_flag: {
    key: "bull_flag", name: "Bull flag", bias: "bullish", type: "continuation", minPoints: 4,
    drawn: "A sharp rally (the pole), then a short, tight channel sloping slightly down.",
    confirm: "A close above the flag's upper line.",
    target: "Breakout + the pole's length.",
    invalidation: "Below the flag's low.",
    published: null, detector: null,
  },
  bear_flag: {
    key: "bear_flag", name: "Bear flag", bias: "bearish", type: "continuation", minPoints: 4,
    drawn: "A sharp drop (the pole), then a short, tight channel sloping slightly up.",
    confirm: "A close below the flag's lower line.",
    target: "Breakout − the pole's length.",
    invalidation: "Above the flag's high.",
    published: null, detector: null,
  },
  bull_pennant: {
    key: "bull_pennant", name: "Bull pennant", bias: "bullish", type: "continuation", minPoints: 4,
    drawn: "A sharp rally, then a small symmetrical triangle.",
    confirm: "A close above the pennant's upper line.",
    target: "Breakout + the pole's length.",
    invalidation: "Below the pennant's low.",
    published: null, detector: null,
  },
  bear_pennant: {
    key: "bear_pennant", name: "Bear pennant", bias: "bearish", type: "continuation", minPoints: 4,
    drawn: "A sharp drop, then a small symmetrical triangle.",
    confirm: "A close below the pennant's lower line.",
    target: "Breakout − the pole's length.",
    invalidation: "Above the pennant's high.",
    published: null, detector: null,
  },
  cup_handle: {
    key: "cup_handle", name: "Cup & handle", bias: "bullish", type: "continuation", minPoints: 4,
    drawn: "A rounded U-shaped base between two similar highs (the rim), then a shallow pullback (the handle).",
    confirm: "A close above the rim.",
    target: "Rim + the cup's depth.",
    invalidation: "Below the handle's low.",
    published: null, detector: "cup_handle",
  },
  inverse_cup_handle: {
    key: "inverse_cup_handle", name: "Inverse cup & handle", bias: "bearish", type: "continuation", minPoints: 4,
    drawn: "A rounded dome between two similar lows, then a shallow bounce (the handle).",
    confirm: "A close below the rim.",
    target: "Rim − the dome's height.",
    invalidation: "Above the handle's high.",
    published: null, detector: "inverse_cup_handle",
  },
  rectangle: {
    key: "rectangle", name: "Rectangle (range)", bias: "bilateral", type: "continuation", minPoints: 4,
    drawn: "Flat support and flat resistance, each touched 2+ times.",
    confirm: "A close outside the range; the side is the breakout's direction.",
    target: "Breakout ± the range's height.",
    invalidation: "Back inside, past the middle of the range.",
    published: { rate: 0.677, source: TECHCHARTS }, detector: null,
  },
  ascending_channel: {
    key: "ascending_channel", name: "Ascending channel", bias: "bullish", type: "continuation", minPoints: 4,
    drawn: "Two parallel rising lines, 2+ touches each.",
    confirm: "A bounce off the lower line that closes back up (entry), or a close above the upper line (acceleration).",
    target: "The upper line.",
    invalidation: "A close below the lower line.",
    published: null, detector: null,
  },
  descending_channel: {
    key: "descending_channel", name: "Descending channel", bias: "bearish", type: "continuation", minPoints: 4,
    drawn: "Two parallel falling lines, 2+ touches each.",
    confirm: "A rejection off the upper line that closes back down (entry), or a close below the lower line.",
    target: "The lower line.",
    invalidation: "A close above the upper line.",
    published: null, detector: null,
  },
};

export const PATTERN_KEYS = Object.keys(PATTERN_BOOK) as PatternKey[];

/** One line per pattern, for the vision model's instructions. */
export function patternGuide(): string {
  return PATTERN_KEYS.map((k) => {
    const d = PATTERN_BOOK[k];
    return `- ${k} (${d.name}; ${d.bias} ${d.type}): ${d.drawn} Confirmed by ${d.confirm.toLowerCase()} Target: ${d.target} Invalid: ${d.invalidation}`;
  }).join("\n");
}
