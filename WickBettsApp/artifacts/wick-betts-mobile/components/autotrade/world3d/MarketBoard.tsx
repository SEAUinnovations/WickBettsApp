// Market board for Bot World: S&P-style 1-day heatmap (sectors → stocks,
// sized by market cap, coloured by % change), the indexes, and the options
// watchlist groups. Tap a tile for its price; watchlist names are outlined.

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import Svg, { G, Rect, Text as SvgText } from 'react-native-svg';
import type { Api } from '../shared';

import { heatColor, squarify, type Board, type Stock } from './heatmap';
import { useActive } from '@/hooks/useActive';
export { heatColor, squarify };

const sign = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;

export function MarketBoard({ api, width, onClose }: { api: Api; width: number; onClose: () => void }) {
  const active = useActive();
  const [b, setB] = useState<Board | null>(null);
  const [err, setErr] = useState('');
  const [tap, setTap] = useState<Stock | null>(null);
  const load = useCallback(() => api<Board>('/autotrade/market-board').then((x) => { setB(x); setErr(''); }).catch((e) => setErr((e as Error).message)), [api]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    void load();
    const id = setInterval(() => void load(), 120_000);
    return () => clearInterval(id);
  }, [load, active]);

  const W = Math.max(280, width - 24);
  const H = Math.round(W * 0.78);
  const tiles = useMemo(() => {
    if (!b) return null;
    const sectorBoxes = squarify(b.sectors.map((s) => s.cap), { x: 0, y: 0, w: W, h: H });
    return b.sectors.map((sec, i) => {
      const sb = sectorBoxes[i]!;
      const header = sb.h > 30 && sb.w > 50 ? 12 : 0;
      const inner = { x: sb.x + 1, y: sb.y + header + 1, w: Math.max(0, sb.w - 2), h: Math.max(0, sb.h - header - 2) };
      const boxes = squarify(sec.stocks.map((s) => s.cap), inner);
      return { sec, sb, header, boxes };
    });
  }, [b, W, H]);

  return (
    <View style={{ borderRadius: 14, padding: 10, backgroundColor: 'rgba(7,11,20,0.94)', borderWidth: 1, borderColor: '#334155' }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
        <Text style={{ color: '#E2E8F0', fontFamily: 'Inter_700Bold', fontSize: 13 }}>US market · 1-day</Text>
        <Pressable onPress={onClose} hitSlop={10}><Text style={{ color: '#94A3B8', fontSize: 12 }}>Close</Text></Pressable>
      </View>
      {err && !b ? <Text style={{ color: '#F87171', fontSize: 11, marginTop: 6 }}>{err}</Text> : null}
      {!b ? <Text style={{ color: '#94A3B8', fontSize: 11, marginTop: 6 }}>Loading the market…</Text> : (
        <>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 12, paddingVertical: 6 }}>
            {b.indexes.map((i) => (
              <View key={i.s}>
                <Text style={{ color: '#CBD5E1', fontSize: 10 }}>{i.label}</Text>
                <Text style={{ color: (i.s === '^VIX' ? -i.pct : i.pct) >= 0 ? '#4ADE80' : '#F87171', fontFamily: 'Inter_700Bold', fontSize: 12 }}>{i.price.toLocaleString(undefined, { maximumFractionDigits: 2 })} {sign(i.pct)}</Text>
              </View>
            ))}
            <View>
              <Text style={{ color: '#CBD5E1', fontSize: 10 }}>Breadth</Text>
              <Text style={{ color: '#E2E8F0', fontFamily: 'Inter_700Bold', fontSize: 12 }}>{b.breadth.up}↑ {b.breadth.down}↓</Text>
            </View>
          </ScrollView>

          <Svg width={W} height={H}>
            {tiles?.map(({ sec, sb, header, boxes }) => (
              <G key={sec.name}>
                <Rect x={sb.x} y={sb.y} width={sb.w} height={sb.h} fill="#0B1220" stroke="#0B1220" strokeWidth={1} />
                {header ? <SvgText x={sb.x + 3} y={sb.y + 9.5} fontSize={8.5} fontWeight="bold" fill="#E2E8F0">{`${sec.name.toUpperCase()} ${sign(sec.pct)}`}</SvgText> : null}
                {sec.stocks.map((st, j) => {
                  const r = boxes[j];
                  if (!r || r.w < 1 || r.h < 1) return null;
                  const big = r.w > 34 && r.h > 22;
                  const fs = Math.max(7, Math.min(16, Math.min(r.w / 4, r.h / 2.6)));
                  return (
                    <G key={st.s} onPress={() => setTap(st)}>
                      <Rect x={r.x} y={r.y} width={r.w} height={r.h} fill={heatColor(st.pct)} stroke={st.watch ? '#FDE68A' : '#0B1220'} strokeWidth={st.watch ? 1.2 : 0.8} />
                      {big ? (
                        <>
                          <SvgText x={r.x + r.w / 2} y={r.y + r.h / 2 - fs * 0.15} fontSize={fs} fontWeight="bold" fill="#FFFFFF" textAnchor="middle">{st.s}</SvgText>
                          <SvgText x={r.x + r.w / 2} y={r.y + r.h / 2 + fs * 0.85} fontSize={Math.max(6.5, fs * 0.62)} fill="#F1F5F9" textAnchor="middle">{sign(st.pct)}</SvgText>
                        </>
                      ) : r.w > 18 && r.h > 10 ? (
                        <SvgText x={r.x + r.w / 2} y={r.y + r.h / 2 + 3} fontSize={6.5} fill="#FFFFFF" textAnchor="middle">{st.s}</SvgText>
                      ) : null}
                    </G>
                  );
                })}
              </G>
            ))}
          </Svg>
          {tap ? (
            <Text style={{ color: '#E2E8F0', fontSize: 11, marginTop: 4 }}>
              {tap.s} · {tap.name} · ${tap.price.toFixed(2)} · <Text style={{ color: tap.pct >= 0 ? '#4ADE80' : '#F87171' }}>{sign(tap.pct)}</Text> · ${(tap.cap / 1e9).toFixed(0)}B{tap.watch ? ' · on the options watchlist' : ''}
            </Text>
          ) : <Text style={{ color: '#64748B', fontSize: 10, marginTop: 4 }}>Tiles sized by market cap. Yellow outline = on the options watchlist. Tap a tile for details.</Text>}

          <Text style={{ color: '#94A3B8', fontSize: 9, fontFamily: 'Inter_700Bold', letterSpacing: 0.8, marginTop: 8 }}>OPTIONS WATCHLIST</Text>
          {b.groups.map((g) => (
            <View key={g.id} style={{ marginTop: 4 }}>
              <Text style={{ color: '#E2E8F0', fontSize: 11 }}>
                {g.label} <Text style={{ color: (g.pct ?? 0) >= 0 ? '#4ADE80' : '#F87171', fontFamily: 'Inter_700Bold' }}>{g.pct === null ? '—' : sign(g.pct)}</Text>
                {g.leader ? <Text style={{ color: '#64748B' }}>  best {g.leader} · worst {g.laggard}</Text> : null}
              </Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 4, paddingVertical: 2 }}>
                {g.stocks.map((s) => (
                  <View key={s.s} style={{ paddingHorizontal: 5, paddingVertical: 2, borderRadius: 4, backgroundColor: heatColor(s.pct) }}>
                    <Text style={{ color: '#FFFFFF', fontSize: 9, fontFamily: 'Inter_700Bold' }}>{s.s} {sign(s.pct)}</Text>
                  </View>
                ))}
              </ScrollView>
            </View>
          ))}
          <Text style={{ color: '#475569', fontSize: 9, marginTop: 6 }}>
            {b.note ?? 'Nasdaq screener (all US listings), refreshed every 2 minutes; may lag the tape slightly.'} Updated {new Date(b.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.
          </Text>
        </>
      )}
    </View>
  );
}
