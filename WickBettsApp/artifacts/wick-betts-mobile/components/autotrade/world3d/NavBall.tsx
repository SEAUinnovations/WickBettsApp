// Navigation ball for Bot World: grab the globe and drag to orbit (left/right
// spins, up/down tilts), hold an arrow around it to slide the view across the
// map, scroll over it to zoom, tap the center to reset. Its meridians turn
// with the camera, so it always shows which way you're facing.
import React, { useEffect, useMemo, useRef } from 'react';
import { PanResponder, Platform, Pressable, View } from 'react-native';
import Svg, { Circle, Defs, Ellipse, G, RadialGradient, Stop, Text as SvgText } from 'react-native-svg';
import { Ionicons } from '@expo/vector-icons';

export const NAV_BALL = 92;

export function NavBall({ yaw, pitch, onOrbit, onOrbitEnd, onPan, onZoom, onReset }: {
  yaw: number;
  pitch: number;
  /** Change in yaw and pitch (radians). */
  onOrbit: (dYaw: number, dPitch: number) => void;
  /** Release speed (radians per second), for a short glide. */
  onOrbitEnd: (vYaw: number) => void;
  /** Slide the view: screen right (+x) / up (+y), in "steps". */
  onPan: (x: number, y: number) => void;
  /** Multiply the camera distance (k < 1 zooms in). */
  onZoom: (k: number) => void;
  onReset: () => void;
}) {
  const size = NAV_BALL;
  const r = size / 2 - 14;
  const last = useRef({ x: 0, y: 0, t: 0, v: 0 });
  const ballRef = useRef<View | null>(null);

  const responder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: () => {
          last.current = { x: 0, y: 0, t: Date.now(), v: 0 };
        },
        onPanResponderMove: (_e, g) => {
          const dx = g.dx - last.current.x;
          const dy = g.dy - last.current.y;
          const now = Date.now();
          const dt = Math.max(1, now - last.current.t) / 1000;
          // A full drag across the ball turns the view about half way round.
          const dYaw = -dx * 0.022;
          last.current = { x: g.dx, y: g.dy, t: now, v: dYaw / dt * 0.6 + last.current.v * 0.4 };
          onOrbit(dYaw, dy * 0.012);
        },
        onPanResponderRelease: () => onOrbitEnd(Date.now() - last.current.t < 80 ? last.current.v : 0),
        onPanResponderTerminationRequest: () => false,
      }),
    [onOrbit, onOrbitEnd],
  );

  // Mouse wheel / trackpad over the ball zooms (web).
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const el = ballRef.current as unknown as HTMLElement | null;
    if (!el?.addEventListener) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      onZoom(Math.exp(Math.max(-0.4, Math.min(0.4, e.deltaY * 0.0015))));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [onZoom]);

  // Meridians: three great circles seen from above, turned by the yaw; the equator squashed by the tilt.
  const tilt = Math.cos(pitch);
  const meridians = [0, Math.PI / 3, (2 * Math.PI) / 3].map((a) => ({ rx: Math.abs(Math.cos(a + yaw)) * r }));
  const north = { x: Math.sin(yaw) * r * 0.78, y: -Math.cos(yaw) * r * 0.78 * tilt };

  return (
    <View style={{ width: size, height: size }} pointerEvents="box-none">
      <View ref={ballRef} {...responder.panHandlers} accessibilityRole="adjustable" accessibilityLabel="Navigation ball: drag to orbit, scroll to zoom"
        style={{ position: 'absolute', left: 14, top: 14, width: r * 2, height: r * 2, borderRadius: r }}>
        <Svg width={r * 2} height={r * 2}>
          <Defs>
            <RadialGradient id="navball" cx="38%" cy="32%" r="70%">
              <Stop offset="0" stopColor="#5B6B8C" />
              <Stop offset="0.55" stopColor="#24304A" />
              <Stop offset="1" stopColor="#0B1020" />
            </RadialGradient>
          </Defs>
          <Circle cx={r} cy={r} r={r - 0.5} fill="url(#navball)" stroke="#94A3B8" strokeWidth={1} opacity={0.95} />
          <G opacity={0.55}>
            {meridians.map((m, i) => (
              <Ellipse key={i} cx={r} cy={r} rx={Math.max(0.6, m.rx)} ry={r - 1} fill="none" stroke="#CBD5E1" strokeWidth={0.8} />
            ))}
            <Ellipse cx={r} cy={r} rx={r - 1} ry={Math.max(1, (r - 1) * tilt)} fill="none" stroke="#CBD5E1" strokeWidth={0.8} />
          </G>
          {/* Which way is "north" on the map. */}
          <Circle cx={r + north.x} cy={r + north.y} r={7} fill="#F59E0B" />
          <SvgText x={r + north.x} y={r + north.y + 3.5} fill="#111827" fontSize={9} fontWeight="700" textAnchor="middle">N</SvgText>
          <Circle cx={r - r * 0.35} cy={r - r * 0.4} r={r * 0.22} fill="#ffffff" opacity={0.12} />
        </Svg>
      </View>
      {/* Center: reset the view. */}
      <Pressable onPress={onReset} hitSlop={4} accessibilityRole="button" accessibilityLabel="Reset view"
        style={{ position: 'absolute', left: size / 2 - 9, top: size / 2 - 9, width: 18, height: 18, borderRadius: 9, backgroundColor: 'rgba(7,11,20,0.85)', borderWidth: 1, borderColor: '#E2E8F0', alignItems: 'center', justifyContent: 'center' }}>
        <View style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: '#E2E8F0' }} />
      </Pressable>
      {/* Slide arrows on the rim: tap for a step, hold to keep moving. */}
      <PanArrow icon="chevron-up" style={{ left: size / 2 - 11, top: -2 }} onStep={(k) => onPan(0, k)} label="Slide forward" />
      <PanArrow icon="chevron-down" style={{ left: size / 2 - 11, bottom: -2 }} onStep={(k) => onPan(0, -k)} label="Slide back" />
      <PanArrow icon="chevron-back" style={{ left: -2, top: size / 2 - 11 }} onStep={(k) => onPan(-k, 0)} label="Slide left" />
      <PanArrow icon="chevron-forward" style={{ right: -2, top: size / 2 - 11 }} onStep={(k) => onPan(k, 0)} label="Slide right" />
    </View>
  );
}

function PanArrow({ icon, style, onStep, label }: { icon: React.ComponentProps<typeof Ionicons>['name']; style: object; onStep: (k: number) => void; label: string }) {
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const stop = () => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
  };
  useEffect(() => stop, []);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      onPressIn={() => {
        // A tap is one full step; holding glides smoothly (small steps, 20 a second).
        onStep(1);
        stop();
        timer.current = setInterval(() => onStep(0.3), 50);
      }}
      onPressOut={stop}
      style={[{ position: 'absolute', width: 22, height: 22, borderRadius: 11, backgroundColor: 'rgba(7,11,20,0.85)', borderWidth: 1, borderColor: '#475569', alignItems: 'center', justifyContent: 'center' }, style]}>
      <Ionicons name={icon} size={14} color="#E2E8F0" />
    </Pressable>
  );
}
