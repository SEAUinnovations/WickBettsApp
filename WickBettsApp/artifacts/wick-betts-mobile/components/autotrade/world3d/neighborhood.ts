// Bot World as a neighborhood. Where a bot lives follows how it's doing:
// its P&L in dollars since its starting capital is its "wealth", and that
// picks the part of town; today's P&L and its state pick how it behaves there.
//
//   THE HILLS     mansions on terraces, pool, fancy cars   (+$500 or more)  lives there: champagne and cigars by the pool
//   THE SUBURBS   houses, lawns, picket fences, a hoop     ($0 to +$500)    lives there; when it's up, it heads up to
//                                                                           the Hills to party now and then, then comes home
//   THE BLOCK     brick walk-ups, fire escapes, graffiti   (below $0)       stays on the block
// A LIVE bot (real money) also lives in the Hills once its real balance is
// $500 or more; demo balances aren't real, so a demo bot goes by profit only.
// Only live bots move: they walk between homes, party and work out at the gym
// behind the apartment walk-ups (outingAt). A demo bot stays at its home.
// A bot in a trade stays home at its desk. Downtown is scenery now. Parties in
// the Hills bring ASHHEAD women guests, confetti and champagne popping.
//
// When a bot's wealth crosses a line it walks down the street to its new home.
// Nothing floats over the street: each bot shows only its name under it, in
// the font of its part of town, colored by its state (trading, up/down today,
// off, halted). Its trades, chart screen and watchlist appear only when you
// tap it. The market is still here, just as part of the town: the water tower
// on the roof is the coordinator (its light = average bias), the TV antennas
// are the market agents, the newspaper box on the corner is the paper.
//
// Billboards carry the market: a rooftop S&P 500 heatmap (sectors → stocks,
// sized by market cap, colored by today's change), a roadside board with the
// indexes and breadth, and the watchlist groups over the corner store. Tap one
// to open the full market board.
//
// The town is split in two: neighborhoodStatic() (buildings, streets,
// billboards; rebuilt only when the market board changes, so the screen can
// keep its drawing between frames) and buildNeighborhood() (bots, smoke, the
// moving car). Pure apart from caches: the static town and each bot's walk.

import { box, frustum, mix, prism, rotY, transform, type Face, type Shape, type V3 } from './engine';
import { mailTruck, shuttle } from './mailTruck';
import { flightShapes, flights } from './desk';
import { champagneShapes, POP_MS, type Pop } from './champagne';
import { GLAM_TRAITS, OPTIONS_TRAITS, PROP_TRAITS, TRAITS, ashhead, faceToward, moodPose, type Pose, type Traits } from './ashhead';
import { botName, type Info, type WorldData, type WorldTrade } from './scene';
import { heatColor, squarify, type Board } from './heatmap';

export type Tier = 'block' | 'downtown' | 'suburbs' | 'hills';
export const TIER_LABEL: Record<Tier, string> = { block: 'The Block', downtown: 'Downtown', suburbs: 'The Suburbs', hills: 'The Hills' };
/** Profit since the starting capital, in dollars, that buys a home in the Hills. */
export const HILLS_USD = 500;

/** Fonts loaded in app/_layout.tsx, one per part of town. */
export const TIER_FONT: Record<Tier, string> = {
  block: 'PermanentMarker_400Regular',
  downtown: 'BlackOpsOne_400Regular',
  suburbs: 'Fredoka_600SemiBold',
  hills: 'PlayfairDisplay_700Bold_Italic',
};

export const NEIGHBORHOOD_CAMERA = { yaw: -0.3, pitch: 0.58, dist: 86 } as const;
/** The point the town camera orbits: the middle of the spread-out plan. */
export const NEIGHBORHOOD_TARGET: V3 = [3 * 1.3, 0.6, -4 * 1.3];
export const NEIGHBORHOOD_FOG = '#E8DCC4';

export type BotState = 'trading' | 'winning' | 'losing' | 'off' | 'halted';

// ── Time of day ─────────────────────────────────────────────────────────────

export interface Sky {
  /** Sun elevation in degrees. */
  elev: number;
  /** 0 = full day … 1 = deep night. */
  night: number;
  /** 0 day, 1 dusk/dawn, 2 night: picks how many windows and lamps are lit. */
  level: 0 | 1 | 2;
  stops: Array<[string, string]>;
  fog: string;
  /** Where to draw the sun / moon (shares of the scene's width and height), null when below the horizon. */
  sun: { x: number; y: number } | null;
  moon: { x: number; y: number } | null;
}

const lerp = (a: string, b: string, t: number) => mix(a, b, Math.max(0, Math.min(1, t)));

/**
 * The sky for a moment: the sun's elevation from the date, the clock and the
 * device's time zone (longitude ≈ −UTC offset × 15°, latitude 40°N), then
 * day / golden hour / night colors blended by it.
 */
export function skyAt(date: Date, latDeg = 40): Sky {
  const rad = Math.PI / 180;
  const start = Date.UTC(date.getUTCFullYear(), 0, 0);
  const dayOfYear = Math.floor((date.getTime() - start) / 86_400_000);
  const lon = -date.getTimezoneOffset() / 4;
  const decl = 23.44 * Math.sin(((2 * Math.PI) / 365) * (dayOfYear - 81));
  const solarHours = date.getUTCHours() + date.getUTCMinutes() / 60 + lon / 15;
  const ha = 15 * (solarHours - 12);
  const elev = Math.asin(Math.sin(latDeg * rad) * Math.sin(decl * rad) + Math.cos(latDeg * rad) * Math.cos(decl * rad) * Math.cos(ha * rad)) / rad;
  const night = Math.max(0, Math.min(1, (6 - elev) / 14));
  const warm = Math.max(0, 1 - Math.abs(elev - 1) / 7);
  const DAY = ['#8EC3E6', '#F3E5C8', '#D9C9A8'];
  const DUSK = ['#4B5C93', '#F29A5C', '#E3B98C'];
  const NIGHT = ['#050817', '#141C3A', '#1A2133'];
  const stops = DAY.map((d, i) => lerp(lerp(d, NIGHT[i]!, night), DUSK[i]!, warm * 0.75));
  const fog = lerp(lerp('#E8DCC4', '#141B2E', night), '#D9A27A', warm * 0.6);
  const level: 0 | 1 | 2 = night > 0.75 ? 2 : night > 0.2 ? 1 : 0;
  // Sun moves east → west across the sky with the hour angle; the moon sits opposite.
  const across = Math.max(-1, Math.min(1, ha / 110));
  const sun = elev > -3 ? { x: 0.5 + across * 0.42, y: 0.5 - (Math.max(-3, elev) / 70) * 0.48 } : null;
  const moon = night > 0.35 ? { x: 0.5 - across * 0.38, y: 0.12 + 0.1 * Math.abs(across) } : null;
  return { elev, night, level, stops: [['0', stops[0]!], ['0.55', stops[1]!], ['1', stops[2]!]], fog, sun, moon };
}

/**
 * Where a bot lives from its P&L in dollars since its starting capital (unknown: the suburbs).
 * balanceUsd: a LIVE bot's real balance; $500+ of real money also buys the Hills. Demo bots pass none.
 */
export function tierFor(pnlUsd: number | null, balanceUsd: number | null = null): Tier {
  if (balanceUsd !== null && Number.isFinite(balanceUsd) && balanceUsd >= HILLS_USD) return 'hills';
  if (pnlUsd === null || !Number.isFinite(pnlUsd)) return 'suburbs';
  if (pnlUsd >= HILLS_USD) return 'hills';
  if (pnlUsd < 0) return 'block';
  return 'suburbs';
}

/** Name style: the part of town picks the font; the bot's state tints it. */
export function nameStyle(tier: Tier, state: BotState): { font: string; color: string; outline: string; letterSpacing: number } {
  const base: Record<Tier, { color: string; outline: string; letterSpacing: number }> = {
    block: { color: '#F8FAFC', outline: '#111111', letterSpacing: 0.5 },
    downtown: { color: '#FACC15', outline: '#1F2937', letterSpacing: 1.2 },
    suburbs: { color: '#FFFFFF', outline: '#2F6B3A', letterSpacing: 0.3 },
    hills: { color: '#F5D27A', outline: '#4A3410', letterSpacing: 0.4 },
  };
  const b = base[tier];
  const color =
    state === 'halted' ? '#EF4444'
    : state === 'off' ? mix(b.color, '#9CA3AF', 0.6)
    : state === 'winning' ? mix(b.color, '#4ADE80', 0.4)
    : state === 'losing' ? mix(b.color, '#F87171', 0.45)
    : b.color;
  return { font: TIER_FONT[tier], color, outline: state === 'off' ? '#374151' : b.outline, letterSpacing: state === 'halted' ? 0 : b.letterSpacing };
}

// ── The street and the homes ────────────────────────────────────────────────

/** Center line of the main street, from the Block (front-left) up to the Hills' gate. */
const STREET: V3[] = [[-4, 0, -35], [-4, 0, -8], [-1.6, 0, 0], [3.2, 0, 5.0], [8.6, 0, 6.6], [12.4, 0, 8.4], [12.4, 1.2, 12.4]];
/** Street-facing wall of the city buildings (the sidewalk runs to x −6.8). */
const CITY_FACE = -7.0;
const RIM: V3 = [4.4, 2.8, -13.15];

type Act = 'stoop' | 'bike' | 'hangout' | 'mow' | 'hoops' | 'toast' | 'stroll' | 'phone' | 'dice' | 'jog' | 'grill' | 'dog' | 'bench' | 'golf' | 'lounge'
  // Outings: dancing at a Hills party, and the gym's stations.
  | 'party' | 'pullup' | 'curl' | 'bag' | 'squat';
interface Home {
  at: V3;
  act: Act;
  /** Faces this point (stoop, hangout, toast). */
  look?: V3;
  /** Back-and-forth route (bike, mow), or a loop center (stroll). */
  path?: [V3, V3];
}

const STEP_TOP = 0.54;
const HOMES: Record<Tier, Home[]> = {
  block: [
    { at: [CITY_FACE + 0.45, STEP_TOP, -24.0], act: 'stoop', look: [0, 0, -24.0] },
    { at: [CITY_FACE + 0.45, STEP_TOP, -6.2], act: 'stoop', look: [0, 0, -6.2] },
    { at: [-6.3, 0.34, -20.0], act: 'stoop', look: [0, 0, -20.0] },
    { at: [-6.3, 0.34, 2.6], act: 'stoop', look: [0, 0, 2.6] },
    { at: [-9.5, 0, -14.0], act: 'dice', look: [-9.5, 0, -12] },
    { at: [-6.2, 0, -11.0], act: 'phone', look: [-2, 0, -11.0] },
    { at: [-6.2, 0, -0.6], act: 'phone', look: [-2, 0, -0.6] },
    { at: [-20, 0, -14.0], act: 'dice', look: [-20, 0, -12] },
  ],
  downtown: [
    { at: [-3.2, 0, -28], act: 'bike', path: [[-3.2, 0, -29], [-3.2, 0, -15]] },
    { at: [-6.4, 0, -15.4], act: 'hangout', look: [-2, 0, -15.4] },
    { at: [-4.8, 0, -14], act: 'bike', path: [[-4.8, 0, -15], [-4.8, 0, -28]] },
    { at: [-6.4, 0, -17.8], act: 'hangout', look: [-2, 0, -17.8] },
    { at: [-28, 0, -9.9], act: 'jog', path: [[-28, 0, -9.9], [-9, 0, -9.9]] },
    { at: [-6.4, 0, -31.8], act: 'hangout', look: [-2, 0, -31.8] },
    { at: [-1.8, 0, -33.0], act: 'phone', look: [-4, 0, -33.0] },
    { at: [-1.8, 0, -29.5], act: 'jog', path: [[-1.8, 0, -29.5], [-1.8, 0, -16]] },
  ],
  suburbs: [
    { at: [1.6, 0, -27.6], act: 'mow', path: [[1.6, 0, -28.4], [1.6, 0, -23.8]] },
    { at: [4.4, 0, -15.4], act: 'hoops', look: [4.4, 0, -13.2] },
    { at: [1.6, 0, -9.6], act: 'mow', path: [[1.6, 0, -10.4], [1.6, 0, -6.2]] },
    { at: [2.8, 0, -19.4], act: 'mow', path: [[2.8, 0, -20.0], [2.8, 0, -16.4]] },
    { at: [4.6, 0, -22.0], act: 'grill', look: [4.6, 0, -24.0] },
    { at: [13.4, 0, -10.0], act: 'dog', path: [[13.4, 0, -10.0], [13.4, 0, -10.0]] },
    { at: [14.0, 0, -26.6], act: 'grill', look: [14.0, 0, -28.0] },
    { at: [4.6, 0, -4.6], act: 'bench', look: [0, 0, -4.6] },
  ],
  hills: [
    { at: [15.2, 1.2, 16.0], act: 'toast', look: [22.6, 1.2, 16.0] },
    { at: [18.2, 1.2, 12.8], act: 'toast', look: [20.6, 1.2, 12.0] },
    { at: [8.0, 1.2, 15.0], act: 'stroll', path: [[8.0, 1.2, 15.0], [8.0, 1.2, 15.0]] },
    { at: [22.6, 1.2, 16.0], act: 'toast', look: [15.2, 1.2, 16.0] },
    { at: [6.0, 1.2, 12.6], act: 'golf', look: [9.2, 1.2, 12.6] },
    { at: [25.5, 1.2, 18.0], act: 'lounge', look: [20, 1.2, 18.0] },
    { at: [9.6, 1.2, 18.0], act: 'golf', look: [6.4, 1.2, 18.0] },
    { at: [14.0, 1.2, 23.0], act: 'grill', look: [14.0, 1.2, 21.0] },
  ],
};

// ── Bots ────────────────────────────────────────────────────────────────────

interface Bot {
  id: string;
  name: string;
  traits: Traits;
  tier: Tier;
  state: BotState;
  wealthPct: number | null;
  /** P&L in dollars since its starting capital: picks its part of town and its outings. */
  wealthUsd: number | null;
  /** Trades real money: only live bots move (walk home to home, party, gym). */
  live: boolean;
  todayUsd: number | null;
  /** Trades shown over its head when selected. */
  trades: WorldTrade[];
  /** Accounts whose take profits this bot celebrates (labels, or '*pumpfun' / '*member'). */
  accounts?: string[];
  info: Info;
  seed: number;
}

const money = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${n >= 0 ? '+' : '−'}$${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`);
const pct = (n: number | null) => (n === null ? '—' : `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`);

function stateOf(active: boolean, halted: boolean, today: number | null): BotState {
  if (halted) return 'halted';
  if (!active) return 'off';
  if (today === null || Math.abs(today) < 0.005) return 'trading';
  return today > 0 ? 'winning' : 'losing';
}
const STATE_TEXT: Record<BotState, string> = { trading: 'Trading', winning: 'Up today', losing: 'Down today', off: 'Bot off', halted: 'Halted' };

/** A member's town: their own bots only. The first one trades the paper account; the rest are their other ASHHEADs. */
function memberBots(d: WorldData): Bot[] {
  const m = d.member!;
  const trades = d.trades;
  const today = (d.recent ?? []).reduce((s, tr) => s + (tr.pnlUsd ?? 0), 0) + trades.reduce((s, tr) => s + (tr.pnlUsd ?? 0), 0);
  const wealth = m.paperBalance !== null && m.paperStart ? ((m.paperBalance - m.paperStart) / m.paperStart) * 100 : null;
  const wealthUsd = m.paperBalance !== null && m.paperStart ? m.paperBalance - m.paperStart : null;
  const tier = tierFor(wealthUsd);
  return m.bots.slice(0, 6).map((b, i) => {
    const main = i === 0;
    const state: BotState = !m.ready || !m.enabled ? 'off' : main && trades.length ? 'trading' : main && (d.recent ?? []).length ? (today >= 0 ? 'winning' : 'losing') : 'off';
    const lines = main
      ? [
          !m.ready ? 'Finish setup and sign the agreement to start' : !m.enabled ? 'Member bots are paused right now' : trades.length ? `${trades.length} open paper position${trades.length === 1 ? '' : 's'}` : 'Waiting for one of your strategies to fire',
          `Paper balance ${m.paperBalance === null ? '—' : `$${m.paperBalance.toLocaleString('en-US', { maximumFractionDigits: 2 })}`} · since start ${pct(wealth)}`,
          m.pendingOrders ? `${m.pendingOrders} order${m.pendingOrders === 1 ? '' : 's'} waiting for your approval` : 'Every order waits for your approval',
          b.kind,
        ]
      : [b.kind, 'One of your ASHHEADs. Pick which one trades in Bot look.'];
    return {
      id: b.id, name: b.name, traits: b.traits, tier: main ? tier : 'suburbs', state, wealthPct: main ? wealth : null, wealthUsd: main ? wealthUsd : null, live: false, todayUsd: main ? today : null,
      trades: main ? trades : [], seed: i * 3 + 1, accounts: main ? ['*member'] : [],
      info: { title: `${b.name} · ${main ? TIER_LABEL[tier] : 'off duty'}`, lines, tone: state === 'winning' ? 'good' : state === 'losing' ? 'bad' : 'neutral' },
    };
  });
}

function botsOf(d: WorldData): Bot[] {
  if (d.member) return memberBots(d);
  const live = d.mode === 'live';
  const cap = new Map((d.capital ?? []).map((r) => [r.key, r]));
  const out: Bot[] = [];
  const fxTrades = d.trades.filter((tr) => tr.source === 'genesisfx');

  const futures = d.accounts.filter((a) => !a.propFirm).slice(0, 4);
  futures.forEach((a, i) => {
    const active = a.enabled && (live ? a.environment === 'live' : a.environment === 'demo') && !a.haltedReason;
    const today = a.lastEquity !== null && a.dayStartEquity !== null ? a.lastEquity - a.dayStartEquity : null;
    const row = cap.get(`account:${a.id}`);
    const wealth = row?.pnlPct ?? null;
    // Live accounts: real balance counts too ($500+ is the Hills). Demo: profit only.
    const tier = tierFor(row?.pnlUsd ?? null, a.environment === 'live' ? a.lastEquity : null);
    const state = stateOf(active, !!a.haltedReason, today);
    out.push({
      id: `acct:${a.id}`, name: botName(a.label, a.environment), traits: TRAITS[i % TRAITS.length]!, tier, state, wealthPct: wealth, wealthUsd: row?.pnlUsd ?? null, live: a.environment === 'live', todayUsd: today,
      trades: fxTrades.filter((tr) => tr.account === a.label), seed: i, accounts: [a.label],
      info: {
        title: `Futures · ${a.label} · ${TIER_LABEL[tier]}`,
        lines: [
          `${STATE_TEXT[state]}${a.haltedReason ? `: ${a.haltedReason}` : ''}`,
          `Since its starting capital: ${pct(wealth)}${row?.pnlUsd != null ? ` (${money(row.pnlUsd)})` : ''}`,
          `Today ${money(today)} · equity ${a.lastEquity === null ? '—' : `$${a.lastEquity.toLocaleString('en-US', { maximumFractionDigits: 2 })}`}`,
          `${a.environment === 'live' ? 'LIVE' : 'Demo'} account`,
        ],
        tone: a.environment === 'live' ? 'live' : state === 'winning' ? 'good' : state === 'losing' || state === 'halted' ? 'bad' : 'neutral',
        image: TRAITS[i % TRAITS.length]!.image,
      },
    });
  });

  // The Prop bot: wealth = the Lucid accounts' progress to their goals; a near-limit account sends it to the Block.
  // It always lives in the neighborhood; with no Lucid account set up yet it stays home on the suburbs, idle.
  const props = d.accounts.filter((a) => a.propFirm || (d.prop?.accounts ?? []).some((p) => p.id === a.id));
  if (!props.length) {
    out.push({
      id: 'prop', name: 'Prop bot', traits: PROP_TRAITS, tier: 'suburbs', state: 'off', wealthPct: null, wealthUsd: null, live: false, todayUsd: null, trades: [], seed: 13,
      info: {
        title: 'Prop bot · not set up',
        lines: [
          'No Lucid account is set up yet.',
          'Open the Setup guide (Prop bot tab): sign in with Tradovate, pick your Lucid accounts and their plan and size.',
        ],
        tone: 'neutral',
      },
    });
  } else {
    const st = d.prop?.accounts ?? [];
    const profit = st.reduce((s, p) => s + p.profit, 0);
    const goal = st.reduce((s, p) => s + p.goal, 0);
    const nearLimit = st.some((p) => p.roomToMll / Math.max(1, p.mllAmount) < 0.35);
    const progress = goal > 0 ? profit / goal : 0;
    // Dollars made across the Lucid accounts pick the part of town; an account near its max loss sends it to the Block.
    const tier: Tier = nearLimit ? 'block' : tierFor(profit);
    const activeAccts = props.filter((a) => a.enabled && (live ? a.environment === 'live' : a.environment === 'demo') && !a.haltedReason);
    const today = st.length ? st.reduce((s, p) => s + p.dayPnl, 0) : null;
    const allStopped = st.length > 0 && st.every((p) => p.stopForDay);
    const state = stateOf(activeAccts.length > 0, allStopped, today);
    out.push({
      id: 'prop', name: 'Prop bot', traits: PROP_TRAITS, tier, state, wealthPct: progress * 100, wealthUsd: profit, live: props.some((a) => a.environment === 'live'), todayUsd: today,
      trades: fxTrades.filter((tr) => props.some((a) => a.label === tr.account)), seed: 13, accounts: props.map((a) => a.label),
      info: {
        title: `Prop bot · ${TIER_LABEL[tier]}`,
        lines: [
          `${STATE_TEXT[state]} · ${activeAccts.length} of ${props.length} Lucid account${props.length === 1 ? '' : 's'} trading`,
          `Progress to goals: ${Math.round(progress * 100)}% (${money(profit)} of $${goal.toLocaleString('en-US', { maximumFractionDigits: 0 })})`,
          ...st.map((p) => `${p.label}: ${p.goalLabel.toLowerCase()} ${Math.round((p.profit / Math.max(1, p.goal)) * 100)}%, room to max loss ${money(p.roomToMll)}${p.stopForDay ? ' · done for today' : ''}`),
          ...(nearLimit ? ['An account is close to its max loss limit'] : []),
        ],
        tone: live ? 'live' : state === 'halted' || nearLimit ? 'bad' : state === 'winning' ? 'good' : 'neutral',
      },
    });
  }

  // pump.fun bot.
  {
    const c = d.crypto;
    const row = cap.get('pumpfun');
    const wealth = row?.pnlPct ?? null;
    const tier = tierFor(row?.pnlUsd ?? null);
    const pump = d.trades.filter((tr) => tr.source === 'pumpfun');
    const state = stateOf(!!c?.enabled, !!c?.halted, c ? c.todayPnlSol : null);
    out.push({
      id: 'pumpfun', name: 'Crypto bot', traits: TRAITS[1]!, tier, state, wealthPct: wealth, wealthUsd: row?.pnlUsd ?? null, live: live, todayUsd: null, trades: pump, seed: 7, accounts: ['*pumpfun'],
      info: {
        title: `Crypto bot · ${TIER_LABEL[tier]}`,
        lines: c
          ? [
              `${STATE_TEXT[state]}${c.halted ? `: ${c.halted}` : ''}`,
              `Since its starting capital: ${pct(wealth)}${row?.pnlUsd != null ? ` (${money(row.pnlUsd)})` : ''}`,
              `Today ${c.todayPnlSol >= 0 ? '+' : '−'}${Math.abs(c.todayPnlSol).toFixed(3)} SOL · ${pump.length} open`,
              c.feedConnected ? `Live feed: ${c.launchesSeen} launches seen` : 'Live feed not connected',
            ]
          : ['Loading…'],
        tone: live ? 'live' : state === 'winning' ? 'good' : state === 'losing' || state === 'halted' ? 'bad' : 'neutral',
        image: TRAITS[1]!.image,
      },
    });
  }

  // Options desk bot.
  {
    const o = d.options;
    const row = cap.get('optionslab');
    const wealth = row?.pnlPct ?? null;
    const tier = tierFor(row?.pnlUsd ?? null);
    const on = !!o?.connected && (o.enabled || o.zeroDte);
    const state = stateOf(on, false, null);
    out.push({
      id: 'options', name: 'Options', traits: OPTIONS_TRAITS, tier, state, wealthPct: wealth, wealthUsd: row?.pnlUsd ?? null, live: false, todayUsd: null, trades: [], seed: 11,
      info: {
        title: `Options desk · ${TIER_LABEL[tier]}`,
        lines: !o
          ? ['Loading…']
          : [
              !o.connected ? 'Not connected to Robinhood' : `${STATE_TEXT[state]} · day & swing ${o.enabled ? 'on' : 'off'} · 0DTE ${o.zeroDte ? 'on' : 'off'}`,
              `Lab since its starting capital: ${pct(wealth)}${row?.pnlUsd != null ? ` (${money(row.pnlUsd)})` : ''}`,
              o.pending.length ? `${o.pending.length} proposal(s) waiting for your approval` : `${o.open.length} open position(s)`,
              ...(o.locks ? [`Live: ${o.locks}`] : []),
            ],
        tone: !o?.connected ? 'neutral' : live ? 'live' : on ? 'good' : 'neutral',
        image: 'ashhead-p',
      },
    });
  }
  return out;
}

// ── Outings: partying in the Hills, the gym behind the walk-ups ──────────────
//
// Bots don't only sit at home. On a fixed cycle (offset per bot, so they don't
// all leave at once) a bot walks out, spends a while there and walks back:
//   party: suburbs bots that are up (P&L > $0) go up to the Hills pool party,
//          drink with the wealthy, then return to the suburbs.
//   gym:   every bot that doesn't live in the Hills works out now and then.
// A bot in a trade, halted, or moving house stays put.

export type OutingKind = 'party' | 'gym';
export const OUTING = { cycleSec: 240, partyAt: 0, gymAt: 130, partyStaySec: 45, gymStaySec: 35, speed: 3 } as const;

/** Which outings a bot takes, from where it lives and its P&L in dollars. */
export function outingsFor(tier: Tier, wealthUsd: number | null): OutingKind[] {
  if (tier === 'hills') return [];
  if (tier === 'suburbs' && wealthUsd !== null && wealthUsd > 0) return ['party', 'gym'];
  return ['gym'];
}

/**
 * Where a bot is in its outing cycle at time t (seconds): null = at home;
 * otherwise the outing, the leg ('out' walking there, 'there', 'back' walking
 * home) and how far along that leg (0–1). legSec: one-way walking time.
 */
export function outingAt(kinds: OutingKind[], seed: number, t: number, legSec: Record<OutingKind, number>): { kind: OutingKind; leg: 'out' | 'there' | 'back'; f: number } | null {
  const c = OUTING.cycleSec;
  const local = (((t + seed * 37) % c) + c) % c;
  for (const kind of kinds) {
    const start = kind === 'party' ? OUTING.partyAt : OUTING.gymAt;
    const room = (kind === 'party' ? OUTING.gymAt - OUTING.partyAt : c - OUTING.gymAt) - 4;
    const walk = Math.min(legSec[kind], room / 3);
    const stay = Math.max(5, Math.min(kind === 'party' ? OUTING.partyStaySec : OUTING.gymStaySec, room - 2 * walk));
    const x = local - start;
    if (x < 0 || x >= 2 * walk + stay) continue;
    if (x < walk) return { kind, leg: 'out', f: x / walk };
    if (x < walk + stay) return { kind, leg: 'there', f: (x - walk) / stay };
    return { kind, leg: 'back', f: (x - walk - stay) / walk };
  }
  return null;
}

/** The Hills pool party: where visitors dance (round the pool, facing it). */
const POOL: V3 = [19.0, 1.2, 18.1];
const PARTY_SPOTS: Home[] = [
  { at: [17.0, 1.2, 15.8], act: 'party', look: POOL },
  { at: [20.6, 1.2, 15.6], act: 'party', look: POOL },
  { at: [16.0, 1.2, 20.4], act: 'party', look: POOL },
  { at: [21.8, 1.2, 20.6], act: 'party', look: POOL },
];
/** ASHHEAD women at the party, clear of the visitors' and residents' spots. */
const GUEST_SPOTS: V3[] = [[18.6, 1.2, 15.3], [14.8, 1.2, 21.6], [23.4, 1.2, 18.0], [19.2, 1.2, 20.8]];

/** The gym on the lot behind the walk-ups; in by the cross street. */
const GYM = { x0: -25.5, x1: -15.8, z0: -31.0, z1: -17.6 } as const;
const GYM_WAY: V3[] = [[-4, 0, -12], [-16, 0, -12], [-20, 0, -13.6], [-20, 0, -17.2]];
const PULLUP_LO = 0.3;
/** Bar height: a hanging bot's hands with its arms straight up (see handAt), at the bottom of the rep. */
const PULLUP_BAR = (1.32 + 0.78) * 0.6 + PULLUP_LO;
const GYM_SPOTS: Home[] = [
  { at: [-17.5, 0, -20.5], act: 'pullup', look: [-17.5, 0, -25] },
  { at: [-20.5, 0, -20.8], act: 'curl', look: [-20.5, 0, -25] },
  { at: [-20.8, 0, -27.5], act: 'bag', look: [-19.6, 0, -27.5] },
  { at: [-23.2, 0, -26.8], act: 'squat', look: [-23.2, 0, -31] },
  { at: [-22.3, 0, -20.8], act: 'curl', look: [-22.3, 0, -25] },
  { at: [-24.2, 0, -29.8], act: 'jog', path: [[-24.2, 0, -29.8], [-16.6, 0, -29.8]] },
];

function routeToGym(from: V3, spot: V3): V3[] {
  return [...routeBetween(from, GYM_WAY[0]!), ...GYM_WAY.slice(1), spot];
}

/** Gym equipment, drawn with the town. */
function gym(): Shape[] {
  const s: Shape[] = [];
  const { x0, x1, z0, z1 } = GYM;
  // Rubber floor with a painted border, and a chain-link fence on the two open sides.
  s.push(...ground([quad([x0, 0.012, z0], [x1, 0.012, z0], [x1, 0.012, z1], [x0, 0.012, z1], '#3A3F47')], 0.04));
  s.push(...ground(strip([[x0 + 0.3, 0, z0 + 0.3], [x1 - 0.3, 0, z0 + 0.3], [x1 - 0.3, 0, z1 - 0.3], [x0 + 0.3, 0, z1 - 0.3], [x0 + 0.3, 0, z0 + 0.3]], 0.12, '#FACC15', 0.016), 0.05));
  for (let z = z0; z <= z1 + 0.01; z += 1.4) s.push({ kind: 'beam', a: [x0, 0, z], b: [x0, 1.6, z], color: '#9CA3AF', width: 0.5, opacity: 0.8 });
  for (let x = x0; x <= x1 + 0.01; x += 1.4) s.push({ kind: 'beam', a: [x, 0, z0], b: [x, 1.6, z0], color: '#9CA3AF', width: 0.5, opacity: 0.8 });
  s.push({ kind: 'beam', a: [x0, 1.6, z0], b: [x0, 1.6, z1], color: '#9CA3AF', width: 0.5, opacity: 0.8 }, { kind: 'beam', a: [x0, 1.6, z0], b: [x1, 1.6, z0], color: '#9CA3AF', width: 0.5, opacity: 0.8 });
  // Pull-up bar.
  const [px, , pz] = GYM_SPOTS[0]!.at;
  for (const dx of [-0.85, 0.85]) s.push(...box([px + dx, 0, pz], 0.12, PULLUP_BAR + 0.1, 0.12, '#1F2937'));
  s.push({ kind: 'beam', a: [px - 0.85, PULLUP_BAR, pz], b: [px + 0.85, PULLUP_BAR, pz], color: '#D1D5DB', width: 1.0, opacity: 1 });
  // Dumbbell rack behind the curl spots.
  s.push(...box([-21.4, 0, -19.0], 2.6, 0.55, 0.5, '#374151'));
  for (let k = 0; k < 6; k++) s.push({ kind: 'sphere', c: [-22.5 + k * 0.44, 0.66, -19.0], r: 0.11, color: k % 2 ? '#111827' : '#4B5563' });
  // Heavy bag on a stand.
  const [bx, , bz] = [-19.6, 0, -27.5];
  s.push({ kind: 'beam', a: [bx + 0.9, 0, bz], b: [bx + 0.9, 2.3, bz], color: '#1F2937', width: 1.1, opacity: 1 });
  s.push({ kind: 'beam', a: [bx + 0.9, 2.3, bz], b: [bx, 2.3, bz], color: '#1F2937', width: 1.1, opacity: 1 });
  s.push({ kind: 'beam', a: [bx, 2.3, bz], b: [bx, 1.65, bz], color: '#6B7280', width: 0.4, opacity: 1 });
  s.push(...prism([bx, 0.7, bz], 0.27, 0.95, 10, '#B91C1C'));
  // Squat rack.
  const [qx, , qz] = GYM_SPOTS[3]!.at;
  for (const dx of [-0.85, 0.85]) s.push(...box([qx + dx, 0, qz + 0.25], 0.12, 1.5, 0.12, '#1F2937'));
  // Weight bench and plates by the fence.
  s.push(...box([-17.2, 0, -24.6], 0.5, 0.45, 1.5, '#111827'), ...box([-17.2, 0.45, -24.6], 0.55, 0.08, 1.55, '#7F1D1D'));
  for (const [x, z] of [[-25.0, -24.0], [-25.0, -23.4], [-25.0, -22.8]] as const) s.push(...prism([x, 0, z], 0.32, 0.08, 12, '#1F2937'));
  return s;
}

// ── Moving between homes ────────────────────────────────────────────────────

interface Walk {
  tier: Tier;
  slot: number;
  route: V3[] | null;
  start: number;
  len: number;
}
const walks = new Map<string, Walk>();
let lastT = 0;
const WALK = 1.5;

/** Nearest point on the street to p: the segment (STREET[k] → STREET[k+1]), the point, and how far along the street it is. */
function onStreet(p: V3): { k: number; q: V3; s: number } {
  let best = { k: 0, q: STREET[0]!, s: 0, d: Infinity };
  let acc = 0;
  for (let k = 0; k < STREET.length - 1; k++) {
    const a = STREET[k]!;
    const b = STREET[k + 1]!;
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    const f = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[2] - a[2]) * dz) / (dx * dx + dz * dz || 1)));
    const q: V3 = [a[0] + dx * f, a[1] + (b[1] - a[1]) * f, a[2] + dz * f];
    const d = Math.hypot(q[0] - p[0], q[2] - p[2]);
    const seg = Math.hypot(dx, b[1] - a[1], dz);
    if (d < best.d) best = { k, q, s: acc + seg * f, d };
    acc += seg;
  }
  return best;
}

/** From one place to another: onto the street, along it (never doubling back), and off again. */
export function routeBetween(a: V3, b: V3): V3[] {
  const A = onStreet(a);
  const B = onStreet(b);
  const mid: V3[] = [];
  if (A.s <= B.s) for (let k = A.k + 1; k <= B.k; k++) mid.push(STREET[k]!);
  else for (let k = A.k; k > B.k; k--) mid.push(STREET[k]!);
  return [a, A.q, ...mid, B.q, b];
}

function routeLen(r: V3[]): number {
  let s = 0;
  for (let k = 1; k < r.length; k++) s += Math.hypot(r[k]![0] - r[k - 1]![0], r[k]![1] - r[k - 1]![1], r[k]![2] - r[k - 1]![2]);
  return s;
}

function alongRoute(r: V3[], dist: number): { p: V3; dir: V3 } {
  let left = dist;
  for (let k = 1; k < r.length; k++) {
    const a = r[k - 1]!;
    const b = r[k]!;
    const seg = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    if (left <= seg || k === r.length - 1) {
      const f = seg > 0 ? Math.min(1, left / seg) : 1;
      return { p: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f], dir: [b[0] - a[0], 0, b[2] - a[2]] };
    }
    left -= seg;
  }
  return { p: r.at(-1)!, dir: [0, 0, 1] };
}

// ── Spread ──────────────────────────────────────────────────────────────────
// The town is drawn 1.3× wider than its layout coordinates: buildings bigger and
// further apart, while the bots keep their size (they're moved, not stretched).
export const SPREAD = 1.3;
const sv = (v: V3): V3 => [v[0] * SPREAD, v[1], v[2] * SPREAD];
function mapPts(sh: Shape, f: (v: V3) => V3): Shape {
  switch (sh.kind) {
    case 'face': return { ...sh, pts: sh.pts.map(f) };
    case 'sphere': return { ...sh, c: f(sh.c) };
    case 'beam': return { ...sh, a: f(sh.a), b: f(sh.b) };
    default: return { ...sh, p: f(sh.p) };
  }
}
export const spreadShape = (sh: Shape): Shape => mapPts(sh, sv);
const shiftShape = (sh: Shape, d: V3): Shape => mapPts(sh, (v) => [v[0] + d[0], v[1] + d[1], v[2] + d[2]]);
/**
 * Large ground pieces cut into tiles of at most `max` units: the engine skips a face
 * with a corner behind the camera, so one big lawn would vanish when zoomed in.
 */
export function tileGround(sh: Shape, max = 5): Shape[] {
  if (sh.kind !== 'face' || sh.layer === undefined || sh.pts.length !== 4) return [sh];
  const [a, b, c, d] = sh.pts as [V3, V3, V3, V3];
  const L = (p: V3, q: V3) => Math.hypot(q[0] - p[0], q[2] - p[2]);
  const nu = Math.ceil(Math.max(L(a, b), L(d, c)) / max), nv = Math.ceil(Math.max(L(a, d), L(b, c)) / max);
  if (nu <= 1 && nv <= 1) return [sh];
  const at = (u: number, v: number): V3 => {
    const ab = [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
    const dc = [d[0] + (c[0] - d[0]) * u, d[1] + (c[1] - d[1]) * u, d[2] + (c[2] - d[2]) * u];
    return [ab[0]! + (dc[0]! - ab[0]!) * v, ab[1]! + (dc[1]! - ab[1]!) * v, ab[2]! + (dc[2]! - ab[2]!) * v];
  };
  const out: Shape[] = [];
  for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) {
    out.push({ ...sh, pts: [at(i / nu, j / nv), at((i + 1) / nu, j / nv), at((i + 1) / nu, (j + 1) / nv), at(i / nu, (j + 1) / nv)] });
  }
  return out;
}

/** Bots never stand closer than this (world units, after spreading). */
export const BOT_GAP = 1.5;

/**
 * Pushes bots apart so none stand in (or walk through) another: pairs closer
 * than BOT_GAP on the ground move away from each other. Pure; returns new points.
 */
export function separate(points: V3[], gap = BOT_GAP, rounds = 6): V3[] {
  const out = points.map((p) => [...p] as V3);
  for (let r = 0; r < rounds; r++) {
    let moved = false;
    for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) {
      const a = out[i]!, b = out[j]!;
      if (Math.abs(a[1] - b[1]) > 1) continue; // different terrace
      let dx = b[0] - a[0], dz = b[2] - a[2];
      let d = Math.hypot(dx, dz);
      if (d >= gap) continue;
      if (d < 1e-6) { dx = Math.cos(i * 2.4 + j); dz = Math.sin(i * 2.4 + j); d = 1; } // same spot: split along a fixed angle
      const push = (gap - Math.hypot(b[0] - a[0], b[2] - a[2])) / 2;
      a[0] -= (dx / d) * push; a[2] -= (dz / d) * push;
      b[0] += (dx / d) * push; b[2] += (dz / d) * push;
      moved = true;
    }
    if (!moved) break;
  }
  return out;
}

// ── Static town (built once) ────────────────────────────────────────────────

/** Share of windows lit for the town being built (set per time-of-day level). */
let LIT = 0;
const lit = (x: number, y: number, z: number) => {
  const h = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453;
  return h - Math.floor(h) < LIT;
};
/** Lamps (head position) collected while building, for the night glow pass. */
let LAMP_HEADS: V3[] = [];
const ground = (faces: Shape[], layer: number) => faces.map((f) => (f.kind === 'face' ? { ...f, layer } : f));
const group = (faces: Shape[], g: string) => faces.map((f) => ({ ...f, group: g }) as Shape);
const quad = (a: V3, b: V3, c: V3, d: V3, color: string, extra: Partial<Face> = {}): Face => ({ kind: 'face', pts: [a, b, c, d], color, ...extra });

/** Flat strip along a polyline (streets, sidewalks). */
function strip(line: V3[], w: number, color: string, y = 0.01): Face[] {
  const out: Face[] = [];
  for (let k = 1; k < line.length; k++) {
    const a = line[k - 1]!;
    const b = line[k]!;
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    const L = Math.hypot(dx, dz) || 1;
    const nx = (-dz / L) * (w / 2);
    const nz = (dx / L) * (w / 2);
    // Overlap a little at the joints so curves have no gaps.
    const ex = (dx / L) * 0.4;
    const ez = (dz / L) * 0.4;
    out.push(quad([a[0] + nx - ex, a[1] + y, a[2] + nz - ez], [b[0] + nx + ex, b[1] + y, b[2] + nz + ez], [b[0] - nx + ex, b[1] + y, b[2] - nz + ez], [a[0] - nx - ex, a[1] + y, a[2] - nz - ez], color));
  }
  return out;
}

/** Windows on the two faces the camera sees (+x street side, −z front). */
function windows(c: V3, w: number, d: number, h: number, floors: number, cols: { x: number; z: number }, color: string, frame: string): Face[] {
  const out: Face[] = [];
  const fh = h / floors;
  for (let f = 0; f < floors; f++) {
    const y0 = c[1] + f * fh + fh * 0.3;
    const y1 = y0 + fh * 0.45;
    for (let k = 0; k < cols.x; k++) {
      // +x face: windows spread along z.
      const z = c[2] - d / 2 + ((k + 0.5) / cols.x) * d;
      const X = c[0] + w / 2 + 0.02;
      out.push(quad([X, y0 - 0.06, z - 0.36], [X, y0 - 0.06, z + 0.36], [X, y1 + 0.06, z + 0.36], [X, y1 + 0.06, z - 0.36], frame, { bias: 0.2 }));
      const on = lit(X, y0, z);
      out.push(quad([X + 0.005, y0, z - 0.28], [X + 0.005, y0, z + 0.28], [X + 0.005, y1, z + 0.28], [X + 0.005, y1, z - 0.28], on ? '#F7D98B' : color, { bias: 0.3, flat: on }));
    }
    for (let k = 0; k < cols.z; k++) {
      const x = c[0] - w / 2 + ((k + 0.5) / cols.z) * w;
      const Z = c[2] - d / 2 - 0.02;
      out.push(quad([x - 0.36, y0 - 0.06, Z], [x + 0.36, y0 - 0.06, Z], [x + 0.36, y1 + 0.06, Z], [x - 0.36, y1 + 0.06, Z], frame, { bias: 0.2 }));
      const on = lit(x, y0, Z);
      out.push(quad([x - 0.28, y0, Z - 0.005], [x + 0.28, y0, Z - 0.005], [x + 0.28, y1, Z - 0.005], [x - 0.28, y1, Z - 0.005], on ? '#F7D98B' : color, { bias: 0.3, flat: on }));
    }
  }
  return out;
}

/** A brick walk-up: body, cornice, windows, fire escape on the street side, a rooftop. */
function walkUp(id: string, c: V3, w: number, d: number, h: number, color: string, opts: { fireEscape?: boolean; store?: string; graffiti?: boolean } = {}): Shape[] {
  const s: Shape[] = [];
  const floors = Math.max(2, Math.round(h / 1.45));
  s.push(...box(c, w, h, d, color));
  s.push(...box([c[0], c[1] + h, c[2]], w + 0.3, 0.28, d + 0.3, mix(color, '#2B1B16', 0.35)));
  s.push(...windows(c, w, d, h, floors, { x: Math.max(2, Math.round(d / 1.4)), z: Math.max(2, Math.round(w / 1.5)) }, '#2A3442', '#E8DCC6'));
  if (opts.store) {
    // Storefront on the street side: glass, sign, striped awning.
    const X = c[0] + w / 2 + 0.03;
    s.push(quad([X, 0.15, c[2] - d / 2 + 0.4], [X, 0.15, c[2] + d / 2 - 0.4], [X, 1.5, c[2] + d / 2 - 0.4], [X, 1.5, c[2] - d / 2 + 0.4], '#4A6670', { bias: 0.35 }));
    s.push(quad([X + 0.01, 1.55, c[2] - d / 2 + 0.3], [X + 0.01, 1.55, c[2] + d / 2 - 0.3], [X + 0.01, 2.0, c[2] + d / 2 - 0.3], [X + 0.01, 2.0, c[2] - d / 2 + 0.3], opts.store, { bias: 0.4, flat: true }));
    for (let k = 0; k < 6; k++) {
      const z0 = c[2] - d / 2 + 0.3 + (k * (d - 0.6)) / 6;
      const z1 = z0 + (d - 0.6) / 6;
      s.push(quad([X, 2.1, z0], [X, 2.1, z1], [X + 1.1, 1.65, z1], [X + 1.1, 1.65, z0], k % 2 ? '#EDE6D6' : '#3F7D5C', { bias: 0.5 }));
    }
  }
  if (opts.graffiti) {
    const X = c[0] + w / 2 + 0.03;
    const cols = ['#E11D48', '#22D3EE', '#FACC15', '#A855F7'];
    for (let k = 0; k < 5; k++) {
      const z = c[2] + d / 2 - 0.6 - k * 0.45;
      const y = 0.25 + ((k * 37) % 5) * 0.08;
      s.push(quad([X + 0.008, y, z - 0.25], [X + 0.008, y, z + 0.2], [X + 0.008, y + 0.5 + (k % 2) * 0.2, z + 0.25], [X + 0.008, y + 0.45, z - 0.2], cols[k % cols.length]!, { bias: 0.45, opacity: 0.85 }));
    }
  }
  if (opts.fireEscape) {
    const X = c[0] + w / 2 + 0.55;
    const z0 = c[2] - 1.1;
    const z1 = c[2] + 1.1;
    for (let f = 1; f < floors; f++) {
      const y = c[1] + (f * h) / floors;
      s.push(...box([X, y, c[2]], 1.0, 0.06, 2.3, '#1F2329'));
      s.push({ kind: 'beam', a: [X + 0.5, y + 0.55, z0], b: [X + 0.5, y + 0.55, z1], color: '#1F2329', width: 0.8, opacity: 0.95 });
      s.push({ kind: 'beam', a: [X + 0.5, y, z0], b: [X + 0.5, y + 0.55, z0], color: '#1F2329', width: 0.8, opacity: 0.95 });
      s.push({ kind: 'beam', a: [X + 0.5, y, z1], b: [X + 0.5, y + 0.55, z1], color: '#1F2329', width: 0.8, opacity: 0.95 });
      // Ladder down to the floor below.
      s.push({ kind: 'beam', a: [X + 0.1, y, z0 + 0.25], b: [X + 0.1, y - h / floors + 0.06, z1 - 0.3], color: '#2B3036', width: 0.9, opacity: 0.95 });
    }
  }
  // Rooftop: AC box, a vent stack, a parapet cap.
  s.push(...box([c[0] - w * 0.2, c[1] + h + 0.28, c[2] + d * 0.15], 0.9, 0.5, 0.7, '#9CA3AF'));
  s.push(...prism([c[0] + w * 0.25, c[1] + h + 0.28, c[2] - d * 0.2], 0.12, 0.7, 6, '#6B7280'));
  s.push(...baseBand(c, w, d, color));
  return [shadow(c, w, d, h), ...group(s, id)];
}

/** Three stone steps from a door in the wall at x = face out onto the sidewalk, with railings. */
function stoop(id: string, face: number, z: number): Shape[] {
  const s: Shape[] = [];
  for (let k = 0; k < 3; k++) s.push(...box([face + 0.35 * (3 - k) - 0.1, k * 0.18, z], 0.7, 0.18, 1.6, '#B8AFA2'));
  s.push(quad([face + 0.012, 0.54, z - 0.5], [face + 0.012, 0.54, z + 0.5], [face + 0.012, 2.2, z + 0.5], [face + 0.012, 2.2, z - 0.5], '#4A2B22', { bias: 0.3 }));
  s.push({ kind: 'beam', a: [face + 1.3, 0.2, z - 0.85], b: [face + 0.2, 0.75, z - 0.85], color: '#1F2329', width: 0.7 });
  s.push({ kind: 'beam', a: [face + 1.3, 0.2, z + 0.85], b: [face + 0.2, 0.75, z + 0.85], color: '#1F2329', width: 0.7 });
  return group(s, id);
}

/** A house facing −x (the street): walls, gable roof (ridge along z), door, windows, chimney. */
function house(id: string, c: V3, w: number, d: number, h: number, wall: string, roof: string, trim = '#F8F5EE'): Shape[] {
  const s: Shape[] = [];
  s.push(...box(c, w, h, d, wall));
  const x0 = c[0] - w / 2 - 0.25, x1 = c[0] + w / 2 + 0.25, z0 = c[2] - d / 2 - 0.25, z1 = c[2] + d / 2 + 0.25;
  const y0 = c[1] + h;
  const yr = y0 + Math.min(w, 4) * 0.42;
  s.push(quad([x0, y0, z0], [x0, y0, z1], [c[0], yr, z1], [c[0], yr, z0], roof));
  s.push(quad([x1, y0, z0], [c[0], yr, z0], [c[0], yr, z1], [x1, y0, z1], mix(roof, '#000000', 0.15)));
  s.push({ kind: 'face', pts: [[c[0] - w / 2, y0, c[2] - d / 2], [c[0] + w / 2, y0, c[2] - d / 2], [c[0], yr, c[2] - d / 2]], color: wall });
  s.push({ kind: 'face', pts: [[c[0] - w / 2, y0, c[2] + d / 2], [c[0] + w / 2, y0, c[2] + d / 2], [c[0], yr, c[2] + d / 2]], color: wall });
  const X = c[0] - w / 2 - 0.02;
  // Door with a little porch, two windows with shutters.
  s.push(quad([X, c[1], c[2] - 0.35], [X, c[1], c[2] + 0.35], [X, c[1] + 1.5, c[2] + 0.35], [X, c[1] + 1.5, c[2] - 0.35], '#8B2F2A', { bias: 0.3 }));
  for (const z of [c[2] - d / 2 + 0.75, c[2] + d / 2 - 0.75]) {
    s.push(quad([X, c[1] + 0.85, z - 0.42], [X, c[1] + 0.85, z + 0.42], [X, c[1] + 1.85, z + 0.42], [X, c[1] + 1.85, z - 0.42], trim, { bias: 0.2 }));
    const on = lit(X, c[1], z);
    s.push(quad([X - 0.005, c[1] + 0.93, z - 0.33], [X - 0.005, c[1] + 0.93, z + 0.33], [X - 0.005, c[1] + 1.77, z + 0.33], [X - 0.005, c[1] + 1.77, z - 0.33], on ? '#F5CF7E' : '#3B4A5A', { bias: 0.3, flat: on }));
    for (const sz of [-0.58, 0.48]) s.push(quad([X - 0.004, c[1] + 0.85, z + sz], [X - 0.004, c[1] + 0.85, z + sz + 0.12], [X - 0.004, c[1] + 1.85, z + sz + 0.12], [X - 0.004, c[1] + 1.85, z + sz], '#2F5D50', { bias: 0.35 }));
  }
  s.push(...box([c[0] - w / 2 - 0.45, c[1], c[2]], 0.9, 0.14, 1.3, '#D6D0C4'));
  s.push(...box([c[0] + w * 0.15, y0 + 0.2, c[2] + d * 0.25], 0.45, 1.3, 0.45, '#8C4A3A'));
  // Porch light by the door (on from dusk).
  s.push({ kind: 'sphere', c: [X - 0.05, c[1] + 1.75, c[2] + 0.55], r: 0.07, color: LIT > 0 ? '#FFE3A3' : '#D1D5DB', glow: LIT > 0 ? 0.9 : 0 });
  // Garage door on the front (−z) gable side.
  const Z = c[2] - d / 2 - 0.02;
  s.push(quad([c[0] - 0.9, c[1], Z], [c[0] + 0.9, c[1], Z], [c[0] + 0.9, c[1] + 1.7, Z], [c[0] - 0.9, c[1] + 1.7, Z], '#ECE8DF', { bias: 0.3 }));
  for (let k = 1; k < 4; k++) s.push({ kind: 'beam', a: [c[0] - 0.88, c[1] + k * 0.42, Z - 0.01], b: [c[0] + 0.88, c[1] + k * 0.42, Z - 0.01], color: '#B9B3A6', width: 0.3, opacity: 1 });
  s.push(...baseBand(c, w, d, wall));
  // Foundation shrubs under the front windows.
  for (const z of [c[2] - d / 2 + 0.75, c[2] + d / 2 - 0.75]) s.push({ kind: 'sphere', c: [c[0] - w / 2 - 0.3, c[1] + 0.3, z], r: 0.38, color: '#3D6B35' });
  return [shadow(c, w + 0.4, d + 0.4, h + 1.4, 0.18), ...group(s, id)];
}

/** A mansion facing −z: body, mansard roof, columns, turret, chimneys. */
function mansion(id: string, c: V3, w: number, d: number, h: number, wall: string, roof: string, turretSide: -1 | 1): Shape[] {
  const s: Shape[] = [];
  s.push(...box(c, w, h, d, wall));
  s.push(...box([c[0], c[1] + h, c[2]], w + 0.3, 0.2, d + 0.3, '#EDE7DA'));
  s.push(...frustum([c[0], c[1] + h + 0.2, c[2]], (w / 2) * 1.05, (w / 2) * 0.6, 1.6, 4, roof, undefined, true).map((f) => f));
  const Z = c[2] - d / 2 - 0.02;
  const floors = 2;
  for (let f = 0; f < floors; f++) {
    for (let k = 0; k < 5; k++) {
      const x = c[0] - w / 2 + ((k + 0.5) / 5) * w;
      const y0 = c[1] + 0.5 + f * (h / 2);
      s.push(quad([x - 0.35, y0, Z], [x + 0.35, y0, Z], [x + 0.35, y0 + 1.2, Z], [x - 0.35, y0 + 1.2, Z], '#F4EFE6', { bias: 0.2 }));
      const on = lit(x, y0, Z) || (LIT > 0 && (f + k) % 2 === 0);
      s.push(quad([x - 0.27, y0 + 0.08, Z - 0.005], [x + 0.27, y0 + 0.08, Z - 0.005], [x + 0.27, y0 + 1.12, Z - 0.005], [x - 0.27, y0 + 1.12, Z - 0.005], on ? '#F7D98B' : '#3E5468', { bias: 0.3, flat: on }));
    }
  }
  // Portico: steps and four columns.
  s.push(...box([c[0], c[1], c[2] - d / 2 - 0.7], 2.6, 0.18, 1.4, '#E5DFD3'));
  for (const dx of [-1.0, -0.35, 0.35, 1.0]) s.push(...prism([c[0] + dx, c[1] + 0.18, c[2] - d / 2 - 1.15], 0.12, 2.0, 8, '#F8F5EE'));
  s.push(...box([c[0], c[1] + 2.18, c[2] - d / 2 - 0.75], 2.8, 0.22, 1.5, '#F1ECE2'));
  // Turret with a pointed roof.
  const tx = c[0] + turretSide * (w / 2 - 0.2);
  s.push(...prism([tx, c[1], c[2] - d / 2 + 0.6], 1.0, h + 1.4, 10, mix(wall, '#000000', 0.05)));
  s.push(...frustum([tx, c[1] + h + 1.4, c[2] - d / 2 + 0.6], 1.15, 0.02, 2.0, 10, roof, undefined, false));
  for (const dx of [-0.3, 0.3]) s.push(...box([c[0] + dx * w, c[1] + h + 0.3, c[2] + d * 0.2], 0.5, 2.2, 0.5, '#8C4A3A'));
  return group(s, id);
}

function tree(c: V3, h = 1.8, r = 1.0, color = '#4D7C3A'): Shape[] {
  // Trunk, three overlapping crowns (shaded side, body, sunlit side), and a round shadow.
  const shade: Shape = { kind: 'face', pts: Array.from({ length: 10 }, (_, i) => { const a = (i / 10) * Math.PI * 2; return [c[0] + SUN.dx * (h + r) + Math.cos(a) * r * 1.1, c[1] + 0.035, c[2] + SUN.dz * (h + r) + Math.sin(a) * r * 0.9] as V3; }), color: '#1B2433', opacity: 0.18, flat: true, layer: 0.1 };
  return [
    shade,
    ...prism(c, 0.14, h, 6, '#6B4A2F'),
    { kind: 'sphere', c: [c[0] + r * 0.3, c[1] + h + r * 0.45, c[2] + r * 0.3], r: r * 0.85, color: mix(color, '#1F3A1A', 0.35) },
    { kind: 'sphere', c: [c[0], c[1] + h + r * 0.6, c[2]], r, color },
    { kind: 'sphere', c: [c[0] - r * 0.35, c[1] + h + r * 0.85, c[2] - r * 0.3], r: r * 0.6, color: mix(color, '#A3D06F', 0.3) },
  ];
}
const cypress = (c: V3, h = 3.2) => [...prism(c, 0.1, 0.3, 5, '#6B4A2F'), ...frustum([c[0], c[1] + 0.3, c[2]], 0.5, 0.05, h, 7, '#2F5A32')];

function picketFence(a: V3, b: V3): Shape[] {
  const out: Shape[] = [];
  const L = Math.hypot(b[0] - a[0], b[2] - a[2]);
  const n = Math.max(2, Math.round(L / 0.35));
  for (let k = 0; k <= n; k++) {
    const f = k / n;
    out.push(...box([a[0] + (b[0] - a[0]) * f, a[1], a[2] + (b[2] - a[2]) * f], 0.08, 0.6, 0.08, '#F8F6F0'));
  }
  out.push({ kind: 'beam', a: [a[0], a[1] + 0.45, a[2]], b: [b[0], b[1] + 0.45, b[2]], color: '#F8F6F0', width: 0.9, opacity: 1 });
  return out;
}

function car(c: V3, yaw: number, color: string, id?: string): Shape[] {
  const parts: Shape[] = [...box([0, 0.25, 0], 1.0, 0.5, 2.3, color, id), ...box([0, 0.75, 0.1], 0.9, 0.42, 1.2, mix(color, '#FFFFFF', 0.15), id)];
  parts.push(quad([-0.46, 0.8, -0.51], [0.46, 0.8, -0.51], [0.42, 1.13, -0.5], [-0.42, 1.13, -0.5], '#2A3B4D', { bias: 0.3 }));
  for (const [x, z] of [[-0.52, -0.75], [0.52, -0.75], [-0.52, 0.75], [0.52, 0.75]] as const) parts.push({ kind: 'sphere', c: [x, 0.24, z], r: 0.24, color: '#111111' });
  const placed = transform(parts, (p: V3): V3 => {
    const r = rotY(yaw)(p);
    return [r[0] + c[0], r[1] + c[1], r[2] + c[2]];
  });
  return [shadow(c, Math.abs(Math.cos(yaw)) * 1.0 + Math.abs(Math.sin(yaw)) * 2.3, Math.abs(Math.sin(yaw)) * 1.0 + Math.abs(Math.cos(yaw)) * 2.3, 0.6, 0.2), ...placed];
}

// ── Realism helpers ─────────────────────────────────────────────────────────

/** Sun from the front-left: shadows fall back and to the right. */
const SUN = { dx: 0.42, dz: 0.34 } as const;

function hull(pts: Array<[number, number]>): Array<[number, number]> {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: [number, number], a: [number, number], b: [number, number]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: Array<[number, number]> = [];
  for (const q of p) {
    while (lo.length >= 2 && cross(lo[lo.length - 2]!, lo[lo.length - 1]!, q) <= 0) lo.pop();
    lo.push(q);
  }
  const up: Array<[number, number]> = [];
  for (const q of [...p].reverse()) {
    while (up.length >= 2 && cross(up[up.length - 2]!, up[up.length - 1]!, q) <= 0) up.pop();
    up.push(q);
  }
  return [...lo.slice(0, -1), ...up.slice(0, -1)];
}

/** Soft ground shadow of a box footprint (w × d at c) of height h. */
function shadow(c: V3, w: number, d: number, h: number, strength = 0.22): Shape {
  const corners: Array<[number, number]> = [[c[0] - w / 2, c[2] - d / 2], [c[0] + w / 2, c[2] - d / 2], [c[0] + w / 2, c[2] + d / 2], [c[0] - w / 2, c[2] + d / 2]];
  const shifted = corners.map(([x, z]) => [x + SUN.dx * h, z + SUN.dz * h] as [number, number]);
  return { kind: 'face', pts: hull([...corners, ...shifted]).map(([x, z]) => [x, c[1] + 0.035, z] as V3), color: '#1B2433', opacity: strength, flat: true, layer: 0.1 };
}

/** Darker band where walls meet the ground (contact shading). */
function baseBand(c: V3, w: number, d: number, color: string): Face[] {
  const y0 = c[1] + 0.01;
  const y1 = c[1] + 0.32;
  const dark = mix(color, '#000000', 0.32);
  const X1 = c[0] + w / 2 + 0.012;
  const Z0 = c[2] - d / 2 - 0.012;
  return [
    quad([X1, y0, c[2] - d / 2], [X1, y0, c[2] + d / 2], [X1, y1, c[2] + d / 2], [X1, y1, c[2] - d / 2], dark, { bias: 0.15 }),
    quad([c[0] - w / 2, y0, Z0], [c[0] + w / 2, y0, Z0], [c[0] + w / 2, y1, Z0], [c[0] - w / 2, y1, Z0], dark, { bias: 0.15 }),
  ];
}

/** Utility poles along a line with sagging wires between them. */
function powerLine(points: V3[], h = 4.2): Shape[] {
  const out: Shape[] = [];
  for (const p of points) {
    out.push(...prism(p, 0.09, h, 6, '#6B5A48'));
    out.push({ kind: 'beam', a: [p[0] - 0.55, p[1] + h - 0.3, p[2]], b: [p[0] + 0.55, p[1] + h - 0.3, p[2]], color: '#5B4B3B', width: 0.8, opacity: 1 });
    out.push(shadow(p, 0.2, 0.2, h, 0.12));
  }
  for (let k = 1; k < points.length; k++) {
    const a = points[k - 1]!;
    const b = points[k]!;
    for (const off of [-0.45, 0.45]) {
      const seg = 6;
      for (let i = 0; i < seg; i++) {
        const f0 = i / seg;
        const f1 = (i + 1) / seg;
        const sag = (f: number) => -0.45 * 4 * f * (1 - f);
        const at = (f: number): V3 => [a[0] + (b[0] - a[0]) * f + off, a[1] + h - 0.3 + sag(f), a[2] + (b[2] - a[2]) * f];
        out.push({ kind: 'beam', a: at(f0), b: at(f1), color: '#1F2329', width: 0.35, opacity: 0.85 });
      }
    }
  }
  return out;
}

/** Cobra-head street light (its head is lit from dusk; see lampGlow). */
function streetLight(p: V3, toward: 1 | -1): Shape[] {
  LAMP_HEADS.push([p[0] + toward * 1.2, p[1] + 3.92, p[2]]);
  return [
    ...prism(p, 0.07, 4.0, 6, '#4B5563'),
    { kind: 'beam', a: [p[0], p[1] + 4.0, p[2]], b: [p[0] + toward * 1.1, p[1] + 4.15, p[2]], color: '#4B5563', width: 0.8, opacity: 1 },
    ...box([p[0] + toward * 1.2, p[1] + 3.98, p[2]], 0.5, 0.14, 0.26, '#9CA3AF'),
    shadow(p, 0.16, 0.16, 4.0, 0.1),
  ];
}

/** Lamp heads glowing and pools of light on the ground (dusk and night). */
function lampGlow(level: number): Shape[] {
  if (level === 0) return [];
  const out: Shape[] = [];
  const k = level === 2 ? 1 : 0.55;
  for (const h of LAMP_HEADS) {
    out.push({ kind: 'sphere', c: [h[0], h[1] - 0.05, h[2]], r: 0.16, color: '#FFE7A8', glow: k });
    const ground = h[1] - 3.92;
    out.push({ kind: 'face', pts: Array.from({ length: 14 }, (_, i) => { const a = (i / 14) * Math.PI * 2; return [h[0] + Math.cos(a) * 2.1, ground + 0.045, h[2] + Math.sin(a) * 1.7] as V3; }), color: '#FFD58A', opacity: 0.16 * k, flat: true, layer: 0.12 });
    out.push({ kind: 'face', pts: Array.from({ length: 12 }, (_, i) => { const a = (i / 12) * Math.PI * 2; return [h[0] + Math.cos(a) * 1.05, ground + 0.05, h[2] + Math.sin(a) * 0.85] as V3; }), color: '#FFE2A0', opacity: 0.2 * k, flat: true, layer: 0.13 });
    out.push({ kind: 'face', pts: [[h[0] - 0.12, h[1] - 0.1, h[2]], [h[0] + 0.12, h[1] - 0.1, h[2]], [h[0] + 1.3, ground + 0.06, h[2]], [h[0] - 1.3, ground + 0.06, h[2]]], color: '#FFE7A8', opacity: 0.07 * k, flat: true });
  }
  return out;
}

// ── Billboards (market heatmap) ─────────────────────────────────────────────

/** A billboard facing −z: steel legs, frame, lamps; returns its corners for content. */
function billboardFrame(c: V3, w: number, h: number, legH: number): { shapes: Shape[]; x0: number; x1: number; y0: number; y1: number; z: number } {
  const id = 'board';
  const s: Shape[] = [];
  const y0 = c[1] + legH;
  for (const dx of [-w * 0.32, w * 0.32]) {
    s.push(...prism([c[0] + dx, c[1], c[2] + 0.25], 0.12, legH + h * 0.5, 6, '#3F454D', id));
    s.push({ kind: 'beam', a: [c[0] + dx, c[1], c[2] + 1.0], b: [c[0] + dx, y0 + 0.2, c[2] + 0.3], color: '#3F454D', width: 0.8, opacity: 1 });
  }
  s.push(...box([c[0], y0 - 0.12, c[2] - 0.15], w + 0.3, 0.1, 0.7, '#4B5158', id));
  s.push(...box([c[0], y0, c[2]], w + 0.24, h + 0.24, 0.18, '#1F242B', id));
  for (const dx of [-w * 0.33, 0, w * 0.33]) {
    s.push({ kind: 'beam', a: [c[0] + dx, y0 + h + 0.15, c[2] - 0.1], b: [c[0] + dx, y0 + h + 0.5, c[2] - 0.6], color: '#2B3036', width: 0.6, opacity: 1 });
    s.push(...box([c[0] + dx, y0 + h + 0.38, c[2] - 0.65], 0.32, 0.12, 0.2, '#9CA3AF', id));
  }
  return { shapes: s, x0: c[0] - w / 2, x1: c[0] + w / 2, y0, y1: y0 + h, z: c[2] - 0.1 };
}

let boardGroup = 'board1';
const panel = (x0: number, y0: number, x1: number, y1: number, z: number, color: string, bias = 0.4): Face => ({ kind: 'face', pts: [[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]], color, flat: true, id: 'board', group: boardGroup, bias });
const tag = (x: number, y: number, z: number, text: string, color = '#FFFFFF', size = 20, minScale?: number): Shape => ({ kind: 'label', p: [x, y, z], text, color, size, maxPx: 11, outline: '#0B1220', id: 'board', ...(minScale ? { minScale } : {}) });
const sgn = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`;

function billboards(b: Board | null): Shape[] {
  const out: Shape[] = [];
  // 1. Rooftop S&P 500 heatmap on building 1.
  {
    boardGroup = 'board1';
    const f = billboardFrame([CITY_FACE - 3.7, 7.48, -25.8], 6.6, 3.8, 0.9);
    out.push(...group(f.shapes, boardGroup));
    const z = f.z - 0.02;
    out.push(panel(f.x0, f.y1 - 0.5, f.x1, f.y1, z, '#0B1220'));
    out.push(tag((f.x0 + f.x1) / 2, f.y1 - 0.34, z - 0.02, 'S&P 500 TODAY', '#E5E7EB', 22));
    const W = f.x1 - f.x0;
    const H = f.y1 - 0.55 - f.y0;
    if (b?.sectors.length) {
      const secs = squarify(b.sectors.map((x) => x.cap), { x: 0, y: 0, w: W, h: H });
      b.sectors.forEach((sec, i) => {
        const r = secs[i];
        if (!r) return;
        const inner = { x: r.x + 0.03, y: r.y + 0.03, w: Math.max(0.01, r.w - 0.06), h: Math.max(0.01, r.h - 0.06) };
        const stocks = sec.stocks.slice(0, 14);
        const boxes = squarify(stocks.map((x) => x.cap), inner);
        out.push(panel(f.x0 + r.x, f.y1 - 0.55 - r.y - r.h, f.x0 + r.x + r.w, f.y1 - 0.55 - r.y, z, '#0B1220', 0.42));
        stocks.forEach((st, k) => {
          const q = boxes[k];
          if (!q) return;
          const x0 = f.x0 + q.x + 0.012;
          const x1 = f.x0 + q.x + q.w - 0.012;
          const yT = f.y1 - 0.55 - q.y - 0.012;
          const yB = f.y1 - 0.55 - q.y - q.h + 0.012;
          out.push(panel(x0, yB, x1, yT, z - 0.005, heatColor(st.pct), 0.45));
          if (q.w * q.h > 0.45 && q.w > 0.75) out.push(tag((x0 + x1) / 2, (yT + yB) / 2 - 0.05, z - 0.03, `${st.s} ${sgn(st.pct)}`, '#FFFFFF', 18, 21));
        });
      });
    } else {
      out.push(panel(f.x0, f.y0, f.x1, f.y1 - 0.5, z, '#1E293B'));
      out.push(tag((f.x0 + f.x1) / 2, (f.y0 + f.y1) / 2, z - 0.02, 'Market data loading…', '#94A3B8', 18));
    }
  }
  // 2. Roadside board by the suburbs: the indexes and breadth.
  {
    boardGroup = 'board2';
    const f = billboardFrame([5.6, 0, 0.6], 4.6, 2.4, 3.2);
    out.push(...group(f.shapes, boardGroup));
    out.push(shadow([5.6, 0, 0.6], 4.6, 0.5, 5.6, 0.14));
    const z = f.z - 0.02;
    out.push(panel(f.x0, f.y0, f.x1, f.y1, z, '#0B1220'));
    const idx = (b?.indexes ?? []).slice(0, 4);
    const rowH = (f.y1 - f.y0 - 0.55) / Math.max(1, idx.length);
    out.push(tag((f.x0 + f.x1) / 2, f.y1 - 0.32, z - 0.02, 'MARKETS', '#FDE68A', 22));
    idx.forEach((ix, k) => {
      const yT = f.y1 - 0.5 - k * rowH;
      out.push(panel(f.x0 + 0.1, yT - rowH + 0.06, f.x1 - 0.1, yT, z - 0.005, heatColor(ix.pct), 0.45));
      out.push(tag((f.x0 + f.x1) / 2, yT - rowH / 2 - 0.06, z - 0.03, `${ix.s} ${sgn(ix.pct)}`, '#FFFFFF', 18, 10));
    });
    if (b) {
      // Breadth bar along the bottom: green share of advancers.
      const up = b.breadth.up / Math.max(1, b.breadth.up + b.breadth.down);
      const xm = f.x0 + 0.1 + (f.x1 - f.x0 - 0.2) * up;
      out.push(panel(f.x0 + 0.1, f.y0 + 0.06, xm, f.y0 + 0.16, z - 0.006, '#22C55E', 0.46));
      out.push(panel(xm, f.y0 + 0.06, f.x1 - 0.1, f.y0 + 0.16, z - 0.006, '#EF4444', 0.46));
    }
  }
  // 3. On building 3's roof: the watchlist groups as a small heatmap.
  {
    boardGroup = 'board3';
    const f = billboardFrame([CITY_FACE - 3.3, 5.68, -7.8], 3.8, 1.9, 0.7);
    out.push(...group(f.shapes, boardGroup));
    const z = f.z - 0.02;
    out.push(panel(f.x0, f.y0, f.x1, f.y1, z, '#0B1220'));
    out.push(tag((f.x0 + f.x1) / 2, f.y1 - 0.28, z - 0.02, 'WATCHLIST', '#FDE68A', 20));
    const groups = (b?.groups ?? []).filter((g) => g.pct !== null).slice(0, 6);
    const cols = Math.min(3, Math.max(1, groups.length));
    const rows = Math.ceil(groups.length / cols) || 1;
    const cw = (f.x1 - f.x0 - 0.16) / cols;
    const ch = (f.y1 - f.y0 - 0.5) / rows;
    groups.forEach((g, k) => {
      const cx = f.x0 + 0.08 + (k % cols) * cw;
      const yT = f.y1 - 0.45 - Math.floor(k / cols) * ch;
      out.push(panel(cx + 0.03, yT - ch + 0.04, cx + cw - 0.03, yT, z - 0.005, heatColor(g.pct ?? 0), 0.45));
      out.push(tag(cx + cw / 2, yT - ch / 2 - 0.05, z - 0.03, `${g.label.slice(0, 10)} ${sgn(g.pct ?? 0)}`, '#FFFFFF', 16, 19));
    });
  }
  return out;
}

let STATIC: { key: string; shapes: Shape[] } | null = null;
const TOWNS = new Map<number, { shapes: Shape[]; lamps: V3[] }>();
/**
 * Buildings, streets and billboards for a time-of-day level (0 day, 1 dusk,
 * 2 night: lit windows, porch lights, street lamps). Rebuilt only when the
 * market board or the level changes.
 */
export function neighborhoodStatic(board: Board | null, level: 0 | 1 | 2 = 0): Shape[] {
  const key = `${board?.at ?? 0}|${level}`;
  if (STATIC && STATIC.key === key) return STATIC.shapes;
  let town = TOWNS.get(level);
  if (!town) {
    LIT = level === 0 ? 0 : level === 1 ? 0.3 : 0.62;
    LAMP_HEADS = [];
    town = { shapes: buildTown().map(spreadShape).flatMap((sh) => tileGround(sh)), lamps: LAMP_HEADS };
    TOWNS.set(level, town);
  }
  LAMP_HEADS = town.lamps;
  STATIC = { key, shapes: [...town.shapes, ...lampGlow(level).map(spreadShape), ...billboards(board).map(spreadShape)] };
  return STATIC.shapes;
}

/** Hills only: a long luxury sedan (chrome grille, white-wall wheels). */
function luxuryCar(c: V3, yaw: number, color: string): Shape[] {
  const parts: Shape[] = [
    ...box([0, 0.28, 0], 1.15, 0.5, 3.0, color), ...box([0, 0.78, 0.25], 1.0, 0.46, 1.5, color),
    ...box([0, 0.3, -1.52], 0.9, 0.34, 0.06, '#E5E7EB'),
    { kind: 'sphere', c: [0, 0.62, -1.5], r: 0.06, color: '#F8FAFC', glow: 0.4 },
  ];
  parts.push(quad([-0.48, 0.84, -0.52], [0.48, 0.84, -0.52], [0.44, 1.2, -0.48], [-0.44, 1.2, -0.48], '#1F2937', { bias: 0.3 }));
  for (const [x, z] of [[-0.6, -1.0], [0.6, -1.0], [-0.6, 1.0], [0.6, 1.0]] as const) parts.push({ kind: 'sphere', c: [x, 0.28, z], r: 0.28, color: '#111111' }, { kind: 'sphere', c: [x * 1.04, 0.28, z], r: 0.15, color: '#F1F5F9' });
  const placed = transform(parts, (p: V3): V3 => { const r = rotY(yaw)(p); return [r[0] + c[0], r[1] + c[1], r[2] + c[2]]; });
  return placed;
}

/** Hills only: a low red sports car with a spoiler. */
function sportsCar(c: V3, yaw: number, color: string): Shape[] {
  const parts: Shape[] = [
    ...box([0, 0.18, 0], 1.1, 0.34, 2.4, color), ...box([0, 0.52, 0.2], 0.9, 0.28, 1.0, mix(color, '#000000', 0.15)),
    ...box([0, 0.62, 1.15], 1.0, 0.06, 0.25, '#111111'),
    { kind: 'beam', a: [-0.35, 0.52, 1.1], b: [-0.35, 0.62, 1.15], color: '#111111', width: 0.8, opacity: 1 },
    { kind: 'beam', a: [0.35, 0.52, 1.1], b: [0.35, 0.62, 1.15], color: '#111111', width: 0.8, opacity: 1 },
  ];
  parts.push(quad([-0.42, 0.55, -0.32], [0.42, 0.55, -0.32], [0.38, 0.78, -0.18], [-0.38, 0.78, -0.18], '#1E293B', { bias: 0.3 }));
  for (const [x, z] of [[-0.58, -0.8], [0.58, -0.8], [-0.58, 0.85], [0.58, 0.85]] as const) parts.push({ kind: 'sphere', c: [x, 0.22, z], r: 0.22, color: '#111111' }, { kind: 'sphere', c: [x * 1.05, 0.22, z], r: 0.1, color: '#D1D5DB' });
  return transform(parts, (p: V3): V3 => { const r = rotY(yaw)(p); return [r[0] + c[0], r[1] + c[1], r[2] + c[2]]; });
}

function buildTown(): Shape[] {
  const s: Shape[] = [];
  // Countryside running out into the haze, so the town doesn't sit on a slab.
  // (Tiles, not one face: a face with a corner behind the camera isn't drawn.)
  for (let x = -84; x < 84; x += 14) for (let z = -84; z < 84; z += 14) {
    s.push(...ground([quad([x, -0.02, z], [x + 14, -0.02, z], [x + 14, -0.02, z + 14], [x, -0.02, z + 14], '#8E9A72')], 0));
  }
  s.push(...ground(box([-2, -0.4, -3], 66, 0.4, 70, '#8E9A72'), 0.01));
  // Tree lines out in the fields.
  for (const [x, z, r] of [[-36, -10, 1.6], [-37, 4, 1.9], [-34, 20, 1.5], [-18, 34, 1.8], [2, 36, 2.0], [18, 35, 1.7], [33, 26, 1.9], [34, 8, 1.6], [33, -10, 1.8], [32, -28, 1.5], [-35, -30, 1.7], [-12, -40, 1.6], [14, -40, 1.8]] as const) {
    s.push(...tree([x, 0, z], 2.0, r, '#4A7436'), ...tree([x + 2.2, 0, z + 1.4], 1.7, r * 0.8, '#557E3C'));
  }
  // City pavement (left of the street) and suburban lawns (right).
  s.push(...ground([quad([-32, 0.005, -35], [-1.2, 0.005, -35], [-1.2, 0.005, 6], [-32, 0.005, 6], '#9B9A93')], 0.02));
  s.push(...ground([quad([-1.2, 0.005, -35], [26, 0.005, -35], [26, 0.005, 3], [-1.2, 0.005, 3], '#7FA65C')], 0.02));
  // Streets and sidewalks.
  s.push(...ground(strip(STREET.slice(0, 5), 5.6, '#C9C3B6', 0.012), 0.05));
  s.push(...ground(strip(STREET, 3.2, '#3E4247', 0.02), 0.08));
  s.push(...ground(strip([[-32, 0, -12], [-4, 0, -12]], 2.8, '#3E4247', 0.021), 0.08));
  s.push(...ground(strip([[-32, 0, -12], [-6.8, 0, -12]], 5.0, '#C9C3B6', 0.011), 0.05));
  for (let z = -34; z < -9; z += 1.6) if (z < -13.6 || z > -10.4) s.push(...ground([quad([-4.08, 0.03, z], [-3.92, 0.03, z], [-3.92, 0.03, z + 0.8], [-4.08, 0.03, z + 0.8], '#E9D57A', { flat: true })], 0.09));
  // Curbs along both sides of the main street.
  for (const off of [-1.66, 1.66]) {
    const line = STREET.slice(0, 5).map((p, k, arr) => {
      const n = arr[Math.min(k + 1, arr.length - 1)]!;
      const pv = arr[Math.max(k - 1, 0)]!;
      const dx = n[0] - pv[0];
      const dz = n[2] - pv[2];
      const L = Math.hypot(dx, dz) || 1;
      return [p[0] + (-dz / L) * off, p[1], p[2] + (dx / L) * off] as V3;
    });
    s.push(...ground(strip(line, 0.16, '#E2DED4', 0.04), 0.085));
  }
  // Manholes and grass variation.
  for (const [x, z] of [[-3.4, -23], [-4.6, -4]] as const) s.push(...ground([{ kind: 'face', pts: Array.from({ length: 10 }, (_, i) => { const a = (i / 10) * Math.PI * 2; return [x + Math.cos(a) * 0.35, 0.035, z + Math.sin(a) * 0.35] as V3; }), color: '#2B2E32' }], 0.09));
  for (const [x, z, r, col] of [[3.2, -20.6, 1.6, '#86AE62'], [13.4, -10.0, 2.2, '#759C55'], [20.4, -28, 2.0, '#8DB56A'], [13.6, -24.6, 1.4, '#6E9650'], [21.6, 0.4, 1.8, '#86AE62']] as const) {
    s.push(...ground([{ kind: 'face', pts: Array.from({ length: 9 }, (_, i) => { const a = (i / 9) * Math.PI * 2; return [x + Math.cos(a) * r * (1 + 0.2 * Math.sin(a * 3)), 0.012, z + Math.sin(a) * r * 0.8] as V3; }), color: col }], 0.03));
  }
  // Crosswalk just south of the cross street.
  for (let k = 0; k < 6; k++) s.push(...ground([quad([-5.5 + k * 0.5, 0.031, -14.4], [-5.25 + k * 0.5, 0.031, -14.4], [-5.25 + k * 0.5, 0.031, -13.6], [-5.5 + k * 0.5, 0.031, -13.6], '#ECE8DE', { flat: true })], 0.09));

  // ── The Block and Downtown (left of the street, alleys between) ──
  s.push(...walkUp('b1', [CITY_FACE - 3.7, 0, -24.0], 7.4, 5.0, 7.2, '#8B4436', { fireEscape: true, graffiti: true }));
  s.push(...walkUp('b2', [CITY_FACE - 3.7, 0, -16.6], 7.4, 3.8, 5.8, '#A0583F', { store: '#C2410C' }));
  s.push(...walkUp('b3', [CITY_FACE - 3.5, 0, -6.2], 7.0, 4.6, 5.4, '#7A3B30', { fireEscape: true, graffiti: true }));
  s.push(...walkUp('b4', [CITY_FACE - 3.1, 0, 1.6], 6.2, 3.8, 8.6, '#9C5B48', { fireEscape: true }));
  for (const [x, z, h, col] of [[-18, 10, 11, '#8C8F9A'], [-11, 13, 13, '#A2A6AF'], [-22, 17, 9, '#7C808B'], [-6, 18, 10, '#959AA4'], [-24, -4, 8, '#8A8E98']] as const) {
    s.push(shadow([x, 0, z], 3.6, 3.6, h, 0.2));
    s.push(...group([...box([x, 0, z], 3.6, h, 3.6, col), ...windows([x, 0, z], 3.6, 3.6, h, Math.round(h / 1.6), { x: 2, z: 2 }, '#3A4552', '#C7CBD2')], `tower${x}`));
  }
  s.push(...stoop('st1', CITY_FACE, -24.0));
  s.push(...stoop('st2', CITY_FACE, -6.2));
  // Street furniture: milk crates, trash cans, a hydrant, a chain-link fence.
  for (const z of [-20.0, 2.6]) s.push(...box([-6.3, 0, z], 0.5, 0.34, 0.5, '#2563EB'));
  for (const [x, z] of [[-6.5, -21.4], [-6.5, -20.8], [-6.4, -2.6]] as const) s.push(...frustum([x, 0, z], 0.26, 0.3, 0.75, 8, '#5B6470'));
  s.push(...prism([-6.0, 0, -9.6], 0.16, 0.55, 8, '#C81E1E'), { kind: 'sphere', c: [-6.0, 0.62, -9.6], r: 0.16, color: '#C81E1E' });
  for (let z = -33; z <= -29; z += 0.5) s.push({ kind: 'beam', a: [-7.2, 0, z], b: [-7.2, 1.3, z], color: '#9CA3AF', width: 0.4, opacity: 0.7 });
  // Utility poles and wires along the suburban side; street lights on both sides.
  s.push(...powerLine([[-0.9, 0, -32.5], [-0.9, 0, -23.4], [-0.9, 0, -14.2], [-0.3, 0, -4.6], [3.6, 0, 3.4]]));
  for (const z of [-28.0, -19.6, -9.6, -1.0]) s.push(...streetLight([-6.3, 0, z], 1));
  for (const z of [-27.0, -18.4, -8.8]) s.push(...streetLight([-1.0, 0, z], -1));
  s.push(...streetLight([-0.2, 0, 4.4], -1), ...streetLight([8.8, 0, 8.8], -1), ...streetLight([14.8, 1.2, 13.6], -1));
  s.push(...streetLight([-16, 0, -10.6], 1), ...streetLight([-26, 0, -13.6], 1));
  // Parked cars on the curb.
  s.push(...car([-5.0, 0, -19.4], 0, '#B45309'), ...car([-2.9, 0, -31.0], 0, '#6B7280'), ...car([-5.0, 0, -3.8], 0, '#1E3A8A'), ...car([-20, 0, -11.2], Math.PI / 2, '#64748B'));

  // The gym on the lot behind the walk-ups.
  s.push(...gym());

  // ── The Suburbs: deep front lawns, a second row of houses ──
  const HOUSES: Array<[string, number, number, number, number, number, string, string]> = [
    ['h1', 8.8, -26.0, 4.4, 4.0, 2.6, '#A7C4A0', '#5B4A44'],
    ['h2', 8.8, -17.2, 4.2, 3.8, 2.5, '#EADFAF', '#6B4E3D'],
    ['h3', 8.8, -8.4, 4.4, 3.8, 2.6, '#9FB6CC', '#4B5563'],
    ['h4', 18.2, -23.0, 4.2, 3.8, 2.4, '#D9C7A6', '#5E4B3C'],
    ['h5', 18.2, -13.4, 4.0, 3.6, 2.4, '#C9D6C4', '#4F4A45'],
    ['h6', 18.2, -4.2, 4.2, 3.8, 2.5, '#E7D3C1', '#5A4A42'],
  ];
  for (const [id, x, z, w, d, h, wall, roof] of HOUSES) s.push(...house(id, [x, 0, z], w, d, h, wall, roof));
  s.push(...picketFence([-0.6, 0, -31.0], [-0.6, 0, -24.2]), ...picketFence([-0.6, 0, -22.4], [-0.6, 0, -14.6]), ...picketFence([-0.6, 0, -12.8], [-0.6, 0, -4.2]));
  // Front walks to each front door.
  for (const z of [-26.0, -17.2, -8.4]) s.push(...ground([quad([-0.6, 0.025, z - 0.35], [6.6, 0.025, z - 0.35], [6.6, 0.025, z + 0.35], [-0.6, 0.025, z + 0.35], '#D2CBBE')], 0.09));
  // Driveway, car and hoop at house 2.
  s.push(...ground([quad([-0.6, 0.03, -14.4], [6.6, 0.03, -14.4], [6.6, 0.03, -13.0], [-0.6, 0.03, -13.0], '#C8C2B5')], 0.09));
  s.push({ kind: 'beam', a: [RIM[0], 0, RIM[2] + 0.35], b: [RIM[0], 2.9, RIM[2] + 0.35], color: '#2D3138', width: 1.0, opacity: 1 });
  s.push(...box([RIM[0], 2.7, RIM[2] + 0.3], 1.1, 0.75, 0.06, '#F5F5F4'));
  s.push({ kind: 'beam', a: [RIM[0] - 0.25, RIM[1], RIM[2]], b: [RIM[0] + 0.25, RIM[1], RIM[2]], color: '#EA580C', width: 0.8, opacity: 1 });
  s.push(...car([5.6, 0, -13.7], Math.PI / 2, '#9CA3AF'));
  for (const [x, z] of [[0.6, -33.0], [0.6, -21.4], [0.6, -3.0], [13.4, -30.0], [13.4, -19.0], [22.8, -18.2], [13.4, -1.6], [23.0, -8.6], [23.0, -28.0]] as const) s.push(...tree([x, 0, z], 1.6, 1.0));
  for (const [x, z] of [[6.0, -24.8], [6.0, -7.2], [6.0, -18.6]] as const) s.push({ kind: 'sphere', c: [x, 0.35, z], r: 0.45, color: '#3F7A3A' });
  for (const z of [-26.0, -17.2, -8.4]) s.push(...prism([0.0, 0, z + 1.6], 0.04, 0.9, 5, '#4B5563'), ...box([0.0, 0.9, z + 1.6], 0.28, 0.24, 0.45, '#1F2937'));

  // ── The Hills: two wide terraces; each mansion sits wholly on its own level ──
  // One level lawn for the whole estate (drawn as ground, so the houses always sit on top of it).
  s.push(...ground(box([16, 0, 20], 28, 1.2, 20, '#A29C8E'), 0.2));
  s.push(...ground([quad([2, 1.21, 10], [30, 1.21, 10], [30, 1.21, 30], [2, 1.21, 30], '#6FA35A')], 0.25));
  // Mansions well apart, each with its own grounds.
  s.push(...mansion('m1', [24.0, 1.2, 24.5], 7.0, 3.8, 4.0, '#ECE2CF', '#3E4A5A', -1));
  s.push(...mansion('m2', [6.4, 1.2, 22.4], 5.4, 3.6, 3.4, '#A2513E', '#2F3743', 1));
  // Pool deck and water between them.
  s.push(...ground([quad([15.6, 1.25, 17.0], [22.4, 1.25, 17.0], [22.4, 1.25, 19.2], [15.6, 1.25, 19.2], '#EDE7DA')], 0.3));
  s.push(...ground([quad([16.0, 1.27, 17.3], [22.0, 1.27, 17.3], [22.0, 1.27, 18.9], [16.0, 1.27, 18.9], '#38BDF8', { flat: true })], 0.31));
  // Gate posts and an iron arch over the drive; hedges along the terrace edge.
  for (const x of [10.6, 14.2]) s.push(...box([x, 1.2, 10.2], 0.6, 2.0, 0.6, '#D6CFC0'));
  for (let k = 0; k < 8; k++) {
    const a0 = (k / 8) * Math.PI;
    const a1 = ((k + 1) / 8) * Math.PI;
    s.push({ kind: 'beam', a: [12.4 - Math.cos(a0) * 1.8, 3.2 + Math.sin(a0) * 0.6, 10.2], b: [12.4 - Math.cos(a1) * 1.8, 3.2 + Math.sin(a1) * 0.6, 10.2], color: '#1C1F24', width: 0.7, opacity: 1 });
  }
  for (const [x0, x1] of [[2.4, 10.0], [14.8, 29.6]] as const) s.push(...box([(x0 + x1) / 2, 1.2, 10.4], x1 - x0, 0.7, 0.6, '#3E7A3A'));
  for (let x = 13; x < 29.5; x += 2) s.push(...cypress([x, 1.2, 28.6]));
  for (const [x, z] of [[4.8, 12.0], [25.2, 12.0], [4.8, 27.0]] as const) s.push(...cypress([x, 1.2, z], 2.6));
  for (const [x, z] of [[10.2, 25.8], [3.8, 18.0]] as const) s.push(...tree([x, 1.2, z], 1.8, 1.1, '#4A7A3A'));
  s.push(...car([14.6, 1.2, 12.6], -0.4, '#7F1D1D'));
  // Fancy cars: a black-and-gold luxury sedan in the drive, a red sports car by the pool.
  s.push(...luxuryCar([21.2, 1.2, 12.4], Math.PI / 2 + 0.15, '#111111'));
  s.push(...sportsCar([13.8, 1.2, 18.6], -0.5, '#DC2626'));
  // The drive up through the gate.
  s.push(...ground(strip([[12.4, 0, 8.4], [12.4, 1.2, 12.4], [16.0, 1.2, 13.0]], 3.2, '#3E4247', 0.03), 0.4));
  return s;
}

// ── Characters ──────────────────────────────────────────────────────────────

/** Character scale: about door height, so the buildings read at true scale. */
const K = 0.6;
/** Props (bikes, mowers, glasses, blunts) were drawn for scale 0.95; shrink them with the characters. */
const KF = K / 0.95;
const pingPong = (t: number, period: number) => {
  const ph = (t % period) / period;
  return ph < 0.5 ? ph * 2 : 2 - ph * 2;
};

/** World point of a hand (side −1 left / +1 right) for an arm swing, for held props. */
function handAt(pos: V3, yaw: number, side: -1 | 1, swing: number): V3 {
  const local: V3 = [side * 0.63 * K, (1.32 - 0.78 * Math.cos(swing)) * K, -0.78 * Math.sin(swing) * K];
  const r = rotY(yaw)(local);
  return [r[0] + pos[0], r[1] + pos[1], r[2] + pos[2]];
}

function placeProp(parts: Shape[], pos: V3, yaw: number, offset: V3 = [0, 0, 0]): Shape[] {
  const scaled = parts.map((sh) => (sh.kind === 'sphere' ? { ...sh, r: sh.r * KF } : sh));
  return transform(scaled, (p: V3): V3 => {
    const r = rotY(yaw)([(p[0] + offset[0]) * KF, (p[1] + offset[1]) * KF, (p[2] + offset[2]) * KF]);
    return [r[0] + pos[0], r[1] + pos[1], r[2] + pos[2]];
  });
}

function bicycle(t: number): Shape[] {
  const out: Shape[] = [];
  const wheel = (z: number) => {
    for (let k = 0; k < 10; k++) {
      const a0 = (k / 10) * Math.PI * 2 + t * 6;
      const a1 = ((k + 1) / 10) * Math.PI * 2 + t * 6;
      out.push({ kind: 'beam', a: [0, 0.42 + Math.sin(a0) * 0.4, z + Math.cos(a0) * 0.4], b: [0, 0.42 + Math.sin(a1) * 0.4, z + Math.cos(a1) * 0.4], color: '#111111', width: 0.9, opacity: 1 });
    }
  };
  wheel(-0.75);
  wheel(0.75);
  const c = '#0EA5E9';
  out.push({ kind: 'beam', a: [0, 0.42, 0.75], b: [0, 0.95, 0.05], color: c, width: 1.1, opacity: 1 });
  out.push({ kind: 'beam', a: [0, 0.95, 0.05], b: [0, 0.42, -0.75], color: c, width: 1.1, opacity: 1 });
  out.push({ kind: 'beam', a: [0, 0.42, 0.0], b: [0, 0.95, 0.05], color: c, width: 1.1, opacity: 1 });
  out.push({ kind: 'beam', a: [0, 0.42, -0.75], b: [0, 1.15, -0.55], color: c, width: 1.0, opacity: 1 });
  out.push({ kind: 'beam', a: [-0.3, 1.15, -0.55], b: [0.3, 1.15, -0.55], color: '#111111', width: 0.9, opacity: 1 });
  return out;
}

function mower(): Shape[] {
  return [...box([0, 0.08, -0.95], 0.6, 0.28, 0.6, '#DC2626'), { kind: 'beam', a: [-0.2, 0.35, -0.75], b: [-0.2, 0.95, -0.35], color: '#1F2937', width: 0.7, opacity: 1 }, { kind: 'beam', a: [0.2, 0.35, -0.75], b: [0.2, 0.95, -0.35], color: '#1F2937', width: 0.7, opacity: 1 }];
}

/** Rising smoke puffs from a point (chimneys, ashtray heads). */
function smoke(out: Shape[], at: V3, t: number, seed: number, scale = 1, n = 3): void {
  for (let k = 0; k < n; k++) {
    const ph = (t * 0.35 + k / n + seed * 0.13) % 1;
    out.push({ kind: 'sphere', c: [at[0] + Math.sin(ph * 5 + seed) * 0.25 * scale, at[1] + ph * 2.2 * scale, at[2] + ph * 0.6 * scale], r: (0.18 + ph * 0.45) * scale, color: '#F8FAFC', opacity: 0.22 * (1 - ph) * Math.min(1, ph * 6) });
  }
}

// ── Smoking ─────────────────────────────────────────────────────────────────

/** Approximate world point of a hand, with the arm swung forward and turned in (spread < 0) or out. */
function handAtSpread(pos: V3, yaw: number, side: -1 | 1, swing: number, spread: number): V3 {
  const local: V3 = [side * (0.63 + 0.62 * Math.sin(spread)) * K, (1.32 - 0.78 * Math.cos(swing)) * K, -0.78 * Math.sin(swing) * K];
  const r = rotY(yaw)(local);
  return [r[0] + pos[0], r[1] + pos[1], r[2] + pos[2]];
}

/** The mouth, on the front of the head. */
function mouthAt(pos: V3, yaw: number, nod = 0): V3 {
  const r = rotY(yaw)([0, (1.72 - nod * 0.2) * K, -0.46 * K]);
  return [r[0] + pos[0], r[1] + pos[1], r[2] + pos[2]];
}

type SmokeKind = 'blunt' | 'cigar';

/**
 * One smoker's loop (seconds): roll up (blunts only), light it, then hits:
 * the hand comes up to the mouth, holds, comes down, and the smoke is blown
 * out. Cigars skip the rolling and puff slower.
 */
function smokingCycle(t: number, ph: number, kind: SmokeKind): { stage: 'roll' | 'light' | 'smoke'; swing: number; spread: number; atMouth: boolean; exhale: number } {
  const period = kind === 'blunt' ? 22 : 16;
  const c = (t + ph * 3) % period;
  const rollEnd = kind === 'blunt' ? 6 : 0;
  if (c < rollEnd) return { stage: 'roll', swing: 1.2, spread: -0.42, atMouth: false, exhale: 0 };
  if (c < rollEnd + 1.4) return { stage: 'light', swing: 2.05, spread: -0.4, atMouth: true, exhale: 0 };
  const hitEvery = kind === 'blunt' ? 4 : 5.5;
  const h = (c - rollEnd - 1.4) % hitEvery;
  // 0–0.6 raise, 0.6–1.5 drag, 1.5–2.1 lower, then blow smoke out.
  const up = h < 0.6 ? h / 0.6 : h < 1.5 ? 1 : h < 2.1 ? 1 - (h - 1.5) / 0.6 : 0;
  const swing = 0.75 + (2.05 - 0.75) * up;
  const spread = -0.05 - 0.35 * up;
  const exhale = h >= 2.0 && h < 3.4 ? (h - 2.0) / 1.4 : 0;
  return { stage: 'smoke', swing, spread, atMouth: up > 0.9, exhale };
}

/**
 * The blunt or cigar in a hand: a short stick pointing out from the fingers,
 * a burning tip (brighter on a drag), smoke curling off the tip, a lighter
 * flame while lighting, and the exhale from the mouth.
 */
function smokeProps(out: Shape[], pos: V3, yaw: number, side: -1 | 1, cyc: ReturnType<typeof smokingCycle>, kind: SmokeKind, t: number, seed: number, nod = 0): void {
  const hand = handAtSpread(pos, yaw, side, cyc.swing, cyc.spread);
  if (cyc.stage === 'roll') {
    // Both hands at the chest twisting the paper.
    const other = handAtSpread(pos, yaw, side === 1 ? -1 : 1, cyc.swing, cyc.spread);
    const mid: V3 = [(hand[0] + other[0]) / 2, (hand[1] + other[1]) / 2 + 0.04 * Math.sin(t * 9 + seed), (hand[2] + other[2]) / 2];
    const twist = 0.08 * Math.sin(t * 7 + seed);
    const half = 0.16 * KF;
    out.push({ kind: 'beam', a: [mid[0] - half, mid[1] + twist * KF, mid[2]], b: [mid[0] + half, mid[1] - twist * KF, mid[2]], color: '#F3EBDD', width: 2.2, opacity: 1 });
    out.push({ kind: 'beam', a: [mid[0] - half * 0.75, mid[1] + twist * KF + 0.01, mid[2] - 0.005], b: [mid[0] + half * 0.75, mid[1] - twist * KF + 0.01, mid[2] - 0.005], color: '#7A5A35', width: 1.2, opacity: 1 });
    return;
  }
  // Stick pointing forward and a little out from the fingers.
  const dir = rotY(yaw)([side * 0.12 * KF, 0.02 * KF, -0.3 * KF]);
  const len = kind === 'cigar' ? 1.25 : 1.0;
  const tip: V3 = [hand[0] + dir[0] * len, hand[1] + dir[1] * len, hand[2] + dir[2] * len];
  out.push({ kind: 'beam', a: hand, b: tip, color: kind === 'cigar' ? '#4A2C17' : '#7B5A36', width: kind === 'cigar' ? 2.6 : 1.7, opacity: 1 });
  if (kind === 'cigar') {
    const band: V3 = [hand[0] + dir[0] * 0.35, hand[1] + dir[1] * 0.35, hand[2] + dir[2] * 0.35];
    out.push({ kind: 'sphere', c: band, r: 0.035 * KF, color: '#D4AF37' });
  }
  const lit = cyc.stage === 'smoke';
  const drag = cyc.atMouth && lit;
  out.push({ kind: 'sphere', c: tip, r: (kind === 'cigar' ? 0.05 : 0.04) * KF, color: lit ? (drag ? '#FF6A1A' : '#E2572B') : '#9CA3AF', glow: lit ? (drag ? 1 : 0.45 + 0.15 * Math.sin(t * 3 + seed)) : 0 });
  if (cyc.stage === 'light') {
    // Lighter in the other hand, flame at the tip.
    const flick = 0.03 * Math.sin(t * 30);
    out.push({ kind: 'sphere', c: [tip[0], tip[1] - (0.06 - flick) * KF, tip[2]], r: 0.05 * KF, color: '#FDE047', glow: 1 });
    out.push({ kind: 'sphere', c: [tip[0], tip[1] - 0.16 * KF, tip[2]], r: 0.05 * KF, color: '#DC2626' });
  }
  if (lit) {
    // Thin smoke off the tip.
    for (let k = 0; k < 3; k++) {
      const f = (t * 0.45 + k / 3 + seed * 0.21) % 1;
      out.push({ kind: 'sphere', c: [tip[0] + Math.sin(f * 6 + seed) * 0.08 * KF, tip[1] + f * 0.9 * KF, tip[2] + f * 0.15 * KF], r: (0.04 + f * 0.12) * KF, color: '#E5E7EB', opacity: 0.35 * (1 - f) });
    }
  }
  if (cyc.exhale > 0) {
    // The exhale: a cloud pushed out from the mouth that drifts up and spreads.
    const m = mouthAt(pos, yaw, nod);
    const fwd = rotY(yaw)([0, 0, -1]);
    const e = cyc.exhale;
    for (let k = 0; k < 4; k++) {
      const f = Math.min(1, e + k * 0.08);
      const d = (0.25 + f * (kind === 'cigar' ? 0.9 : 1.2)) * KF;
      out.push({ kind: 'sphere', c: [m[0] + fwd[0] * d + Math.sin(k * 2 + seed) * 0.12 * f * KF, m[1] + (f * 0.55 + k * 0.05) * KF, m[2] + fwd[2] * d], r: (0.1 + f * (kind === 'cigar' ? 0.32 : 0.42)) * KF, color: '#F1F5F9', opacity: 0.5 * (1 - f) });
    }
  }
}

interface Placed {
  pos: V3;
  yaw: number;
  pose: Pose;
  props: Shape[];
}

function animate(bot: Bot, home: Home, t: number): Placed {
  const ph = bot.seed * 1.7;
  const s = Math.sin;
  const halted = bot.state === 'halted';
  const down = bot.state === 'losing';
  const up = bot.state === 'winning';
  const base: Pose = { armL: 0.08, armR: 0.08, spreadL: 0.12, spreadR: 0.12, legL: 0, legR: 0, nod: 0, turn: 0, hop: 0, lean: 0, screen: false };
  const yawTo = (from: V3, to: V3) => faceToward(from, to);
  // In a trade: everything else stops; the bot sits at its trading desk and works the position.
  const open = bot.trades.filter((tr) => !tr.closed);
  if (open.length && !halted) return trading(bot, home, t, open);
  const hush: Pose = { ...base, armL: 2.55, armR: 2.55, spreadL: -0.45, spreadR: -0.45, nod: 0.3 };
  switch (home.act) {
    case 'phone': {
      // Pacing a couple of steps on the phone, free hand talking.
      if (halted) return { pos: home.at, yaw: yawTo(home.at, home.look!), pose: hush, props: [] };
      const side = rotY(yawTo(home.at, home.look!))([1, 0, 0]);
      const f = Math.sin(t * 0.6 + ph);
      const pos: V3 = [home.at[0] + side[0] * f * 0.8, home.at[1], home.at[2] + side[2] * f * 0.8];
      const yaw = yawTo(home.at, home.look!) + (Math.cos(t * 0.6 + ph) > 0 ? -1.2 : 1.2);
      const st = s(t * 3.2 + ph) * Math.min(1, Math.abs(Math.cos(t * 0.6 + ph)) * 2);
      const talk = 0.9 + 0.35 * s(t * 2.3 + ph);
      const ear = handAtSpread(pos, yaw, 1, 2.35, -0.55);
      return { pos, yaw, pose: { ...base, armR: 2.35, spreadR: -0.55, armL: talk, spreadL: 0.25, legL: -0.35 * st, legR: 0.35 * st, nod: down ? 0.3 : 0.05, turn: 0.2 * s(t + ph) },
        props: [...box([ear[0], ear[1] - 0.08, ear[2]], 0.06, 0.16, 0.03, '#111827')] };
    }
    case 'dice': {
      // Shooting dice against the wall: shake, throw, watch them roll.
      const pos = home.at;
      const yaw = yawTo(pos, home.look!);
      if (halted) return { pos, yaw, pose: hush, props: [] };
      const cyc = (t + ph) % 3.2;
      const fwd = rotY(yaw)([0, 0, -1]);
      const props: Shape[] = [];
      let pose: Pose = { ...base, legL: 0.8, legR: 0.8, lean: 0.35, nod: 0.3, hop: -0.18 };
      if (cyc < 1.2) {
        const shake = 1.0 + 0.25 * s(t * 18);
        pose = { ...pose, armR: shake };
        const h = handAt(pos, yaw, 1, shake);
        props.push(...box(h, 0.09, 0.09, 0.09, '#F8FAFC'), ...box([h[0] + 0.06, h[1] + 0.04, h[2]], 0.09, 0.09, 0.09, '#F8FAFC'));
      } else {
        const f = Math.min(1, (cyc - 1.2) / 0.9);
        pose = { ...pose, armR: 1.4 - 0.6 * f, armL: up ? 2.4 * Math.max(0, (cyc - 2.3) / 0.9) : 0.2 };
        for (const k of [0, 1]) {
          const d = 0.5 + 0.9 * f + k * 0.15;
          const spin = f < 1 ? t * 12 : 0;
          props.push(...transform(box([0, 0, 0], 0.09, 0.09, 0.09, '#F8FAFC'), (q: V3): V3 => { const r = rotY(spin + k)(q); return [r[0] + pos[0] + fwd[0] * d + k * 0.12, r[1] + 0.05 + Math.abs(s(f * Math.PI * 2)) * 0.25 * (1 - f), r[2] + pos[2] + fwd[2] * d]; }));
        }
      }
      return { pos, yaw, pose, props };
    }
    case 'jog': {
      const [a, b] = home.path!;
      if (halted) return { pos: a, yaw: yawTo(a, b), pose: { ...hush, nod: 0.45, lean: 0.2 }, props: [] };
      const period = (Math.hypot(b[0] - a[0], b[2] - a[2]) / (down ? 1.4 : 2.2)) * 2;
      const f = pingPong(t + ph, period);
      const back = ((t + ph) % period) / period >= 0.5;
      const st = s(t * 9 + ph);
      const pos: V3 = [a[0] + (b[0] - a[0]) * f, a[1], a[2] + (b[2] - a[2]) * f];
      return { pos, yaw: back ? yawTo(b, a) : yawTo(a, b), pose: { ...base, armL: 0.6 - 0.7 * st, armR: 0.6 + 0.7 * st, legL: -0.8 * st, legR: 0.8 * st, lean: 0.15, hop: Math.abs(st) * 0.1, nod: -0.05 }, props: [] };
    }
    case 'grill': {
      // Working the grill: flipping, sometimes a sip.
      const pos = home.at;
      const yaw = yawTo(pos, home.look!);
      const fwd = rotY(yaw)([0, 0, -1]);
      const g: V3 = [pos[0] + fwd[0] * 0.75, pos[1], pos[2] + fwd[2] * 0.75];
      const grill: Shape[] = [
        ...frustum([g[0], g[1] + 0.55, g[2]], 0.32, 0.24, 0.22, 10, '#111827'),
        ...prism(g, 0.03, 0.55, 5, '#374151'),
        { kind: 'face', pts: Array.from({ length: 10 }, (_, i) => { const a = (i / 10) * Math.PI * 2; return [g[0] + Math.cos(a) * 0.3, g[1] + 0.78, g[2] + Math.sin(a) * 0.3] as V3; }), color: '#7F1D1D', flat: true },
        { kind: 'sphere', c: [g[0] + 0.1, g[1] + 0.8, g[2]], r: 0.07, color: '#78350F' },
        { kind: 'sphere', c: [g[0] - 0.1, g[1] + 0.8, g[2] + 0.05], r: 0.07, color: '#92400E' },
      ];
      if (halted) return { pos, yaw, pose: hush, props: grill };
      const flip = (t + ph) % 2.6 < 0.5;
      const props: Shape[] = [...grill];
      const h = handAt(pos, yaw, 1, flip ? 1.7 : 1.2);
      props.push({ kind: 'beam', a: h, b: [h[0] + fwd[0] * 0.35, h[1] - 0.05, h[2] + fwd[2] * 0.35], color: '#9CA3AF', width: 0.6, opacity: 1 });
      smoke(props, [g[0], g[1] + 0.9, g[2]], t, bot.seed + 3, 0.6, 3);
      return { pos, yaw, pose: { ...base, armR: flip ? 1.7 : 1.2, armL: 0.3, nod: 0.25, lean: 0.05, hop: flip && up ? 0.06 : 0 }, props };
    }
    case 'dog': {
      // Walking the dog round the green.
      const r = 1.6;
      const a = (t * (down ? 0.22 : 0.35) + ph) % (Math.PI * 2);
      const pos: V3 = [home.at[0] + Math.cos(a) * r, home.at[1], home.at[2] + Math.sin(a) * r];
      const next: V3 = [home.at[0] + Math.cos(a + 0.1) * r, home.at[1], home.at[2] + Math.sin(a + 0.1) * r];
      const yaw = yawTo(pos, next);
      const da = a + 0.55;
      const dog: V3 = [home.at[0] + Math.cos(da) * (r + 0.3), home.at[1], home.at[2] + Math.sin(da) * (r + 0.3)];
      const hop = Math.abs(s(t * 8)) * 0.06;
      const dogShapes: Shape[] = [
        ...box([dog[0], dog[1] + 0.18 + hop, dog[2]], 0.22, 0.18, 0.22, '#A16207'),
        { kind: 'sphere', c: [dog[0], dog[1] + 0.38 + hop, dog[2]], r: 0.11, color: '#854D0E' },
        { kind: 'beam', a: handAt(pos, yaw, -1, 0.5), b: [dog[0], dog[1] + 0.3, dog[2]], color: '#DC2626', width: 0.35, opacity: 1 },
      ];
      if (halted) return { pos: home.at, yaw: 0, pose: hush, props: dogShapes };
      const st = s(t * 3 + ph);
      return { pos, yaw, pose: { ...base, armL: 0.5, spreadL: 0.2, armR: 0.2 * st, legL: -0.3 * st, legR: 0.3 * st, nod: up ? -0.1 : 0.1 }, props: dogShapes };
    }
    case 'bench': {
      // On a bench with the paper.
      const yaw = yawTo(home.at, home.look!);
      const back = rotY(yaw)([0, 0, 1]);
      const seat: V3 = [home.at[0] + back[0] * 0.15, home.at[1], home.at[2] + back[2] * 0.15];
      const bench: Shape[] = transform([...box([0, 0.45, 0], 1.4, 0.08, 0.45, '#92400E'), ...box([0, 0.75, 0.22], 1.4, 0.4, 0.06, '#92400E'), ...box([-0.6, 0, 0], 0.06, 0.45, 0.4, '#1F2937'), ...box([0.6, 0, 0], 0.06, 0.45, 0.4, '#1F2937')], (q: V3): V3 => { const r = rotY(yaw)(q); return [r[0] + seat[0], r[1] + seat[1], r[2] + seat[2]]; });
      const pos: V3 = [home.at[0], home.at[1] + 0.5 - 0.55 * K, home.at[2]];
      if (halted) return { pos, yaw, pose: { ...hush, legL: 1.45, legR: 1.45 }, props: bench };
      const turn = (t + ph) % 7 < 0.3;
      const hl = handAt(pos, yaw, -1, 1.2), hr = handAt(pos, yaw, 1, 1.2);
      const paper: Shape = { kind: 'face', pts: [[hl[0], hl[1] + (turn ? 0.1 : 0), hl[2]], [hr[0], hr[1], hr[2]], [hr[0], hr[1] + 0.45, hr[2]], [hl[0], hl[1] + 0.45, hl[2]]], color: '#F1EDE4', bias: 0.2 } as Face;
      return { pos, yaw, pose: { ...base, legL: 1.45, legR: 1.4, armL: 1.2, armR: 1.2, spreadL: 0.25, spreadR: 0.25, nod: 0.25 }, props: [...bench, paper] };
    }
    case 'golf': {
      // Putting on the lawn: line it up, stroke, the ball rolls (drops when the bot is up).
      const pos = home.at;
      const yaw = yawTo(pos, home.look!);
      const fwd = rotY(yaw)([0, 0, -1]);
      const side = rotY(yaw)([1, 0, 0]);
      const hole: V3 = [pos[0] + fwd[0] * 2.6, pos[1] + 0.01, pos[2] + fwd[2] * 2.6];
      const props: Shape[] = [
        { kind: 'face', pts: Array.from({ length: 8 }, (_, i) => { const a = (i / 8) * Math.PI * 2; return [hole[0] + Math.cos(a) * 0.12, hole[1] + 0.01, hole[2] + Math.sin(a) * 0.12] as V3; }), color: '#111827', flat: true },
        { kind: 'beam', a: hole, b: [hole[0], hole[1] + 1.1, hole[2]], color: '#E5E7EB', width: 0.4, opacity: 1 },
        ...box([hole[0] + 0.18, hole[1] + 0.95, hole[2]], 0.34, 0.2, 0.02, '#DC2626'),
      ];
      if (halted) return { pos, yaw, pose: hush, props };
      const cyc = (t + ph) % 5;
      const swing = cyc < 1.5 ? 0.1 * s(cyc * 4) : cyc < 2.0 ? -0.5 + (cyc - 1.5) * 2.4 : 0.6;
      const grip = handAt(pos, yaw, 1, 0.55);
      const head: V3 = [pos[0] + side[0] * 0.35 + fwd[0] * swing * 0.5, pos[1] + 0.04, pos[2] + side[2] * 0.35 + fwd[2] * swing * 0.5];
      props.push({ kind: 'beam', a: grip, b: head, color: '#9CA3AF', width: 0.4, opacity: 1 });
      const roll = cyc < 2.0 ? 0 : Math.min(1, (cyc - 2.0) / 1.8);
      const miss = !up && down ? 0.35 : 0;
      const ballFrom: V3 = [pos[0] + side[0] * 0.35 + fwd[0] * 0.35, pos[1] + 0.05, pos[2] + side[2] * 0.35 + fwd[2] * 0.35];
      const ease = 1 - (1 - roll) * (1 - roll);
      const end: V3 = [hole[0] + side[0] * miss, hole[1], hole[2] + side[2] * miss];
      if (!(roll >= 1 && !miss)) props.push({ kind: 'sphere', c: [ballFrom[0] + (end[0] - ballFrom[0]) * ease, ballFrom[1], ballFrom[2] + (end[2] - ballFrom[2]) * ease], r: 0.05, color: '#FFFFFF' });
      return { pos, yaw, pose: { ...base, armL: 0.55, armR: 0.55, spreadL: -0.15, spreadR: 0.2, nod: 0.45, lean: 0.2, hop: roll >= 1 && up ? Math.abs(s(t * 6)) * 0.15 : 0 }, props };
    }
    case 'lounge': {
      // Poolside on a lounger, drink in hand.
      const yaw = yawTo(home.at, home.look!);
      const lounger: Shape[] = transform([...box([0, 0.3, 0], 0.6, 0.06, 1.6, '#F8FAFC'), ...box([0, 0.5, 0.65], 0.6, 0.06, 0.5, '#F8FAFC')], (q: V3): V3 => { const r = rotY(yaw)(q); return [r[0] + home.at[0], r[1] + home.at[1], r[2] + home.at[2]]; });
      const pos: V3 = [home.at[0], home.at[1] + 0.36 - 0.55 * K, home.at[2]];
      if (halted) return { pos, yaw, pose: { ...hush, legL: 1.45, legR: 1.45 }, props: lounger };
      const sip = (t + ph) % 6 < 1;
      const h = handAt(pos, yaw, 1, sip ? 2.3 : 1.3);
      return { pos, yaw, pose: { ...base, legL: 1.5, legR: 1.5, armR: sip ? 2.3 : 1.3, armL: 2.6, spreadL: -0.5, nod: sip ? -0.15 : -0.3, lean: -0.25 }, props: [...lounger, { kind: 'sphere', c: [h[0], h[1] + 0.1, h[2]], r: 0.07, color: '#F472B6', glow: 0.2 }] };
    }
    case 'stoop': {
      // Sitting on the steps rolling up, lighting it and smoking. Halted: hands on head.
      const pos: V3 = [home.at[0], home.at[1] - 0.55 * K, home.at[2]];
      const yaw = yawTo(home.at, home.look!);
      if (halted) return { pos, yaw, pose: { ...base, legL: 1.45, legR: 1.45, armL: 2.55, armR: 2.55, spreadL: -0.45, spreadR: -0.45, nod: 0.35 }, props: [] };
      const cyc = smokingCycle(t, ph, 'blunt');
      const nod = cyc.stage === 'roll' ? 0.35 : cyc.atMouth ? -0.05 : down ? 0.4 : 0.12;
      const pose: Pose =
        cyc.stage === 'roll'
          ? { ...base, legL: 1.45, legR: 1.4, armL: cyc.swing, armR: cyc.swing, spreadL: cyc.spread, spreadR: cyc.spread, nod }
          : { ...base, legL: 1.45, legR: 1.4, armR: cyc.swing, spreadR: cyc.spread, armL: cyc.stage === 'light' ? 1.9 : 0.95, spreadL: cyc.stage === 'light' ? -0.4 : 0.1, nod, turn: cyc.atMouth ? 0 : 0.3 * s(t * 0.25 + ph) };
      const props: Shape[] = [];
      smokeProps(props, pos, yaw, 1, cyc, 'blunt', t, bot.seed, nod);
      return { pos, yaw, pose, props };
    }
    case 'bike': {
      const [a, b] = home.path!;
      if (halted) return { pos: a, yaw: yawTo(a, b), pose: { ...base, armL: 2.55, armR: 2.55, spreadL: -0.45, spreadR: -0.45, nod: 0.3 }, props: placeProp(bicycle(0), a, yawTo(a, b), [0.6, 0, 0]) };
      const period = (Math.hypot(b[0] - a[0], b[2] - a[2]) / (down ? 1.6 : 2.6)) * 2;
      const f = pingPong(t + ph, period);
      const goingBack = ((t + ph) % period) / period >= 0.5;
      const pos: V3 = [a[0] + (b[0] - a[0]) * f, 0.42 * KF, a[2] + (b[2] - a[2]) * f];
      const yaw = goingBack ? yawTo(b, a) : yawTo(a, b);
      const pedal = s(t * 7);
      return { pos, yaw, pose: { ...base, legL: 0.9 + 0.55 * pedal, legR: 0.9 - 0.55 * pedal, armL: 1.25, armR: 1.25, spreadL: 0.2, spreadR: 0.2, lean: 0.2, nod: down ? 0.3 : -0.05 }, props: placeProp(bicycle(t), [pos[0], 0, pos[2]], yaw) };
    }
    case 'hangout': {
      // Leaning by the store, rolling up and smoking.
      const yaw = yawTo(home.at, home.look!);
      if (halted) return { pos: home.at, yaw, pose: { ...base, armL: 2.55, armR: 2.55, spreadL: -0.45, spreadR: -0.45, nod: 0.3 }, props: [] };
      const cyc = smokingCycle(t, ph + 2, 'blunt');
      const nod = cyc.stage === 'roll' ? 0.3 : cyc.atMouth ? -0.05 : down ? 0.4 : 0.05;
      const pose: Pose =
        cyc.stage === 'roll'
          ? { ...base, armL: cyc.swing, armR: cyc.swing, spreadL: cyc.spread, spreadR: cyc.spread, nod, lean: 0.05 }
          : { ...base, armR: cyc.swing, spreadR: cyc.spread, armL: cyc.stage === 'light' ? 1.9 : 0.1, spreadL: cyc.stage === 'light' ? -0.4 : 0.15, nod, lean: down ? 0.1 : 0, turn: cyc.atMouth ? 0 : 0.35 * s(t * 0.35 + ph) };
      const props: Shape[] = [];
      smokeProps(props, home.at, yaw, 1, cyc, 'blunt', t, bot.seed, nod);
      return { pos: home.at, yaw, pose, props };
    }
    case 'mow': {
      const [a, b] = home.path!;
      if (halted) return { pos: a, yaw: yawTo(a, b), pose: { ...base, armL: 2.55, armR: 2.55, spreadL: -0.45, spreadR: -0.45, nod: 0.3 }, props: placeProp(mower(), a, yawTo(a, b)) };
      const period = (Math.hypot(b[0] - a[0], b[2] - a[2]) / 0.8) * 2;
      const f = pingPong(t + ph, period);
      const goingBack = ((t + ph) % period) / period >= 0.5;
      const pos: V3 = [a[0] + (b[0] - a[0]) * f, a[1], a[2] + (b[2] - a[2]) * f];
      const yaw = goingBack ? yawTo(b, a) : yawTo(a, b);
      const st = s(t * 4.5 + ph);
      return { pos, yaw, pose: { ...base, armL: 0.95, armR: 0.95, legL: -0.4 * st, legR: 0.4 * st, nod: down ? 0.3 : 0.1, hop: Math.abs(st) * 0.03 }, props: placeProp(mower(), pos, yaw) };
    }
    case 'hoops': {
      const cyc = (t + ph) % 4;
      const pos = home.at;
      const yaw = yawTo(pos, home.look!);
      const rim: V3 = RIM;
      if (halted) return { pos, yaw, pose: { ...base, armL: 2.55, armR: 2.55, spreadL: -0.45, spreadR: -0.45, nod: 0.3 }, props: [{ kind: 'sphere', c: [pos[0] + 0.5, 0.15, pos[2]], r: 0.15 * KF, color: '#EA580C' }] };
      if (cyc < 2.6) {
        const hand = handAt(pos, yaw, 1, 0.7);
        const bounce = Math.abs(s(cyc * Math.PI * 1.6));
        return { pos, yaw, pose: { ...base, armR: 0.7 + 0.25 * s(cyc * Math.PI * 3.2), nod: 0.2, legL: 0.15, legR: -0.1 }, props: [{ kind: 'sphere', c: [hand[0], 0.15 + bounce * (hand[1] - 0.25), hand[2]], r: 0.15 * KF, color: '#EA580C' }] };
      }
      if (cyc < 3.0) {
        const hand = handAt(pos, yaw, 1, 2.8);
        return { pos, yaw, pose: { ...base, armL: 2.7, armR: 2.8, spreadL: 0.1, spreadR: 0.1, nod: -0.25, hop: 0.25 * s(((cyc - 2.6) / 0.4) * Math.PI) }, props: [{ kind: 'sphere', c: [hand[0], hand[1] + 0.2, hand[2]], r: 0.15 * KF, color: '#EA580C' }] };
      }
      // Ball in flight to the rim (it goes in when the bot is up today).
      const f = (cyc - 3.0) / 1.0;
      const from = handAt(pos, yaw, 1, 2.8);
      // The hoop is spread with the town while the bot is only moved: aim where the hoop is drawn.
      const drawn: V3 = [rim[0] * SPREAD - pos[0] * (SPREAD - 1), rim[1], rim[2] * SPREAD - pos[2] * (SPREAD - 1)];
      const to: V3 = up || !down ? drawn : [drawn[0] + 0.5, drawn[1] + 0.2, drawn[2]];
      const ball: V3 = [from[0] + (to[0] - from[0]) * f, from[1] + (to[1] - from[1]) * f + 1.6 * f * (1 - f) * 2, from[2] + (to[2] - from[2]) * f];
      return { pos, yaw, pose: { ...base, armR: 2.2 - f * 1.5, armL: 1.6 - f * 1.2, nod: -0.2 }, props: [{ kind: 'sphere', c: ball, r: 0.15 * KF, color: '#EA580C' }] };
    }
    case 'party': {
      // A visitor at the Hills pool party: dancing to the beat, glass up.
      const beat = t * 4 + ph;
      const pos = home.at;
      const yaw = yawTo(pos, home.look!) + 0.35 * s(t * 0.9 + ph);
      const swing = 1.7 + 0.5 * Math.max(0, s(beat));
      const hand = handAt(pos, yaw, 1, swing);
      return {
        pos, yaw,
        pose: { ...base, armR: swing, armL: 2.5 + 0.35 * s(beat + 1.3), spreadL: 0.35, legL: 0.3 * s(beat), legR: -0.3 * s(beat), hop: Math.abs(s(beat)) * 0.14, nod: -0.15, turn: 0.25 * s(beat * 0.5) },
        props: [...frustum([hand[0], hand[1], hand[2]], 0.03 * KF, 0.12 * KF, 0.28 * KF, 8, '#F8FAFC'), { kind: 'sphere', c: [hand[0], hand[1] + 0.2 * KF, hand[2]], r: 0.08 * KF, color: '#FBBF24', glow: 0.3 }],
      };
    }
    case 'pullup': {
      // Pull-ups: the hands stay on the bar while the body rises and falls (arms bend, body swings back).
      const yaw = yawTo(home.at, home.look!);
      const c = 0.5 + 0.5 * s(t * 2.2 + ph);
      const hop = PULLUP_LO + 0.28 * c;
      // Arm swing that keeps the hands at the bar's height (handAt's formula, solved for the swing).
      const sw = Math.acos(Math.max(-1, Math.min(1, (1.32 - (PULLUP_BAR - hop) / K) / 0.78)));
      // Bent arms bring the hands forward: step the body back so they stay on the bar (the town is spread, the bot isn't).
      const fwd = rotY(yaw)([0, 0, -1]);
      const back = (0.78 * Math.sin(sw) * K) / SPREAD;
      const pos: V3 = [home.at[0] - fwd[0] * back, home.at[1], home.at[2] - fwd[2] * back];
      return { pos, yaw, pose: { ...base, armL: sw, armR: sw, spreadL: 0.12, spreadR: 0.12, legL: 0.45, legR: 0.45, hop, nod: -0.25 * c }, props: [] };
    }
    case 'curl': {
      // Dumbbell curls, one arm then the other.
      const pos = home.at;
      const yaw = yawTo(pos, home.look!);
      const w = s(t * 2 + ph);
      const armL = 0.15 + 1.9 * Math.max(0, w);
      const armR = 0.15 + 1.9 * Math.max(0, -w);
      const props: Shape[] = [];
      for (const [side, sw] of [[-1, armL], [1, armR]] as const) {
        const h = handAt(pos, yaw, side, sw);
        const across = rotY(yaw)([0.16, 0, 0]);
        props.push({ kind: 'beam', a: [h[0] - across[0], h[1], h[2] - across[2]], b: [h[0] + across[0], h[1], h[2] + across[2]], color: '#9CA3AF', width: 0.6, opacity: 1 });
        for (const k of [-1, 1]) props.push({ kind: 'sphere', c: [h[0] + across[0] * k, h[1], h[2] + across[2] * k], r: 0.09, color: '#111827' });
      }
      return { pos, yaw, pose: { ...base, armL, armR, nod: 0.1 }, props };
    }
    case 'bag': {
      // Working the heavy bag: jab, cross, bounce.
      const pos = home.at;
      const yaw = yawTo(pos, home.look!);
      const beat = (t * 2.6 + ph) % 2;
      const jab = beat < 0.35;
      const cross = beat >= 1 && beat < 1.35;
      return {
        pos, yaw,
        pose: { ...base, armL: jab ? 1.6 : 1.0, armR: cross ? 1.6 : 1.0, spreadL: jab ? 0 : -0.35, spreadR: cross ? 0 : -0.35, lean: 0.12, hop: Math.abs(s(t * 6 + ph)) * 0.05, legL: 0.2, legR: -0.15, nod: 0.1, turn: jab ? -0.15 : cross ? 0.15 : 0 },
        props: [],
      };
    }
    case 'squat': {
      // Back squats under a barbell.
      const pos = home.at;
      const yaw = yawTo(pos, home.look!);
      const c = 0.5 + 0.5 * s(t * 1.6 + ph);
      const hop = -0.28 * c;
      const y = pos[1] + 1.32 * K + hop;
      const across = rotY(yaw)([1.0, 0, 0]);
      const back = rotY(yaw)([0, 0, 0.12]);
      const mid: V3 = [pos[0] + back[0], y, pos[2] + back[2]];
      const props: Shape[] = [{ kind: 'beam', a: [mid[0] - across[0], y, mid[2] - across[2]], b: [mid[0] + across[0], y, mid[2] + across[2]], color: '#D1D5DB', width: 0.7, opacity: 1 }];
      for (const k of [-0.9, 0.9]) props.push({ kind: 'sphere', c: [mid[0] + across[0] * k, y, mid[2] + across[2] * k], r: 0.2, color: '#111827' });
      return { pos, yaw, pose: { ...base, armL: 2.75, armR: 2.75, spreadL: -0.55, spreadR: -0.55, legL: 0.9 * c, legR: 0.9 * c, hop, lean: 0.2 * c, nod: -0.1 }, props };
    }
    case 'toast': {
      const pos = home.at;
      const yaw = yawTo(pos, home.look!);
      if (halted) return { pos, yaw, pose: { ...base, armL: 2.55, armR: 2.55, spreadL: -0.45, spreadR: -0.45, nod: 0.3 }, props: [] };
      const clink = (t + ph) % 5 > 4.2;
      const swing = clink ? 2.2 : 1.55 + 0.08 * s(t * 1.3 + ph);
      const hand = handAt(pos, yaw, 1, swing);
      const glass: Shape[] = [...frustum([hand[0], hand[1], hand[2]], 0.03 * KF, 0.12 * KF, 0.28 * KF, 8, '#F8FAFC'), { kind: 'sphere', c: [hand[0], hand[1] + 0.2 * KF, hand[2]], r: 0.08 * KF, color: '#FBBF24', glow: 0.3 }];
      // Champagne in the right hand, a cigar in the left.
      const cyc = smokingCycle(t, ph + 1, 'cigar');
      const pose: Pose = up && !cyc.atMouth
        ? { ...base, armR: swing, armL: cyc.swing, spreadL: cyc.spread, hop: Math.abs(s(t * 4 + ph)) * 0.12, nod: -0.2 }
        : { ...base, armR: swing, armL: cyc.swing, spreadL: cyc.spread, nod: cyc.atMouth ? -0.05 : down ? 0.25 : -0.05, turn: cyc.atMouth ? 0 : 0.2 * s(t * 0.4 + ph) };
      const props: Shape[] = [...glass];
      smokeProps(props, pos, yaw, -1, cyc, 'cigar', t, bot.seed, pose.nod);
      return { pos, yaw, pose, props };
    }
    case 'stroll':
    default: {
      const r = 1.3;
      const a = (t * (down ? 0.25 : 0.4) + ph) % (Math.PI * 2);
      const pos: V3 = [home.at[0] + Math.cos(a) * r, home.at[1], home.at[2] + Math.sin(a) * r];
      const next: V3 = [home.at[0] + Math.cos(a + 0.1) * r, home.at[1], home.at[2] + Math.sin(a + 0.1) * r];
      const st = s(t * 3 + ph);
      if (halted) return { pos: home.at, yaw: 0, pose: { ...base, armL: 2.55, armR: 2.55, spreadL: -0.45, spreadR: -0.45, nod: 0.3 }, props: [] };
      // Strolling the grounds with a cigar, the other hand behind the back.
      const yaw = yawTo(pos, next);
      const cyc = smokingCycle(t, ph + 4, 'cigar');
      const nod = cyc.atMouth ? -0.05 : up ? -0.15 : 0.05;
      const props: Shape[] = [];
      smokeProps(props, pos, yaw, 1, cyc, 'cigar', t, bot.seed, nod);
      return { pos, yaw, pose: { ...base, armL: -0.25, armR: cyc.swing, spreadL: 0.05, spreadR: cyc.spread, legL: -0.3 * st, legR: 0.3 * st, nod }, props };
    }
  }
}

// ── Trading ─────────────────────────────────────────────────────────────────
/** Facing away from the default camera, so you look over the bot's shoulder at its screens. */
const TRADE_YAW = faceToward([0, 0, 0], [Math.sin(-0.3), 0, Math.cos(-0.3)]);
const hsh = (n: number) => { const x = Math.sin(n * 12.9898) * 43758.5453; return x - Math.floor(x); };

/** Where a bot sets up its desk: on the ground by its usual spot. */
function stationOf(home: Home): V3 {
  if (home.act === 'stoop') return [home.at[0] + 0.7, 0, home.at[2]];
  if (home.path) return home.path[0];
  return home.at;
}

/** Candles for a screen: a scrolling walk that trends with the position's P&L; the last bar is live. */
export function screenCandles(seed: number, t: number, trend: number, n = 8): Array<{ o: number; c: number; hi: number; lo: number }> {
  const step = Math.floor(t / 1.4);
  const out: Array<{ o: number; c: number; hi: number; lo: number }> = [];
  let p = 0;
  for (let k = 0; k < n; k++) {
    const r = hsh(seed * 97 + step + k);
    const o = p;
    p += (r - 0.5) * 0.9 + trend * 0.3 + (k === n - 1 ? 0.25 * Math.sin(t * 3 + seed) : 0);
    out.push({ o, c: p, hi: Math.max(o, p) + hsh(seed + step + k * 3) * 0.25, lo: Math.min(o, p) - hsh(seed * 5 + step + k) * 0.25 });
  }
  return out;
}

/** In a trade: seated at a desk with two screens of live candles, typing; P&L floats above. */
function trading(bot: Bot, home: Home, t: number, open: WorldTrade[]): Placed {
  const at = stationOf(home);
  const yaw = TRADE_YAW;
  const ph = bot.seed * 1.7;
  const hasUsd = open.some((tr) => tr.pnlUsd !== null);
  const v = hasUsd ? open.reduce((a, tr) => a + (tr.pnlUsd ?? 0), 0) : open.reduce((a, tr) => a + (tr.pnlPct ?? 0), 0);
  const win = v >= 0;
  const col = win ? '#22C55E' : '#EF4444';
  const g = `desk:${bot.id}`;
  const place = (parts: Shape[], off: V3 = [0, 0, 0]) =>
    transform(parts, (q: V3): V3 => { const r = rotY(yaw)([q[0] + off[0], q[1] + off[1], q[2] + off[2]]); return [r[0] + at[0], r[1] + at[1], r[2] + at[2]]; }).map((sh) => ({ ...sh, group: g }) as Shape);
  const props: Shape[] = [];
  // Chair, desk, keyboard, mug.
  props.push(...place([...box([0, 0.42, 0], 0.5, 0.08, 0.5, '#1F2937'), ...box([0, 0.72, 0.24], 0.5, 0.55, 0.06, '#111827'), ...prism([0, 0, 0], 0.04, 0.42, 6, '#6B7280')], [0, 0, 0.05]));
  props.push(...place([...box([0, 0.66, 0], 2.0, 0.06, 0.6, '#3F3F46'), ...box([-0.94, 0, 0], 0.06, 0.66, 0.55, '#27272A'), ...box([0.94, 0, 0], 0.06, 0.66, 0.55, '#27272A'), ...box([0, 0.72, 0.12], 0.5, 0.025, 0.16, '#18181B'), ...frustum([0.5, 0.72, 0.08], 0.05, 0.05, 0.1, 8, '#F8FAFC')], [0, 0, -0.72]));
  // Two screens; the main one trends with the P&L, the side one is the market.
  const screen = (cx: number, seed: number, trend: number) => {
    const z = -0.98;
    const x0 = cx - 0.38, x1 = cx + 0.38, y0 = 0.95, y1 = 1.5;
    const parts: Shape[] = [
      ...box([cx, 0.69, z - 0.02], 0.06, 0.28, 0.06, '#18181B'),
      { kind: 'face', pts: [[x0 - 0.03, y0 - 0.03, z - 0.01], [x1 + 0.03, y0 - 0.03, z - 0.01], [x1 + 0.03, y1 + 0.03, z - 0.01], [x0 - 0.03, y1 + 0.03, z - 0.01]], color: '#18181B' } as Face,
      { kind: 'face', pts: [[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]], color: '#0B1220', flat: true, bias: 0.2 } as Face,
    ];
    const cs = screenCandles(seed, t, trend);
    const lo = Math.min(...cs.map((c) => c.lo)), hi = Math.max(...cs.map((c) => c.hi));
    const Y = (v2: number) => y0 + 0.03 + ((v2 - lo) / Math.max(1e-6, hi - lo)) * (y1 - y0 - 0.06);
    const w = (x1 - x0) / cs.length;
    cs.forEach((c, k) => {
      const xa = x0 + k * w + w * 0.2, xb = x0 + (k + 1) * w - w * 0.2, xm = (xa + xb) / 2;
      const cc = c.c >= c.o ? '#22C55E' : '#EF4444';
      const top = Y(Math.max(c.o, c.c)), bot2 = Math.max(Y(Math.min(c.o, c.c)), top - 0.004) ;
      parts.push({ kind: 'face', pts: [[xm - 0.004, Y(c.lo), z + 0.006], [xm + 0.004, Y(c.lo), z + 0.006], [xm + 0.004, Y(c.hi), z + 0.006], [xm - 0.004, Y(c.hi), z + 0.006]], color: cc, flat: true, bias: 0.3 } as Face);
      parts.push({ kind: 'face', pts: [[xa, Math.min(bot2, top - 0.008), z + 0.008], [xb, Math.min(bot2, top - 0.008), z + 0.008], [xb, top, z + 0.008], [xa, top, z + 0.008]], color: cc, flat: true, bias: 0.4 } as Face);
    });
    return parts;
  };
  // Out to either side of the head, so they read over the bot's shoulder.
  props.push(...place([...screen(-0.62, bot.seed + 1, win ? 1 : -1), ...screen(0.62, bot.seed + 7, 0.2 * Math.sin(t * 0.1 + ph))], [0, 0, 0]));
  // The position(s) floating over the desk, colored by P&L.
  const over = rotY(yaw)([0, 0, -0.85]);
  open.slice(0, 2).forEach((tr, k) => {
    const pv = tr.pnlUsd ?? tr.pnlPct;
    const txt = `${tr.symbol} ${tr.side.toUpperCase()} ${tr.pnlUsd !== null ? money(tr.pnlUsd) : tr.pnlPct !== null ? `${tr.pnlPct >= 0 ? '+' : ''}${tr.pnlPct.toFixed(1)}%` : ''}`.trim();
    props.push({ kind: 'label', p: [at[0] + over[0], at[1] + 1.95 + k * 0.32, at[2] + over[2]], text: txt, color: pv === null ? '#E2E8F0' : pv >= 0 ? '#4ADE80' : '#F87171', size: 22, maxPx: 12, outline: '#0B1220', minScale: 10 });
  });
  // Money rising when it's working, red drips when it isn't.
  for (let k = 0; k < 3; k++) {
    const f = ((t * 0.5 + k / 3 + ph) % 1);
    const side = rotY(yaw)([(k - 1) * 0.35, 0, -0.6]);
    props.push({ kind: 'label', p: [at[0] + side[0], at[1] + (win ? 1.2 + f * 1.1 : 2.1 - f * 0.9), at[2] + side[2]], text: win ? '$' : '▼', color: col, size: 20 - f * 8, maxPx: 12, minScale: 10 });
  }
  // Seated and typing; now and then leans back (winning) or grabs its head (losing).
  const pos: V3 = [at[0], at[1] + 0.54 - 0.55 * K, at[2]];
  const beat = (t + ph) % 8;
  const tap = 0.12 * Math.sin(t * 14 + ph);
  const pose: Pose =
    beat > 7.0 && win ? { armL: 2.6, armR: 2.6, spreadL: 0.3, spreadR: 0.3, legL: 1.45, legR: 1.45, nod: -0.25, turn: 0, hop: 0, lean: -0.15, screen: false }
    : beat > 7.0 ? { armL: 2.55, armR: 2.55, spreadL: -0.45, spreadR: -0.45, legL: 1.45, legR: 1.45, nod: 0.35, turn: 0, hop: 0, lean: 0.1, screen: false }
    : { armL: 1.15 + tap, armR: 1.15 - tap, spreadL: 0.05, spreadR: 0.05, legL: 1.45, legR: 1.45, nod: 0.15 + 0.05 * Math.sin(t * 2 + ph), turn: 0.15 * Math.sin(t * 0.6 + ph), hop: 0, lean: 0.08, screen: false };
  return { pos, yaw, pose, props };
}

// ── Scene ───────────────────────────────────────────────────────────────────

/** Walking (or, on an outing, a brisk walk) along a route, dist units in. */
function walking(route: V3[], dist: number, t: number, seed: number, brisk = false): Placed {
  const { p, dir } = alongRoute(route, dist);
  const st = Math.sin(t * (brisk ? 7 : 5) + seed);
  const a = brisk ? 0.5 : 0.35;
  return { pos: p, yaw: Math.atan2(-dir[0], -dir[2]), pose: { armL: a * st, armR: -a * st, spreadL: 0.12, spreadR: 0.12, legL: -0.45 * st, legR: 0.45 * st, nod: 0, turn: 0, hop: Math.abs(st) * 0.05, lean: brisk ? 0.08 : 0, screen: false }, props: [] };
}

/**
 * The Hills pool party: ASHHEAD women dancing round the pool, confetti in the
 * air, and one of them popping a bottle of champagne every few seconds.
 * Drawn in layout coordinates and spread with the town.
 */
function party(out: Shape[], info: Record<string, Info>, t: number, visitors: string[]): void {
  const shapes: Shape[] = [];
  const POP_EVERY = 5;
  const popper = Math.floor(t / POP_EVERY) % GUEST_SPOTS.length;
  GUEST_SPOTS.forEach((pos, i) => {
    const beat = t * 3.6 + i * 1.9;
    const yaw = faceToward(pos, POOL) + 0.5 * Math.sin(t * 0.7 + i);
    const s = Math.sin;
    let pose: Pose = { armL: 2.3 + 0.4 * s(beat), armR: 1.5 + 0.4 * s(beat + 2), spreadL: 0.4, spreadR: 0.2, legL: 0.25 * s(beat), legR: -0.25 * s(beat), nod: -0.1, turn: 0.3 * s(beat * 0.5), hop: Math.abs(s(beat)) * 0.12, lean: 0, screen: false };
    const props: Shape[] = [];
    if (i === popper) {
      // Her turn: both arms up, bottle open, foam and gold confetti.
      const el = (t % POP_EVERY) * 1000;
      pose = { ...pose, armL: 2.6, armR: 2.6, spreadL: -0.25, spreadR: -0.25, turn: 0, hop: el > 600 ? Math.abs(s(t * 6)) * 0.18 : 0 };
      const hR = handAt(pos, yaw, 1, 2.6);
      const hL = handAt(pos, yaw, -1, 2.6);
      const pop: Pop = { account: '*party', symbol: '', pnlUsd: null, pnlPct: null, at: 0 };
      props.push(...champagneShapes(pos, yaw, [(hR[0] + hL[0]) / 2, hR[1] + 0.1, (hR[2] + hL[2]) / 2], el, pop, i + 3));
    } else {
      const h = handAt(pos, yaw, 1, pose.armR);
      props.push(...frustum([h[0], h[1], h[2]], 0.03 * KF, 0.12 * KF, 0.28 * KF, 8, '#F8FAFC'), { kind: 'sphere', c: [h[0], h[1] + 0.2 * KF, h[2]], r: 0.08 * KF, color: '#FBBF24', glow: 0.3 });
    }
    // Moved with the town, not stretched by it (like the bots).
    const delta: V3 = [pos[0] * (SPREAD - 1), 0, pos[2] * (SPREAD - 1)];
    out.push(...[...ashhead({ id: 'party', pos, yaw, scale: K, traits: GLAM_TRAITS[i % GLAM_TRAITS.length]!, pose, t, seed: 40 + i }), ...props].map((sh) => shiftShape(sh, delta)));
  });
  // Confetti drifting down over the pool deck, all the time the party's on.
  const COLORS = ['#F472B6', '#FACC15', '#38BDF8', '#A3E635', '#FFFFFF', '#F97316'];
  for (let k = 0; k < 36; k++) {
    const h1 = Math.sin(k * 91.7) * 0.5 + 0.5;
    const h2 = Math.sin(k * 37.3) * 0.5 + 0.5;
    const fall = ((t * (0.35 + h2 * 0.25) + h1) % 1);
    const x = 14.5 + h1 * 9.5 + 0.4 * Math.sin(t * 1.3 + k);
    const z = 14.8 + h2 * 6.8 + 0.4 * Math.cos(t * 1.1 + k);
    shapes.push(...prism([x, 1.25 + 4.2 * (1 - fall), z], 0.08, 0.025, 4, COLORS[k % COLORS.length]!));
  }
  out.push(...shapes.map(spreadShape));
  info.party = {
    title: 'Pool party · The Hills',
    lines: [
      visitors.length ? `Up from the suburbs: ${visitors.join(', ')}` : 'Just the Hills residents tonight',
      `Bots up $0–$${HILLS_USD} come up to party, then go home. $${HILLS_USD}+ since their start lives here.`,
    ],
    tone: 'good',
  };
}

/** Where each bot stands (feet, as drawn) and which way it faces: for the Focus camera. */
export type BotPoses = Record<string, { at: V3; yaw: number; name: string }>;

export function buildNeighborhood(d: WorldData, t: number, selected: string | null, night = 0): { shapes: Shape[]; info: Record<string, Info>; poses: BotPoses } {
  if (t < lastT) walks.clear(); // remounted
  lastT = t;
  // The static town comes from neighborhoodStatic(); this is only what moves.
  const shapes: Shape[] = [];
  const info: Record<string, Info> = {
    board: { title: 'Billboards · market heatmap', lines: [d.board ? `S&P 500 breadth: ${d.board.breadth.up} up, ${d.board.breadth.down} down` : 'Loading market data…', 'Tap again to open the full market board.'], tone: 'neutral' },
  };

  // Chimney smoke.
  for (const [i, at] of ([[-8.85, 8.2, -25.0], [9.46, 4.1, -25.0], [9.43, 4.0, -16.25], [18.8, 3.9, -12.5], [21.9, 7.7, 25.2], [26.1, 7.7, 25.2], [4.8, 7.1, 23.1]] as V3[]).entries()) smoke(shapes, at, t, i, 0.9);

  // The coordinator as a water tower on building 4's roof; its light is the average bias.
  {
    const biases = Object.values(d.symbols);
    const avg = biases.length ? biases.reduce((s, v) => s + v.bias, 0) / biases.length : 0;
    const top: V3 = [CITY_FACE - 3.8, 8.88, 2.0];
    for (const [dx, dz] of [[-0.6, -0.6], [0.6, -0.6], [-0.6, 0.6], [0.6, 0.6]] as const) shapes.push({ kind: 'beam', a: [top[0] + dx, top[1], top[2] + dz], b: [top[0] + dx * 0.8, top[1] + 1.6, top[2] + dz * 0.8], color: '#3B3F45', width: 0.9, opacity: 1, });
    shapes.push(...group([...prism([top[0], top[1] + 1.6, top[2]], 0.95, 1.5, 12, '#7B5B3E', 'core'), ...frustum([top[0], top[1] + 3.1, top[2]], 1.05, 0.05, 0.7, 12, '#4B3A2C', 'core', false)], 'core'));
    const col = avg > 0.1 ? '#22C55E' : avg < -0.1 ? '#EF4444' : '#FACC15';
    shapes.push({ kind: 'sphere', c: [top[0], top[1] + 3.85, top[2]], r: 0.16, color: col, glow: 0.7 + 0.3 * Math.sin(t * 2), id: 'core' });
    info.core = {
      title: `Water tower · market coordinator${d.regime ? ` · ${d.regime}` : ''}`,
      lines: [`Average bias ${avg >= 0 ? '+' : ''}${avg.toFixed(2)} across ${biases.length} symbols (light: green up, red down)`, ...Object.entries(d.symbols).sort((a, b) => Math.abs(b[1].bias) - Math.abs(a[1].bias)).slice(0, 6).map(([sym, v]) => `${sym} ${v.bias >= 0 ? '+' : ''}${v.bias.toFixed(2)}${v.drivers[0] ? ` · ${v.drivers[0]}` : ''}`)],
      tone: avg > 0.1 ? 'good' : avg < -0.1 ? 'bad' : 'neutral',
    };
    // Market agents: TV antennas on the rooftops, tip lit by status.
    const roofs: V3[] = [[-9.2, 7.5, -22.6], [-12.6, 7.5, -22.8], [-9.0, 6.1, -16.0], [-8.8, 5.7, -5.0], [-12.2, 5.7, -4.6], [-11, 13, 13], [-18, 11, 10]];
    d.agents.slice(0, roofs.length).forEach((ag, i) => {
      const r = roofs[i]!;
      const id = `agent:${ag.name}`;
      shapes.push({ kind: 'beam', a: r, b: [r[0], r[1] + 1.3, r[2]], color: '#2B2F35', width: 0.6, opacity: 1 });
      shapes.push({ kind: 'beam', a: [r[0] - 0.5, r[1] + 1.0, r[2]], b: [r[0] + 0.5, r[1] + 1.0, r[2]], color: '#2B2F35', width: 0.6, opacity: 1 });
      shapes.push({ kind: 'beam', a: [r[0] - 0.35, r[1] + 1.2, r[2]], b: [r[0] + 0.35, r[1] + 1.2, r[2]], color: '#2B2F35', width: 0.6, opacity: 1 });
      shapes.push({ kind: 'sphere', c: [r[0], r[1] + 1.35, r[2]], r: 0.1, color: ag.status === 'ok' ? '#22D3EE' : ag.status === 'unavailable' ? '#F59E0B' : '#EF4444', glow: 0.5 + 0.4 * Math.sin(t * 2.5 + i), id });
      info[id] = { title: `Antenna · ${ag.name}`, lines: [`Status: ${ag.status}`, ag.detail], tone: ag.status === 'ok' ? 'good' : 'bad' };
    });
  }

  // The paper: a newspaper box on the corner.
  {
    const id = 'news';
    const at: V3 = [-6.4, 0, -14.2];
    shapes.push(...group([...box(at, 0.6, 0.9, 0.5, '#1D4ED8', id), ...box([at[0], 0.9, at[2]], 0.64, 0.1, 0.54, '#1E3A8A', id), { kind: 'face', pts: [[at[0] + 0.31, 0.45, at[2] - 0.2], [at[0] + 0.31, 0.45, at[2] + 0.2], [at[0] + 0.31, 0.8, at[2] + 0.2], [at[0] + 0.31, 0.8, at[2] - 0.2]], color: d.news?.unread ? '#FDE68A' : '#E5E7EB', id, flat: true, bias: 0.3 } as Face], id));
    // Mailbox flag: up (red) when there's unread mail.
    if (d.news?.unread) {
      shapes.push({ kind: 'beam', a: [at[0] + 0.32, 0.55, at[2] + 0.22], b: [at[0] + 0.32, 1.25, at[2] + 0.22], color: '#374151', width: 0.5, opacity: 1, id } as Shape);
      shapes.push(...box([at[0] + 0.34, 1.05, at[2] + 0.36], 0.04, 0.2, 0.3, '#DC2626', id));
    }
    info[id] = {
      title: `Mail${d.news?.unread ? ' · NEW' : ''}${d.news?.breaking ? ' · BREAKING' : ''}`,
      lines: [d.news?.headline ?? 'The top brief, then every top story.', 'Tap the mail truck or the mailbox to open the mail.'],
      tone: d.news?.breaking ? 'bad' : 'neutral',
    };
  }

  // The mail truck drives up and down the street, the carrier at the wheel.
  {
    const r: V3[] = [[-4.4, 0, -33], ...STREET.slice(1, 5)];
    const len = routeLen(r);
    const { f, back } = shuttle(t + 9, 34);
    const { p, dir } = alongRoute(r, f * len);
    const yaw = Math.atan2(dir[0], dir[2]) + (back ? Math.PI : 0);
    // Keep right: offset to the driving side.
    const side = rotY(yaw)([1, 0, 0]);
    const at: V3 = [p[0] + side[0] * 0.9, p[1], p[2] + side[2] * 0.9];
    shapes.push(...mailTruck(at, yaw, t, { unread: !!d.news?.unread, breaking: !!d.news?.breaking }));
  }

  // A car driving up the street now and then.
  {
    const period = 26;
    const f = (t % period) / period;
    if (f < 0.6) {
      const r: V3[] = [[-3.2, 0, -35], ...STREET.slice(1)];
      const { p, dir } = alongRoute(r, (f / 0.6) * routeLen(r));
      const yaw = Math.atan2(dir[0], dir[2]);
      shapes.push(...car(p, yaw, '#0F766E'));
      if (night > 0.3) {
        // Headlights and the light they throw on the road ahead.
        const fwd = rotY(yaw)([0, 0, 1]);
        const side = rotY(yaw)([1, 0, 0]);
        for (const sx of [-0.35, 0.35]) shapes.push({ kind: 'sphere', c: [p[0] + fwd[0] * 1.17 + side[0] * sx, p[1] + 0.35, p[2] + fwd[2] * 1.17 + side[2] * sx], r: 0.09, color: '#FFF7D6', glow: 1 });
        const a: V3 = [p[0] + fwd[0] * 1.2, p[1] + 0.05, p[2] + fwd[2] * 1.2];
        shapes.push({ kind: 'face', pts: [[a[0] - side[0] * 0.5, a[1], a[2] - side[2] * 0.5], [a[0] + side[0] * 0.5, a[1], a[2] + side[2] * 0.5], [a[0] + fwd[0] * 4 + side[0] * 1.3, a[1], a[2] + fwd[2] * 4 + side[2] * 1.3], [a[0] + fwd[0] * 4 - side[0] * 1.3, a[1], a[2] + fwd[2] * 4 - side[2] * 1.3]], color: '#FFF1BF', opacity: 0.18 * night, flat: true, layer: 0.14 });
      }
    }
  }

  // Bots: each lives where its wealth puts it, slots filled in order.
  const bots = botsOf(d);
  const used: Record<Tier, number> = { block: 0, downtown: 0, suburbs: 0, hills: 0 };
  // Everything so far is town furniture: it spreads with the town.
  const world = shapes.splice(0).map(spreadShape);
  const botAt = new Map<string, V3>();
  const placedAll: Array<{ bot: Bot; placed: Placed }> = [];
  const poses: BotPoses = {};
  const partying: string[] = [];
  let residentsHome = false;
  bots.forEach((bot, idx) => {
    const slot = used[bot.tier]++ % HOMES[bot.tier].length;
    const home = HOMES[bot.tier][slot]!;
    // Moving house: walk the street from the old home to the new one.
    const prev = walks.get(bot.id);
    if (!prev) walks.set(bot.id, { tier: bot.tier, slot, route: null, start: t, len: 0 });
    else if (prev.tier !== bot.tier || prev.slot !== slot) {
      // Live bots walk the street to the new home; demo bots don't move, they're just there.
      const from = HOMES[prev.tier][prev.slot]!.at;
      const route = bot.live ? routeBetween(from, home.at) : null;
      walks.set(bot.id, { tier: bot.tier, slot, route, start: t, len: route ? routeLen(route) : 0 });
    }
    const w = walks.get(bot.id)!;
    const moving = !!w.route && (t - w.start) * WALK < w.len;
    // Outings: only when it's free (not in a trade, not halted, not moving house).
    const busy = moving || bot.state === 'halted' || bot.trades.some((tr) => !tr.closed);
    // Only live bots go out (party, gym); a demo bot stays home.
    const kinds = busy || !bot.live ? [] : outingsFor(bot.tier, bot.wealthUsd);
    const partySpot = PARTY_SPOTS[idx % PARTY_SPOTS.length]!;
    const gymSpot = GYM_SPOTS[(idx + bot.seed) % GYM_SPOTS.length]!;
    const routes: Record<OutingKind, V3[]> = { party: kinds.includes('party') ? routeBetween(home.at, partySpot.at) : [], gym: kinds.includes('gym') ? routeToGym(home.at, gymSpot.at) : [] };
    const lens = { party: routeLen(routes.party), gym: routeLen(routes.gym) };
    const out = kinds.length ? outingAt(kinds, bot.seed, t, { party: lens.party / OUTING.speed, gym: lens.gym / OUTING.speed }) : null;
    let placed: Placed;
    if (moving) {
      placed = walking(w.route!, (t - w.start) * WALK, t, bot.seed);
    } else if (out && out.leg !== 'there') {
      const r = routes[out.kind];
      placed = walking(out.leg === 'out' ? r : [...r].reverse(), out.f * lens[out.kind], t, bot.seed, true);
    } else if (out) {
      placed = animate(bot, out.kind === 'party' ? partySpot : gymSpot, t);
    } else {
      placed = animate(bot, home, t);
    }
    if (out?.kind === 'party') partying.push(bot.name);
    if (bot.tier === 'hills' && !busy) residentsHome = true;
    // Where it is right now, on its card.
    if (!bot.live) bot.info = { ...bot.info, lines: [...bot.info.lines, 'Demo: stays home (only live bots roam)'] };
    if (out) {
      const where = out.kind === 'party' ? (out.leg === 'there' ? 'Partying in the Hills' : out.leg === 'out' ? 'Heading up to the Hills to party' : 'Heading home to the suburbs') : out.leg === 'there' ? 'Working out at the gym' : out.leg === 'out' ? 'Heading to the gym' : 'Heading home from the gym';
      bot.info = { ...bot.info, lines: [...bot.info.lines, where] };
    }
    // Take profit just hit: stand up and pop the champagne.
    const pop = (d.pops ?? []).find((pp) => (bot.accounts ?? []).includes(pp.account) && Date.now() - pp.at >= 0 && Date.now() - pp.at < POP_MS);
    if (pop) {
      const at = moving || out ? placed.pos : stationOf(home);
      const yaw = TRADE_YAW;
      const el = Date.now() - pop.at;
      const hop = el > 600 ? Math.abs(Math.sin(t * 6)) * 0.18 : 0;
      const hand = handAt(at, yaw, 1, 2.6);
      placed = { pos: at, yaw, pose: { armL: 2.6, armR: 2.6, spreadL: -0.25, spreadR: -0.25, legL: 0, legR: 0, nod: -0.3, turn: 0, hop, lean: -0.1, screen: false }, props: champagneShapes(at, yaw, [(hand[0] + handAt(at, yaw, -1, 2.6)[0]) / 2, hand[1] + 0.1, (hand[2] + handAt(at, yaw, -1, 2.6)[2]) / 2], el, pop, bot.seed) };
    }
    placedAll.push({ bot, placed });
  });

  // The Hills pool party: on while anyone's there (residents at home, or visitors up from the suburbs).
  if (residentsHome || partying.length) party(shapes, info, t, partying);

  // Spread, then push apart any two bots standing (or walking) in each other.
  const finalAt = separate(placedAll.map((x) => sv(x.placed.pos)));
  placedAll.forEach(({ bot, placed }, idx) => {
    const at = finalAt[idx]!;
    const delta: V3 = [at[0] - placed.pos[0], 0, at[2] - placed.pos[2]];
    const own: Shape[] = [];
    const isSel = selected === bot.id;
    const pose = isSel && (bot.state === 'trading' || bot.state === 'winning' || bot.state === 'losing') ? { ...placed.pose, screen: true } : placed.pose;
    own.push(...ashhead({ id: bot.id, pos: placed.pos, yaw: placed.yaw, scale: K, traits: bot.traits, pose, t, seed: bot.seed, candles: bot.trades.map((tr) => tr.pnlUsd ?? tr.pnlPct ?? 0) }));
    botAt.set(bot.id, at);
    poses[bot.id] = { at: [at[0], placed.pos[1], at[2]], yaw: placed.yaw, name: bot.name };
    own.push(...placed.props);
    // A little smoke from the ashtray head (ASHHEADs only; free bots don't smoke).
    if (!bot.traits.plain) smoke(own, [placed.pos[0], placed.pos[1] + 2.4 * K, placed.pos[2]], t, bot.seed, 0.45, 2);
    // Only the name, in its part of town's font, tinted by state.
    const ns = nameStyle(bot.tier, bot.state);
    own.push({ kind: 'label', p: [placed.pos[0], placed.pos[1] - 0.25, placed.pos[2]], text: bot.name.slice(0, 18), color: ns.color, size: 34, maxPx: 15, font: ns.font, outline: ns.outline, letterSpacing: ns.letterSpacing, id: bot.id });
    info[bot.id] = bot.info;
    // Tapped: its open trades float above it, and the options desk shows its watchlist.
    if (isSel) {
      bot.trades.slice(0, 8).forEach((tr, k) => {
        const n = Math.min(8, bot.trades.length);
        const a = t * 0.5 + (k / n) * Math.PI * 2;
        const p: V3 = [placed.pos[0] + Math.cos(a) * 1.1, placed.pos[1] + 2.3, placed.pos[2] + Math.sin(a) * 1.1];
        const v = tr.pnlUsd ?? tr.pnlPct ?? 0;
        const col = v >= 0 ? '#22C55E' : '#EF4444';
        const id = `trade:${tr.id}`;
        own.push({ kind: 'sphere', c: p, r: 0.22, color: col, glow: 0.5, id });
        // No live P&L (a member's paper position): show the direction, not a made-up 0%.
        const pnlText = tr.pnlUsd !== null ? money(tr.pnlUsd) : tr.pnlPct !== null ? `${tr.pnlPct >= 0 ? '+' : ''}${tr.pnlPct.toFixed(0)}%` : tr.side;
        own.push({ kind: 'label', p: [p[0], p[1] + 0.42, p[2]], text: `${tr.symbol} ${pnlText}`, color: tr.pnlUsd === null && tr.pnlPct === null ? '#E2E8F0' : col, size: 24, id });
        info[id] = {
          title: `${tr.symbol} ${tr.side ?? ''}`.trim(),
          lines: tr.pnlUsd === null && tr.pnlPct === null ? [`Open · ${tr.size} ${tr.account === 'Paper' ? 'shares (paper)' : ''}`.trim()] : [`Open P&L ${tr.pnlUsd !== null ? money(tr.pnlUsd) : `${(tr.pnlPct ?? 0).toFixed(1)}%`}`],
          tone: tr.pnlUsd === null && tr.pnlPct === null ? 'neutral' : v >= 0 ? 'good' : 'bad',
        };
      });
      if (bot.id === 'options' && d.watchlist?.tickers.length) {
        const all = ['SPX', ...d.watchlist.tickers.filter((x) => x !== 'SPX')].slice(0, 12);
        all.forEach((tk, k) => {
          const a = t * 0.15 + (k / all.length) * Math.PI * 2;
          const p: V3 = [placed.pos[0] + Math.cos(a) * 1.8, placed.pos[1] + 2.2, placed.pos[2] + Math.sin(a) * 1.8];
          own.push({ kind: 'icon', p, r: 0.32, ticker: tk, ring: d.watchlist!.open.includes(tk) ? '#4ADE80' : d.watchlist!.trading.includes(tk) ? '#60A5FA' : '#64748B', id: `watch:${tk}` });
          info[`watch:${tk}`] = { title: `${tk} · options watchlist`, lines: [d.watchlist!.open.includes(tk) ? 'A trade is open on it' : d.watchlist!.trading.includes(tk) ? 'A lane is trading it' : 'Being watched'], tone: 'neutral' };
        });
      }
    }
    shapes.push(...own.map((sh) => shiftShape(sh, delta)));
  });
  // Bots working together: each desk message flies from the bot that sent it to the others.
  for (const fl of flights(d.desk ?? [], botAt, Date.now())) shapes.push(...flightShapes(fl));
  return { shapes: [...world, ...shapes], info, poses };
}
