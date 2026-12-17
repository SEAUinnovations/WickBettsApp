// Active trades and P&L across the Futures bot (GenesisFX) and the Crypto bot (pump.fun), with
// an All / Futures / Crypto filter. Futures = index, metal and FX CFDs;
// Crypto = BTC/ETH/SOL CFDs plus pump.fun positions.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Linking, Pressable, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { Chips, GREEN, ORANGE, LIVE_RED, fmtPrice, s, type Api } from './shared';
import { chartHref } from './chart/types';
import { OptionEstimate } from './OptionEstimate';
import { TradeBasisCard, type TradeBasis } from './TradeBasisCard';
import { TradeRail } from './TradeRail';
import { useActive } from '@/hooks/useActive';
import { fmtClock } from '@/lib/displayTime';

type Filter = 'all' | 'futures' | 'crypto' | 'options';

interface Trade {
  id: string;
  category: 'futures' | 'crypto' | 'options';
  source: 'genesisfx' | 'pumpfun' | 'optionslab';
  account: string;
  live: boolean;
  symbol: string;
  name: string;
  side: 'long' | 'short';
  /** Options only. */
  optionType?: 'call' | 'put';
  size: string;
  entry: number;
  current: number | null;
  pnlUsd: number | null;
  pnlPct: number | null;
  pnlSol?: number;
  openedAt: string | null;
  link?: string;
  /** The lane / playbook behind the entry and its stat card. */
  basis?: TradeBasis | null;
  /** Stop / take-profit prices and the estimated money at each (GenesisFX). */
  stop?: number | null;
  target?: number | null;
  stopUsd?: number | null;
  targetUsd?: number | null;
  riskUsd?: number | null;
  trailed?: boolean;
}

interface Dashboard {
  filter: Filter;
  rows: Trade[];
  totals: {
    open: number;
    unrealizedUsd: number;
    winners: number;
    losers: number;
    byCategory: Record<'futures' | 'crypto', { open: number; unrealizedUsd: number }> & { options?: { open: number; unrealizedUsd: number } };
  };
  today: {
    genesisfx: Array<{ account: string; live: boolean; equity: number | null; todayPnl: number | null; currency: string | null; cashBalance?: number | null; credit?: number | null; freeMargin?: number | null }>;
    pumpfun: { mode: string; realizedSol: number; realizedUsd: number | null; closedTrades: number };
    optionslab?: { realizedUsd: number; closedTrades: number; openPnlUsd: number; balanceUsd: number | null; startUsd: number | null; alpacaEquityUsd: number | null };
  };
  errors: string[];
  /** Today's closed trades. */
  recent?: ClosedRow[];
}

interface ClosedRow {
  id: string;
  category: 'futures' | 'crypto' | 'options';
  account: string;
  symbol: string;
  name: string;
  side: 'long' | 'short' | 'adjust';
  size: string;
  pnlUsd: number | null;
  pnlSol?: number;
  closedAt: string | null;
  exitReason: string | null;
  /** The lane it was taken on. */
  lane?: string | null;
}

const money = (n: number | null | undefined) =>
  n === null || n === undefined || !Number.isFinite(n) ? '—' : `${n >= 0 ? '+' : '−'}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const smallPrice = (n: number | null) => (n === null ? '—' : n < 0.001 ? n.toExponential(3) : fmtPrice(n));

/**
 * only: lock to one bot's trades (its own panel); the filter chips go away.
 * view: controlled DEMO / LIVE (the bot panel's toggle); without it the card shows its own toggle.
 * active: which side is trading now, for the label.
 */
export function TradesDashboardCard({ api, only, view: viewProp, active }: { api: Api; only?: 'futures' | 'crypto' | 'options'; view?: 'demo' | 'live'; active?: 'demo' | 'live' }) {
  const visible = useActive();
  const colors = useColors();
  const router = useRouter();
  const [filterState, setFilter] = useState<Filter>(only ?? 'all');
  const filter: Filter = only ?? filterState;
  // LIVE = real-money accounts and the live crypto wallet; DEMO = demo accounts, paper wallet, options lab.
  const [viewState, setViewState] = useState<'demo' | 'live'>(active ?? 'demo');
  const view = viewProp ?? viewState;
  // Opens on LIVE once a live account is connected, until you pick a side.
  const picked = useRef(false);
  const setView = (v: 'demo' | 'live') => { picked.current = true; setViewState(v); };
  useEffect(() => {
    if (viewProp) return;
    api<{ rows: unknown[] }>('/autotrade/capital?view=live').then((r) => { if (!picked.current && r.rows?.length) setViewState('live'); }).catch(() => undefined);
  }, [api, viewProp]);
  const [data, setData] = useState<Dashboard | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  // Force close: first tap arms (4s), second tap closes at market.
  const [armedClose, setArmedClose] = useState<string | null>(null);
  const [closing, setClosing] = useState<string | null>(null);
  /** Options card whose "Estimate profits" panel is open. */
  const [estimating, setEstimating] = useState<string | null>(null);
  const [closeMsg, setCloseMsg] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api<Dashboard>(`/trades?filter=${filter}&view=${view}`));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load trades.');
    } finally {
      setLoading(false);
    }
  }, [api, filter, view]);

  // With the TradeLocker stream on, positions come from memory: refresh every 3s.
  const streaming = (data as { streaming?: boolean } | null)?.streaming === true;
  // In a trade: always poll at the fastest pace (even off screen) for the latest prices.
  // Otherwise pause while not visible.
  const inTrade = (data?.totals.open ?? 0) > 0;
  useEffect(() => {
    if (!visible && !inTrade) return;
    void load();
    const t = setInterval(() => void load(), streaming || inTrade ? 3_000 : 15_000);
    return () => clearInterval(t);
  }, [load, streaming, visible, inTrade]);

  const tone = (n: number | null | undefined) => (n === null || n === undefined || n === 0 ? colors.mutedForeground : n > 0 ? GREEN : colors.destructive);
  const fxToday = (data?.today.genesisfx ?? []).reduce((s, a) => s + (a.todayPnl ?? 0), 0);
  const pf = data?.today.pumpfun;
  const ox = data?.today.optionslab;

  return (
    <Card style={{ marginBottom: 14 }}>
      <View style={s.rowBetween}>
        <Text style={[s.cardTitle, { color: colors.foreground }]}>Trades & P&L{only ? ` · ${view === 'live' ? 'LIVE' : 'DEMO'}` : ''}</Text>
        {loading ? <ActivityIndicator size="small" color={colors.primary} /> : null}
        <Pressable onPress={() => router.push('/admin/journal' as never)} accessibilityRole="button" hitSlop={6}
          style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 4, borderWidth: 1, borderColor: colors.primary, borderRadius: 10, paddingHorizontal: 8, paddingVertical: 4, opacity: pressed ? 0.6 : 1 })}>
          <Ionicons name="calendar-outline" size={13} color={colors.primary} />
          <Text style={{ color: colors.primary, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>Journal</Text>
        </Pressable>
        <Pressable onPress={() => router.push('/admin/chart?kind=futures&symbol=XAUUSD' as never)} accessibilityRole="button"
          style={{ flexDirection: 'row', alignItems: 'center', gap: 4, borderWidth: 1, borderColor: colors.primary, borderRadius: 10, paddingHorizontal: 8, paddingVertical: 4 }}>
          <Ionicons name="stats-chart" size={13} color={colors.primary} />
          <Text style={{ color: colors.primary, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>Chart mode</Text>
        </Pressable>
      </View>

      {viewProp ? null : (
        <Chips options={['demo', 'live'] as const} value={view} onChange={(v) => { setData(null); setView(v); }}
          labels={{ demo: `DEMO${active === 'demo' ? ' · trading' : ''}`, live: `LIVE · real money${active === 'live' ? ' · trading' : ''}` }} />
      )}
      {only ? null : (
      <Chips options={['all', 'futures', 'crypto', 'options'] as const} value={filter} onChange={setFilter}
        labels={{
          all: `All${data ? ` · ${data.totals.byCategory.futures.open + data.totals.byCategory.crypto.open + (data.totals.byCategory.options?.open ?? 0)}` : ''}`,
          futures: `Futures${data ? ` · ${data.totals.byCategory.futures.open}` : ''}`,
          crypto: `Crypto${data ? ` · ${data.totals.byCategory.crypto.open}` : ''}`,
          options: `Options${data ? ` · ${data.totals.byCategory.options?.open ?? 0}` : ''}`,
        }} />
      )}

      {error ? <Text style={[s.error, { color: colors.destructive }]}>{error}</Text> : null}

      {data ? (
        <>
          <View style={[s.rowBetween, { marginTop: 10 }]}>
            <View style={{ flex: 1 }}>
              <Text style={[s.small, { color: colors.mutedForeground }]}>Open P&L ({data.totals.open} {data.totals.open === 1 ? 'trade' : 'trades'})</Text>
              <Text style={{ color: tone(data.totals.unrealizedUsd), fontFamily: 'Inter_700Bold', fontSize: 24 }}>{money(data.totals.unrealizedUsd)}</Text>
              <Text style={[s.small, { color: colors.mutedForeground }]}>{data.totals.winners} up · {data.totals.losers} down</Text>
            </View>
            <View style={{ flex: 1 }}>
              <Text style={[s.small, { color: colors.mutedForeground }]}>Today</Text>
              {filter === 'all' || filter === 'futures' ? (
                <Text style={[s.small, { color: tone(fxToday), fontFamily: 'Inter_700Bold' }]}>Futures{view === 'live' ? ' (live)' : ''} {money(fxToday)}</Text>
              ) : null}
              {(filter === 'all' || filter === 'options') && ox ? (
                <Text style={[s.small, { color: tone(ox.realizedUsd), fontFamily: 'Inter_700Bold' }]}>Options (paper) {money(ox.realizedUsd)} · {ox.closedTrades} closed</Text>
              ) : null}
              {(filter === 'all' || filter === 'crypto') && pf ? (
                <Text style={[s.small, { color: tone(pf.realizedSol), fontFamily: 'Inter_700Bold' }]}>
                  Crypto{pf.mode === 'paper' ? ' (paper)' : ''} {pf.realizedSol >= 0 ? '+' : '−'}{Math.abs(pf.realizedSol).toFixed(3)} SOL
                  {pf.realizedUsd !== null ? ` (${money(pf.realizedUsd)})` : ''} · {pf.closedTrades} closed
                </Text>
              ) : null}
            </View>
          </View>

          {filter === 'all' ? (
            <View style={[s.btnRow, { marginTop: 6 }]}>
              {(['futures', 'crypto', 'options'] as const).map((c) => {
                const b = c === 'options' ? data.totals.byCategory.options ?? { open: 0, unrealizedUsd: 0 } : data.totals.byCategory[c];
                return (
                  <Pressable key={c} onPress={() => setFilter(c)} style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 8 }}>
                    <Text style={[s.small, { color: colors.mutedForeground }]}>{c === 'futures' ? 'Futures' : c === 'crypto' ? 'Crypto' : 'Options'} · {b.open} open</Text>
                    <Text style={{ color: tone(b.unrealizedUsd), fontFamily: 'Inter_700Bold' }}>{money(b.unrealizedUsd)}</Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          {view === 'live' && (filter === 'all' || filter === 'futures')
            ? data.today.genesisfx.map((a) => (
                <View key={a.account} style={{ marginTop: 6, borderWidth: 1, borderColor: ORANGE, borderRadius: 10, padding: 8 }}>
                  <Text style={[s.small, { color: colors.mutedForeground }]}>{a.account} · live balance (cash, trade credit out)</Text>
                  <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 16 }}>
                    {a.equity !== null ? `$${a.equity.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—'}
                    <Text style={{ color: tone(a.todayPnl), fontSize: 12 }}> {money(a.todayPnl)} this session (transfers excluded)</Text>
                  </Text>
                  <Text style={[s.small, { color: colors.mutedForeground }]}>
                    Cash {a.cashBalance !== null && a.cashBalance !== undefined ? `$${a.cashBalance.toFixed(2)}` : '—'} · credit {a.credit ? `$${a.credit.toFixed(2)}` : '—'} · free margin {a.freeMargin !== null && a.freeMargin !== undefined ? `$${a.freeMargin.toFixed(2)}` : '—'}
                  </Text>
                </View>
              ))
            : null}
          {view === 'live' && data.today.genesisfx.length === 0 ? (
            <Text style={[s.small, { color: colors.mutedForeground, marginTop: 6 }]}>No live accounts connected.</Text>
          ) : null}
          {(filter === 'all' || filter === 'options') && ox && ox.balanceUsd !== null && view === 'demo' ? (
            <View style={{ marginTop: 6, borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 8 }}>
              <Text style={[s.small, { color: colors.mutedForeground }]}>Options balance (paper)</Text>
              <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 16 }}>
                ${ox.balanceUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                {ox.startUsd ? <Text style={{ color: tone(ox.balanceUsd - ox.startUsd), fontSize: 12 }}> {money(ox.balanceUsd - ox.startUsd)} since the ${ox.startUsd.toFixed(0)} start</Text> : null}
              </Text>
              <Text style={[s.small, { color: colors.mutedForeground }]}>
                Open P&L {money(ox.openPnlUsd)}{ox.alpacaEquityUsd !== null ? ` · Alpaca paper account $${ox.alpacaEquityUsd.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : ''}
              </Text>
            </View>
          ) : null}

          {only ? (() => {
            // A bot's own panel shows only its trades: say where the account's other open trades are,
            // so a panel reading "0 open" never hides trades that are running elsewhere.
            const bc = data.totals.byCategory;
            const others = (['futures', 'crypto', 'options'] as const)
              .filter((c) => c !== only && (bc[c]?.open ?? 0) > 0)
              .map((c) => `${bc[c]!.open} open ${c} trade${bc[c]!.open === 1 ? '' : 's'} (${money(bc[c]!.unrealizedUsd)})`);
            return others.length ? (
              <Text style={[s.small, { color: colors.primary, marginTop: 8 }]}>
                {view === 'live' ? 'LIVE' : 'DEMO'} also has {others.join(' and ')}: see the {others.length === 1 && bc.futures.open ? 'Futures' : 'other bots\''} panel.
              </Text>
            ) : null;
          })() : null}
          {data.rows.length === 0 ? (
            <Text style={[s.small, { color: colors.mutedForeground, marginTop: 10 }]}>
              No open {filter === 'all' ? '' : `${filter} `}trades. Tap a trade to watch it on the chart.
            </Text>
          ) : (
            data.rows.map((t) => (
              <Pressable key={t.id} onPress={() => (t.category === 'options' ? undefined : router.push(chartHref(t as never) as never))} accessibilityHint="Opens the live chart for this trade"
                style={[s.subCard, { borderColor: t.live ? LIVE_RED : colors.border }]}>
                <View style={s.rowBetween}>
                  <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13, flex: 1 }]} numberOfLines={1}>
                    {t.side === 'long' ? '▲' : '▼'} {t.symbol} <Text style={{ color: colors.mutedForeground, fontFamily: 'Inter_400Regular' }}>{t.name !== t.symbol ? t.name : ''}</Text>
                  </Text>
                  <Text style={{ color: tone(t.pnlUsd ?? t.pnlSol), fontFamily: 'Inter_700Bold' }}>
                    {t.pnlUsd !== null ? money(t.pnlUsd) : t.pnlSol !== undefined ? `${t.pnlSol >= 0 ? '+' : '−'}${Math.abs(t.pnlSol).toFixed(4)} SOL` : '—'}
                  </Text>
                </View>
                <View style={[s.rowBetween, { marginTop: 3 }]}>
                  <Text style={[s.small, { color: colors.mutedForeground, flex: 1 }]} numberOfLines={1}>
                    {t.account} · {t.size} · in {smallPrice(t.entry)}{t.current !== null ? ` → ${smallPrice(t.current)}` : ''}
                  </Text>
                  <View style={{ flexDirection: 'row', gap: 4, alignItems: 'center' }}>
                    {t.pnlPct !== null ? <Text style={[s.small, { color: tone(t.pnlPct) }]}>{t.pnlPct >= 0 ? '+' : ''}{t.pnlPct.toFixed(1)}%</Text> : null}
                    {t.category === 'futures' ? <Tag tone={t.side === 'long' ? 'green' : 'orange'}>{t.side === 'long' ? 'LONG' : 'SHORT'}</Tag> : null}
                    {t.category === 'options' ? <Tag tone={optType(t) === 'call' ? 'green' : 'orange'}>{optType(t) === 'call' ? 'CALL' : 'PUT'}</Tag> : null}
                    <Tag tone={t.category === 'crypto' ? 'purple' : t.category === 'options' ? 'green' : 'muted'}>{t.category.toUpperCase()}</Tag>
                    <Ionicons name="stats-chart" size={13} color={colors.primary} />
                    {t.link ? (
                      <Pressable onPress={() => void Linking.openURL(t.link!)} hitSlop={8} accessibilityRole="link" accessibilityLabel="Open on DexScreener">
                        <Ionicons name="open-outline" size={13} color={colors.mutedForeground} />
                      </Pressable>
                    ) : null}
                  </View>
                </View>
                {t.source === 'genesisfx' ? <TradeRail t={t} /> : null}
                <TradeBasisCard basis={t.basis} />
                {t.category === 'options' ? (
                  <>
                    <Pressable
                      onPress={() => setEstimating((cur) => (cur === t.id ? null : t.id))}
                      accessibilityRole="button"
                      accessibilityLabel={`${estimating === t.id ? 'Hide' : 'Estimate'} profits for ${t.symbol}`}
                      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', marginTop: 6, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, borderWidth: 1, borderColor: colors.primary, opacity: pressed ? 0.6 : 1 })}
                    >
                      <Ionicons name="trending-up" size={14} color={colors.primary} />
                      <Text style={{ color: colors.primary, fontSize: 12, fontFamily: 'Inter_700Bold' }}>{estimating === t.id ? 'Hide estimate' : 'Estimate profits'}</Text>
                    </Pressable>
                    {estimating === t.id ? <OptionEstimate api={api} tradeId={t.id} /> : null}
                  </>
                ) : null}
                <View style={{ flexDirection: 'row', justifyContent: 'flex-end', marginTop: 6 }}>
                  <Pressable
                    disabled={closing === t.id}
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={armedClose === t.id ? `Confirm force close ${t.symbol}` : `Force close ${t.symbol}`}
                    onPress={async () => {
                      if (armedClose !== t.id) {
                        setArmedClose(t.id);
                        setTimeout(() => setArmedClose((cur) => (cur === t.id ? null : cur)), 4_000);
                        return;
                      }
                      setArmedClose(null);
                      setClosing(t.id);
                      setCloseMsg('');
                      try {
                        await api(`/trades/${encodeURIComponent(t.id)}/close`, 'POST');
                        setCloseMsg(`${t.symbol} closed at market.`);
                        await load();
                      } catch (e) {
                        setCloseMsg(e instanceof Error ? e.message : 'Close failed');
                      } finally {
                        setClosing(null);
                      }
                    }}
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, borderWidth: 1, borderColor: colors.destructive, backgroundColor: armedClose === t.id ? colors.destructive : 'transparent' }}>
                    {closing === t.id ? (
                      <ActivityIndicator size="small" color={colors.destructive} />
                    ) : (
                      <Ionicons name="close-circle-outline" size={13} color={armedClose === t.id ? '#fff' : colors.destructive} />
                    )}
                    <Text style={{ color: armedClose === t.id ? '#fff' : colors.destructive, fontFamily: 'Inter_700Bold', fontSize: 11 }}>
                      {armedClose === t.id ? `Tap again to close${t.live ? ' (LIVE)' : ''}` : 'Force close'}
                    </Text>
                  </Pressable>
                </View>
              </Pressable>
            ))
          )}
          <ClosedToday rows={(data.recent ?? []).filter((r) => filter === 'all' || r.category === filter)} />
          {closeMsg ? <Text style={[s.small, { color: /fail|didn't|not found/i.test(closeMsg) ? colors.destructive : GREEN, marginTop: 6 }]}>{closeMsg}</Text> : null}
          {data.errors.length ? <Text style={[s.small, { color: ORANGE, marginTop: 6 }]}>Couldn't read: {data.errors.join('; ')}</Text> : null}
        </>
      ) : !error ? (
        <ActivityIndicator style={{ marginTop: 12 }} color={colors.primary} />
      ) : null}
    </Card>
  );
}

/** CALL or PUT for an options row (the server sends it; older rows: read the OCC symbol). */
function optType(t: Trade): 'call' | 'put' {
  if (t.optionType) return t.optionType;
  const m = /\d{6}([CP])\d{8}$/.exec(t.symbol);
  return m?.[1] === 'P' || / put$/i.test(t.name) ? 'put' : 'call';
}

/** Today's closed trades, newest first. */
function ClosedToday({ rows }: { rows: ClosedRow[] }) {
  const colors = useColors();
  if (!rows.length) return <Text style={[s.small, { color: colors.mutedForeground, marginTop: 8 }]}>No trades closed today.</Text>;
  const total = rows.reduce((a, r) => a + (r.pnlUsd ?? 0), 0);
  return (
    <View style={{ marginTop: 10 }}>
      <Text style={[s.section, { color: colors.mutedForeground, marginTop: 0 }]}>
        CLOSED TODAY ({rows.length}) <Text style={{ color: total >= 0 ? GREEN : colors.destructive }}>{money(total)}</Text>
      </Text>
      {rows.map((r) => (
        <View key={r.id} style={[s.rowBetween, { paddingVertical: 4, borderBottomWidth: 1, borderBottomColor: colors.border }]}>
          <Text style={[s.small, { color: colors.foreground, flex: 1 }]} numberOfLines={1}>
            {r.side === 'adjust' ? '•' : r.side === 'long' ? '▲' : '▼'} {r.symbol} <Text style={{ color: colors.mutedForeground }}>· {r.account} · {r.size}{r.lane ? ` · ${r.lane}` : ''}{r.exitReason ? ` · ${r.exitReason}` : ''}{r.closedAt ? ` · ${fmtClock(r.closedAt)}` : ''}</Text>
          </Text>
          <Text style={{ color: (r.pnlUsd ?? r.pnlSol ?? 0) >= 0 ? GREEN : colors.destructive, fontFamily: 'Inter_700Bold', fontSize: 12 }}>
            {r.pnlUsd !== null ? money(r.pnlUsd) : r.pnlSol !== undefined ? `${r.pnlSol >= 0 ? '+' : '−'}${Math.abs(r.pnlSol).toFixed(4)} SOL` : '—'}
          </Text>
        </View>
      ))}
    </View>
  );
}
