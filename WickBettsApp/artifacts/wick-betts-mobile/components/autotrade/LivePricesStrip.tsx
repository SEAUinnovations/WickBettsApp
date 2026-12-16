// Live prices (GenesisFX terms), where they come from, and the latest breakouts.

import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { GREEN, ORANGE, s as ui, type Api } from './shared';
import { useActive } from '@/hooks/useActive';
import { fmtClock } from '@/lib/displayTime';
import { DataBadge } from '@/components/DataBadge';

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
      {/* One label for the data (owner, Dec 16): DELAYED unless the viewer connected their own feed. */}
      <DataBadge />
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
          {b.symbol} broke {b.dir === 'up' ? 'above' : 'below'} its 15m range at {fmt(b.level)} ({fmtClock(b.at)})
        </Text>
      ))}
    </View>
  );
}
