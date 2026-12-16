// Live prices (GenesisFX terms), where they come from, and the latest breakouts.

import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { GREEN, ORANGE, s as ui, type Api } from './shared';
import { useActive } from '@/hooks/useActive';

type P = { price: number; source: 'tradelocker' | 'oanda' | 'databento'; at: number; corrected: boolean } | null;
interface Live {
  prices: Record<string, P>;
  oanda: { connected: boolean; host: string | null; instruments: string[]; polled?: string[]; lastError: string | null };
  tradelocker?: { connected: boolean; fatal: string | null; lastError: string | null };
  breakouts: Array<{ symbol: string; dir: 'up' | 'down'; price: number; level: number; at: number }>;
}
const SRC: Record<string, string> = { tradelocker: 'GenesisFX', oanda: 'OANDA', databento: 'CME' };
const fmt = (n: number) => (Math.abs(n) >= 1000 ? n.toFixed(1) : Math.abs(n) >= 10 ? n.toFixed(2) : n.toFixed(4));

export function LivePricesStrip({ api, symbols, env }: { api: Api; /** Lanes of the side being viewed: only their tickers are shown. */ symbols?: string[]; env?: 'demo' | 'live' }) {
  const active = useActive();
  const colors = useColors();
  const [d, setD] = useState<Live | null>(null);
  const [retrying, setRetrying] = useState(false);
  const load = useCallback(() => api<Live>('/autotrade/live').then(setD).catch(() => undefined), [api]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    void load();
    const id = setInterval(() => void load(), 5_000);
    return () => clearInterval(id);
  }, [load, active]);
  if (!d) return null;
  const lanes = symbols ? new Set(symbols.map((x) => x.toUpperCase().replace(/[^A-Z0-9]/g, ''))) : null;
  const inLanes = (sym: string) => !lanes || lanes.has(sym.toUpperCase().replace(/[^A-Z0-9]/g, ''));
  const rows = (Object.entries(d.prices).filter(([, p]) => p !== null) as Array<[string, NonNullable<P>]>).filter(([sym]) => inLanes(sym));
  const recent = d.breakouts.filter((b) => Date.now() - b.at < 30 * 60_000 && inLanes(b.symbol));
  const side = env === 'live' ? 'LIVE' : env === 'demo' ? 'DEMO' : null;
  return (
    <View style={{ marginBottom: 8 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: d.oanda.connected || d.oanda.polled?.length ? GREEN : ORANGE }} />
        <Text style={[ui.small, { color: colors.mutedForeground }]}>
          {d.oanda.connected || d.oanda.polled?.length ? `Live: OANDA (${d.oanda.instruments.length} streamed, ${d.oanda.polled?.length ?? 0} every 3s), adjusted to GenesisFX prices` : `OANDA not connected${d.oanda.lastError ? `: ${d.oanda.lastError}` : ''}`}
        </Text>
      </View>
      {d.tradelocker ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 3 }}>
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: d.tradelocker.connected ? GREEN : ORANGE }} />
          <Text style={[ui.small, { color: colors.mutedForeground, flex: 1 }]} numberOfLines={2}>
            {d.tradelocker.connected ? 'TradeLocker stream connected (exact GenesisFX prices)' : d.tradelocker.fatal ? 'TradeLocker stream waiting for TradeLocker to enable Streams on your key' : `TradeLocker stream not connected${d.tradelocker.lastError ? `: ${d.tradelocker.lastError}` : ''}`}
          </Text>
          {!d.tradelocker.connected ? (
            <Pressable
              disabled={retrying}
              onPress={async () => {
                setRetrying(true);
                await api('/autotrade/live/retry-tradelocker', 'POST').catch(() => undefined);
                setTimeout(() => { setRetrying(false); void load(); }, 4_000);
              }}
              style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, borderWidth: 1, borderColor: colors.border }}>
              <Text style={{ color: colors.foreground, fontSize: 10 }}>{retrying ? 'Retrying…' : 'Retry now'}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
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
      {side ? (
        <Text style={{ color: colors.mutedForeground, fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1, marginTop: 4 }}>
          BREAKOUTS · {side} LANES{lanes ? ` (${lanes.size} ticker${lanes.size === 1 ? '' : 's'})` : ''} · market heads-ups, not trades
        </Text>
      ) : null}
      {side && !recent.length ? <Text style={[ui.small, { color: colors.mutedForeground }]}>No breakouts on {side.toLowerCase()} lanes in the last 30 minutes.</Text> : null}
      {recent.map((b) => (
        <Text key={`${b.symbol}${b.at}`} style={[ui.small, { color: b.dir === 'up' ? GREEN : colors.destructive }]}>
          {b.symbol} broke {b.dir === 'up' ? 'above' : 'below'} its 15m range at {fmt(b.level)} ({new Date(b.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })})
        </Text>
      ))}
    </View>
  );
}
