// Flat TradingView-style candlestick chart in react-native-svg: candles,
// 20/50/100 SMA, the bot's entry/stop/target levels, entry and exit markers,
// last-price tag and a touch crosshair with OHLC readout.
import React, { useMemo, useRef, useState } from 'react';
import { PanResponder, Text, View } from 'react-native';
import Svg, { G, Line, Path, Polygon, Polyline, Rect, Text as SvgText } from 'react-native-svg';
import { DataBadge } from '@/components/DataBadge';
import {
  CHART_COLORS as C,
  LEVEL_COLOR,
  barIndexAt,
  fmtBarTime,
  fmtChartPrice,
  type ChartData,
} from './types';

const AXIS_W = 70;
const TIME_H = 20;
const TOP = 8;

export function CandleChart({ data, width, height, count }: { data: ChartData; width: number; height: number; count: number }) {
  const [cross, setCross] = useState<number | null>(null);
  const layout = useRef({ plotW: 0, start: 0, n: 0 });

  const start = Math.max(0, data.bars.length - count);
  const bars = data.bars.slice(start);
  const smas = {
    '20': data.sma['20'].slice(start),
    '50': data.sma['50'].slice(start),
    '100': data.sma['100'].slice(start),
  };
  const plotW = Math.max(40, width - AXIS_W);
  const plotH = Math.max(40, height - TIME_H - TOP);
  const n = Math.max(bars.length, 1);
  const step = plotW / (n + 3); // room on the right for the last candle
  layout.current = { plotW, start, n: bars.length };

  // Price range: candles + levels + visible markers (the trade plan should be on screen).
  const [lo, hi] = useMemo(() => {
    let a = Infinity;
    let b = -Infinity;
    for (const x of bars) {
      a = Math.min(a, x.l);
      b = Math.max(b, x.h);
    }
    for (const l of data.levels) {
      a = Math.min(a, l.price);
      b = Math.max(b, l.price);
    }
    for (const m of data.markers) {
      if (barIndexAt(bars, m.t) >= 0) {
        a = Math.min(a, m.price);
        b = Math.max(b, m.price);
      }
    }
    if (!Number.isFinite(a)) return [0, 1];
    const pad = (b - a) * 0.08 || Math.abs(b) * 0.01 || 1;
    return [a - pad, b + pad];
  }, [bars, data.levels, data.markers]);

  const y = (p: number) => TOP + (1 - (p - lo) / (hi - lo)) * plotH;
  const x = (i: number) => (i + 0.5) * step;
  const bodyW = Math.max(1, Math.min(14, step * 0.7));

  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (e) => setCross(toIndex(e.nativeEvent.locationX)),
        onPanResponderMove: (e) => setCross(toIndex(e.nativeEvent.locationX)),
        onPanResponderRelease: () => setTimeout(() => setCross(null), 1500),
      }),
    [],
  );
  function toIndex(px: number): number | null {
    const { plotW: w, n: len } = layout.current;
    if (!len) return null;
    const st = w / (len + 3);
    return Math.max(0, Math.min(len - 1, Math.floor(px / st)));
  }

  // Grid prices.
  const ticks = niceTicks(lo, hi, 5);
  const timeEvery = Math.max(1, Math.round(n / Math.max(2, Math.floor(plotW / 90))));

  const line = (vals: Array<number | null>) => {
    const pts: string[] = [];
    vals.forEach((v, i) => {
      if (v !== null && v >= lo && v <= hi) pts.push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`);
    });
    return pts.join(' ');
  };

  const last = bars[bars.length - 1];
  const lastUp = last ? last.c >= last.o : true;
  const ci = cross !== null && cross < bars.length ? cross : null;
  const hover = ci !== null ? bars[ci]! : last;

  return (
    <View style={{ width, height, backgroundColor: C.bg }} {...pan.panHandlers}>
      <DataBadge style={{ position: 'absolute', top: 6, right: 8, zIndex: 2 }} />
      <Svg width={width} height={height}>
        {/* grid */}
        {ticks.map((p) => (
          <G key={`g${p}`}>
            <Line x1={0} x2={plotW} y1={y(p)} y2={y(p)} stroke={C.grid} strokeWidth={1} />
            <SvgText x={plotW + 6} y={y(p) + 3} fill={C.axis} fontSize={9}>{fmtChartPrice(p)}</SvgText>
          </G>
        ))}
        {bars.map((b, i) =>
          i % timeEvery === 0 ? (
            <G key={`t${b.t}`}>
              <Line x1={x(i)} x2={x(i)} y1={TOP} y2={TOP + plotH} stroke={C.grid} strokeWidth={1} />
              <SvgText x={x(i)} y={height - 6} fill={C.axis} fontSize={9} textAnchor="middle">{fmtBarTime(b.t, data.tf)}</SvgText>
            </G>
          ) : null,
        )}
        <Line x1={plotW} x2={plotW} y1={0} y2={height} stroke={C.grid} strokeWidth={1} />

        {/* candles */}
        {bars.map((b, i) => {
          const up = b.c >= b.o;
          const col = up ? C.up : C.down;
          const top = y(Math.max(b.o, b.c));
          const h = Math.max(1, Math.abs(y(b.o) - y(b.c)));
          return (
            <G key={b.t}>
              <Line x1={x(i)} x2={x(i)} y1={y(b.h)} y2={y(b.l)} stroke={col} strokeWidth={1} />
              <Rect x={x(i) - bodyW / 2} y={top} width={bodyW} height={h} fill={col} />
            </G>
          );
        })}

        {/* SMAs */}
        <Polyline points={line(smas['100'])} fill="none" stroke={C.sma100} strokeWidth={1.4} opacity={0.9} />
        <Polyline points={line(smas['50'])} fill="none" stroke={C.sma50} strokeWidth={1.4} opacity={0.9} />
        <Polyline points={line(smas['20'])} fill="none" stroke={C.sma20} strokeWidth={1.4} opacity={0.9} />

        {/* trade plan levels */}
        {data.levels.map((l, i) => {
          const col = LEVEL_COLOR[l.kind];
          const yy = y(l.price);
          return (
            <G key={`l${i}`}>
              <Line x1={0} x2={plotW} y1={yy} y2={yy} stroke={col} strokeWidth={1.2} strokeDasharray={l.kind === 'entry' ? '2,3' : '6,4'} />
              <SvgText x={4} y={yy - 3} fill={col} fontSize={9} fontWeight="700">{l.label}</SvgText>
              <Rect x={plotW + 1} y={yy - 8} width={AXIS_W - 2} height={16} rx={3} fill={col} />
              <SvgText x={plotW + 6} y={yy + 3} fill="#0B0F17" fontSize={9} fontWeight="700">{fmtChartPrice(l.price)}</SvgText>
            </G>
          );
        })}

        {/* bot entries / exits */}
        {data.markers.map((m, i) => {
          const bi = barIndexAt(bars, m.t);
          if (bi < 0) return null;
          const cx = x(bi);
          const cy = y(m.price);
          if (m.kind === 'entry') {
            const col = m.side === 'long' ? C.up : C.down;
            const pts = m.side === 'long' ? `${cx},${cy} ${cx - 6},${cy + 11} ${cx + 6},${cy + 11}` : `${cx},${cy} ${cx - 6},${cy - 11} ${cx + 6},${cy - 11}`;
            return (
              <G key={`m${i}`}>
                <Polygon points={pts} fill={col} stroke="#ffffff" strokeWidth={0.8} />
                <SvgText x={cx} y={m.side === 'long' ? cy + 22 : cy - 14} fill={col} fontSize={9} fontWeight="700" textAnchor="middle">{m.side === 'long' ? 'BUY' : 'SELL'}</SvgText>
              </G>
            );
          }
          const col = m.kind === 'exit' ? '#F8FAFC' : C.trail;
          const r = 5;
          return (
            <G key={`m${i}`}>
              <Path d={`M${cx - r},${cy} L${cx},${cy - r} L${cx + r},${cy} L${cx},${cy + r} Z`} fill={col} stroke="#0B0F17" strokeWidth={1} />
              <SvgText x={cx} y={cy - 9} fill={col} fontSize={9} fontWeight="700" textAnchor="middle">{m.kind === 'exit' ? 'EXIT' : 'PART'}</SvgText>
            </G>
          );
        })}

        {/* last price */}
        {last ? (
          <G>
            <Line x1={0} x2={plotW} y1={y(last.c)} y2={y(last.c)} stroke={lastUp ? C.up : C.down} strokeWidth={0.8} strokeDasharray="1,2" />
            <Rect x={plotW + 1} y={y(last.c) - 8} width={AXIS_W - 2} height={16} rx={3} fill={lastUp ? C.up : C.down} />
            <SvgText x={plotW + 6} y={y(last.c) + 3} fill="#ffffff" fontSize={9} fontWeight="700">{fmtChartPrice(last.c)}</SvgText>
          </G>
        ) : null}

        {/* crosshair */}
        {ci !== null ? (
          <G>
            <Line x1={x(ci)} x2={x(ci)} y1={TOP} y2={TOP + plotH} stroke="#CBD5E1" strokeWidth={0.7} strokeDasharray="3,3" />
            <Line x1={0} x2={plotW} y1={y(bars[ci]!.c)} y2={y(bars[ci]!.c)} stroke="#CBD5E1" strokeWidth={0.7} strokeDasharray="3,3" />
          </G>
        ) : null}
      </Svg>

      {/* OHLC + SMA readout, top-left like TradingView */}
      {hover ? (
        <View pointerEvents="none" style={{ position: 'absolute', left: 6, top: 4, right: AXIS_W }}>
          <Text style={{ color: C.axis, fontSize: 10 }} numberOfLines={1}>
            {fmtBarTime(hover.t, data.tf)}  O <Text style={{ color: hover.c >= hover.o ? C.up : C.down }}>{fmtChartPrice(hover.o)}</Text>  H <Text style={{ color: hover.c >= hover.o ? C.up : C.down }}>{fmtChartPrice(hover.h)}</Text>  L <Text style={{ color: hover.c >= hover.o ? C.up : C.down }}>{fmtChartPrice(hover.l)}</Text>  C <Text style={{ color: hover.c >= hover.o ? C.up : C.down }}>{fmtChartPrice(hover.c)}</Text>
          </Text>
          <Text style={{ fontSize: 10 }} numberOfLines={1}>
            <Text style={{ color: C.sma20 }}>SMA20 {fmtChartPrice(smas['20'][ci ?? bars.length - 1])}  </Text>
            <Text style={{ color: C.sma50 }}>SMA50 {fmtChartPrice(smas['50'][ci ?? bars.length - 1])}  </Text>
            <Text style={{ color: C.sma100 }}>SMA100 {fmtChartPrice(smas['100'][ci ?? bars.length - 1])}</Text>
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** ~count round-number ticks between lo and hi. */
export function niceTicks(lo: number, hi: number, count: number): number[] {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const stepV = (norm >= 5 ? 10 : norm >= 2 ? 5 : norm >= 1 ? 2 : 1) * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / stepV) * stepV; v <= hi; v += stepV) out.push(Number(v.toPrecision(12)));
  return out;
}
