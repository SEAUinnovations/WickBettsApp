// The same chart as a 3D panel in the bot-world engine: candles are blocks on
// a glass board, the trade plan's entry / stop / target and the live price are
// lines behind the candles with tags on the price axis, buys and sells are
// small pins just off their bar, and the bot stands beside the board watching
// its trade. Nothing is drawn over the candles (scene3d.ts). Drag to orbit.
import React, { useMemo, useRef, useState } from 'react';
import { useClock } from '../world3d/useClock';
import { PanResponder, Platform, Pressable, Text, View } from 'react-native';
import Svg, { Circle, Defs, Line, LinearGradient, Polygon, Rect, Stop, Text as SvgText } from 'react-native-svg';
import { Ionicons } from '@expo/vector-icons';
import type { Mood } from '../world3d/ashhead';
import type { ChartData } from './types';
import { CAM_LIMITS, DEFAULT_CAM, buildBoard, chartScene, type ChartCam } from './scene3d';
import { DataBadge } from '@/components/DataBadge';

const FPS = Platform.OS === 'web' ? 24 : 12;
const clamp = (v: number, [lo, hi]: readonly [number, number]) => Math.max(lo, Math.min(hi, v));

export function Chart3D({ data, width, height, mood, crypto }: { data: ChartData; width: number; height: number; mood: Mood; crypto: boolean }) {
  const t = useClock({ fps: FPS });
  const cam = useRef<ChartCam>({ ...DEFAULT_CAM });
  const drag = useRef({ dx: 0, dy: 0 });
  const [, force] = useState(0);
  // Trade pins and plan levels can be hidden to read the bare candles.
  const [marks, setMarks] = useState(true);
  const [levels, setLevels] = useState(true);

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
          cam.current.yaw = clamp(cam.current.yaw - ddx * 0.008, CAM_LIMITS.yaw);
          cam.current.pitch = clamp(cam.current.pitch + ddy * 0.005, CAM_LIMITS.pitch);
          force((n) => n + 1);
        },
        onPanResponderTerminationRequest: () => false,
      }),
    [],
  );

  // Static board geometry: rebuilt only when the data or the toggles change.
  const board = useMemo(() => buildBoard(data, { marks, levels }), [data, marks, levels]);
  const items = chartScene(data, { width, height, cam: cam.current, t, mood, crypto, board });

  const reset = () => {
    cam.current = { ...DEFAULT_CAM };
    force((n) => n + 1);
  };
  const zoom = (k: number) => {
    cam.current.dist = clamp(cam.current.dist * k, CAM_LIMITS.dist);
    force((n) => n + 1);
  };

  return (
    <View style={{ width, height }} {...pan.panHandlers}>
      <DataBadge style={{ position: 'absolute', top: 6, right: 8, zIndex: 2 }} />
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
                {it.glow > 0 ? <Circle cx={it.x} cy={it.y} r={it.r * 1.8} fill={it.fill} opacity={0.18 * it.glow} /> : null}
                <Circle cx={it.x} cy={it.y} r={it.r} fill={it.fill} opacity={it.opacity} />
              </React.Fragment>
            );
          if (it.kind === 'line') return <Line key={i} x1={it.x1} y1={it.y1} x2={it.x2} y2={it.y2} stroke={it.stroke} strokeWidth={Math.max(0.8, it.width)} opacity={it.opacity} />;
          if (it.kind === 'icon') return null;
          const anchor = it.anchor ?? 'middle';
          return (
            <React.Fragment key={i}>
              {/* Dark outline first, then the text, so labels read over lines and candles. */}
              {it.outline ? (
                <SvgText x={it.x} y={it.y} fill={it.outline} stroke={it.outline} strokeWidth={3} strokeLinejoin="round" fontSize={it.size} fontWeight="700" textAnchor={anchor}>
                  {it.text}
                </SvgText>
              ) : null}
              <SvgText x={it.x} y={it.y} fill={it.fill} fontSize={it.size} fontWeight="700" textAnchor={anchor}>
                {it.text}
              </SvgText>
            </React.Fragment>
          );
        })}
      </Svg>
      <View style={{ position: 'absolute', right: 8, top: 8, gap: 6 }}>
        <RoundBtn icon="add" label="Zoom in" onPress={() => zoom(0.87)} />
        <RoundBtn icon="remove" label="Zoom out" onPress={() => zoom(1.15)} />
        <RoundBtn icon="refresh" label="Reset view" onPress={reset} />
      </View>
      <View style={{ position: 'absolute', left: 8, top: 8, flexDirection: 'row', gap: 6 }}>
        <Toggle label="Marks" on={marks} onPress={() => setMarks((v) => !v)} />
        <Toggle label="Levels" on={levels} onPress={() => setLevels((v) => !v)} />
      </View>
    </View>
  );
}

function Toggle({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="switch"
      accessibilityState={{ checked: on }}
      accessibilityLabel={`${label} on the 3D chart`}
      hitSlop={6}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, height: 26, borderRadius: 13, backgroundColor: 'rgba(15,23,42,0.85)', borderWidth: 1, borderColor: on ? '#7AE2AA' : '#334155' }}>
      <Ionicons name={on ? 'eye-outline' : 'eye-off-outline'} size={12} color={on ? '#7AE2AA' : '#94A3B8'} />
      <Text style={{ color: on ? '#E2E8F0' : '#94A3B8', fontSize: 11, fontFamily: 'Inter_600SemiBold' }}>{label}</Text>
    </Pressable>
  );
}

function RoundBtn({ icon, label, onPress }: { icon: React.ComponentProps<typeof Ionicons>['name']; label: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} accessibilityLabel={label} style={{ width: 30, height: 30, borderRadius: 15, backgroundColor: 'rgba(15,23,42,0.85)', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: '#334155' }} accessibilityRole="button">
      <Ionicons name={icon} size={15} color="#E2E8F0" />
    </Pressable>
  );
}
