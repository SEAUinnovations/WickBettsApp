// Overall P&L over the bot world, split futures vs crypto and profits vs
// losses: green is money made, red is money lost. Collapses to one pill.
//   Open   = unrealized on trades still running (winners | losers)
//   Today  = trades closed today (calendar day), from the journal
//   Month  = trades closed this month, from the journal
// Every figure follows the DEMO / LIVE side being viewed: demo and live never mix.
import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import type { Api } from '../shared';
import { useActive } from '@/hooks/useActive';

const G = '#22C55E';
const R = '#EF4444';
const MUTED = '#94A3B8';

export interface DashRow {
  category: 'futures' | 'crypto';
  pnlUsd: number | null;
}
export interface DashToday {
  genesisfx: Array<{ todayPnl: number | null; currency: string | null }>;
  pumpfun: { realizedUsd: number | null };
}

interface Split {
  win: number;
  loss: number;
}

const usd = (n: number) => `${n >= 0 ? '+' : '−'}$${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) >= 1000 ? 0 : 2 })}`;
const tone = (n: number) => (n > 0 ? G : n < 0 ? R : MUTED);

type Bucket = { pnlUsd: number; trades: number; wins: number; byBot: { genesisfx: number; tradovate: number; pumpfun: number; optionslab?: number } };
type Periods = Record<'day' | 'week' | 'month' | 'year' | 'all', { demo: Bucket; live: Bucket }>;
const PERIOD_LABEL: Array<[keyof Periods, string]> = [['day', 'Today'], ['week', 'This week'], ['month', 'This month'], ['year', 'This year'], ['all', 'All time']];

export function PnlOverlay({ api, rows, today, mode = 'demo', defaultOpen = true, maxWidth = 236, maxHeight }: { api: Api; rows: DashRow[]; today: DashToday | null; mode?: 'demo' | 'live'; defaultOpen?: boolean; maxWidth?: number; maxHeight?: number }) {
  const active = useActive();
  const [open, setOpen] = useState(defaultOpen);
  const [periods, setPeriods] = useState<Periods | null>(null);
  const loadPeriods = useCallback(async () => {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const r = await api<{ periods: Periods }>(`/journal/periods?tz=${encodeURIComponent(tz)}`);
      setPeriods(r.periods);
    } catch {
      /* keep last */
    }
  }, [api]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    void loadPeriods();
    const id = setInterval(() => void loadPeriods(), 60_000);
    return () => clearInterval(id);
  }, [loadPeriods, active]);
  const [month, setMonth] = useState<{ futures: Split; crypto: Split } | null>(null);

  const loadMonth = useCallback(async () => {
    try {
      const d = new Date();
      const from = new Date(d.getFullYear(), d.getMonth(), 1).toISOString();
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const j = await api<{ entries: Array<{ source: 'genesisfx' | 'pumpfun'; pnlUsd: number | null; live?: boolean }> }>(`/journal?from=${from}&tz=${encodeURIComponent(tz)}`);
      const m = { futures: { win: 0, loss: 0 }, crypto: { win: 0, loss: 0 } };
      for (const e of j.entries) {
        // Only the side being viewed: demo profits never pad the live month (or the reverse).
        if (!!e.live !== (mode === 'live')) continue;
        const k = e.source === 'genesisfx' ? 'futures' : 'crypto';
        const v = e.pnlUsd ?? 0;
        if (v >= 0) m[k].win += v;
        else m[k].loss += v;
      }
      setMonth(m);
    } catch {
      /* keep last */
    }
  }, [api, mode]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    void loadMonth();
    const id = setInterval(() => void loadMonth(), 60_000);
    return () => clearInterval(id);
  }, [loadMonth, active]);

  const openSplit = (cat: 'futures' | 'crypto'): Split => {
    const s = { win: 0, loss: 0 };
    for (const r of rows) {
      if (r.category !== cat || r.pnlUsd === null) continue;
      if (r.pnlUsd >= 0) s.win += r.pnlUsd;
      else s.loss += r.pnlUsd;
    }
    return s;
  };
  const oF = openSplit('futures');
  const oC = openSplit('crypto');
  // Today = trades closed today on this side (the same figures as "ALL BOTS · CLOSED" below), plus what's open now.
  const day = periods ? periods.day[mode] : null;
  const tF = day ? day.byBot.genesisfx + day.byBot.tradovate : (today?.genesisfx ?? []).reduce((a, g) => a + (g.todayPnl ?? 0), 0);
  const tC = day ? day.byBot.pumpfun : today?.pumpfun.realizedUsd ?? 0;
  const openAll = oF.win + oF.loss + oC.win + oC.loss;
  const totalToday = (day ? day.pnlUsd : tF + tC) + openAll;

  if (!open) {
    return (
      <Pressable onPress={() => setOpen(true)} accessibilityRole="button" accessibilityLabel="Show P&L"
        hitSlop={8}
        style={{ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 999, backgroundColor: 'rgba(7,11,20,0.88)', borderWidth: 1, borderColor: tone(totalToday) }}>
        <Ionicons name="stats-chart" size={12} color={tone(totalToday)} />
        <Text style={{ color: tone(totalToday), fontFamily: 'Inter_700Bold', fontSize: 12 }}>Today {usd(totalToday)}</Text>
        <Ionicons name="chevron-down" size={12} color={MUTED} />
      </Pressable>
    );
  }

  return (
    <View style={{ width: maxWidth, maxHeight, borderRadius: 14, padding: 10, backgroundColor: 'rgba(7,11,20,0.94)', borderWidth: 1, borderColor: '#1E293B', overflow: 'hidden' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text style={{ color: '#F8FAFC', fontFamily: 'Inter_700Bold', fontSize: 12 }}>P&L</Text>
        <Text style={{ color: tone(totalToday), fontFamily: 'Inter_700Bold', fontSize: 12 }}>Today {usd(totalToday)}{openAll !== 0 ? ' incl. open' : ''}</Text>
        <Pressable onPress={() => setOpen(false)} hitSlop={14} accessibilityRole="button" accessibilityLabel="Minimize P&L" style={{ padding: 4 }}>
          <Ionicons name="chevron-up" size={18} color={MUTED} />
        </Pressable>
      </View>
      {/* Scrolls inside its own box so it never runs over the scene or the legend. */}
      <ScrollView style={{ flexGrow: 0 }} nestedScrollEnabled showsVerticalScrollIndicator>
      <Section title={`FUTURES · GenesisFX · ${mode === 'live' ? 'LIVE' : 'DEMO'}`} open={oF} today={tF} month={month ? month.futures : null} todayLabel="Today closed" />
      <Section title={`CRYPTO · ${mode === 'live' ? 'LIVE' : 'PAPER'}`} open={oC} today={tC} month={month ? month.crypto : null} todayLabel="Today closed" />
      <View style={{ marginTop: 6, borderTopWidth: 1, borderTopColor: '#1E293B', paddingTop: 6 }}>
        <Text style={{ color: MUTED, fontSize: 9, fontFamily: 'Inter_700Bold', letterSpacing: 0.8 }}>ALL BOTS · CLOSED · {mode === 'live' ? 'LIVE' : 'DEMO / PAPER'}</Text>
        {periods
          ? PERIOD_LABEL.map(([k, label]) => {
              const b = periods[k][mode];
              const parts = [['FX', b.byBot.genesisfx], ['TV', b.byBot.tradovate], ['pump', b.byBot.pumpfun], ['options lab', b.byBot.optionslab ?? 0]].filter(([, v]) => v !== 0) as Array<[string, number]>;
              return (
                <View key={k} style={{ marginTop: 3 }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                    <Text style={{ color: '#CBD5E1', fontSize: 11 }}>{label}</Text>
                    <Text style={{ color: tone(b.pnlUsd), fontFamily: 'Inter_700Bold', fontSize: 11 }}>{usd(b.pnlUsd)}</Text>
                  </View>
                  <Text style={{ color: MUTED, fontSize: 9 }}>
                    {b.trades ? `${b.trades} trades · ${Math.round((b.wins / b.trades) * 100)}% won` : 'no closed trades'}{parts.length ? ` · ${parts.map(([n, v]) => `${n} ${usd(v)}`).join(' · ')}` : ''}
                  </Text>
                </View>
              );
            })
          : <Text style={{ color: MUTED, fontSize: 10 }}>…</Text>}
      </View>
      </ScrollView>
    </View>
  );
}

function Section({ title, open, today, month, todayLabel = 'Today' }: { title: string; open: Split; today: number; month: Split | null; todayLabel?: string }) {
  const openNet = open.win + open.loss;
  return (
    <View style={{ marginTop: 8 }}>
      <Text style={{ color: MUTED, fontSize: 9, fontFamily: 'Inter_700Bold', letterSpacing: 0.8 }}>{title}</Text>
      <Row label="Open" value={openNet} split={open} />
      <Row label={todayLabel} value={today} />
      {month ? <Row label="Month" value={month.win + month.loss} split={month} /> : null}
    </View>
  );
}

/** Label, net value, and a green/red bar of profits vs losses when given. */
function Row({ label, value, split }: { label: string; value: number; split?: Split }) {
  const total = split ? split.win - split.loss : 0;
  const winPct = split && total > 0 ? (split.win / total) * 100 : 0;
  return (
    <View style={{ marginTop: 3 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        <Text style={{ color: '#CBD5E1', fontSize: 11 }}>{label}</Text>
        <Text style={{ color: tone(value), fontFamily: 'Inter_700Bold', fontSize: 11 }}>{usd(value)}</Text>
      </View>
      {split && total > 0 ? (
        <>
          <View style={{ flexDirection: 'row', height: 4, borderRadius: 2, overflow: 'hidden', marginTop: 2, backgroundColor: '#1E293B' }}>
            <View style={{ width: `${winPct}%`, backgroundColor: G }} />
            <View style={{ flex: 1, backgroundColor: R }} />
          </View>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
            <Text style={{ color: G, fontSize: 9 }}>{usd(split.win)}</Text>
            <Text style={{ color: R, fontSize: 9 }}>{usd(split.loss)}</Text>
          </View>
        </>
      ) : null}
    </View>
  );
}
