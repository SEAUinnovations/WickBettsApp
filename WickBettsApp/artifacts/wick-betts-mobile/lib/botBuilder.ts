// "Build your bot": the member drags stat cards onto bot characters.
// Pure logic only (tested in botBuilder.test.ts); the screen is
// components/members/BotBuilder.tsx. It saves the same three answers the
// server already stores (PUT /members/profile): the markets of the bots that
// are on, one risk level and one experience level for all of them.

export type BotMarket = 'stocks' | 'options' | 'futures' | 'crypto';
export type RiskLevel = 'low' | 'medium' | 'high';
export type Experience = 'new' | 'some' | 'experienced';

export interface BotDef {
  market: BotMarket;
  name: string;
  icon: string; // Ionicons name
  color: string;
  blurb: string;
}

export const BOTS: BotDef[] = [
  { market: 'stocks', name: 'Stocks bot', icon: 'business-outline', color: '#7AB8FF', blurb: 'Shares like SPY and AAPL' },
  { market: 'options', name: 'Options bot', icon: 'git-branch-outline', color: '#C49BFF', blurb: 'Calls and puts' },
  { market: 'futures', name: 'Futures bot', icon: 'speedometer-outline', color: '#FFB86B', blurb: 'Indices, gold and FX' },
  { market: 'crypto', name: 'Crypto bot', icon: 'logo-bitcoin', color: '#7AE2AA', blurb: 'Bitcoin and other coins' },
];

export type StatCard =
  | { kind: 'risk'; value: RiskLevel; label: string; detail: string }
  | { kind: 'experience'; value: Experience; label: string; detail: string };

/** Risk per trade, as the server sizes paper orders (rules.ts RISK_LEVEL_PCT). */
export const RISK_PCT: Record<RiskLevel, number> = { low: 2, medium: 5, high: 10 };

export const STAT_CARDS: StatCard[] = [
  { kind: 'risk', value: 'low', label: 'Low risk', detail: `${RISK_PCT.low}% a trade` },
  { kind: 'risk', value: 'medium', label: 'Medium risk', detail: `${RISK_PCT.medium}% a trade` },
  { kind: 'risk', value: 'high', label: 'High risk', detail: `${RISK_PCT.high}% a trade` },
  { kind: 'experience', value: 'new', label: 'New trader', detail: 'Plain-English tips' },
  { kind: 'experience', value: 'some', label: 'Some experience', detail: 'Fewer tips' },
  { kind: 'experience', value: 'experienced', label: 'Experienced', detail: 'Straight to the numbers' },
];

export const cardKey = (c: StatCard) => `${c.kind}:${c.value}`;

export interface BuildState {
  markets: BotMarket[];
  risk: RiskLevel | null;
  experience: Experience | null;
}

export function initialBuild(profile: { markets: string[]; experience: string | null; riskLevel: string | null } | null | undefined): BuildState {
  const markets = (profile?.markets ?? []).filter((m): m is BotMarket => BOTS.some((b) => b.market === m));
  const risk = (['low', 'medium', 'high'] as const).find((r) => r === profile?.riskLevel) ?? null;
  const experience = (['new', 'some', 'experienced'] as const).find((e) => e === profile?.experience) ?? null;
  return { markets, risk, experience };
}

/** Dropping a card on a bot turns that bot on and sets the stat (one level covers every bot). */
export function dropCard(state: BuildState, card: StatCard, market: BotMarket): BuildState {
  const markets = state.markets.includes(market) ? state.markets : [...state.markets, market];
  return card.kind === 'risk' ? { ...state, markets, risk: card.value } : { ...state, markets, experience: card.value };
}

export function toggleBot(state: BuildState, market: BotMarket): BuildState {
  return state.markets.includes(market)
    ? { ...state, markets: state.markets.filter((m) => m !== market) }
    : { ...state, markets: [...state.markets, market] };
}

/** What's still missing before the answers can be saved, in order; empty when ready. */
export function missing(state: BuildState): string[] {
  const out: string[] = [];
  if (!state.markets.length) out.push('Drop a card on at least one bot');
  if (!state.risk) out.push('Give your bots a risk card');
  if (!state.experience) out.push('Give your bots an experience card');
  return out;
}

/** Dollars at risk on one trade for a balance and risk level. */
export function riskUsd(balance: number, risk: RiskLevel | null): number | null {
  return risk ? Math.round(balance * RISK_PCT[risk]) / 100 : null;
}

/** Losing streak shown on each bot for its risk level. */
export const LOSS_STREAK: Record<RiskLevel, number> = { low: 10, medium: 5, high: 3 };

/** The streak for a risk level and how far that many losses in a row take the balance down, in % (risk is a share of the balance at each trade). */
export function lossStreak(risk: RiskLevel | null): { losses: number; drawdownPct: number } | null {
  if (!risk) return null;
  const losses = LOSS_STREAK[risk];
  return { losses, drawdownPct: Math.round((1 - (1 - RISK_PCT[risk] / 100) ** losses) * 100) };
}

/** Which bot a template belongs to, from the symbol it was graded on (broker names like NAS100, XAUUSD, BTCUSD). */
export function marketOfLane(symbol: string): BotMarket {
  const s = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (/^(BTC|ETH|SOL|XRP|DOGE|LTC|ADA|AVAX|BNB|LINK|DOT|SHIB|PEPE)(USD|USDT)?$/.test(s)) return 'crypto';
  if (/^(NAS100|SPX500|US30|US2000|GER40|UK100|JPN225|USTEC|US500|XAUUSD|XAGUSD|USOIL|UKOIL|ES|NQ|YM|RTY|GC|CL|MES|MNQ)/.test(s)) return 'futures';
  if (/^[A-Z]{6}$/.test(s) && /(USD|EUR|JPY|GBP|CHF|CAD|AUD|NZD)/.test(s.slice(3))) return 'futures';
  return 'stocks';
}

export interface TemplateLike {
  id: string;
  gradedSymbol: string;
  stats: { trades?: number; winRate?: number; avgR?: number; profitFactor?: number | null } | null;
}

/** The starter strategy for a bot: the template on its market with the best record (needs 5+ graded trades). */
export function starterFor<T extends TemplateLike>(templates: T[], market: BotMarket): T | null {
  const score = (t: T) => {
    const st = t.stats ?? {};
    return (st.profitFactor ?? 0) * 10 + (st.avgR ?? 0) * 5 + (st.winRate ?? 0);
  };
  const fits = templates.filter((t) => marketOfLane(t.gradedSymbol) === market && (t.stats?.trades ?? 0) >= 5);
  return fits.sort((a, b) => score(b) - score(a))[0] ?? null;
}

/** Which bot (if any) a drop point lands on, given each bot's box on screen. */
export function hitBot(x: number, y: number, boxes: Partial<Record<BotMarket, { x: number; y: number; width: number; height: number }>>): BotMarket | null {
  for (const b of BOTS) {
    const r = boxes[b.market];
    if (r && x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) return b.market;
  }
  return null;
}
