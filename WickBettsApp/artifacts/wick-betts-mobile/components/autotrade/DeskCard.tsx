// What the bots are telling each other (desk bus): positions per market
// across every bot, and the latest signals, orders and closes they shared.

import React, { useCallback, useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { GREEN, fmtTime, s as ui, type Api } from './shared';
import { useActive } from '@/hooks/useActive';

interface Pos { bot: string; symbol: string; market: string; dir: 'long' | 'short'; live: boolean; at: number }
interface Note { bot: string; kind: 'signal' | 'order' | 'close'; symbol: string; market: string; dir: 'long' | 'short' | null; reason: string; live: boolean; at: number }

const BOT: Record<string, string> = { genesisfx: 'Futures', tradovate: 'Futures · Tradovate', prop: 'Prop bot', options: 'Options', zerodte: 'Options · 0DTE' };

export function DeskCard({ api }: { api: Api }) {
  const active = useActive();
  const colors = useColors();
  const [d, setD] = useState<{ positions: Pos[]; notes: Note[] } | null>(null);
  const load = useCallback(() => api<{ positions: Pos[]; notes: Note[] }>('/desk').then(setD).catch(() => undefined), [api]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    void load();
    const id = setInterval(() => void load(), 30_000);
    return () => clearInterval(id);
  }, [load, active]);
  if (!d) return <Text style={[ui.small, { color: colors.mutedForeground }]}>Loading…</Text>;
  const byMarket = new Map<string, Pos[]>();
  for (const p of d.positions) byMarket.set(p.market, [...(byMarket.get(p.market) ?? []), p]);
  return (
    <View>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        Every bot reports its signals, orders and closes here and checks it before opening: no bot trades against another bot's position on the same market (NAS100 / MNQ / QQQ count as one), at most 2 positions per market across bots, and futures trades become ideas for the options desk.
      </Text>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>OPEN BY MARKET</Text>
      {byMarket.size === 0 ? <Text style={[ui.small, { color: colors.mutedForeground }]}>Nothing open.</Text> : null}
      {[...byMarket.entries()].map(([m, ps]) => (
        <Text key={m} style={[ui.small, { color: colors.foreground }]}>
          {m}: {ps.map((p) => `${BOT[p.bot] ?? p.bot} ${p.dir} ${p.symbol}${p.live ? ' (LIVE)' : ''}`).join(' · ')}
        </Text>
      ))}
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>LATEST</Text>
      {d.notes.slice(0, 12).map((n, i) => (
        <Text key={i} style={[ui.small, { color: n.kind === 'order' ? GREEN : colors.mutedForeground }]} numberOfLines={2}>
          {fmtTime(n.at)} · {BOT[n.bot] ?? n.bot} {n.kind} {n.symbol}{n.dir ? ` ${n.dir}` : ''}: {n.reason}
        </Text>
      ))}
    </View>
  );
}
