// The first-run tour (steps in lib/tour.ts). A pop-up card at the bottom of
// the screen says what to do next, "Take me there" opens the right screen,
// and the element to use is spotlit (the rest dims; taps still go through).
// A step finishes when the member really does it, read from the server.
// Seen / hidden / finished is kept per member on the device; Settings replays it.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { usePathname, useRouter } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import Animated, { FadeInDown, FadeOutDown, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '@/context/AuthContext';
import { useColors } from '@/hooks/useColors';
import { useMemberApi, type MemberMe, type MemberOrder, type MemberStrategy } from '@/components/members/api';
import { alreadyDone, currentStep, STEPS, stepLabel, type TourFacts, type TourTab } from '@/lib/tour';

type Mode = 'active' | 'hidden' | 'done';
type Saved = { mode: Mode; welcomed: boolean };
type Box = { x: number; y: number; width: number; height: number };

interface TourCtx {
  register: (id: string, view: View | null) => void;
  restart: () => void;
  /** The Auto Trader's tab the current step wants open, or null. */
  wantTab: TourTab | null;
}
const Ctx = createContext<TourCtx>({ register: () => undefined, restart: () => undefined, wantTab: null });
export const useTour = () => useContext(Ctx);

const NO_FACTS: TourFacts = { unlocked: false, profileDone: false, agreed: false, adopted: false, placed: false, approved: false };
const keyFor = (userId: string) => `wick.tour.v1.${userId}`;
/** Screens where the tour stays out of the way. */
const QUIET = /^\/(login|sign-in|sign-up|auth|sso-callback|r\/|admin|legal|learning\/)/;

async function readFacts(api: ReturnType<typeof useMemberApi>): Promise<TourFacts> {
  const me = await api<MemberMe>('/members/me');
  const p = me.profile;
  const facts: TourFacts = {
    ...NO_FACTS,
    unlocked: !!me.access?.access,
    profileDone: !!p && p.markets.length > 0 && !!p.experience && !!p.riskLevel,
    agreed: me.agreement.accepted,
    approved: me.openPositions > 0,
  };
  if (!facts.unlocked) return facts;
  const [st, orders] = await Promise.all([
    api<{ strategies: MemberStrategy[] }>('/members/strategies'),
    facts.approved ? Promise.resolve({ orders: [] as MemberOrder[] }) : api<{ orders: MemberOrder[] }>('/members/orders?status=open,closed'),
  ]);
  const adopted = st.strategies.filter((s) => s.status === 'adopted');
  return { ...facts, adopted: adopted.length > 0, placed: adopted.some((s) => (s.placements ?? []).length > 0), approved: facts.approved || orders.orders.length > 0 };
}

export function TourProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const api = useMemberApi();
  const pathname = usePathname();
  const [saved, setSaved] = useState<Saved | null>(null);
  const [facts, setFacts] = useState<TourFacts | null>(null);
  const targets = useRef(new Map<string, View>());
  const userId = user?.id ?? null;
  const eligible = !!userId && user?.role !== 'admin';

  // Load what this member has seen.
  useEffect(() => {
    setSaved(null);
    setFacts(null);
    if (!eligible || !userId) return;
    void AsyncStorage.getItem(keyFor(userId))
      .then((raw) => setSaved(raw ? (JSON.parse(raw) as Saved) : { mode: 'active', welcomed: false }))
      .catch(() => setSaved({ mode: 'active', welcomed: false }));
  }, [eligible, userId]);

  const persist = useCallback((next: Saved) => {
    setSaved(next);
    if (userId) void AsyncStorage.setItem(keyFor(userId), JSON.stringify(next)).catch(() => undefined);
  }, [userId]);

  // Read progress from the server: on each screen change, and every 20 s while the tour is open.
  const refresh = useCallback(async () => {
    try {
      setFacts(await readFacts(api));
    } catch {
      /* offline or signed out: keep the last facts */
    }
  }, [api]);
  const running = eligible && !!saved && saved.mode !== 'done';
  useEffect(() => {
    if (running) void refresh();
  }, [running, pathname, refresh]);
  useEffect(() => {
    if (!running || saved?.mode !== 'active') return;
    const id = setInterval(() => void refresh(), 20_000);
    return () => clearInterval(id);
  }, [running, saved?.mode, refresh]);

  // An existing member who has already done everything never sees the tour.
  const first = useRef(true);
  useEffect(() => {
    if (!facts || !saved || !first.current) return;
    first.current = false;
    if (!saved.welcomed && alreadyDone(facts)) persist({ mode: 'done', welcomed: true });
  }, [facts, saved, persist]);
  useEffect(() => {
    first.current = true;
  }, [userId]);

  const register = useCallback((id: string, view: View | null) => {
    if (view) targets.current.set(id, view);
    else targets.current.delete(id);
  }, []);
  const restart = useCallback(() => persist({ mode: 'active', welcomed: false }), [persist]);

  const index = facts && saved ? currentStep(facts, saved.welcomed) : null;
  const step = index === null ? null : STEPS[index];

  // A hidden tour pops back up when the member finishes a step.
  const lastIndex = useRef<number | null>(null);
  useEffect(() => {
    if (index === null) return;
    if (lastIndex.current !== null && index > lastIndex.current && saved?.mode === 'hidden') persist({ ...saved, mode: 'active' });
    lastIndex.current = index;
  }, [index, saved, persist]);
  const wantTab = saved?.mode === 'active' && step?.tab ? step.tab : null;
  const value = useMemo(() => ({ register, restart, wantTab }), [register, restart, wantTab]);
  const show = running && !!step && !!saved && index !== null && !QUIET.test(pathname);

  return (
    <Ctx.Provider value={value}>
      <View style={{ flex: 1 }}>
      {children}
      {show ? (
        <TourOverlay index={index} mode={saved.mode} targets={targets.current} pathname={pathname}
          onNext={() => persist({ ...saved, welcomed: true })}
          onHide={() => persist({ ...saved, mode: 'hidden' })}
          onOpen={() => persist({ ...saved, mode: 'active' })}
          onFinish={() => persist({ mode: 'done', welcomed: true })} />
      ) : null}
      </View>
    </Ctx.Provider>
  );
}

/** Wrap an element a tour step points at. */
export function TourTarget({ id, children, style }: { id: string; children: React.ReactNode; style?: object }) {
  const { register } = useTour();
  return (
    <View ref={(v) => register(id, v)} collapsable={false} style={style}>
      {children}
    </View>
  );
}

function TourOverlay({ index, mode, targets, pathname, onNext, onHide, onOpen, onFinish }: {
  index: number; mode: Mode; targets: Map<string, View>; pathname: string;
  onNext: () => void; onHide: () => void; onOpen: () => void; onFinish: () => void;
}) {
  const colors = useColors();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const step = STEPS[index];
  const last = index === STEPS.length - 1;
  const [box, setBox] = useState<Box | null>(null);
  const prev = useRef(index);

  // A buzz when a step completes.
  useEffect(() => {
    if (index > prev.current) void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    prev.current = index;
  }, [index]);

  // Follow the target as the page scrolls (re-measured twice a second).
  useEffect(() => {
    setBox(null);
    if (mode !== 'active' || !step.target) return;
    const measure = () => {
      const v = targets.get(step.target!);
      if (!v) return setBox(null);
      v.measureInWindow((x, y, w, h) => setBox(w > 0 && h > 0 && y < height && y + h > 0 ? { x, y, width: w, height: h } : null));
    };
    measure();
    const id = setInterval(measure, 500);
    return () => clearInterval(id);
  }, [mode, step.target, targets, height, pathname]);

  const ring = useSharedValue(0);
  useEffect(() => {
    ring.value = withRepeat(withTiming(1, { duration: 1100 }), -1, true);
  }, [ring]);
  const ringStyle = useAnimatedStyle(() => ({ opacity: 0.55 + ring.value * 0.45, transform: [{ scale: 1 + ring.value * 0.015 }] }));

  if (mode === 'hidden') {
    return (
      <Pressable onPress={onOpen} style={[styles.pill, { bottom: insets.bottom + 72, backgroundColor: colors.primary }]} accessibilityRole="button" accessibilityLabel="Open the getting-started tour">
        <Ionicons name="compass-outline" size={16} color="#fff" />
        <Text style={styles.pillText}>{stepLabel(index)}</Text>
      </Pressable>
    );
  }

  const onScreen = step.href ? pathname === step.href : true;
  const go = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    if (step.href) router.push(step.href);
  };
  const pad = 6;

  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      {box ? (
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          {/* Four dim panels around the spotlight; taps pass through to the app. */}
          <View style={[styles.dim, { top: 0, left: 0, right: 0, height: Math.max(0, box.y - pad) }]} />
          <View style={[styles.dim, { top: box.y + box.height + pad, left: 0, right: 0, bottom: 0 }]} />
          <View style={[styles.dim, { top: box.y - pad, left: 0, width: Math.max(0, box.x - pad), height: box.height + pad * 2 }]} />
          <View style={[styles.dim, { top: box.y - pad, left: box.x + box.width + pad, right: 0, height: box.height + pad * 2 }]} />
          <Animated.View style={[styles.ring, { borderColor: colors.primary, top: box.y - pad, left: box.x - pad, width: box.width + pad * 2, height: box.height + pad * 2 }, ringStyle]} />
        </View>
      ) : null}
      <Animated.View key={step.id} entering={FadeInDown.springify().damping(16)} exiting={FadeOutDown}
        style={[styles.card, { bottom: insets.bottom + 12, backgroundColor: colors.card, borderColor: colors.primary, maxWidth: Math.min(width - 24, 520) }]}
        accessibilityLiveRegion="polite">
        <View style={styles.dots}>
          {STEPS.slice(0, -1).map((s, i) => (
            <View key={s.id} style={[styles.dot, { backgroundColor: i < index || last ? '#7AE2AA' : i === index ? colors.primary : colors.border, width: i === index && !last ? 18 : 6 }]} />
          ))}
        </View>
        <View style={styles.headRow}>
          <Text style={[styles.label, { color: colors.mutedForeground }]}>{stepLabel(index).toUpperCase()}</Text>
          {!last ? (
            <Pressable onPress={onHide} hitSlop={10} accessibilityRole="button" accessibilityLabel="Hide the tour">
              <Ionicons name="remove-outline" size={18} color={colors.mutedForeground} />
            </Pressable>
          ) : null}
        </View>
        <Text style={[styles.title, { color: colors.foreground }]}>{last ? `${step.title} 🎉` : step.title}</Text>
        <Text style={[styles.body, { color: colors.mutedForeground }]}>{step.body}</Text>
        {!last && onScreen && step.target && !box ? (
          <Text style={[styles.hint, { color: colors.mutedForeground }]}>Scroll to the glowing box.</Text>
        ) : null}
        <View style={styles.btnRow}>
          {step.id === 'welcome' ? (
            <>
              <TourBtn label="Skip tour" onPress={onFinish} />
              <TourBtn label="Let's go" primary onPress={onNext} />
            </>
          ) : last ? (
            <>
              {!onScreen ? <TourBtn label="See Bot World" onPress={go} /> : null}
              <TourBtn label="Finish" primary onPress={onFinish} />
            </>
          ) : (
            <>
              <TourBtn label="Skip tour" onPress={onFinish} />
              {!onScreen ? <TourBtn label="Take me there" primary onPress={go} /> : <TourBtn label="Got it" primary onPress={onHide} />}
            </>
          )}
        </View>
      </Animated.View>
    </View>
  );
}

function TourBtn({ label, primary, onPress }: { label: string; primary?: boolean; onPress: () => void }) {
  const colors = useColors();
  return (
    <Pressable onPress={onPress} hitSlop={6} accessibilityRole="button"
      style={({ pressed }) => [styles.btn, primary ? { backgroundColor: colors.primary, borderColor: colors.primary } : { borderColor: colors.border }, pressed && { opacity: 0.7 }]}>
      <Text style={[styles.btnText, { color: primary ? '#fff' : colors.foreground }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  dim: { position: 'absolute', backgroundColor: 'rgba(0,0,0,0.55)' },
  ring: { position: 'absolute', borderWidth: 2, borderRadius: 14 },
  card: { position: 'absolute', left: 12, right: 12, borderWidth: 1, borderRadius: 16, padding: 14, shadowColor: '#000', shadowOpacity: 0.4, shadowRadius: 16, shadowOffset: { width: 0, height: 8 }, elevation: 12 },
  dots: { flexDirection: 'row', gap: 4, marginBottom: 8 },
  dot: { height: 6, borderRadius: 3 },
  headRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  label: { fontSize: 10, letterSpacing: 1.2, fontFamily: 'Inter_600SemiBold' },
  title: { fontSize: 17, fontFamily: 'Inter_700Bold', marginTop: 4 },
  body: { fontSize: 13, lineHeight: 19, marginTop: 4 },
  hint: { fontSize: 12, marginTop: 6, fontStyle: 'italic' },
  btnRow: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 12 },
  btn: { borderWidth: 1, borderRadius: 10, paddingVertical: 8, paddingHorizontal: 14 },
  btnText: { fontSize: 13, fontFamily: 'Inter_600SemiBold' },
  pill: { position: 'absolute', right: 16, flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: 20, paddingVertical: 8, paddingHorizontal: 12, elevation: 8 },
  pillText: { color: '#fff', fontSize: 12, fontFamily: 'Inter_600SemiBold' },
});
