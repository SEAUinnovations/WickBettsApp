// Options lab (Alpaca paper): strategy lanes on every horizon (0DTE first,
// then day trades and swings), their backtests on real option prices, their
// paper trades, and a take-profit projection for every open paper trade.

import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import Svg, { Circle, Line, Polyline, Text as SvgText } from 'react-native-svg';
import { useColors } from '@/hooks/useColors';
import { Btn, GREEN, ORANGE, s as ui, type Api, type Run } from './shared';
import { AddToWatchlist } from './AddToWatchlist';
import { type Readiness } from './LiveReadinessView';
import { useActive } from '@/hooks/useActive';
import { LabReportView } from './LabReportView';

interface Stats { trades: number; winRate: number; expectancyUsd: number; expectancyR: number; winningWeeks: number; weeks: number; consistency: number; totalUsd: number; maxDrawdownUsd: number }
type Horizon = '0dte' | 'day' | 'swing';
interface Lane {
  id: string; underlying: string; group?: string; params?: { horizon?: Horizon }; stage: 'study' | 'paper' | 'proven' | 'retired'; label: string; score: number | null; note: string | null; generation: number;
  backtest: { at: number; sessions: number; stats: Stats; recent?: BtTrade[] } | null; paper: Stats | null;
}
interface Trade {
  id: string; laneId: string; day: string; contract: string; side: string; status: 'open' | 'closed' | 'failed';
  entryPrice: number | null; exitPrice: number | null; pnlUsd: number | null; exitReason: string | null; trailStop: number | null; openedAt: string;
  features: { reachProb?: number; horizon?: Horizon; expiry?: string } | null;
}
interface Lab {
  status: { configured: boolean; lastBacktestAt: number | null; lastLearnAt: number | null; lastError: string | null; running: boolean };
  account: { equity: number; buyingPower: number; optionsLevel: number | null } | { error: string } | null;
  lanes: Lane[]; trades: Trade[];
  best: { id: string; underlying: string; score: number } | null;
  bestBy?: Partial<Record<'day' | 'swing', { id: string } | null>>;
  groups?: Record<string, string>;
  horizons?: Record<Horizon, string>;
  readiness?: Record<Horizon, Readiness> | null;
}

const STAGE_COLOR: Record<string, string> = { proven: GREEN, paper: '#38BDF8', study: '#A78BFA', retired: '#64748B' };
const STAGE_RANK: Record<string, number> = { proven: 0, paper: 1, study: 2, retired: 3 };
/** study → test (paper trading) → active (proven: counts toward live). */
const STAGE_NAME: Record<string, string> = { proven: 'ACTIVE', paper: 'TEST', study: 'STUDY', retired: 'RETIRED' };
interface BtTrade { date: string; exitDate?: string; side: 'call' | 'put'; contract: string; strike: number; entryMin: number; entry: number; exit: number; exitMin: number; reason: string; pnlUsd: number; r: number }
const money = (n: number) => `${n < 0 ? '−' : '+'}$${Math.abs(n).toFixed(0)}`;
const r2 = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}R`;

export function OptionsLabCard({ adminApi, run, busy }: { adminApi: Api; run: Run; busy: string | null }) {
  const active = useActive();
  const colors = useColors();
  const api: Api = useCallback(<T,>(p: string, m = 'GET', b?: unknown) => adminApi<T>(`/options-lab${p}`, m, b), [adminApi]);
  const [d, setD] = useState<Lab | null>(null);
  const [err, setErr] = useState('');
  const [showRetired, setShowRetired] = useState(false);
  const [group, setGroup] = useState<string>('all');
  const [horizon, setHorizon] = useState<'all' | Horizon | 'spx'>('all');
  const [openTicker, setOpenTicker] = useState<string | null>(null);
  const [openLaneId, setOpenLaneId] = useState<string | null>(null);
  const [showReport, setShowReport] = useState(false);
  const load = useCallback(() => api<Lab>('').then((x) => { setD(x); setErr(''); }).catch((e) => setErr((e as Error).message)), [api]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    void load();
    const id = setInterval(() => void load(), 30_000);
    return () => clearInterval(id);
  }, [load, active]);
  const act = (key: string, path: string) => run(key, async () => {
    try { await api(path, 'POST'); } catch (e) { setErr((e as Error).message); throw e; } finally { await load(); }
  });

  if (!d) return <Text style={[ui.small, { color: err ? colors.destructive : colors.mutedForeground }]}>{err || 'Loading the options lab…'}</Text>;
  const acct = d.account && !('error' in d.account) ? d.account : null;
  const hOf = (l: Lane): Horizon => l.params?.horizon ?? '0dte';
  const lanes = d.lanes.filter((l) => (showRetired || l.stage !== 'retired') && (group === 'all' || l.group === group) && (horizon === 'all' || (horizon === 'spx' ? l.underlying === 'SPX' : hOf(l) === horizon && l.underlying !== 'SPX')));
  const H: Record<Horizon, string> = d.horizons ?? { '0dte': '0DTE', day: 'Day trade', swing: 'Swing' };
  const open = d.trades.filter((t) => t.status === 'open' && t.entryPrice !== null);
  const closed = d.trades.filter((t) => t.status === 'closed').slice(0, 12);
  const laneLabel = (id: string) => d.lanes.find((l) => l.id === id)?.label ?? 'lane';

  return (
    <View>
      {err ? <Text style={[ui.small, { color: colors.destructive }]}>{err}</Text> : null}
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        {d.status.configured
          ? `Alpaca paper ${acct ? `· equity $${acct.equity.toLocaleString()} · options level ${acct.optionsLevel ?? '?'}` : d.account && 'error' in d.account ? `· ${d.account.error}` : ''}`
          : 'Add ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY from your Alpaca PAPER account in Railway to start the lab.'}
      </Text>
      <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 4 }]}>
        Strategy lanes on every horizon: SPX 0DTE first (its own tab: SPXW contracts ≤ $2.00, priced by model because Alpaca has no index option data, fills simulated), then 0DTE on stocks/ETFs (entry ≤ $2.00), day trades (next expiry, flat by the close) and swings (monthly contracts 3–6 weeks out, held up to 15 days). Profits are trailed like GenesisFX. Each lane is backtested on real option prices, then paper traded; every night the most consistent (winning weeks first) are promoted, losers retired, and new variants bred from the best. The best proven 0DTE lane sets the live 0DTE desk's rules; proven day-trade and swing lanes feed the options desk's ideas.
      </Text>
      {d.best ? <Text style={[ui.small, { color: GREEN, marginTop: 4 }]}>0DTE desk follows: {laneLabel(d.best.id)}</Text> : null}
      {d.bestBy?.day ? <Text style={[ui.small, { color: GREEN }]}>Best day-trade lane: {laneLabel(d.bestBy.day.id)}</Text> : null}
      {d.bestBy?.swing ? <Text style={[ui.small, { color: GREEN }]}>Best swing lane: {laneLabel(d.bestBy.swing.id)}</Text> : null}
      {d.status.lastError ? <Text style={[ui.small, { color: ORANGE }]}>Last error: {d.status.lastError}</Text> : null}
      <View style={ui.btnRow}>
        <Btn label={busy === 'lab-bt' ? 'Backtesting…' : 'Run backtests'} icon="time-outline" disabled={!!busy || !d.status.configured} onPress={() => act('lab-bt', '/backtest')} />
        <Btn label={busy === 'lab-learn' ? 'Learning…' : 'Learn now'} icon="school-outline" disabled={!!busy || !d.status.configured} onPress={() => act('lab-learn', '/learn')} />
        <Btn label={showReport ? 'Hide report' : 'Report'} icon="stats-chart-outline" onPress={() => setShowReport((x) => !x)} />
      </View>
      {showReport ? <LabReportView api={api} /> : null}

      {open.length ? <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 10 }]}>OPEN PAPER TRADES · TAKE-PROFIT PROJECTION</Text> : null}
      {open.map((t) => <OpenTrade key={t.id} t={t} api={api} adminApi={adminApi} lane={laneLabel(t.laneId)} />)}

      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 10 }]}>LANES · {(['0dte', 'day', 'swing'] as Horizon[]).map((h) => `${H[h]} ${d.lanes.filter((l) => l.stage !== 'retired' && hOf(l) === h).length}`).join(' · ')}</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
        {([['all', 'All'], ['spx', 'SPX 0DTE · ≤ $2'], ['0dte', `${H['0dte']} (stocks/ETFs)`], ['day', H.day], ['swing', H.swing]] as Array<['all' | Horizon | 'spx', string]>).map(([k, label]) => (
          <Pressable key={k} onPress={() => setHorizon(k)} style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, borderWidth: 1, borderColor: horizon === k ? colors.primary : colors.border }}>
            <Text style={{ color: horizon === k ? colors.primary : colors.mutedForeground, fontSize: 10 }}>{label}</Text>
          </Pressable>
        ))}
      </View>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>{d.lanes.filter((l) => l.stage === 'proven').length} proven · {d.lanes.filter((l) => l.stage === 'paper').length} paper · {d.lanes.filter((l) => l.stage === 'study').length} study</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
        {[['all', 'All'], ...Object.entries(d.groups ?? {})].map(([k, label]) => (
          <Pressable key={k} onPress={() => setGroup(k)} style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, borderWidth: 1, borderColor: group === k ? colors.primary : colors.border }}>
            <Text style={{ color: group === k ? colors.primary : colors.mutedForeground, fontSize: 10 }}>{label}</Text>
          </Pressable>
        ))}
      </View>
      {/* Lanes grouped by ticker, collapsed: one line per ticker, tap to see its lanes, tap a lane for its record. */}
      {[...lanes.reduce((m, l) => m.set(l.underlying, [...(m.get(l.underlying) ?? []), l]), new Map<string, Lane[]>()).entries()]
        .map(([u, ls]) => ({ u, ls: [...ls].sort((a, b) => STAGE_RANK[a.stage] - STAGE_RANK[b.stage] || (b.score ?? -9) - (a.score ?? -9)) }))
        .sort((a, b) => STAGE_RANK[a.ls[0]!.stage] - STAGE_RANK[b.ls[0]!.stage] || (b.ls[0]!.score ?? -9) - (a.ls[0]!.score ?? -9))
        .map(({ u, ls }) => {
          const isOpen = openTicker === u;
          const n = (st: Lane['stage']) => ls.filter((l) => l.stage === st).length;
          const best = ls[0]!;
          const bestR = best.paper?.expectancyR ?? best.backtest?.stats?.expectancyR ?? null;
          return (
            <View key={u} style={{ borderWidth: 1, borderColor: n('proven') ? GREEN : colors.border, borderRadius: 10, padding: 8, marginTop: 6 }}>
              <Pressable onPress={() => setOpenTicker(isOpen ? null : u)} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13 }}>{u}</Text>
                <Text style={[ui.small, { color: colors.mutedForeground, flex: 1 }]} numberOfLines={1}>
                  {ls.length} lane{ls.length === 1 ? '' : 's'} · {(['0dte', 'day', 'swing'] as Horizon[]).filter((h) => ls.some((l) => hOf(l) === h)).map((h) => H[h]).join(' · ')}
                  {n('proven') ? <Text style={{ color: GREEN }}> · {n('proven')} active</Text> : null}
                  {n('paper') ? ` · ${n('paper')} testing` : ''}{n('study') ? ` · ${n('study')} in study` : ''}
                </Text>
                {bestR !== null ? <Text style={{ color: bestR >= 0 ? GREEN : colors.destructive, fontSize: 11, fontFamily: 'Inter_700Bold' }}>{r2(bestR)}</Text> : null}
                <Ionicons name={isOpen ? 'chevron-up' : 'chevron-down'} size={14} color={colors.mutedForeground} />
              </Pressable>
              {isOpen
                ? ls.map((l) => {
                    const detail = openLaneId === l.id;
                    return (
                      <Pressable key={l.id} onPress={() => setOpenLaneId(detail ? null : l.id)} style={{ borderTopWidth: 1, borderTopColor: colors.border, paddingVertical: 5, marginTop: 4 }}>
                        <Text style={[ui.small, { color: colors.foreground }]} numberOfLines={detail ? undefined : 1}>
                          <Text style={{ color: STAGE_COLOR[l.stage], fontFamily: 'Inter_700Bold' }}>{STAGE_NAME[l.stage]}</Text> · {H[hOf(l)]} · {l.label.replace(`${u} `, '')}{l.generation ? ` · gen ${l.generation}` : ''}
                        </Text>
                        {detail ? (
                          <>
                            {l.backtest?.stats ? (
                              <Text style={[ui.small, { color: colors.mutedForeground }]}>
                                Backtest ({l.backtest.sessions} {hOf(l) === 'swing' ? 'signals' : 'days'}, real prices): {l.backtest.stats.trades} trades · {Math.round(l.backtest.stats.winRate * 100)}% wins · {r2(l.backtest.stats.expectancyR)} · {Math.round(l.backtest.stats.winningWeeks * 100)}% winning weeks
                              </Text>
                            ) : null}
                            {l.paper ? (
                              <Text style={[ui.small, { color: l.paper.totalUsd >= 0 ? GREEN : colors.destructive }]}>
                                Paper: {l.paper.trades} trades · {Math.round(l.paper.winRate * 100)}% wins · {r2(l.paper.expectancyR)} · {money(l.paper.totalUsd)}
                              </Text>
                            ) : null}
                            {l.note ? <Text style={[ui.small, { color: colors.mutedForeground }]}>{l.note}</Text> : null}
                            {l.backtest?.recent?.length ? <Evidence api={api} laneId={l.id} trades={l.backtest.recent} /> : null}
                            <EstimateProfits api={api} laneId={l.id} />
                          </>
                        ) : null}
                      </Pressable>
                    );
                  })
                : null}
            </View>
          );
        })}
      <Pressable onPress={() => setShowRetired((v) => !v)}>
        <Text style={[ui.small, { color: colors.primary, marginTop: 6 }]}>{showRetired ? 'Hide retired lanes' : `Show retired lanes (${d.lanes.filter((l) => l.stage === 'retired').length})`}</Text>
      </Pressable>

      {closed.length ? <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 10 }]}>RECENT PAPER TRADES</Text> : null}
      {closed.map((t) => (
        <View key={t.id} style={{ marginBottom: 2 }}>
          <Text style={[ui.small, { color: (t.pnlUsd ?? 0) >= 0 ? GREEN : colors.destructive }]}>
            {t.day} · {t.features?.horizon ? `${H[t.features.horizon]} · ` : ''}{t.contract} · ${t.entryPrice?.toFixed(2)} → ${t.exitPrice?.toFixed(2)} · {money(t.pnlUsd ?? 0)} · {t.exitReason}
            {t.features?.reachProb !== undefined ? ` · ${Math.round(t.features.reachProb * 100)}% reach at entry` : ''}
          </Text>
          <AddToWatchlist api={adminApi} symbol={t.contract} />
        </View>
      ))}
    </View>
  );
}

interface Proj {
  projection: { target: number; stop: number; points: Array<{ min: number; flat: number; spotForTarget: number | null }>; spotForTargetAtStop: number | null; reachProb: number; flatAtTimeStop: number; iv: number };
  spot: number; bid: number | null; nowMin: number;
  horizon?: Horizon; expiry?: string;
  trade: Trade;
}
// Swing projections run past today's close: minutes count in trading time (390 a day).
const when = (m: number, horizon?: Horizon) => (horizon === 'swing' && m > 16 * 60 ? `+${Math.ceil((m - 16 * 60) / 390)}d` : hhmm(m));
const hhmm = (m: number) => { const h = Math.floor(m / 60); const mm = m % 60; return `${h > 12 ? h - 12 : h}:${String(mm).padStart(2, '0')}${h >= 12 ? 'pm' : 'am'}`; };

function OpenTrade({ t, api, adminApi, lane }: { t: Trade; api: Api; adminApi: Api; lane: string }) {
  const active = useActive();
  const colors = useColors();
  const [p, setP] = useState<Proj | null>(null);
  useEffect(() => {
    if (!active) return; // paused while not visible
    const load = () => api<Proj>(`/projection/${t.id}`).then(setP).catch(() => undefined);
    void load();
    const id = setInterval(load, 15_000);
    return () => clearInterval(id);
  }, [api, t.id, active]);
  const entry = t.entryPrice ?? 0;
  return (
    <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 8, marginTop: 6 }}>
      <Text style={[ui.small, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>{t.contract} · in ${entry.toFixed(2)}{p?.bid ? ` · bid $${p.bid.toFixed(2)} (${(((p.bid - entry) / entry) * 100).toFixed(0)}%)` : ''}</Text>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>{lane}{p?.expiry ? ` · expires ${p.expiry}` : ''}</Text>
      <AddToWatchlist api={adminApi} symbol={t.contract} />
      {p ? <ProjectionChart p={p} entry={entry} /> : <Text style={[ui.small, { color: colors.mutedForeground }]}>Projecting…</Text>}
      {p ? (
        <Text style={[ui.small, { color: colors.mutedForeground }]}>
          {p.projection.spotForTargetAtStop !== null ? `Needs ${p.trade.contract.slice(0, 3)} at ${p.projection.spotForTargetAtStop.toFixed(2)} (now ${p.spot.toFixed(2)}) by the time stop for the target · ${Math.round(p.projection.reachProb * 100)}% chance. ` : ''}
          If price holds, worth ${p.projection.flatAtTimeStop.toFixed(2)} at the time stop (time decay).{t.trailStop && t.trailStop > entry * 0.5 + 1e-6 ? ` Trailing stop at $${t.trailStop.toFixed(2)}.` : ''}
        </Text>
      ) : null}
    </View>
  );
}

/** Value over time: target and (trailing) stop lines, the flat-price decay curve, entry and the live bid. */
function ProjectionChart({ p, entry }: { p: Proj; entry: number }) {
  const colors = useColors();
  const W = 320, H = 130, L = 34, R = 8, T = 8, B = 18;
  const pts = p.projection.points;
  if (pts.length < 2) return null;
  const x0 = pts[0]!.min, x1 = pts[pts.length - 1]!.min;
  const vals = [p.projection.target, p.projection.stop, entry, ...pts.map((q) => q.flat), p.bid ?? entry];
  const lo = Math.max(0, Math.min(...vals) * 0.9), hi = Math.max(...vals) * 1.05;
  const X = (m: number) => L + ((m - x0) / Math.max(1, x1 - x0)) * (W - L - R);
  const Y = (v: number) => T + (1 - (v - lo) / Math.max(1e-6, hi - lo)) * (H - T - B);
  const hline = (v: number, c: string, label: string, dash?: string) => (
    <>
      <Line x1={L} x2={W - R} y1={Y(v)} y2={Y(v)} stroke={c} strokeWidth={1} strokeDasharray={dash} />
      <SvgText x={2} y={Y(v) + 3} fontSize={8} fill={c}>{label}</SvgText>
    </>
  );
  return (
    <Svg width="100%" height={H} viewBox={`0 0 ${W} ${H}`}>
      {hline(p.projection.target, GREEN, `$${p.projection.target.toFixed(2)}`, '4 3')}
      {hline(p.projection.stop, colors.destructive, `$${p.projection.stop.toFixed(2)}`, '4 3')}
      {hline(entry, colors.mutedForeground, `$${entry.toFixed(2)}`)}
      <Polyline points={pts.map((q) => `${X(q.min)},${Y(q.flat)}`).join(' ')} fill="none" stroke="#A78BFA" strokeWidth={1.5} />
      {p.bid ? <Circle cx={X(x0)} cy={Y(p.bid)} r={3.5} fill="#38BDF8" /> : null}
      <SvgText x={L} y={H - 4} fontSize={8} fill={colors.mutedForeground}>{when(x0, p.horizon)}</SvgText>
      <SvgText x={W - R - 30} y={H - 4} fontSize={8} fill={colors.mutedForeground}>{when(x1, p.horizon)}</SvgText>
      <SvgText x={L + 4} y={T + 8} fontSize={8} fill="#A78BFA">if price holds (time decay)</SvgText>
    </Svg>
  );
}

/**
 * Proof behind a lane's backtest: every replayed trade (date, contract, in/out,
 * result), and for any one of them the real option price bars it ran on, with
 * the entry and exit marked.
 */
function Evidence({ api, laneId, trades }: { api: Api; laneId: string; trades: BtTrade[] }) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState<number | null>(null);
  const [ev, setEv] = useState<{ trade: BtTrade; bars: Array<{ t: number; o: number; h: number; l: number; c: number }>; timeframe: string } | null>(null);
  const [err, setErr] = useState('');
  const wins = trades.filter((t) => t.pnlUsd > 0).length;
  const total = trades.reduce((a, t) => a + t.pnlUsd, 0);
  const show = (i: number) => {
    setPick(i);
    setEv(null);
    setErr('');
    api<NonNullable<typeof ev>>(`/lanes/${laneId}/evidence/${i}`).then(setEv).catch((e) => setErr((e as Error).message));
  };
  return (
    <View style={{ marginTop: 4 }}>
      <Pressable onPress={() => setOpen((v) => !v)} style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Ionicons name="document-text-outline" size={13} color={colors.primary} />
        <Text style={[ui.small, { color: colors.primary }]}>
          {open ? 'Hide evidence' : `Evidence: ${trades.length} replayed trades on real option prices · ${wins} won · ${money(total)}`}
        </Text>
      </Pressable>
      {open ? (
        <>
          {pick !== null ? (
            <View style={{ marginTop: 4, borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 6 }}>
              {err ? <Text style={[ui.small, { color: colors.destructive }]}>{err}</Text> : null}
              {!ev && !err ? <Text style={[ui.small, { color: colors.mutedForeground }]}>Loading the option's price bars…</Text> : null}
              {ev ? <EvidenceChart ev={ev} /> : null}
            </View>
          ) : null}
          {[...trades].reverse().map((t, k) => {
            const i = trades.length - 1 - k;
            return (
              <Pressable key={i} onPress={() => show(i)} style={{ paddingVertical: 3, borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: pick === i ? colors.border : 'transparent' }}>
                <Text style={[ui.small, { color: t.pnlUsd >= 0 ? GREEN : colors.destructive }]} numberOfLines={1}>
                  {t.date}{t.exitDate && t.exitDate !== t.date ? `→${t.exitDate.slice(5)}` : ` ${hhmm(t.entryMin)}`} · {t.contract} · ${t.entry.toFixed(2)} → ${t.exit.toFixed(2)} · {t.reason} · {money(t.pnlUsd)} ({t.r >= 0 ? '+' : ''}{t.r.toFixed(2)}R)
                </Text>
              </Pressable>
            );
          })}
          <Text style={[ui.small, { color: colors.mutedForeground }]}>Tap a trade to see the actual option price bars (Alpaca history) with the entry and exit marked. Prices include slippage and fees.</Text>
        </>
      ) : null}
    </View>
  );
}

function EvidenceChart({ ev }: { ev: { trade: BtTrade; bars: Array<{ t: number; o: number; h: number; l: number; c: number }>; timeframe: string } }) {
  const colors = useColors();
  const W = 300, H = 130, P = 6;
  const bars = ev.bars;
  if (!bars.length) return <Text style={[ui.small, { color: colors.mutedForeground }]}>Alpaca returned no bars for {ev.trade.contract}.</Text>;
  const t = ev.trade;
  const lo = Math.min(...bars.map((b) => b.l), t.entry, t.exit) * 0.97;
  const hi = Math.max(...bars.map((b) => b.h), t.entry, t.exit) * 1.03;
  const y = (v: number) => P + (H - 2 * P) * (1 - (v - lo) / (hi - lo || 1));
  const bw = (W - 2 * P) / bars.length;
  const x = (i: number) => P + bw * i + bw / 2;
  const daily = ev.timeframe === '1Day';
  const nyMin = (ms: number) => { const d = new Date(ms); const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(d); return Number(p.find((q) => q.type === 'hour')!.value) * 60 + Number(p.find((q) => q.type === 'minute')!.value); };
  const nyDay = (ms: number) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const idxAt = (date: string, min: number) => {
    let best = 0;
    bars.forEach((b, i) => { if (daily ? nyDay(b.t) <= date : nyMin(b.t) <= min) best = i; });
    return best;
  };
  const inI = daily ? bars.findIndex((b) => nyDay(b.t) > t.date) : idxAt(t.date, t.entryMin);
  const outI = daily ? idxAt(t.exitDate ?? t.date, 0) : idxAt(t.date, t.exitMin);
  return (
    <View>
      <Text style={[ui.small, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>{t.contract} · {daily ? 'daily' : '5-minute'} bars, {t.date}</Text>
      <Svg width={W} height={H}>
        {bars.map((b, i) => {
          const up = b.c >= b.o;
          const col = up ? GREEN : '#F87171';
          return (
            <React.Fragment key={i}>
              <Line x1={x(i)} x2={x(i)} y1={y(b.h)} y2={y(b.l)} stroke={col} strokeWidth={1} />
              <Line x1={x(i)} x2={x(i)} y1={y(b.o)} y2={y(b.c) + (Math.abs(y(b.o) - y(b.c)) < 1 ? 1 : 0)} stroke={col} strokeWidth={Math.max(1.5, bw * 0.6)} />
            </React.Fragment>
          );
        })}
        <Line x1={P} x2={W - P} y1={y(t.entry)} y2={y(t.entry)} stroke="#38BDF8" strokeDasharray="4,3" strokeWidth={1} />
        <Line x1={P} x2={W - P} y1={y(t.exit)} y2={y(t.exit)} stroke={t.pnlUsd >= 0 ? GREEN : '#F87171'} strokeDasharray="4,3" strokeWidth={1} />
        {inI >= 0 ? <Circle cx={x(inI)} cy={y(t.entry)} r={4} fill="#38BDF8" /> : null}
        <Circle cx={x(Math.max(0, outI))} cy={y(t.exit)} r={4} fill={t.pnlUsd >= 0 ? GREEN : '#F87171'} />
        <SvgText x={W - P} y={y(t.entry) - 3} fill="#38BDF8" fontSize={9} textAnchor="end">in ${t.entry.toFixed(2)}</SvgText>
        <SvgText x={W - P} y={y(t.exit) + 10} fill={t.pnlUsd >= 0 ? GREEN : '#F87171'} fontSize={9} textAnchor="end">out ${t.exit.toFixed(2)} ({t.reason})</SvgText>
      </Svg>
      <Text style={[ui.small, { color: t.pnlUsd >= 0 ? GREEN : colors.destructive }]}>
        Result: {money(t.pnlUsd)} on 1 contract ({t.r >= 0 ? '+' : ''}{t.r.toFixed(2)}R) · {bars.length} real bars from Alpaca
      </Text>
    </View>
  );
}

interface Estimate {
  lane: string; horizon: Horizon; side: 'call' | 'put'; basis: string; contract: string; strike: number; expiry: string;
  entry: number; spot: number; nowMin: number; timeStopMin: number; tpPct: number; slPct: number;
  projection: Proj['projection'];
}

/** "Estimate profits": the contract this lane would buy now, with its take-profit projection to the time stop. */
function EstimateProfits({ api, laneId }: { api: Api; laneId: string }) {
  const colors = useColors();
  const [e, setE] = useState<Estimate | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const run = () => {
    setBusy(true);
    setErr('');
    api<Estimate>(`/lanes/${laneId}/estimate`).then(setE).catch((x) => setErr((x as Error).message)).finally(() => setBusy(false));
  };
  return (
    <View style={{ marginTop: 6 }}>
      <Pressable onPress={run} disabled={busy} style={{ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 4, borderWidth: 1, borderColor: colors.primary, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 }}>
        <Ionicons name="trending-up-outline" size={13} color={colors.primary} />
        <Text style={{ color: colors.primary, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>{busy ? 'Estimating…' : e ? 'Refresh estimate' : 'Estimate profits'}</Text>
      </Pressable>
      {err ? <Text style={[ui.small, { color: colors.destructive }]}>{err}</Text> : null}
      {e ? (
        <View style={{ marginTop: 4 }}>
          <Text style={[ui.small, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>
            {e.contract} · in ~${e.entry.toFixed(2)} (${(e.entry * 100).toFixed(0)} per contract) · expires {e.expiry}
          </Text>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>{e.basis}</Text>
          <ProjectionChart p={{ projection: e.projection, spot: e.spot, bid: null, nowMin: e.nowMin, horizon: e.horizon, expiry: e.expiry, trade: {} as Trade }} entry={e.entry} />
          <Text style={[ui.small, { color: GREEN }]}>Target +{e.tpPct}% ≈ ${e.projection.target.toFixed(2)} → +${((e.projection.target - e.entry) * 100).toFixed(0)} per contract</Text>
          <Text style={[ui.small, { color: colors.destructive }]}>Stop −{e.slPct}% ≈ ${e.projection.stop.toFixed(2)} → −${((e.entry - e.projection.stop) * 100).toFixed(0)} per contract (then trailed like GenesisFX)</Text>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>
            {e.projection.spotForTargetAtStop !== null ? `Needs the underlying at ${e.projection.spotForTargetAtStop.toFixed(2)} (now ${e.spot.toFixed(2)}) by the time stop · ${Math.round(e.projection.reachProb * 100)}% chance. ` : ''}
            If it goes nowhere, it's worth ≈ ${e.projection.flatAtTimeStop.toFixed(2)} at the time stop (time decay).
          </Text>
        </View>
      ) : null}
    </View>
  );
}
