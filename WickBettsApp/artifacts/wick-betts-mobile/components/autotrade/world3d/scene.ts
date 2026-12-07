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

import { biasColor, box, crystal, frustum, groundDisk, mix, prism, type Shape, type V3 } from './engine';

export interface WorldAccount {
  id: string;
  label: string;
  environment: 'demo' | 'live';
  enabled: boolean;
  haltedReason: string | null;
  lastEquity: number | null;
  dayStartEquity: number | null;
  currency: string | null;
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
}

export interface WorldData {
  mode: 'demo' | 'live';
  accounts: WorldAccount[];
  agents: Array<{ name: string; status: 'ok' | 'unavailable' | 'error'; detail: string }>;
  symbols: Record<string, { bias: number; confidence: number; drivers: string[] }>;
  regime: string | null;
  trades: WorldTrade[];
  crypto: {
    enabled: boolean;
    feedConnected: boolean;
    launchesSeen: number;
    marketLabel: string | null;
    todayPnlSol: number;
    halted: string | null;
  } | null;
}

export interface Info {
  title: string;
  lines: string[];
  tone: 'good' | 'bad' | 'neutral' | 'live';
}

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

export function buildScene(d: WorldData, t: number): { shapes: Shape[]; info: Record<string, Info> } {
  const shapes: Shape[] = [];
  const info: Record<string, Info> = {};
  const live = d.mode === 'live';
  const glow = MODE_COLOR[d.mode];
  const pulse = 0.5 + 0.5 * Math.sin(t * (live ? 4 : 1.6));

  // ── Island ────────────────────────────────────────────────────────────────
  const ground = [
    ...frustum([0, -2.2, 0], 6.5, 9.2, 2.2, 20, '#1E293B', undefined, false),
    ...groundDisk([0, 0, 0], 9.2, 36, (a) => {
      const x = Math.cos(a);
      return x < -0.15 ? mix('#16233A', FUTURES, 0.22) : x > 0.15 ? mix('#1E1733', CRYPTO, 0.25) : '#1A2132';
    }),
  ];
  for (const f of ground) shapes.push({ ...f, layer: 0 });
  // Mode ring: glowing posts around the rim.
  for (let i = 0; i < 28; i++) {
    const a = (i / 28) * Math.PI * 2;
    const p: V3 = [Math.cos(a) * 9.2, 0.05, Math.sin(a) * 9.2];
    const twinkle = 0.5 + 0.5 * Math.sin(t * 3 + i);
    shapes.push({ kind: 'sphere', c: p, r: 0.12 + 0.06 * pulse, color: glow, glow: 0.5 + 0.5 * twinkle });
  }
  shapes.push({ kind: 'label', p: [-5.2, 0.05, 7.4], text: 'FUTURES', color: mix(FUTURES, '#ffffff', 0.4), size: 60 });
  shapes.push({ kind: 'label', p: [5.2, 0.05, 7.4], text: 'CRYPTO', color: mix(CRYPTO, '#ffffff', 0.4), size: 60 });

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
    const a = Math.PI * (0.15 + (0.7 * i) / Math.max(1, agents.length - 1)) + Math.PI; // spread across the far side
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

  // ── Futures district ──────────────────────────────────────────────────────
  const fxTrades = d.trades.filter((tr) => tr.source === 'genesisfx');
  const futuresTrades = fxTrades.filter((tr) => tr.category === 'futures');
  const accounts = d.accounts.length ? d.accounts : null;
  const towerSpots: V3[] = [[-4.6, 0, -1.2], [-3.2, 0, 1.6], [-6.2, 0, 1.4], [-5.6, 0, -3.6]];
  if (!accounts) {
    shapes.push(...box([-4.6, 0, 0], 1.2, 2.2, 1.2, '#334155', 'fx:none'));
    info['fx:none'] = { title: 'No GenesisFX account yet', lines: ['Connect a demo account below; it appears here as a tower.'], tone: 'neutral' };
  }
  (accounts ?? []).slice(0, towerSpots.length).forEach((a, i) => {
    const spot = towerSpots[i]!;
    const id = `acct:${a.id}`;
    const activeNow = a.enabled && (live ? a.environment === 'live' : a.environment === 'demo') && !a.haltedReason;
    const eq = a.lastEquity ?? 0;
    const h = 1.6 + Math.min(3, Math.log10(Math.max(10, eq)) - 1) * 0.7;
    const body = a.environment === 'live' ? '#C2410C' : '#0E7490';
    shapes.push(...box(spot, 1.3, h, 1.3, activeNow ? body : mix(body, '#334155', 0.6), id));
    const beacon = a.haltedReason ? '#F59E0B' : activeNow ? glow : '#64748B';
    shapes.push({ kind: 'sphere', c: [spot[0], h + 0.35, spot[2]], r: 0.28, color: beacon, glow: activeNow ? 0.5 + 0.5 * pulse : 0.1, id });
    shapes.push({ kind: 'label', p: [spot[0], 0.25, spot[2] + 1.1], text: a.label.slice(0, 18), color: '#E2E8F0', size: 32, id, minScale: 12 });
    const today = a.lastEquity !== null && a.dayStartEquity !== null ? a.lastEquity - a.dayStartEquity : null;
    info[id] = {
      title: `${a.label} · ${a.environment.toUpperCase()}`,
      lines: [
        activeNow ? 'Trading now' : a.haltedReason ? `Halted: ${a.haltedReason}` : a.enabled ? `On, but waiting for ${a.environment === 'live' ? 'LIVE' : 'DEMO'} mode` : 'Bot off',
        `Equity ${a.lastEquity === null ? '—' : `${a.lastEquity.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${a.currency ?? ''}`}`,
        `Today ${money(today)}`,
      ],
      tone: a.environment === 'live' ? 'live' : activeNow ? 'good' : 'neutral',
    };
    // This account's futures trades orbit above it.
    const mine = futuresTrades.filter((tr) => tr.account === a.label);
    mine.forEach((tr, k) => addOrb(shapes, info, tr, [spot[0], h + 1.4, spot[2]], k, mine.length, t));
  });

  // ── Crypto district ───────────────────────────────────────────────────────
  const pad: V3 = [4.6, 0, 0.4];
  const c = d.crypto;
  const padId = 'pumpfun';
  shapes.push(...prism(pad, 1.6, 0.35, 12, '#4C1D95', padId, '#6D28D9'));
  shapes.push(...prism([pad[0], 0.35, pad[2]], 1.0, 0.15, 12, '#7C3AED', padId, c?.enabled ? mix('#7C3AED', glow, 0.4 + 0.3 * pulse) : '#5B21B6'));
  shapes.push(...frustum([pad[0], 0.5, pad[2]], 0.28, 0.0, 1.6 + (c?.enabled ? 0.15 * pulse : 0), 6, '#E9D5FF', padId));
  shapes.push({ kind: 'label', p: [pad[0], 0.2, pad[2] + 2.1], text: 'pump.fun bot', color: '#E9D5FF', size: 32, id: padId, minScale: 12 });
  info[padId] = {
    title: `pump.fun bot · ${live ? 'real SOL' : 'paper'}`,
    lines: c
      ? [
          c.halted ? `Halted: ${c.halted}` : c.enabled ? 'On: screening launches and graduations' : 'Off',
          c.feedConnected ? `Live feed: ${c.launchesSeen} launches seen` : 'Live feed not connected',
          `Market: ${c.marketLabel ?? '—'}`,
          `Today ${c.todayPnlSol >= 0 ? '+' : '−'}${Math.abs(c.todayPnlSol).toFixed(3)} SOL`,
        ]
      : ['Loading…'],
    tone: live ? 'live' : c?.enabled ? 'good' : 'neutral',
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
  const pump = d.trades.filter((tr) => tr.source === 'pumpfun');
  pump.forEach((tr, k) => {
    const ang = t * 0.5 + (k / Math.max(1, pump.length)) * Math.PI * 2;
    const pct = tr.pnlPct ?? 0;
    const y = 1.3 + Math.max(-0.9, Math.min(3, pct / 30));
    const p: V3 = [pad[0] + Math.cos(ang) * 2.4, y, pad[2] + Math.sin(ang) * 2.4];
    const id = `trade:${tr.id}`;
    const col = pct >= 0 ? '#FACC15' : '#F87171';
    shapes.push({ kind: 'beam', a: [p[0], 0.4, p[2]], b: p, color: col, width: 0.6, opacity: 0.25 });
    shapes.push({ kind: 'sphere', c: p, r: 0.3 + Math.min(0.3, Math.abs(pct) / 150), color: col, glow: 0.5 + 0.4 * Math.sin(t * 3 + k), id });
    shapes.push({ kind: 'label', p: [p[0], p[1] + 0.55, p[2]], text: `${pct >= 0 ? '+' : ''}${pct.toFixed(0)}%`, color: col, size: 28, id, minScale: 15 });
    info[id] = tradeInfo(tr);
  });
  // GenesisFX crypto CFDs: their own small tower.
  const cfd = fxTrades.filter((tr) => tr.category === 'crypto');
  if (cfd.length) {
    const spot: V3 = [6.4, 0, -3.2];
    shapes.push(...box(spot, 0.9, 1.8, 0.9, '#7E22CE', 'cfd'));
    info.cfd = { title: 'GenesisFX crypto CFDs', lines: cfd.map((tr) => `${tr.symbol} ${tr.side} ${money(tr.pnlUsd)}`), tone: 'neutral' };
    cfd.forEach((tr, k) => addOrb(shapes, info, tr, [spot[0], 2.9, spot[2]], k, cfd.length, t));
  }

  return { shapes, info };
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
  };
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
