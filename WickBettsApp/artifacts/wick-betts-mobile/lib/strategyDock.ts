// Strategy dock (Dec 17 2026): members drag strategies (WickBetts ones they learned, or their own
// from the AI chat or the blocks) onto a bot. Each attached strategy trains on demo (paper, approve
// each order) and is ready for a live bot after its demo record passes. Pure (strategyDock.test.ts);
// the screen is components/members/StrategyDock.tsx.
import type { BotMarket } from './botBuilder';

export interface DockStrategy {
  id: string;
  name: string;
  status: 'draft' | 'adopted' | 'archived';
  bot?: BotMarket | null;
  placements?: { symbol: string; enabled: boolean }[];
  training?: { closed: number; ready: boolean; next: string };
}

export interface DockStep {
  key: 'pick' | 'attach' | 'adopt' | 'ticker' | 'train' | 'live';
  title: string;
  body: string;
  done: boolean;
}

/** The guided steps, in order, for the member's strategies. The first not done is where they are. */
export function dockSteps(strategies: DockStrategy[], minTrades = 20): DockStep[] {
  const live = strategies.filter((s) => s.status !== 'archived');
  const attached = live.filter((s) => !!s.bot);
  const adopted = attached.filter((s) => s.status === 'adopted');
  const withTicker = adopted.filter((s) => (s.placements ?? []).some((p) => p.enabled));
  const training = withTicker.filter((s) => (s.training?.closed ?? 0) > 0);
  const ready = withTicker.filter((s) => s.training?.ready);
  const best = withTicker.slice().sort((a, b) => (b.training?.closed ?? 0) - (a.training?.closed ?? 0))[0];
  return [
    { key: 'pick', title: 'Pick a strategy', body: 'Use one you learned in WickBetts, or describe your own to the AI builder.', done: live.length > 0 },
    { key: 'attach', title: 'Drag it onto a bot', body: 'Hold a strategy and drop it on the bot that should trade it, or tap it, then tap the bot.', done: attached.length > 0 },
    { key: 'adopt', title: 'Review and adopt it', body: 'Open it, read every rule in plain English and confirm each one. Nothing trades until you do.', done: adopted.length > 0 },
    { key: 'ticker', title: 'Give it a ticker', body: 'Pick the market it watches (SPY, ES=F, BTC-USD…).', done: withTicker.length > 0 },
    { key: 'train', title: 'Train it on demo', body: `Approve the paper orders your bot proposes. ${minTrades} closed demo trades with a profit build its record.`, done: training.length > 0 && ready.length > 0 },
    { key: 'live', title: 'Move it to a live bot', body: best ? (best.training?.ready ? 'It passed demo training.' : best.training?.next ?? `Train ${minTrades} demo trades first.`) : 'Unlocks once a strategy passes demo training.', done: ready.length > 0 },
  ];
}

/** Where the member is: the first step not done (or null when all are). */
export const currentStep = (steps: DockStep[]) => steps.find((s) => !s.done) ?? null;

export type DragItem = { kind: 'template'; id: string } | { kind: 'mine'; id: string };
export const dragKey = (d: DragItem) => `${d.kind}:${d.id}`;

/** The badge for a strategy on a bot. */
export function trainingBadge(s: DockStrategy): { label: string; tone: 'green' | 'orange' | 'muted' } {
  if (s.status !== 'adopted') return { label: 'Review & adopt', tone: 'orange' };
  if (!(s.placements ?? []).some((p) => p.enabled)) return { label: 'Add a ticker', tone: 'orange' };
  if (s.training?.ready) return { label: 'Ready for live', tone: 'green' };
  return { label: `Demo ${s.training?.closed ?? 0} trades`, tone: 'muted' };
}
