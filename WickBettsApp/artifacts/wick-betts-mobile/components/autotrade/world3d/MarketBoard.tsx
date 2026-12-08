// Market board for Bot World: S&P-style 1-day heatmap (sectors → stocks,
// sized by market cap, coloured by % change), the indexes, and the options
// watchlist groups. Tap a tile for its price; watchlist names are outlined.

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import Svg, { G, Rect, Text as SvgText } from 'react-native-svg';
import type { Api } from '../shared';

interface Stock { s: string; name: string; cap: number; pct: number; price: number; watch: string | null }
interface Board {
  at: number;
  indexes: Array<{ s: string; label: string; price: number; pct: number }>;
  sectors: Array<{ name: string; cap: number; pct: number; stocks: Stock[] }>;
  groups: Array<{ id: string; label: string; pct: number | null; stocks: Array<{ s: string; pct: number; price: number }>; leader: string | null; laggard: string | null }>;
  breadth: { up: number; down: number };
  note: string | null;
}

interface Box { x: number; y: number; w: number; h: number }

/** Squarified treemap (Bruls et al.): lays values into a box with tiles as square as possible. */
export function squarify(values: number[], box: Box): Box[] {
  const total = values.reduce((a, v) => a + v, 0);
  if (!values.length || total <= 0) return [];
  const area = box.w * box.h;
  const items = values.map((v, i) => ({ i, a: (v / total) * area })).sort((p, q) => q.a - p.a);
  const out: Box[] = new Array(values.length);
  let { x, y, w, h } = box;
  let row: typeof items = [];
  const worst = (r: typeof items, side: number) => {
    const s = r.reduce((a, it) => a + it.a, 0);
    const mx = Math.max(...r.map((it) => it.a));
    const mn = Math.min(...r.map((it) => it.a));
    return Math.max((side * side * mx) / (s * s), (s * s) / (side * side * mn));
  };
  const layout = (r: typeof items) => {
    const s = r.reduce((a, it) => a + it.a, 0);
    if (w >= h) {
      const cw = s / h;
      let cy = y;
      for (const it of r) { const ch = it.a / cw; out[it.i] = { x, y: cy, w: cw, h: ch }; cy += ch; }
      x += cw; w -= cw;
    } else {
      const ch = s / w;
      let cx = x;
      for (const it of r) { const cw = it.a / ch; out[it.i] = { x: cx, y, w: cw, h: ch }; cx += cw; }
      y += ch; h -= ch;
    }
  };
  for (const it of items) {
    const side = Math.min(w, h);
    if (!row.length || worst([...row, it], side) <= worst(row, side)) row.push(it);
    else { layout(row); row = [it]; }
  }
  if (row.length) layout(row);
  return out;
}

/** Finviz-like colours: deep red at −3%, grey at 0, deep green at +3%. */
export function heatColor(pct: number): string {
  const t = Math.max(-1, Math.min(1, pct / 3));
  const grey = [65, 69, 84];
  const end = t >= 0 ? [48, 204, 90] : [246, 53, 56];
  const k = Math.pow(Math.abs(t), 0.8);
  const c = grey.map((g, i) => Math.round(g + (end[i]! - g) * k));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

const sign = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;

export function MarketBoard({ api, width, onClose }: { api: Api; width: number; onClose: () => void }) {
  const [b, setB] = useState<Board | null>(null);
  const [err, setErr] = useState('');
  const [tap, setTap] = useState<Stock | null>(null);
  const load = useCallback(() => api<Board>('/autotrade/market-board').then((x) => { setB(x); setErr(''); }).catch((e) => setErr((e as Error).message)), [api]);
  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 120_000);
    return () => clearInterval(id);
  }, [load]);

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
