// Options bot · LIVE: the Robinhood Agentic account's P&L card, read straight from Robinhood's MCP
// (GET /robinhood/agentic): account check, value, buying power, open option positions and their P&L.

import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { Card } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { useActive } from '@/hooks/useActive';
import { GREEN, ORANGE, s as ui, type Api } from './shared';

interface Detail { bid: number | null; ask: number | null; delta: number | null; theta: number | null; iv: number | null; openInterest: number | null; spot: number | null; otmPct: number | null; breakeven: number | null; toBreakevenPct: number | null; maxCost: number | null; maxProfit: number | null; maxLoss: number | null }
interface Pos { symbol: string; type: 'call' | 'put' | null; strike: number | null; expiration: string | null; quantity: number; avgPrice: number | null; mark: number | null; pnl: number | null; detail?: Detail }
interface Agentic { ok: boolean; account: string | null; equity: number | null; buyingPower: number | null; cash: number | null; positions: Pos[]; openPnl: number; checks: string[]; error: string | null; at?: string }

/** Robinhood's transfers page: deposits into the Agentic account happen there (its trading tools can't move money). */
const RH_TRANSFERS_URL = 'https://robinhood.com/account/transfers';

const money = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : '+'}$${Math.abs(n).toFixed(2)}`;

export function RobinhoodLiveCard({ adminApi }: { adminApi: Api }) {
  const colors = useColors();
  const active = useActive();
  const [d, setD] = useState<Agentic | null>(null);
  const [err, setErr] = useState('');
  const [checking, setChecking] = useState(false);
  const load = useCallback((force = false) =>
    adminApi<Agentic>(`/robinhood/agentic${force ? '?force=1' : ''}`).then((x) => { setD(x); setErr(''); }).catch((e) => setErr((e as Error).message)), [adminApi]);
  const inTrade = (d?.positions.length ?? 0) > 0;
  useEffect(() => {
    if (!active && !inTrade) return;
    void load();
    const t = setInterval(() => void load(), inTrade ? 15_000 : 30_000);
    return () => clearInterval(t);
  }, [load, active, inTrade]);
  const tone = (n: number) => (n > 0 ? GREEN : n < 0 ? colors.destructive : colors.mutedForeground);

  return (
    <Card style={{ marginBottom: 10 }}>
      <View style={ui.rowBetween}>
        <Text style={[ui.cardTitle, { color: colors.foreground }]}>Trades & P&L · LIVE</Text>
        <Pressable disabled={checking} onPress={() => { setChecking(true); void load(true).finally(() => setChecking(false)); }}
          style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, borderWidth: 1, borderColor: colors.border }}>
          <Text style={{ color: colors.foreground, fontSize: 11 }}>{checking ? 'Checking…' : 'Re-check Robinhood'}</Text>
        </Pressable>
      </View>
      {!d ? <Text style={[ui.small, { color: err ? colors.destructive : colors.mutedForeground }]}>{err || 'Reading your Robinhood Agentic account…'}</Text> : null}
      {d && !d.ok ? (
        <Text style={[ui.small, { color: ORANGE, marginTop: 4 }]}>{d.error ?? 'Robinhood Agentic account not found.'}</Text>
      ) : null}
      {d?.ok ? (
        <>
          <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>Open P&L ({d.positions.length} position{d.positions.length === 1 ? '' : 's'})</Text>
          <Text style={{ color: tone(d.openPnl), fontFamily: 'Inter_700Bold', fontSize: 22 }}>{signed(d.openPnl)}</Text>
          <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 8, marginTop: 6 }}>
            <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>Robinhood Agentic account {d.account} · real money</Text>
            <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 16 }}>{money(d.equity)}</Text>
            <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>Buying power {money(d.buyingPower)}{d.cash !== null ? ` · cash ${money(d.cash)}` : ''}</Text>
            {!(d.buyingPower && d.buyingPower > 0) ? (
              <Text style={{ color: ORANGE, fontSize: 11, marginTop: 2 }}>No buying power: the desk can't buy until you add money to the Agentic account.</Text>
            ) : null}
            <Pressable onPress={() => void WebBrowser.openBrowserAsync(RH_TRANSFERS_URL).then(() => load(true))}
              style={{ marginTop: 8, alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 7, borderRadius: 8, backgroundColor: GREEN }}>
              <Text style={{ color: '#0B1220', fontFamily: 'Inter_700Bold', fontSize: 12 }}>Deposit to Agentic account</Text>
            </Pressable>
            <Text style={{ color: colors.mutedForeground, fontSize: 10, marginTop: 4 }}>Opens Robinhood's transfers: pick your bank as "From" and the Agentic account {d.account} as "To". The balance here updates once Robinhood shows it.</Text>
          </View>
          {d.positions.length ? d.positions.map((p, i) => <PositionRow key={`${p.symbol}${p.strike}${p.expiration}${i}`} p={p} />) : <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>No open options positions in the Agentic account.</Text>}
        </>
      ) : null}
      {d?.checks.length ? (
        <Text style={{ color: colors.mutedForeground, fontSize: 10, marginTop: 6 }}>{d.checks.join(' · ')}</Text>
      ) : null}
    </Card>
  );
}

const fmt = (n: number | null | undefined, digits = 2) => (n === null || n === undefined ? '—' : n.toFixed(digits));
const compact = (n: number | null | undefined) => (n === null || n === undefined ? '—' : n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(Math.round(n)));
const greek = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${n < 0 ? '-' : ''}${Math.abs(n).toFixed(2).replace(/^0/, '')}`);

/** One open option, laid out like Robinhood's chain row and order ticket. */
function PositionRow({ p }: { p: Pos }) {
  const colors = useColors();
  const x = p.detail;
  const cell = (label: string, value: string, color?: string) => (
    <View style={{ width: '25%', paddingVertical: 3 }}>
      <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>{label}</Text>
      <Text style={{ color: color ?? colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 12 }}>{value}</Text>
    </View>
  );
  const tone = (n: number | null | undefined) => (n === null || n === undefined || n === 0 ? undefined : n > 0 ? GREEN : colors.destructive);
  return (
    <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 8, marginTop: 6 }}>
      <View style={ui.rowBetween}>
        <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13, flex: 1 }} numberOfLines={1}>
          {p.quantity}× {p.symbol} ${fmt(p.strike, p.strike !== null && p.strike % 1 ? 2 : 0)} {p.type === 'call' ? 'Call' : p.type === 'put' ? 'Put' : ''}{p.expiration ? ` ${p.expiration.slice(5).replace('-', '/')}` : ''}
        </Text>
        <Text style={{ color: tone(p.pnl), fontFamily: 'Inter_700Bold', fontSize: 13 }}>{p.pnl === null ? '—' : signed(p.pnl)}</Text>
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginTop: 2 }}>
        {cell('Bid', money(x?.bid))}
        {cell('Ask', money(x?.ask))}
        {cell('Mark', money(p.mark))}
        {cell('Avg cost', money(p.avgPrice))}
        {cell('Delta', greek(x?.delta))}
        {cell('Theta', greek(x?.theta))}
        {cell('OI', compact(x?.openInterest))}
        {cell('OTM %', x?.otmPct === null || x?.otmPct === undefined ? '—' : `${x.otmPct.toFixed(1)}%`)}
        {cell('Breakeven', money(x?.breakeven))}
        {cell('To breakeven', x?.toBreakevenPct === null || x?.toBreakevenPct === undefined ? '—' : `${x.toBreakevenPct > 0 ? '+' : ''}${x.toBreakevenPct.toFixed(2)}%`)}
        {cell('Share price', money(x?.spot))}
        {cell('IV', x?.iv === null || x?.iv === undefined ? '—' : `${(x.iv * 100).toFixed(0)}%`)}
        {cell('Max cost', money(x?.maxCost))}
        {cell('Max profit', x ? (x.maxProfit === null ? 'Unlimited' : money(x.maxProfit)) : '—', GREEN)}
        {cell('Max loss', x?.maxLoss === null || x?.maxLoss === undefined ? '—' : `−$${x.maxLoss.toFixed(2)}`, colors.destructive)}
      </View>
    </View>
  );
}
