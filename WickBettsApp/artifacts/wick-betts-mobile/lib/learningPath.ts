// The Academy's learning path: Learn → Pick a strategy → Practice → Go
// (on your bot, or trading yourself). Plain data; the path card is
// components/learning/LearningPath.tsx.
//
// A strategy marked `bot` opens the strategy builder with its blocks laid out
// (entry, stop, target) but every value empty: members set their own numbers,
// as everywhere else in the builder (docs/adr/0017-member-strategy-selector.md).
import type { Ionicons } from '@expo/vector-icons';
import type { LearningProgress } from './learningStorage';

type Icon = keyof typeof Ionicons.glyphMap;

export type PathStepId = 'learn' | 'strategy' | 'practice' | 'go';

export const PATH_STEPS: { id: PathStepId; label: string; icon: Icon }[] = [
  { id: 'learn', label: 'Learn the basics', icon: 'school-outline' },
  { id: 'strategy', label: 'Pick a strategy', icon: 'git-branch-outline' },
  { id: 'practice', label: 'Practice', icon: 'game-controller-outline' },
  { id: 'go', label: 'Trade it', icon: 'rocket-outline' },
];

/** The lessons in step 1, in order. */
export const BASICS: { id: string; label: string }[] = [
  { id: 'welcome', label: 'Welcome' },
  { id: 'markets-101', label: 'Markets' },
  { id: 'reading-the-chart', label: 'Charts' },
  { id: 'candlestick-encyclopedia', label: 'Candles' },
  { id: 'risk-and-psychology', label: 'Risk' },
];

export const PRACTICE_MODULE = 'trading-simulator';

/** Block kinds only, no values: the builder shows them empty for the member to fill in. */
export interface BotStarter {
  entry: string[];
  stop: string;
  tp: string | null;
}

export interface PathStrategy {
  id: string;
  /** The Academy lesson that teaches it. */
  lesson: string;
  name: string;
  icon: Icon;
  /** Short labels shown on the card. */
  tags: string[];
  /** Null = trade it yourself only (the bot has no block for it yet). */
  bot: BotStarter | null;
}

export const PATH_STRATEGIES: PathStrategy[] = [
  { id: 'orb', lesson: 'opening-range-breakout', name: 'Opening Range Breakout', icon: 'sunny-outline', tags: ['Breakout', 'Market open'],
    bot: { entry: ['opening_range_break'], stop: 'swing', tp: 'r' } },
  { id: 'ma-cross', lesson: 'indicators-toolkit', name: 'Moving Average Cross', icon: 'swap-vertical-outline', tags: ['Trend'],
    bot: { entry: ['ma_cross'], stop: 'atr', tp: 'r' } },
  { id: 'sr-breakout', lesson: 'support-resistance-trading', name: 'Support & Resistance', icon: 'reorder-three-outline', tags: ['Levels', 'Breakout'],
    bot: { entry: ['breakout', 'volume_spike'], stop: 'atr', tp: 'r' } },
  { id: 'vwap', lesson: 'vwap-reversion', name: 'VWAP Reversion', icon: 'pulse-outline', tags: ['Intraday', 'Mean reversion'], bot: null },
  { id: 'fvg', lesson: 'fair-value-gaps', name: 'Fair Value Gaps', icon: 'albums-outline', tags: ['Price action'], bot: null },
  { id: 'scalp', lesson: 'scalping-strategies', name: 'Scalping', icon: 'flash-outline', tags: ['Fast', '1–5 min'], bot: null },
];

export const strategyById = (id: string | null | undefined) => PATH_STRATEGIES.find((s) => s.id === id) ?? null;

export function stepStatus(p: LearningProgress): Record<PathStepId, boolean> {
  const done = (id: string) => p.completedModules.includes(id);
  const picked = strategyById(p.pathStrategy);
  return {
    learn: BASICS.every((b) => done(b.id)),
    strategy: !!picked && done(picked.lesson),
    practice: done(PRACTICE_MODULE) || p.liveSimGame.plays > 0,
    go: false,
  };
}

/** The first step not done yet (the last step once the others are). */
export function currentStep(p: LearningProgress): PathStepId {
  const s = stepStatus(p);
  return PATH_STEPS.find((st) => !s[st.id])?.id ?? 'go';
}
