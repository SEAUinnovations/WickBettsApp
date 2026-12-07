// The same chart as a 3D panel in the bot-world engine: candles are blocks
// on a glass board, SMAs float in front, the trade plan's stop/target/entry
// are translucent shelves, entries/exits are glowing orbs, and the bot's
// ashhead stands beside the board watching its trade. Drag to orbit.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PanResponder, Platform, Pressable, View } from 'react-native';
import Svg, { Circle, Defs, Line, LinearGradient, Polygon, Rect, Stop, Text as SvgText } from 'react-native-svg';
import { Ionicons } from '@expo/vector-icons';
import { box, buildDrawList, type Camera, type Shape, type V3 } from '../world3d/engine';
import { TRAITS, ashhead, faceToward, moodPose, type Mood } from '../world3d/ashhead';
import { CHART_COLORS as C, LEVEL_COLOR, barIndexAt, fmtChartPrice, type ChartData } from './types';

const BOARD_W = 16;
const BOARD_H = 7;
const BASE_Y = 0.6;
const MAX_BARS = 70;
const FPS = Platform.OS === 'web' ? 24 : 14;

export function Chart3D({ data, width, height, mood, crypto }: { data: ChartData; width: number; height: number; mood: Mood; crypto: boolean }) {
  const [t, setT] = useState(0);
  const cam = useRef({ yaw: -0.32, pitch: 0.22, dist: 24 });
  const drag = useRef({ dx: 0, dy: 0 });
  const [, force] = useState(0);

  useEffect(() => {
    let prev = Date.now();
    const id = setInterval(() => {
      const now = Date.now();
      setT((v) => v + (now - prev) / 1000);
      prev = now;
    }, 1000 / FPS);
    return () => clearInterval(id);
  }, []);

  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_e, g) => Math.abs(g.dx) + Math.abs(g.dy) > 4,
        onPanResponderGrant: () => {
          drag.current = { dx: 0, dy: 0 };
        },
        onPanResponderMove: (_e, g) => {
          const ddx = g.dx - drag.current.dx;
          const ddy = g.dy - drag.current.dy;
          drag.current = { dx: g.dx, dy: g.dy };
          cam.current.yaw = Math.max(-1.2, Math.min(1.2, cam.current.yaw - ddx * 0.008));
          cam.current.pitch = Math.max(-0.05, Math.min(0.9, cam.current.pitch + ddy * 0.005));
          force((n) => n + 1);
        },
        onPanResponderTerminationRequest: () => false,
      }),
    [],
  );

  // Static board geometry: rebuilt only when the data changes.
  const board = useMemo(() => buildBoard(data), [data]);

  const shapes: Shape[] = [...board.shapes];
  // The bot, standing to the right of the board, turned toward it.
  const botPos: V3 = [BOARD_W / 2 + 2.2, 0, -1.4];
  const traits = crypto ? TRAITS[1]! : TRAITS[0]!;
  shapes.push(
    ...ashhead({
      id: 'bot',
      pos: botPos,
      yaw: faceToward(botPos, [0, 0, 0]) + 0.5 * Math.sin(t * 0.4) * 0.3,
      scale: 1.3,
      traits,
      pose: moodPose(mood, t, crypto ? 7 : 1, false),
      t,
      seed: crypto ? 7 : 1,
      candles: data.bars.slice(-6).map((b) => b.c - b.o),
    }),
  );
  // Pulsing "live" beacon on the last candle.
  if (board.lastTop) {
    shapes.push({ kind: 'sphere', c: board.lastTop, r: 0.16 + 0.05 * Math.sin(t * 4), color: data.live ? '#FDE047' : '#64748B', glow: data.live ? 1 : 0.2, opacity: 1 });
  }

  const camera: Camera = { ...cam.current, cx: width / 2, cy: height * 0.52, f: Math.min(width, 640) * 1.05, target: [0.8, BASE_Y + BOARD_H / 2, 0] };
  const items = buildDrawList(shapes, camera, { color: C.bg, near: cam.current.dist - 8, far: cam.current.dist + 16 });

  const reset = () => {
    cam.current = { yaw: -0.32, pitch: 0.22, dist: 24 };
    force((n) => n + 1);
  };
  const zoom = (k: number) => {
    cam.current.dist = Math.max(12, Math.min(40, cam.current.dist * k));
    force((n) => n + 1);
  };

  return (
    <View style={{ width, height }} {...pan.panHandlers}>
      <Svg width={width} height={height}>
        <Defs>
          <LinearGradient id="chartsky" x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor="#0E1424" />
            <Stop offset="1" stopColor="#05070C" />
          </LinearGradient>
        </Defs>
        <Rect x={0} y={0} width={width} height={height} fill="url(#chartsky)" />
        {items.map((it, i) => {
          if (it.kind === 'poly') return <Polygon key={i} points={it.points} fill={it.fill} opacity={it.opacity} stroke="rgba(0,0,0,0.2)" strokeWidth={0.3} />;
          if (it.kind === 'circle')
            return (
              <React.Fragment key={i}>
                {it.glow > 0 ? <Circle cx={it.x} cy={it.y} r={it.r * 2.6} fill={it.fill} opacity={0.15 * it.glow} /> : null}
                <Circle cx={it.x} cy={it.y} r={it.r} fill={it.fill} opacity={it.opacity} />
              </React.Fragment>
            );
          if (it.kind === 'line') return <Line key={i} x1={it.x1} y1={it.y1} x2={it.x2} y2={it.y2} stroke={it.stroke} strokeWidth={Math.max(0.8, it.width)} opacity={it.opacity} />;
          return (
            <SvgText key={i} x={it.x} y={it.y} fill={it.fill} fontSize={it.size} fontWeight="700" textAnchor="middle">
              {it.text}
            </SvgText>
          );
        })}
      </Svg>
      <View style={{ position: 'absolute', right: 8, top: 8, gap: 6 }}>
        <RoundBtn icon="add" onPress={() => zoom(0.87)} />
        <RoundBtn icon="remove" onPress={() => zoom(1.15)} />
        <RoundBtn icon="refresh" onPress={reset} />
      </View>
    </View>
  );
}

function buildBoard(data: ChartData): { shapes: Shape[]; lastTop: V3 | null } {
  const shapes: Shape[] = [];
  const start = Math.max(0, data.bars.length - MAX_BARS);
  const bars = data.bars.slice(start);
  if (!bars.length) return { shapes, lastTop: null };

  let lo = Infinity;
  let hi = -Infinity;
  for (const b of bars) {
    lo = Math.min(lo, b.l);
    hi = Math.max(hi, b.h);
  }
  for (const l of data.levels) {
    lo = Math.min(lo, l.price);
    hi = Math.max(hi, l.price);
  }
  const pad = (hi - lo) * 0.06 || 1;
  lo -= pad;
  hi += pad;
  const n = bars.length;
  const step = BOARD_W / (n + 2);
  const X = (i: number) => -BOARD_W / 2 + (i + 0.5) * step;
  const Y = (p: number) => BASE_Y + ((p - lo) / (hi - lo)) * BOARD_H;

  // Floor and the glass back panel.
  shapes.push({ kind: 'face', layer: 0, pts: [[-BOARD_W / 2 - 3, 0, -4], [BOARD_W / 2 + 5, 0, -4], [BOARD_W / 2 + 5, 0, 3], [-BOARD_W / 2 - 3, 0, 3]], color: '#0F172A' });
  shapes.push(...box([0, 0, 0.9], BOARD_W + 0.6, 0.35, 0.5, '#1E293B'));
  shapes.push({ kind: 'face', pts: [[-BOARD_W / 2 - 0.3, BASE_Y - 0.2, 0.7], [BOARD_W / 2 + 0.3, BASE_Y - 0.2, 0.7], [BOARD_W / 2 + 0.3, BASE_Y + BOARD_H + 0.3, 0.7], [-BOARD_W / 2 - 0.3, BASE_Y + BOARD_H + 0.3, 0.7]], color: '#111A2C', flat: true, opacity: 0.95 });
  // Grid lines + price labels on the right edge.
  for (let k = 0; k <= 4; k++) {
    const p = lo + ((hi - lo) * k) / 4;
    shapes.push({ kind: 'beam', a: [-BOARD_W / 2, Y(p), 0.65], b: [BOARD_W / 2, Y(p), 0.65], color: C.grid, width: 1.2, opacity: 0.9 });
    shapes.push({ kind: 'label', p: [BOARD_W / 2 + 1.1, Y(p), 0.6], text: fmtChartPrice(p), color: C.axis, size: 22 });
  }

  // Candles: wick beams and body blocks.
  bars.forEach((b, i) => {
    const up = b.c >= b.o;
    const col = up ? C.up : C.down;
    shapes.push({ kind: 'beam', a: [X(i), Y(b.l), 0], b: [X(i), Y(b.h), 0], color: col, width: 2.2, opacity: 0.95 });
    const y0 = Y(Math.min(b.o, b.c));
    const h = Math.max(0.04, Math.abs(Y(b.c) - Y(b.o)));
    shapes.push(...box([X(i), y0, 0], step * 0.68, h, 0.34, col));
  });

  // SMAs float just in front of the candles.
  const smaCols: Array<['20' | '50' | '100', string]> = [['100', C.sma100], ['50', C.sma50], ['20', C.sma20]];
  for (const [k, col] of smaCols) {
    const vals = data.sma[k].slice(start);
    for (let i = 1; i < vals.length; i++) {
      const a = vals[i - 1];
      const b = vals[i];
      if (a === null || a === undefined || b === null || b === undefined) continue;
      shapes.push({ kind: 'beam', a: [X(i - 1), Y(a), -0.3], b: [X(i), Y(b), -0.3], color: col, width: 2.4, opacity: 0.95 });
    }
  }

  // Trade plan: translucent shelves sticking out of the board.
  for (const l of data.levels) {
    const yy = Y(l.price);
    const col = LEVEL_COLOR[l.kind];
    shapes.push({ kind: 'face', pts: [[-BOARD_W / 2, yy, 0.6], [BOARD_W / 2, yy, 0.6], [BOARD_W / 2, yy, -1.1], [-BOARD_W / 2, yy, -1.1]], color: col, flat: true, opacity: 0.18 });
    shapes.push({ kind: 'beam', a: [-BOARD_W / 2, yy, -1.1], b: [BOARD_W / 2, yy, -1.1], color: col, width: 2, opacity: 0.9 });
    shapes.push({ kind: 'label', p: [-BOARD_W / 2 + 2.2, yy + 0.25, -1.1], text: l.label, color: col, size: 22 });
  }

  // Entries and exits as glowing orbs with a drop line to the floor.
  for (const m of data.markers) {
    const bi = barIndexAt(bars, m.t);
    if (bi < 0) continue;
    const p: V3 = [X(bi), Y(m.price), -0.7];
    const col = m.kind === 'entry' ? (m.side === 'long' ? C.up : C.down) : m.kind === 'exit' ? '#F8FAFC' : C.trail;
    shapes.push({ kind: 'beam', a: [p[0], 0.02, p[2]], b: p, color: col, width: 1, opacity: 0.4 });
    shapes.push({ kind: 'sphere', c: p, r: 0.28, color: col, glow: 1 });
    shapes.push({ kind: 'label', p: [p[0], p[1] + 0.6, p[2]], text: m.kind === 'entry' ? (m.side === 'long' ? 'BUY' : 'SELL') : m.kind === 'exit' ? 'EXIT' : 'PART', color: col, size: 22 });
  }

  const last = bars[bars.length - 1]!;
  shapes.push({ kind: 'label', p: [0, BASE_Y + BOARD_H + 0.9, 0.6], text: `${data.symbol} · ${data.tf}`, color: '#E2E8F0', size: 30 });
  return { shapes, lastTop: [X(n - 1), Y(last.c), -0.35] };
}

function RoundBtn({ icon, onPress }: { icon: React.ComponentProps<typeof Ionicons>['name']; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={{ width: 30, height: 30, borderRadius: 15, backgroundColor: 'rgba(15,23,42,0.85)', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: '#334155' }} accessibilityRole="button">
      <Ionicons name={icon} size={15} color="#E2E8F0" />
    </Pressable>
  );
}
