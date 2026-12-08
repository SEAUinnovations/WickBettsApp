// Live prices (GenesisFX terms), where they come from, and the latest breakouts.

import React, { useCallback, useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { GREEN, ORANGE, s as ui, type Api } from './shared';

type P = { price: number; source: 'tradelocker' | 'oanda' | 'databento'; at: number; corrected: boolean } | null;
interface Live {
  prices: Record<string, P>;
  oanda: { connected: boolean; host: string | null; instruments: string[]; polled?: string[]; lastError: string | null };
  breakouts: Array<{ symbol: string; dir: 'up' | 'down'; price: number; level: number; at: number }>;
}
const SRC: Record<string, string> = { tradelocker: 'GenesisFX', oanda: 'OANDA', databento: 'CME' };
const fmt = (n: number) => (Math.abs(n) >= 1000 ? n.toFixed(1) : Math.abs(n) >= 10 ? n.toFixed(2) : n.toFixed(4));

export function LivePricesStrip({ api }: { api: Api }) {
  const colors = useColors();
  const [d, setD] = useState<Live | null>(null);
  const load = useCallback(() => api<Live>('/autotrade/live').then(setD).catch(() => undefined), [api]);
  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 5_000);
    return () => clearInterval(id);
  }, [load]);
  if (!d) return null;
  const rows = Object.entries(d.prices).filter(([, p]) => p !== null) as Array<[string, NonNullable<P>]>;
  const recent = d.breakouts.filter((b) => Date.now() - b.at < 30 * 60_000);
  return (
    <View style={{ marginBottom: 8 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: d.oanda.connected || d.oanda.polled?.length ? GREEN : ORANGE }} />
        <Text style={[ui.small, { color: colors.mutedForeground }]}>
          {d.oanda.connected || d.oanda.polled?.length ? `Live: OANDA (${d.oanda.instruments.length} streamed, ${d.oanda.polled?.length ?? 0} every 3s), adjusted to GenesisFX prices` : `OANDA not connected${d.oanda.lastError ? `: ${d.oanda.lastError}` : ''}`}
        </Text>
      </View>
      {rows.length ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 12, paddingVertical: 4 }}>
          {rows.map(([sym, p]) => (
            <View key={sym}>
              <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 12 }}>{sym} {fmt(p.price)}</Text>
              <Text style={{ color: colors.mutedForeground, fontSize: 9 }}>{SRC[p.source]}{p.corrected ? ' adj.' : ''}</Text>
            </View>
          ))}
        </ScrollView>
      ) : null}
      {recent.map((b) => (
        <Text key={`${b.symbol}${b.at}`} style={[ui.small, { color: b.dir === 'up' ? GREEN : colors.destructive }]}>
          {b.symbol} broke {b.dir === 'up' ? 'above' : 'below'} its 15m range at {fmt(b.level)} ({new Date(b.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })})
        </Text>
      ))}
    </View>
  );
}
