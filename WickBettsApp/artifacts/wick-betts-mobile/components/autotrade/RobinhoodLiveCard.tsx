// Options bot · LIVE: the Robinhood Agentic account's P&L card, read straight from Robinhood's MCP
// (GET /robinhood/agentic): account check, value, buying power, open option positions and their P&L.

import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Card } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { useActive } from '@/hooks/useActive';
import { GREEN, ORANGE, s as ui, type Api } from './shared';

interface Pos { symbol: string; type: 'call' | 'put' | null; strike: number | null; expiration: string | null; quantity: number; avgPrice: number | null; mark: number | null; pnl: number | null }
interface Agentic { ok: boolean; account: string | null; equity: number | null; buyingPower: number | null; cash: number | null; positions: Pos[]; openPnl: number; checks: string[]; error: string | null; at?: string }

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
          </View>
          {d.positions.length ? d.positions.map((p, i) => (
            <View key={`${p.symbol}${p.strike}${p.expiration}${i}`} style={[ui.rowBetween, { paddingVertical: 4, borderBottomWidth: 1, borderBottomColor: colors.border }]}>
              <Text style={[ui.small, { color: colors.foreground, flex: 1 }]} numberOfLines={1}>
                {p.symbol} {p.strike ?? ''}{p.type ? ` ${p.type}` : ''}{p.expiration ? ` · ${p.expiration}` : ''} · {p.quantity}× · avg {money(p.avgPrice)} · mark {money(p.mark)}
              </Text>
              <Text style={{ color: tone(p.pnl ?? 0), fontFamily: 'Inter_700Bold', fontSize: 12 }}>{p.pnl === null ? '—' : signed(p.pnl)}</Text>
            </View>
          )) : <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>No open options positions in the Agentic account.</Text>}
        </>
      ) : null}
      {d?.checks.length ? (
        <Text style={{ color: colors.mutedForeground, fontSize: 10, marginTop: 6 }}>{d.checks.join(' · ')}</Text>
      ) : null}
    </Card>
  );
}
