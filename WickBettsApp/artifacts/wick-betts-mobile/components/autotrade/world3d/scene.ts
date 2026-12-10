// Builds the bots' little world from live data. Pure: same data + time → same shapes.
//
//   center   the Coordinator crystal (blends every agent; color = average bias)
//   rim      one beacon per market agent (index, intermarket, relationships,
//            AI analyst, macro, news, calendar), beamed to the crystal
//   west     FUTURES district: a tower per GenesisFX account, its open
//            trades floating above it as orbs (green up / red down)
//   east     CRYPTO district: the pump.fun launchpad with open positions as
//            coins in orbit (higher = more profit), sparks when launches
//            stream in, plus a tower for GenesisFX crypto CFD trades
//   glow     DEMO green / LIVE red ring around the island

import { biasColor, box, compose, crystal, frustum, groundDisk, mix, prism, rotX, rotY, rotZ, transform, type Shape, type V3 } from './engine';
import { OPTIONS_TRAITS, TRAITS, ashhead, faceToward, moodPose, type ArtKey, type Mood, type Pose } from './ashhead';
import { chartHref } from '../chart/types';

export interface WorldAccount {
  id: string;
  label: string;
  environment: 'demo' | 'live';
  enabled: boolean;
  haltedReason: string | null;
  lastEquity: number | null;
  dayStartEquity: number | null;
  currency: string | null;
  /** "lucid" for a prop firm account (traded by the prop bot under the firm's rules). */
  propFirm?: string | null;
  propPlan?: string | null;
  propSize?: number | null;
}

export interface WorldTrade {
  id: string;
  category: 'futures' | 'crypto';
  source: 'genesisfx' | 'pumpfun';
  account: string;
  symbol: string;
  name: string;
  side: 'long' | 'short';
  size: string;
  pnlUsd: number | null;
  pnlPct: number | null;
  pnlSol?: number;
  /** Closed today: drawn as a settled bubble. */
  closed?: boolean;
  /** Real money (live account or real SOL). */
  live?: boolean;
  exitReason?: string | null;
}

export interface WorldData {
  mode: 'demo' | 'live';
  accounts: WorldAccount[];
  agents: Array<{ name: string; status: 'ok' | 'unavailable' | 'error'; detail: string }>;
  symbols: Record<string, { bias: number; confidence: number; drivers: string[] }>;
  regime: string | null;
  trades: WorldTrade[];
  /** Today's closed trades. */
  recent?: WorldTrade[];
  crypto: {
    enabled: boolean;
    feedConnected: boolean;
    launchesSeen: number;
    marketLabel: string | null;
    todayPnlSol: number;
    halted: string | null;
  } | null;
  /** Robinhood options desk (null until loaded). */
  options?: WorldOptions | null;
  /** The options bots' watchlist: logos circling the options desk. */
  watchlist?: WorldWatchlist | null;
  /** The newspaper (market context + AI analyst) on the platform. */
  news?: WorldNews | null;
}

export interface WorldNews {
  /** Rolled up = a new edition you haven't opened; flat = read. */
  unread: boolean;
  headline: string;
  /** A bot walking over to read it: who, and when it started (scene time, seconds). */
  reader: { bot: string; start: number } | null;
}

/** Where the newspaper lies: a small stand in front of the coordinator. */
export const NEWS_SPOT: V3 = [-1.6, 0, -3.3];
const READ_SECONDS = 9;
const WALK_SPEED = 1.3;

/** Bots that are free to go and read (not trading, not halted). */
export interface WorldWatchlist {
  tickers: string[];
  /** Tickers with a lane paper/live trading them. */
  trading: string[];
  /** Tickers with a trade open right now. */
  open: string[];
}

/** Most logos drawn around the desk; the rest are counted on a "+N" tag. */
export const WATCH_RING_MAX = 18;

export function idleBots(d: Pick<WorldData, 'mode' | 'accounts' | 'crypto' | 'options'>): string[] {
  const live = d.mode === 'live';
  const out: string[] = [];
  d.accounts.slice(0, 4).forEach((a) => {
    const activeNow = a.enabled && (live ? a.environment === 'live' : a.environment === 'demo') && !a.haltedReason;
    if (!activeNow && !a.haltedReason) out.push(`acct:${a.id}`);
  });
  if (!d.crypto?.enabled && !d.crypto?.halted) out.push('pumpfun');
  const o = d.options;
  if (!o?.connected || !(o.enabled || o.zeroDte)) out.push('options');
  return out;
}

/** How long a reading trip takes from this home (walk there, read, walk back). */
export function readTripSeconds(home: V3): number {
  const walk = Math.hypot(NEWS_SPOT[0] - home[0], NEWS_SPOT[2] - home[2]) / WALK_SPEED;
  return walk * 2 + READ_SECONDS;
}

export interface WorldOptions {
  connected: boolean;
  enabled: boolean;
  zeroDte: boolean;
  /** 0DTE risk gate open (study shows an edge). */
  gateOk: boolean;
  gateWhy: string;
  pending: Array<{ id: string; contract: string; action: 'open' | 'close' }>;
  /** Placed today and not yet closed. */
  open: Array<{ id: string; contract: string; maxLossUsd: number | null }>;
  lastNote: string | null;
  /** Live unlock per horizon, e.g. "0DTE locked 6/9 · Day locked 2/9 · Swing locked 0/9". */
  locks?: string | null;
}

export interface Info {
  title: string;
  lines: string[];
  tone: 'good' | 'bad' | 'neutral' | 'live';
  /** Original 2D ashhead art to show in the card. */
  image?: ArtKey;
  /** Chart-mode route for a trade. */
  chart?: string;
  /** Open trade id, for the Force close button (POST /trades/:id/close). */
  tradeId?: string;
  live?: boolean;
}

/** Where the camera is (set each frame); working characters turn toward it. */
let VIEWER: V3 = [6, 0, -24];

/** What a bot's ashhead is doing, from its state and open P&L. */
export function moodOf(o: { active: boolean; halted: boolean; openPnl: number | null }): Mood {
  if (o.halted) return 'halted';
  if (!o.active) return 'idle';
  if (o.openPnl === null) return 'trading';
  return o.openPnl > 0 ? 'winning' : o.openPnl < 0 ? 'losing' : 'trading';
}

const MOOD_TEXT: Record<Mood, string> = {
  idle: 'Bot off: wandering around',
  trading: 'Trading: watching the chart',
  winning: 'Open trades up: celebrating',
  losing: 'Open trades down: sweating it',
  halted: 'Halted: hands on head',
};

export const MODE_COLOR = { demo: '#34D399', live: '#FF5A36' } as const;
const FUTURES = '#3B82F6';
const CRYPTO = '#A855F7';
const AGENT_LABEL: Record<string, string> = {
  index: 'Index trend',
  intermarket: 'VIX · Dollar · Rates',
  relationships: 'Relationships',
  analyst: 'AI analyst',
  macro: 'Macro',
  news: 'News',
  calendar: 'Big news days',
};

const money = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : `${n >= 0 ? '+' : '−'}$${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;

let NEWS: WorldNews | null = null;
/** The paper is in a bot's hands this frame (so it isn't drawn on the stand). */
let paperHeld = false;

export function buildScene(d: WorldData, t: number, viewYaw = 0.35): { shapes: Shape[]; info: Record<string, Info> } {
  resetClaims();
  NEWS = d.news ?? null;
  paperHeld = false;
  VIEWER = [-30 * Math.sin(viewYaw), 0, -30 * Math.cos(viewYaw)];
  const shapes: Shape[] = [];
  const info: Record<string, Info> = {};
  const live = d.mode === 'live';
  const glow = MODE_COLOR[d.mode];
  const pulse = 0.5 + 0.5 * Math.sin(t * (live ? 4 : 1.6));

  // ── Island ────────────────────────────────────────────────────────────────
  const ground = [
    ...frustum([0, -2.2, 0], ISLAND_R * 0.7, ISLAND_R, 2.2, 24, '#1E293B', undefined, false),
    ...groundDisk([0, 0, 0], ISLAND_R, 32, (a) => {
      const x = Math.cos(a);
      return x < -0.15 ? mix('#16233A', FUTURES, 0.22) : x > 0.15 ? mix('#1E1733', CRYPTO, 0.25) : '#1A2132';
    }),
  ];
  for (const f of ground) shapes.push({ ...f, layer: 0 });
  // Mode ring: glowing posts around the rim.
  for (let i = 0; i < 20; i++) {
    const a = (i / 20) * Math.PI * 2;
    const p: V3 = [Math.cos(a) * ISLAND_R, 0.05, Math.sin(a) * ISLAND_R];
    const twinkle = 0.5 + 0.5 * Math.sin(t * 3 + i);
    shapes.push({ kind: 'sphere', c: p, r: 0.12 + 0.06 * pulse, color: glow, glow: 0.5 + 0.5 * twinkle });
  }
  shapes.push({ kind: 'label', p: [-5.4, 0.05, -6.6], text: 'FUTURES', color: mix(FUTURES, '#ffffff', 0.4), size: 60 });
  shapes.push({ kind: 'label', p: [5.4, 0.05, -6.6], text: 'CRYPTO', color: mix(CRYPTO, '#ffffff', 0.4), size: 60 });

  // ── Coordinator crystal ───────────────────────────────────────────────────
  const biases = Object.values(d.symbols);
  const avg = biases.length ? biases.reduce((s, v) => s + v.bias, 0) / biases.length : 0;
  const core: V3 = [0, 2.6 + Math.sin(t * 1.2) * 0.25, 0];
  shapes.push(...prism([0, 0, 0], 0.9, 0.35, 8, '#334155', 'core'));
  shapes.push(...crystal(core, 1.1, biasColor(avg), 'core', 1.6, t * 0.6));
  shapes.push({ kind: 'sphere', c: core, r: 1.5 + 0.15 * pulse, color: biasColor(avg), opacity: 0.14 });
  info.core = {
    title: `Coordinator · ${d.regime ?? 'market'}`,
    lines: [
      `Average bias ${avg >= 0 ? '+' : ''}${avg.toFixed(2)} across ${biases.length} symbols`,
      ...Object.entries(d.symbols)
        .sort((a, b) => Math.abs(b[1].bias) - Math.abs(a[1].bias))
        .map(([sym, v]) => `${sym} ${v.bias >= 0 ? '+' : ''}${v.bias.toFixed(2)} (${Math.round(v.confidence * 100)}%)${v.drivers[0] ? ` · ${v.drivers[0]}` : ''}`),
    ],
    tone: avg > 0.1 ? 'good' : avg < -0.1 ? 'bad' : 'neutral',
  };

  // ── Agent beacons on the rim (back half, facing the camera's default view) ─
  const agents = d.agents.length ? d.agents : Object.keys(AGENT_LABEL).map((name) => ({ name, status: 'unavailable' as const, detail: 'waiting for first run' }));
  agents.forEach((ag, i) => {
    const a = Math.PI * (0.12 + (0.76 * i) / Math.max(1, agents.length - 1)); // spread across the far side (+z)
    const base: V3 = [Math.cos(a) * 7.4, 0, Math.sin(a) * 7.4];
    const id = `agent:${ag.name}`;
    const col = ag.status === 'ok' ? '#22D3EE' : ag.status === 'unavailable' ? '#F59E0B' : '#EF4444';
    shapes.push(...frustum(base, 0.45, 0.22, 1.8, 6, '#475569', id));
    const top: V3 = [base[0], 2.05 + 0.12 * Math.sin(t * 2 + i), base[2]];
    shapes.push({ kind: 'sphere', c: top, r: 0.32, color: col, glow: 0.6 + 0.4 * Math.sin(t * 2.5 + i), id });
    shapes.push({ kind: 'beam', a: top, b: core, color: col, width: 1.2, opacity: ag.status === 'ok' ? 0.35 + 0.3 * Math.sin(t * 3 - i) ** 2 : 0.12 });
    shapes.push({ kind: 'label', p: [top[0], top[1] + 0.7, top[2]], text: AGENT_LABEL[ag.name] ?? ag.name, color: '#CBD5E1', size: 34, id, minScale: 21 });
    info[id] = { title: AGENT_LABEL[ag.name] ?? ag.name, lines: [`Status: ${ag.status}`, ag.detail], tone: ag.status === 'ok' ? 'good' : 'bad' };
  });

  // ── Futures district: one ashhead per GenesisFX account ─────────────────
  const fxTrades = d.trades.filter((tr) => tr.source === 'genesisfx');
  const futuresTrades = fxTrades.filter((tr) => tr.category === 'futures');
  const accounts = d.accounts.length ? d.accounts : null;
  const spots: V3[] = [[-4.4, 0, -1.6], [-3.4, 0, 2.0], [-6.4, 0, 0.6], [-5.4, 0, -4.4]];
  if (!accounts) {
    shapes.push(...prism([-4.6, 0, 0], 1.3, 0.25, 10, '#1E3A5F', 'fx:none', '#25476F'));
    shapes.push({ kind: 'label', p: [-4.6, 0.3, -1.6], text: 'connect GenesisFX', color: '#93C5FD', size: 30, id: 'fx:none', minScale: 12 });
    info['fx:none'] = { title: 'No GenesisFX account yet', lines: ['Connect a demo account below and its ashhead shows up here.'], tone: 'neutral' };
  }
  (accounts ?? []).slice(0, spots.length).forEach((a, i) => {
    const home = spots[i]!;
    const id = `acct:${a.id}`;
    const activeNow = a.enabled && (live ? a.environment === 'live' : a.environment === 'demo') && !a.haltedReason;
    const mine = futuresTrades.filter((tr) => tr.account === a.label);
    const openPnl = mine.length ? mine.reduce((sum, tr) => sum + (tr.pnlUsd ?? 0), 0) : null;
    const mood = moodOf({ active: activeNow, halted: !!a.haltedReason, openPnl });
    const traits = TRAITS[i % TRAITS.length]!;
    // Booth: a low platform in the account's color, glowing when it trades.
    // Prop firm accounts stand on a gold booth.
    const booth = a.propFirm ? '#854D0E' : a.environment === 'live' ? '#7C2D12' : '#134E4A';
    shapes.push(...onGround(prism(home, 1.35, 0.22, 12, booth, id, activeNow ? mix(booth, glow, 0.35 + 0.25 * pulse) : mix(booth, '#334155', 0.4))));
    const { pos, yaw, walking, reading } = placeBot(id, home, mood, t, i, 0.22);
    shapes.push(...ashhead({ id, pos, yaw, scale: 1.25, traits, pose: reading ? readingPose(t, i) : moodPose(mood, t, i, walking), t, seed: i, candles: mine.map((tr) => tr.pnlUsd ?? 0) }));
    if (reading) shapes.push(...heldPaper(pos, yaw, 1.25, t));
    shapes.push({ kind: 'label', p: [home[0], 0.02, home[2] - 2.1], text: `${a.propFirm ? 'PROP · ' : ''}${a.label}`.slice(0, 22), color: a.propFirm ? '#FDE68A' : '#E2E8F0', size: 30, id, minScale: 12 });
    const today = a.lastEquity !== null && a.dayStartEquity !== null ? a.lastEquity - a.dayStartEquity : null;
    const propName = a.propFirm ? `Lucid${a.propPlan ? ` ${a.propPlan[0]!.toUpperCase()}${a.propPlan.slice(1)}` : ''}${a.propSize ? ` ${a.propSize / 1000}K` : ''}` : null;
    info[id] = {
      title: `${a.label} · ${propName ? `${propName} prop` : a.environment.toUpperCase()}`,
      lines: [
        MOOD_TEXT[mood],
        ...(propName ? ['Prop bot: trades inside the firm\'s rules (drawdown, daily limit, consistency, 2-min hold, flat by 4:40 PM ET)'] : []),
        activeNow ? 'Trading now' : a.haltedReason ? `Halted: ${a.haltedReason}` : a.enabled ? `On, waiting for ${a.environment === 'live' ? 'LIVE' : 'DEMO'} mode` : 'Bot off',
        `Equity ${a.lastEquity === null ? '—' : `${a.lastEquity.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${a.currency ?? ''}`}`,
        `Today ${money(today)} · open ${money(openPnl)}`,
      ],
      tone: a.environment === 'live' ? 'live' : activeNow ? 'good' : 'neutral',
      image: traits.image,
    };
    // Their open trades orbit overhead; today's closed ones float lower, settled.
    mine.forEach((tr, k) => addOrb(shapes, info, tr, [home[0], 4.6, home[2]], k, mine.length, t));
    const settled = (d.recent ?? []).filter((tr) => tr.source === 'genesisfx' && tr.account === a.label);
    addSettled(shapes, info, settled, [home[0], 2.7, home[2]], 1.5, t);
  });

  // ── Crypto district ───────────────────────────────────────────────────────
  const pad: V3 = [4.6, 0, 0.4];
  const c = d.crypto;
  const padId = 'pumpfun';
  shapes.push(...onGround(prism(pad, 1.6, 0.35, 12, '#4C1D95', padId, '#6D28D9')));
  shapes.push(...onGround(prism([pad[0], 0.35, pad[2]], 1.0, 0.15, 12, '#7C3AED', padId, c?.enabled ? mix('#7C3AED', glow, 0.4 + 0.3 * pulse) : '#5B21B6'), 0.7));
  const pump = d.trades.filter((tr) => tr.source === 'pumpfun');
  const cryptoPnl = pump.length ? pump.reduce((sum, tr) => sum + (tr.pnlPct ?? 0), 0) : null;
  const cryptoMood = moodOf({ active: !!c?.enabled, halted: !!c?.halted, openPnl: cryptoPnl });
  {
    const { pos, yaw, walking, reading } = placeBot(padId, [pad[0], 0.5, pad[2]], cryptoMood, t, 7, 0.0);
    shapes.push(...ashhead({ id: padId, pos, yaw, scale: 1.25, traits: TRAITS[1]!, pose: reading ? readingPose(t, 7) : moodPose(cryptoMood, t, 7, walking), t, seed: 7, candles: pump.map((tr) => tr.pnlPct ?? 0) }));
    if (reading) shapes.push(...heldPaper(pos, yaw, 1.25, t));
  }
  shapes.push({ kind: 'label', p: [pad[0], 0.02, pad[2] - 2.3], text: 'pump.fun bot', color: '#E9D5FF', size: 32, id: padId, minScale: 12 });
  info[padId] = {
    title: `pump.fun bot · ${live ? 'real SOL' : 'paper'}`,
    lines: c
      ? [
          MOOD_TEXT[cryptoMood],
          c.halted ? `Halted: ${c.halted}` : c.enabled ? 'On: screening launches and graduations' : 'Off',
          c.feedConnected ? `Live feed: ${c.launchesSeen} launches seen` : 'Live feed not connected',
          `Market: ${c.marketLabel ?? '—'}`,
          `Today ${c.todayPnlSol >= 0 ? '+' : '−'}${Math.abs(c.todayPnlSol).toFixed(3)} SOL`,
        ]
      : ['Loading…'],
    tone: live ? 'live' : c?.enabled ? 'good' : 'neutral',
    image: TRAITS[1]!.image,
  };
  // Sparks: fresh launches streaming in.
  if (c?.enabled && c.feedConnected) {
    for (let k = 0; k < 7; k++) {
      const ph = (t * 0.6 + k / 7) % 1;
      const ang = k * 2.4 + t * 0.3;
      shapes.push({
        kind: 'sphere',
        c: [pad[0] + Math.cos(ang) * 0.6 * (1 - ph), 0.6 + ph * 4, pad[2] + Math.sin(ang) * 0.6 * (1 - ph)],
        r: 0.08 + 0.06 * (1 - ph),
        color: k % 2 ? '#67E8F9' : '#F0ABFC',
        glow: 1 - ph,
      });
    }
  }
  // Open pump.fun positions orbit the pad; height follows P&L %.
  pump.forEach((tr, k) => {
    const ang = t * 0.5 + (k / Math.max(1, pump.length)) * Math.PI * 2;
    const pct = tr.pnlPct ?? 0;
    const y = 2.2 + Math.max(-1.4, Math.min(3, pct / 30));
    const p: V3 = [pad[0] + Math.cos(ang) * 2.5, y, pad[2] + Math.sin(ang) * 2.5];
    const id = `trade:${tr.id}`;
    const col = pct >= 0 ? '#FACC15' : '#F87171';
    shapes.push({ kind: 'beam', a: [p[0], 0.4, p[2]], b: p, color: col, width: 0.6, opacity: 0.25 });
    shapes.push({ kind: 'sphere', c: p, r: 0.3 + Math.min(0.3, Math.abs(pct) / 150), color: col, glow: 0.5 + 0.4 * Math.sin(t * 3 + k), id });
    shapes.push({ kind: 'label', p: [p[0], p[1] + 0.55, p[2]], text: `${pct >= 0 ? '+' : ''}${pct.toFixed(0)}%`, color: col, size: 28, id, minScale: 15 });
    info[id] = tradeInfo(tr);
  });
  addSettled(shapes, info, (d.recent ?? []).filter((tr) => tr.source === 'pumpfun'), [pad[0], 1.4, pad[2]], 3.3, t);
  // GenesisFX crypto CFDs: their own small tower.
  const cfd = fxTrades.filter((tr) => tr.category === 'crypto');
  if (cfd.length) {
    const spot: V3 = [6.4, 0, -3.2];
    shapes.push(...box(spot, 0.9, 1.8, 0.9, '#7E22CE', 'cfd'));
    info.cfd = { title: 'GenesisFX crypto CFDs', lines: cfd.map((tr) => `${tr.symbol} ${tr.side} ${money(tr.pnlUsd)}`), tone: 'neutral' };
    cfd.forEach((tr, k) => addOrb(shapes, info, tr, [spot[0], 2.9, spot[2]], k, cfd.length, t));
  }

  // ── Options desk (Robinhood): the "P" character on a red stage ───────────
  {
    const o = d.options;
    const stage: V3 = [0.8, 0, -5.4];
    const id = 'options';
    const on = !!o?.connected && (o.enabled || o.zeroDte);
    shapes.push(...onGround(prism(stage, 1.5, 0.28, 12, '#7F1D1D', id, on ? mix('#B91C1C', glow, 0.3 + 0.25 * pulse) : '#5B1414')));
    const waiting = o?.pending.length ?? 0;
    const mood: Mood = !o?.connected || !on ? 'idle' : 'trading';
    const { pos, yaw, walking, reading } = placeBot(id, [stage[0], 0.28, stage[2]], mood, t, 11, 0.0);
    // Waiting on your approval: arms up and waving to get your attention.
    const pose = reading ? readingPose(t, 11) : waiting ? moodPose('winning', t, 11, walking) : moodPose(mood, t, 11, walking);
    if (reading) shapes.push(...heldPaper(pos, yaw, 1.25, t));
    shapes.push(...ashhead({ id, pos, yaw, scale: 1.25, traits: OPTIONS_TRAITS, pose, t, seed: 11, candles: [1, -1, 1, 1, -1, 1] }));
    shapes.push({ kind: 'label', p: [stage[0], 0.02, stage[2] - 2.2], text: 'options desk', color: '#FECACA', size: 32, id, minScale: 12 });
    // Proposals waiting for you: amber "?" orbs; open positions: red orbs.
    const orbs = [...(o?.pending ?? []).map((x) => ({ key: `opt:${x.id}`, text: '?', color: '#FBBF24', title: `${x.action === 'open' ? 'Buy' : 'Sell to close'} ${x.contract}`, line: 'Waiting for your Approve in the Options desk card.' })), ...(o?.open ?? []).map((x) => ({ key: `opt:${x.id}`, text: '◆', color: '#F87171', title: x.contract, line: x.maxLossUsd ? `Open · max loss $${x.maxLossUsd.toFixed(0)}` : 'Open' }))];
    orbs.forEach((b, k) => {
      const ang = t * 0.6 + (k / Math.max(1, orbs.length)) * Math.PI * 2;
      const p: V3 = [stage[0] + Math.cos(ang) * 2.1, 3.4 + 0.15 * Math.sin(t * 2 + k), stage[2] + Math.sin(ang) * 2.1];
      shapes.push({ kind: 'sphere', c: p, r: 0.32, color: b.color, glow: 0.5 + 0.4 * Math.sin(t * 3 + k), id: b.key });
      shapes.push({ kind: 'label', p: [p[0], p[1] + 0.55, p[2]], text: b.text, color: b.color, size: 30, id: b.key, minScale: 15 });
      info[b.key] = { title: b.title, lines: [b.line], tone: 'neutral', image: 'ashhead-p' };
    });
    info[id] = {
      title: 'Options desk · Robinhood',
      lines: !o
        ? ['Loading…']
        : !o.connected
          ? ['Not connected: sign in with Robinhood in the Options desk card.']
          : [
              waiting ? `${waiting} proposal${waiting > 1 ? 's' : ''} waiting for your approval` : o.open.length ? `${o.open.length} open position${o.open.length > 1 ? 's' : ''}` : on ? 'On: scanning for setups' : 'Desks off',
              `Day & swing desk ${o.enabled ? 'on' : 'off'} · 0DTE (priority) ${o.zeroDte ? 'on' : 'off'}`,
              o.zeroDte ? `0DTE gate: ${o.gateOk ? 'open' : 'closed'} (${o.gateWhy})` : '0DTE: entries ≤ $2.00, study-gated',
              ...(o.locks ? [`Live: ${o.locks}`] : []),
              ...(o.lastNote ? [o.lastNote] : []),
            ],
      tone: !o?.connected ? 'neutral' : live ? 'live' : on ? 'good' : 'neutral',
      image: 'ashhead-p',
    };
  }

  // ── The options watchlist: every ticker the bots search, as its logo ──────
  // A slow carousel above the options stage. A scanner beam sweeps from the
  // options bot to one logo after another (the ticker being searched now);
  // a green ring = trade open, blue = a lane trading it, grey = watching.
  {
    const wl = d.watchlist;
    if (wl && wl.tickers.length) {
      const stage: V3 = [0.8, 0, -5.4];
      const all = ['SPX', ...wl.tickers.filter((x) => x !== 'SPX')];
      const shown = all.slice(0, WATCH_RING_MAX);
      const open = new Set(wl.open);
      const trading = new Set(wl.trading);
      const n = shown.length;
      const radius = 3.1 + Math.min(1.4, n * 0.06);
      const scanning = Math.floor(t / 1.6) % n;
      shown.forEach((tk, k) => {
        const ang = t * 0.12 + (k / n) * Math.PI * 2;
        const isScan = k === scanning;
        const p: V3 = [stage[0] + Math.cos(ang) * radius, 2.6 + 0.12 * Math.sin(t * 1.4 + k) + (isScan ? 0.35 : 0), stage[2] + Math.sin(ang) * radius];
        const id = `watch:${tk}`;
        const ring = open.has(tk) ? '#4ADE80' : isScan ? '#FACC15' : trading.has(tk) ? '#60A5FA' : '#64748B';
        if (isScan) shapes.push({ kind: 'beam', a: [stage[0], 2.1, stage[2]], b: p, color: '#FACC15', width: 0.5, opacity: 0.35 });
        shapes.push({ kind: 'icon', p, r: isScan ? 0.52 : 0.4, ticker: tk, ring, glow: isScan || open.has(tk) ? 1 : 0, id, minScale: 10 });
        shapes.push({ kind: 'label', p: [p[0], p[1] - 0.75, p[2]], text: tk, color: ring === '#64748B' ? '#CBD5E1' : ring, size: 22, id, minScale: 16 });
        info[id] = {
          title: `${tk} · options watchlist`,
          lines: [
            tk === 'SPX' ? 'SPX 0DTE: always on (the live desk\'s priority)' : 'On the bots\' watchlist',
            open.has(tk) ? 'A trade is open on it now' : trading.has(tk) ? 'A lane is paper/live trading it' : 'Being watched; no lane trading it yet',
            isScan ? 'Being searched right now' : 'Edit the list in "Bot watchlist" below',
          ],
          tone: open.has(tk) ? 'good' : 'neutral',
        };
      });
      if (all.length > n) shapes.push({ kind: 'label', p: [stage[0], 3.9, stage[2]], text: `+${all.length - n} more`, color: '#CBD5E1', size: 24, id: 'watch:more', minScale: 12 });
    }
  }

  // ── The newspaper: market context + the AI analyst's brief ───────────────
  {
    const id = 'news';
    const n = NEWS;
    // A little stand so it reads as an object, not a decal.
    shapes.push(...onGround(prism(NEWS_SPOT, 0.75, 0.16, 10, '#3F3A33', id, '#57504A')));
    if (!paperHeld) {
      const top: V3 = [NEWS_SPOT[0], 0.18, NEWS_SPOT[2]];
      if (n?.unread !== false) {
        // Rolled up with a band: a new edition you haven't opened.
        const roll = transform(prism([0, 0, 0], 0.17, 0.95, 10, '#E7E2D6', id, '#F4F1EA'), compose(rotZ(Math.PI / 2, [0, 0, 0]), (p: V3): V3 => [p[0] + top[0] + 0.48, p[1] + top[1] + 0.17, p[2] + top[2]]));
        shapes.push(...roll);
        shapes.push(...box([top[0], top[1] + 0.02, top[2]], 0.16, 0.36, 0.38, '#DC2626', id));
        const bob = 0.12 * Math.sin(t * 2.4);
        shapes.push({ kind: 'sphere', c: [top[0], top[1] + 1.15 + bob, top[2]], r: 0.2, color: '#FACC15', glow: 0.6 + 0.4 * Math.sin(t * 3), id });
        shapes.push({ kind: 'label', p: [top[0], top[1] + 1.6 + bob, top[2]], text: 'NEW', color: '#FACC15', size: 26, id, minScale: 12 });
      } else {
        // Read: lying open, columns showing.
        shapes.push(...onGround(box([top[0], top[1], top[2]], 1.3, 0.04, 0.9, '#EDE8DC', id), 0.65));
        for (let k = 0; k < 4; k++) shapes.push(...onGround(box([top[0] - 0.42 + k * 0.28, top[1] + 0.05, top[2] + 0.06], 0.2, 0.01, 0.55, '#9CA3AF', id), 0.66));
        shapes.push(...onGround(box([top[0], top[1] + 0.05, top[2] - 0.34], 1.1, 0.01, 0.12, '#111827', id), 0.66));
      }
    }
    shapes.push({ kind: 'label', p: [NEWS_SPOT[0], 0.02, NEWS_SPOT[2] - 1.1], text: 'market news', color: '#E7E2D6', size: 28, id, minScale: 12 });
    info[id] = { title: `Market news${n?.unread ? ' · NEW' : ''}`, lines: [n?.headline ?? 'The coordinator\'s read on the market, plus the AI analyst\'s brief.', 'Tap to open the paper.'], tone: 'neutral' };
  }

  return { shapes, info };
}

/**
 * Where a bot is this frame. A bot sent to read walks to the paper, picks it
 * up and reads, then walks home; everyone else follows their usual route.
 * Both respect the no-collision claims.
 */
function placeBot(id: string, home: V3, mood: Mood, t: number, seed: number, y = 0): { pos: V3; yaw: number; walking: boolean; reading: boolean } {
  const r = NEWS?.reader;
  if (r && r.bot === id) {
    const k = t - r.start;
    const base: V3 = [home[0], y || home[1], home[2]];
    if (k >= 0 && k < readTripSeconds(base)) {
      const trip = newsRoute(base, k);
      const spot = claimNear(trip.pos);
      if (trip.reading) paperHeld = true;
      return { ...trip, pos: spot, walking: trip.walking && spot === trip.pos };
    }
  }
  return { ...stationOrWander(home, mood, t, seed, y), reading: false };
}

function newsRoute(home: V3, k: number): { pos: V3; yaw: number; walking: boolean; reading: boolean } {
  // Stand just in front of the paper (toward the viewer's default side).
  const at: V3 = [NEWS_SPOT[0] + 0.9, home[1], NEWS_SPOT[2] - 0.7];
  const dist = Math.hypot(at[0] - home[0], at[2] - home[2]);
  const walk = dist / WALK_SPEED;
  const lerp = (a: V3, b: V3, f: number): V3 => [a[0] + (b[0] - a[0]) * f, a[1], a[2] + (b[2] - a[2]) * f];
  if (k < walk) return { pos: lerp(home, at, k / walk), yaw: faceToward(home, at), walking: true, reading: false };
  if (k < walk + READ_SECONDS) return { pos: at, yaw: faceToward(at, VIEWER), walking: false, reading: true };
  const f = Math.min(1, (k - walk - READ_SECONDS) / walk);
  return { pos: lerp(at, home, f), yaw: faceToward(at, home), walking: f < 1, reading: false };
}

/** Claim a spot for a bot on an off-route trip; step aside if someone is there. */
function claimNear(p: V3): V3 {
  if (clear(p)) {
    claims.push(p);
    return p;
  }
  for (const a of [0, 1.57, 3.14, 4.71, 0.79, 2.36, 3.93, 5.5]) {
    const q: V3 = [p[0] + Math.cos(a) * BOT_GAP, p[1], p[2] + Math.sin(a) * BOT_GAP];
    if (clear(q)) {
      claims.push(q);
      return q;
    }
  }
  claims.push(p);
  return p;
}

/** Holding a paper up to read: forearms forward, head down a little, turning pages. */
function readingPose(t: number, seed: number): Pose {
  const flip = Math.sin(t * 0.9 + seed) > 0.92 ? 0.25 : 0;
  return { armL: 1.35, armR: 1.35 - flip, spreadL: 0.28, spreadR: 0.28 - flip, legL: 0, legR: 0, nod: 0.32, turn: 0.08 * Math.sin(t * 0.7 + seed), hop: 0, lean: 0.05, screen: false };
}

/** The open paper in a reader's hands, in front of the chest. */
function heldPaper(pos: V3, yaw: number, scale: number, t: number): Shape[] {
  const fwd = 0.62 * scale;
  const c: V3 = [pos[0] - Math.sin(yaw) * fwd, pos[1] + 1.55 * scale, pos[2] - Math.cos(yaw) * fwd];
  const sheet = [
    ...box([0, 0, 0], 1.25, 0.85, 0.04, '#EDE8DC', 'news'),
    ...box([0, 0.3, -0.03], 1.05, 0.12, 0.01, '#111827', 'news'),
    ...[-0.36, -0.12, 0.12, 0.36].flatMap((x) => box([x, -0.1, -0.03], 0.18, 0.45, 0.01, '#9CA3AF', 'news')),
  ];
  const sway = 0.04 * Math.sin(t * 1.3);
  return transform(sheet, compose(rotX(-0.35 + sway, [0, 0, 0]), rotY(yaw, [0, 0, 0]), (p: V3): V3 => [p[0] + c[0], p[1] + c[1], p[2] + c[2]]));
}

function tradeInfo(tr: WorldTrade): Info {
  const up = (tr.pnlUsd ?? tr.pnlSol ?? 0) >= 0;
  return {
    title: `${tr.side === 'long' ? '▲' : '▼'} ${tr.symbol}${tr.name && tr.name !== tr.symbol ? ` · ${tr.name}` : ''}`,
    lines: [
      `${tr.account} · ${tr.size}`,
      `P&L ${tr.pnlUsd !== null ? money(tr.pnlUsd) : tr.pnlSol !== undefined ? `${tr.pnlSol.toFixed(4)} SOL` : '—'}${tr.pnlPct !== null ? ` (${tr.pnlPct >= 0 ? '+' : ''}${tr.pnlPct.toFixed(1)}%)` : ''}`,
      tr.category === 'crypto' ? 'Crypto' : 'Futures',
    ],
    tone: up ? 'good' : 'bad',
    chart: chartHref(tr),
    tradeId: tr.closed ? undefined : tr.id,
    live: tr.live === true || undefined,
  };
}

/** Today's closed trades: smaller, calmer bubbles in a slow ring, green for wins, red for losses. */
function addSettled(shapes: Shape[], info: Record<string, Info>, list: WorldTrade[], center: V3, radius: number, t: number) {
  list.slice(0, 16).forEach((tr, k) => {
    const n = Math.min(16, list.length);
    const ang = -t * 0.15 + (k / Math.max(1, n)) * Math.PI * 2;
    const win = (tr.pnlUsd ?? tr.pnlSol ?? 0) >= 0;
    const col = win ? '#22C55E' : '#EF4444';
    const p: V3 = [center[0] + Math.cos(ang) * radius, center[1] + 0.12 * Math.sin(t * 1.2 + k), center[2] + Math.sin(ang) * radius];
    const id = `trade:${tr.id}`;
    shapes.push({ kind: 'sphere', c: p, r: 0.16 + Math.min(0.14, Math.abs(tr.pnlPct ?? 0) / 400), color: col, glow: 0.15, id });
    const base = tradeInfo(tr);
    info[id] = { ...base, title: `Closed · ${base.title}`, lines: [...base.lines, tr.exitReason ? `Exit: ${tr.exitReason}` : 'Closed today'] };
  });
}

function addOrb(shapes: Shape[], info: Record<string, Info>, tr: WorldTrade, center: V3, k: number, n: number, t: number) {
  const ang = t * 0.7 + (k / Math.max(1, n)) * Math.PI * 2;
  const pct = tr.pnlPct ?? 0;
  const p: V3 = [center[0] + Math.cos(ang) * 0.9, center[1] + 0.15 * Math.sin(t * 2 + k), center[2] + Math.sin(ang) * 0.9];
  const up = (tr.pnlUsd ?? 0) >= 0;
  const col = up ? '#4ADE80' : '#F87171';
  const id = `trade:${tr.id}`;
  shapes.push({ kind: 'sphere', c: p, r: 0.22 + Math.min(0.3, Math.abs(pct) / 10), color: col, glow: 0.5 + 0.5 * Math.sin(t * 3 + k), id });
  shapes.push({ kind: 'label', p: [p[0], p[1] + 0.5, p[2]], text: tr.symbol, color: col, size: 26, id, minScale: 18 });
  info[id] = tradeInfo(tr);
}

/**
 * Where a character stands: at its station while working; strolling a small
 * loop around it when the bot is off (facing the way it walks).
 */
/** Island radius (the platform the bots live on). */
const ISLAND_R = 12.5;
/** Ring path the bots stroll on when idle. */
const STROLL_R = 9.6;

/**
 * Where a bot is. Busy bots (trading, winning, halted…) stand at their station.
 * Idle bots actually go somewhere: they walk out from their station, take a
 * stroll around the island on the outer path, and come back, pausing now and
 * then. The walk cycle only plays while the position is really changing.
 */
// ── No collisions ──────────────────────────────────────────────────────────
// Every bot claims its spot each frame. A bot whose route would bring it
// within BOT_GAP of a bot already placed waits: it holds the last point of its
// route that was clear (looking back up to 8 s), standing still, until the way
// is clear. Stations are far enough apart that a bot at home never overlaps.

/** Minimum distance between two bots' centres (body + a little air). */
export const BOT_GAP = 1.9;
const claims: V3[] = [];

/** Called at the start of every frame. */
export function resetClaims(): void {
  claims.length = 0;
}

/** Where every bot stood in the last frame (tests). */
export const lastClaims = (): V3[] => claims.map((c) => [...c] as V3);

const clear = (p: V3) => claims.every((c) => Math.hypot(c[0] - p[0], c[2] - p[2]) >= BOT_GAP);

function stationOrWander(home: V3, mood: Mood, t: number, seed: number, y = 0, radius = 0.9): { pos: V3; yaw: number; walking: boolean } {
  const want = routeAt(home, mood, t, seed, y, radius);
  if (clear(want.pos)) {
    claims.push(want.pos);
    return want;
  }
  // Blocked: wait at the last clear point of the route, facing the way.
  for (let back = 0.25; back <= 8; back += 0.25) {
    const earlier = routeAt(home, mood, t - back, seed, y, radius);
    if (clear(earlier.pos)) {
      claims.push(earlier.pos);
      return { pos: earlier.pos, yaw: earlier.yaw, walking: false };
    }
  }
  // Nowhere clear on the route: step aside from home.
  const base: V3 = [home[0], y || home[1], home[2]];
  for (const a of [0, 1.57, 3.14, 4.71, 0.79, 2.36, 3.93, 5.5]) {
    const p: V3 = [base[0] + Math.cos(a) * BOT_GAP, base[1], base[2] + Math.sin(a) * BOT_GAP];
    if (clear(p)) {
      claims.push(p);
      return { pos: p, yaw: faceToward(p, VIEWER), walking: false };
    }
  }
  claims.push(base);
  return { pos: base, yaw: faceToward(base, VIEWER), walking: false };
}

function routeAt(home: V3, mood: Mood, t: number, seed: number, y = 0, _radius = 0.9): { pos: V3; yaw: number; walking: boolean } {
  const base: V3 = [home[0], y || home[1], home[2]];
  if (mood !== 'idle') return paceAt(base, t, seed);
  const speed = 1.1; // world units per second
  const homeA = Math.atan2(base[2], base[0]);
  const ring = (a: number): V3 => [Math.cos(a) * STROLL_R, base[1], Math.sin(a) * STROLL_R];
  const exit = ring(homeA);
  const out = Math.hypot(exit[0] - base[0], exit[2] - base[2]);
  // Each bot strolls a different stretch of the ring, alternating direction.
  const arc = 1.4 + ((seed * 0.37) % 1) * 1.6; // radians along the ring
  const dirSign = seed % 2 === 0 ? 1 : -1;
  const along = arc * STROLL_R;
  const pause = 3;
  const legs = [out, pause, along, pause, along, pause, out, pause * 2];
  const period = legs.reduce((a, b) => a + b / (b === pause || b === pause * 2 ? 1 : speed), 0);
  let k = ((t + seed * 7.3) % period + period) % period;
  const lerp = (a: V3, b: V3, f: number): V3 => [a[0] + (b[0] - a[0]) * f, a[1], a[2] + (b[2] - a[2]) * f];
  const walk = (from: V3, to: V3, len: number) => {
    const f = Math.min(1, k / (len / speed));
    const pos = lerp(from, to, f);
    return { pos, yaw: faceToward(pos, to), walking: f < 1 };
  };
  // 1. out to the path
  if (k < out / speed) return walk(base, exit, out);
  k -= out / speed;
  if (k < pause) return { pos: exit, yaw: faceToward(exit, VIEWER), walking: false };
  k -= pause;
  // 2. along the ring
  const ringLeg = (from: number, to: number) => {
    const f = Math.min(1, k / (along / speed));
    const a = from + (to - from) * f;
    const pos = ring(a);
    const ahead = ring(a + Math.sign(to - from) * 0.2);
    return { pos, yaw: faceToward(pos, ahead), walking: f < 1 };
  };
  const farA = homeA + dirSign * arc;
  if (k < along / speed) return ringLeg(homeA, farA);
  k -= along / speed;
  if (k < pause) return { pos: ring(farA), yaw: faceToward(ring(farA), VIEWER), walking: false };
  k -= pause;
  // 3. back along the ring
  if (k < along / speed) return ringLeg(farA, homeA);
  k -= along / speed;
  if (k < pause) return { pos: exit, yaw: faceToward(exit, VIEWER), walking: false };
  k -= pause;
  // 4. home again, then rest at the station
  if (k < out / speed) return walk(exit, base, out);
  return { pos: base, yaw: faceToward(base, VIEWER), walking: false };
}

/**
 * Working bots walk too: they pace their booth (out to one side, across, back
 * to the middle) and stop facing you between laps, so every bot on the island
 * is moving, not only the idle ones. They stay within PACE_SPAN of home.
 */
export const PACE_SPAN = 1.0;
function paceAt(base: V3, t: number, seed: number): { pos: V3; yaw: number; walking: boolean } {
  const speed = 0.7;
  const a: V3 = [base[0] - PACE_SPAN, base[1], base[2] + 0.35];
  const b: V3 = [base[0] + PACE_SPAN, base[1], base[2] + 0.35];
  const legs: Array<{ from: V3; to: V3; still?: number }> = [
    { from: base, to: a },
    { from: a, to: a, still: 1.5 },
    { from: a, to: b },
    { from: b, to: b, still: 1.5 },
    { from: b, to: base },
    { from: base, to: base, still: 3 + (seed % 3) },
  ];
  const dur = (l: (typeof legs)[number]) => l.still ?? Math.hypot(l.to[0] - l.from[0], l.to[2] - l.from[2]) / speed;
  const period = legs.reduce((s, l) => s + dur(l), 0);
  let k = ((t + seed * 5.1) % period + period) % period;
  for (const l of legs) {
    const d = dur(l);
    if (k < d) {
      if (l.still !== undefined) return { pos: l.from, yaw: faceToward(l.from, VIEWER), walking: false };
      const f = k / d;
      const pos: V3 = [l.from[0] + (l.to[0] - l.from[0]) * f, base[1], l.from[2] + (l.to[2] - l.from[2]) * f];
      return { pos, yaw: faceToward(pos, l.to), walking: true };
    }
    k -= d;
  }
  return { pos: base, yaw: faceToward(base, VIEWER), walking: false };
}

/** Platforms characters stand on: drawn with the ground so they never cover a character. */
function onGround(faces: Shape[], layer = 0.6): Shape[] {
  return faces.map((f) => (f.kind === 'face' ? { ...f, layer } : f));
}
