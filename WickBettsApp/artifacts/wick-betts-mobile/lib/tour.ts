// The first-run tour: pop-ups that walk a new member through the Auto Trader
// in order. Each step is done when the member has really done it (read from the
// server), so progress follows them across phone and web. Pure logic, tested in
// tour.test.ts; the pop-up is components/onboarding/Tour.tsx.

export interface TourFacts {
  unlocked: boolean; // Auto Trader access
  profileDone: boolean; // bots built (markets, risk, experience)
  agreed: boolean; // member agreement signed
  adopted: boolean; // at least one adopted strategy
  placed: boolean; // an adopted strategy is on a ticker
  approved: boolean; // at least one order approved (open or closed)
}

export type TourTab = 'orders' | 'strategies';

export interface TourStep {
  id: 'welcome' | 'unlock' | 'build' | 'agree' | 'adopt' | 'place' | 'approve' | 'done';
  title: string;
  body: string;
  /** Which highlighted element on screen this step points at (TourTarget id). */
  target: string | null;
  /** Where "Take me there" goes. */
  href: '/autotrader' | null;
  tab?: TourTab;
  done: (f: TourFacts) => boolean;
}

export const STEPS: TourStep[] = [
  {
    id: 'welcome', title: 'Welcome to WickBetts',
    body: 'Your bot finds trades with strategies WickBetts has tested, and you approve every order. This takes about 3 minutes, all on paper money.',
    target: null, href: null, done: () => false,
  },
  {
    id: 'unlock', title: 'Unlock the Auto Trader',
    body: 'Pick your plan and start the Auto Trader. The button shows the price and any free trial before you pay.',
    target: 'unlock', href: '/autotrader', done: (f) => f.unlocked,
  },
  {
    id: 'build', title: 'Build your bot',
    body: 'Drag a risk card and an experience card onto the bots you want: stocks, options, futures or crypto. Then save.',
    target: 'build', href: '/autotrader', done: (f) => f.profileDone,
  },
  {
    id: 'agree', title: 'Sign the member agreement',
    body: 'Read it, tick the box and type your name. Trading can lose money, and this says you understand that.',
    target: 'agree', href: '/autotrader', done: (f) => f.agreed,
  },
  {
    id: 'adopt', title: 'Pick a strategy',
    body: 'Under Your bots, tap "Start with this" on a starter strategy (or open Strategies). Review its rules and adopt it.',
    target: 'bots', href: '/autotrader', tab: 'strategies', done: (f) => f.adopted,
  },
  {
    id: 'place', title: 'Put it on a ticker',
    body: 'Open your adopted strategy and add a ticker, like SPY, ES=F or BTC-USD. Your bot watches it from now on.',
    target: 'tabs', href: '/autotrader', tab: 'strategies', done: (f) => f.placed,
  },
  {
    id: 'approve', title: 'Approve your first order',
    body: 'When your bot finds a setup it asks you here, with the entry, stop and target. Tap Approve to place it on paper. We\'ll notify you.',
    target: 'tabs', href: '/autotrader', tab: 'orders', done: (f) => f.approved,
  },
  {
    id: 'done', title: 'Your bot is working',
    body: 'That\'s it. Watch it in Bot World, check Orders when it asks, and change your bots any time under Your bots. Replay this tour from Settings.',
    target: 'world', href: '/autotrader', done: () => false,
  },
];

/** The index of the first step not done yet (the welcome counts as done once seen). */
export function currentStep(f: TourFacts, welcomed: boolean): number {
  for (let i = 0; i < STEPS.length - 1; i++) {
    const st = STEPS[i];
    if (st.id === 'welcome' ? !welcomed : !st.done(f)) return i;
  }
  return STEPS.length - 1;
}

/** Everything already done before the tour ever showed: an existing member, so skip the tour. */
export const alreadyDone = (f: TourFacts) => STEPS.slice(1, -1).every((s) => s.done(f));

/** "Step 3 of 7" (the closing card isn't numbered). */
export function stepLabel(i: number): string {
  return i >= STEPS.length - 1 ? 'All done' : `Step ${i + 1} of ${STEPS.length - 1}`;
}
