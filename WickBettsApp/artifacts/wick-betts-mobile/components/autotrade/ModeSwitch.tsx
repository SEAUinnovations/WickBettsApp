// The one DEMO ↔ LIVE switch for both bots, pinned at the top of the screen.
// It glows green in DEMO and pulses orange-red in LIVE. Going LIVE is a
// press-and-hold (a ring fills for ~1.2s), so real money can't be switched
// on by a stray tap; going back to DEMO is a single tap.
import React, { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Pressable, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { s, type Api } from './shared';

export interface ReadinessCheck {
  key: string;
  label: string;
  value: string;
  done: boolean;
  progress: number;
}
interface SideStatus {
  ready: boolean;
  reason: string | null;
  /** Track-record bubbles; LIVE stays locked until all are met. */
  checks?: ReadinessCheck[];
  recordReady?: boolean;
}
export interface ModeStatus {
  mode: 'demo' | 'live';
  futures: SideStatus;
  crypto: SideStatus;
  /** Options (Robinhood): the paper record of the horizon closest to unlocking. */
  options?: SideStatus & {
    horizon?: '0dte' | 'day' | 'swing';
    horizons?: Array<{ horizon: '0dte' | 'day' | 'swing'; ready: boolean; met: number; of: number; lanes?: { paper: number; proven: number } | null }>;
    /** The lab's heartbeat: is it scanning for paper trades? */
    lab?: { configured: boolean; keyCheck: string | null; scansToday: number; lastScanAt: number | null; lastError: string | null };
  };
  anyReady: boolean;
  accounts: { live: number; demo: number; liveOn: number; demoOn: number };
  cryptoOn: boolean;
}

const DEMO = '#34D399';
const LIVE = '#FF5A36';
const HOLD_MS = 1200;

export function ModeSwitch({ status, api, onChanged, fixes }: { status: ModeStatus | null; api: Api; onChanged: () => void; fixes?: React.ReactNode }) {
  const colors = useColors();
  const glow = useRef(new Animated.Value(0)).current;
  const hold = useRef(new Animated.Value(0)).current;
  const knob = useRef(new Animated.Value(0)).current;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const live = status?.mode === 'live';
  const color = live ? LIVE : DEMO;

  useEffect(() => {
    Animated.spring(knob, { toValue: live ? 1 : 0, useNativeDriver: false, friction: 7 }).start();
  }, [live, knob]);

  // Breathing glow: slow in DEMO, faster in LIVE.
  useEffect(() => {
    glow.setValue(0);
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(glow, { toValue: 1, duration: live ? 700 : 1600, easing: Easing.inOut(Easing.sin), useNativeDriver: false }),
        Animated.timing(glow, { toValue: 0, duration: live ? 700 : 1600, easing: Easing.inOut(Easing.sin), useNativeDriver: false }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [live, glow]);

  const set = async (mode: 'demo' | 'live') => {
    setBusy(true);
    setError('');
    try {
      await api('/mode', 'POST', mode === 'live' ? { mode, confirm: 'LIVE' } : { mode });
      void Haptics.notificationAsync(mode === 'live' ? Haptics.NotificationFeedbackType.Warning : Haptics.NotificationFeedbackType.Success);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not switch.');
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setBusy(false);
    }
  };

  const holdAnim = useRef<Animated.CompositeAnimation | null>(null);
  const startHold = () => {
    if (live || busy || !status) return;
    if (!status.anyReady) {
      setError('LIVE is locked: finish one of the steps below first.');
      return;
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    holdAnim.current = Animated.timing(hold, { toValue: 1, duration: HOLD_MS, easing: Easing.linear, useNativeDriver: false });
    holdAnim.current.start(({ finished }) => {
      if (finished) void set('live');
      hold.setValue(0);
    });
  };
  const endHold = () => {
    holdAnim.current?.stop();
    Animated.timing(hold, { toValue: 0, duration: 150, useNativeDriver: false }).start();
  };

  const shadowRadius = glow.interpolate({ inputRange: [0, 1], outputRange: [6, live ? 22 : 14] });
  const shadowOpacity = glow.interpolate({ inputRange: [0, 1], outputRange: [0.35, 0.95] });
  const fillWidth = hold.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] });
  const knobLeft = knob.interpolate({ inputRange: [0, 1], outputRange: ['0%', '50%'] });

  const futuresLine = status
    ? live
      ? status.futures.ready
        ? `Futures: ${status.accounts.liveOn} live account${status.accounts.liveOn === 1 ? '' : 's'} trading`
        : `Futures idle: ${status.futures.reason}`
      : `Futures: ${status.accounts.demoOn} demo account${status.accounts.demoOn === 1 ? '' : 's'} trading`
    : '';
  const cryptoLine = status
    ? live
      ? status.crypto.ready
        ? `Crypto: ${status.cryptoOn ? 'real SOL' : 'ready (bot off)'}`
        : `Crypto idle: ${status.crypto.reason}`
      : `Crypto: ${status.cryptoOn ? 'paper trading' : 'paper (bot off)'}`
    : '';

  return (
    <View style={{ marginBottom: 16 }}>
      <Animated.View
        style={{
          borderRadius: 999,
          borderWidth: 1.5,
          borderColor: color,
          backgroundColor: colors.card,
          shadowColor: color,
          shadowOffset: { width: 0, height: 0 },
          shadowRadius,
          shadowOpacity,
          elevation: 10,
        }}
      >
        <View style={{ flexDirection: 'row', height: 54, borderRadius: 999, overflow: 'hidden' }}>
          {/* sliding knob */}
          <Animated.View style={{ position: 'absolute', top: 4, bottom: 4, left: knobLeft, width: '50%', paddingHorizontal: 4 }}>
            <Animated.View style={{ flex: 1, borderRadius: 999, backgroundColor: color, opacity: glow.interpolate({ inputRange: [0, 1], outputRange: [0.75, 1] }) }} />
          </Animated.View>
          <Pressable style={{ flex: 1, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 6 }}
            onPress={() => (live && !busy ? void set('demo') : undefined)} accessibilityRole="button" accessibilityLabel="Switch to demo">
            <Ionicons name="flask-outline" size={16} color={live ? colors.mutedForeground : '#05140E'} />
            <Text style={{ fontFamily: 'Inter_700Bold', letterSpacing: 2, color: live ? colors.mutedForeground : '#05140E' }}>DEMO</Text>
          </Pressable>
          <Pressable style={{ flex: 1, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 6 }}
            onPressIn={startHold} onPressOut={endHold} accessibilityRole="button" accessibilityLabel="Press and hold to go live">
            {!live ? (
              <Animated.View style={{ position: 'absolute', left: 6, top: 6, bottom: 6, width: fillWidth, maxWidth: '94%', borderRadius: 999, backgroundColor: 'rgba(255,90,54,0.35)' }} />
            ) : null}
            <Ionicons name="flash" size={16} color={live ? '#1A0500' : status?.anyReady ? LIVE : colors.mutedForeground} />
            <Text style={{ fontFamily: 'Inter_700Bold', letterSpacing: 2, color: live ? '#1A0500' : status?.anyReady ? LIVE : colors.mutedForeground }}>
              {busy ? '…' : 'LIVE'}
            </Text>
          </Pressable>
        </View>
      </Animated.View>
      <Text style={[s.small, { color: colors.mutedForeground, textAlign: 'center', marginTop: 8 }]}>
        {live ? 'REAL MONEY · tap DEMO to stop live trading' : status?.anyReady ? 'Press and hold LIVE to trade real money' : 'LIVE unlocks when the demo/paper record fills every bubble below, then a live account or bot wallet is set up'}
      </Text>
      {status ? (
        <Text style={[s.small, { color: live ? LIVE : colors.mutedForeground, textAlign: 'center' }]}>{futuresLine} · {cryptoLine}</Text>
      ) : null}
      {error ? <Text style={[s.error, { color: colors.destructive, textAlign: 'center' }]}>{error}</Text> : null}
      {!live && status && (!status.futures.ready || !status.crypto.ready || (status.options && !status.options.ready)) ? (
        <View style={{ marginTop: 10 }}>
          <Text style={[s.section, { color: colors.mutedForeground, marginTop: 0 }]}>TO UNLOCK LIVE</Text>
          <Side id="futures" title="Futures (GenesisFX) · demo record" side={status.futures} />
          <Side id="crypto" title="Crypto · paper record" side={status.crypto} />
          {status.options ? (
            <Side
              id="options"
              title={`Options (Robinhood) · paper record · ${HORIZON_NAME[status.options.horizon ?? '0dte']}`}
              side={status.options}
              sub={optionsSub(status.options)}
            />
          ) : null}
          {/* Setup steps only once a side's record has earned it. */}
          {(status.futures.recordReady && !status.futures.ready) || (status.crypto.recordReady && !status.crypto.ready) ? fixes : null}
        </View>
      ) : null}
    </View>
  );
}

/** Plain-language next step for each lock reason. */
function fixText(reason: string | null): string {
  if (!reason) return '';
  if (/record not proven/.test(reason)) return reason;
  if (/no live GenesisFX/.test(reason)) return 'Connect your GenesisFX LIVE login under "Connect account" below (pick Live).';
  if (/AUTOTRADE_ALLOW_LIVE/.test(reason)) return 'Real-money futures is switched off on the server: set AUTOTRADE_ALLOW_LIVE=true in Railway.';
  if (/no bot wallet/.test(reason)) return 'Tap "Create bot wallet" below, then send SOL to its address.';
  if (/CRYPTO_ALLOW_LIVE/.test(reason)) return 'Real-SOL trading is switched off on the server: set CRYPTO_ALLOW_LIVE=true in Railway.';
  return reason;
}

const HORIZON_NAME = { '0dte': '0DTE', day: 'Day', swing: 'Swing' } as const;

/** Per horizon: standards met and lanes on paper / proven; then whether the lab is scanning today. */
function optionsSub(o: NonNullable<ModeStatus['options']>): string | undefined {
  const parts = (o.horizons ?? []).map(
    (h) => `${HORIZON_NAME[h.horizon]} ${h.ready ? 'ready' : `${h.met}/${h.of}`}${h.lanes ? ` (${h.lanes.paper} on paper, ${h.lanes.proven} proven)` : ''}`,
  );
  const lab = o.lab;
  if (lab) {
    if (!lab.configured) parts.push('Lab off: add the Alpaca paper keys in Railway');
    else if (lab.keyCheck && /refused|unreachable/.test(lab.keyCheck)) parts.push(`Lab keys: ${lab.keyCheck}`);
    else if (lab.lastScanAt) {
      const t = new Date(lab.lastScanAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      parts.push(`Lab: ${lab.scansToday} scans today, last ${t}${lab.lastError ? ` · error: ${lab.lastError}` : ''}`);
    } else parts.push('Lab: no scan yet today (scans run 9:55 AM–4 PM ET on weekdays)');
  }
  return parts.length ? parts.join(' · ') : undefined;
}

/**
 * One side: a row of bubbles that fill as each track-record check is met, then
 * the setup step. Tap the title to minimize it: the bubbles fold away from
 * right to left into the row's summary (remembered on this device).
 */
function Side({ id, title, side, sub }: { id: string; title: string; side: SideStatus; sub?: string }) {
  const colors = useColors();
  const checks = side.checks ?? [];
  const met = checks.filter((c) => c.done).length;
  const [open, setOpen] = useState(true);
  const [shown, setShown] = useState(true);
  const k = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    AsyncStorage.getItem(`unlock.row.${id}`).then((v) => {
      if (v === '0') {
        setOpen(false);
        setShown(false);
        k.setValue(0);
      }
    }).catch(() => undefined);
  }, [id, k]);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    void AsyncStorage.setItem(`unlock.row.${id}`, next ? '1' : '0').catch(() => undefined);
    if (next) setShown(true);
    Animated.timing(k, { toValue: next ? 1 : 0, duration: 260, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start(() => {
      if (!next) setShown(false);
    });
  };
  return (
    <View style={{ marginTop: 8 }}>
      <Pressable onPress={toggle} style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 6 }} accessibilityRole="button" accessibilityState={{ expanded: open }}>
        <Ionicons name={open ? 'chevron-back' : 'chevron-forward'} size={13} color={colors.mutedForeground} />
        <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold', flex: 1 }]} numberOfLines={1}>{title}</Text>
        {!open && checks.length ? (
          <View style={{ flexDirection: 'row', gap: 2 }}>
            {checks.map((c) => <View key={c.key} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.done ? DEMO : colors.border }} />)}
          </View>
        ) : null}
        <Text style={[s.small, { color: side.ready ? DEMO : colors.mutedForeground }]}>{side.ready ? 'READY' : checks.length ? `${met}/${checks.length}` : ''}</Text>
      </Pressable>
      {sub && open ? <Text style={[s.small, { color: colors.mutedForeground }]}>{sub}</Text> : null}
      {checks.length && shown ? (
        // Folds toward the left edge: scale from the left, fading as it goes.
        <Animated.View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 6, opacity: k, transform: [{ scaleX: k }], transformOrigin: 'left' }}>
          {checks.map((c) => (
            <Bubble key={c.key} check={c} />
          ))}
        </Animated.View>
      ) : null}
      {!open || side.recordReady === false || side.ready ? null : (
        <Step done={false} title="Last step" detail={fixText(side.reason)} />
      )}
    </View>
  );
}

function Bubble({ check }: { check: ReadinessCheck }) {
  const colors = useColors();
  const size = 38;
  const fill = Math.round(Math.max(0, Math.min(1, check.progress)) * size);
  return (
    <View style={{ width: 74, alignItems: 'center' }} accessibilityLabel={`${check.label}: ${check.value}${check.done ? ', met' : ''}`}>
      <View style={{ width: size, height: size, borderRadius: size / 2, overflow: 'hidden', borderWidth: 2, borderColor: check.done ? DEMO : colors.border, backgroundColor: 'rgba(148,163,184,0.08)', justifyContent: 'flex-end' }}>
        <View style={{ height: fill, backgroundColor: check.done ? DEMO : 'rgba(52,211,153,0.35)' }} />
        <View style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' }}>
          {check.done ? <Ionicons name="checkmark" size={18} color="#05140E" /> : <Text style={{ color: colors.foreground, fontSize: 9, fontFamily: 'Inter_700Bold' }}>{Math.round(check.progress * 100)}%</Text>}
        </View>
      </View>
      <Text style={{ color: colors.foreground, fontSize: 9, textAlign: 'center', marginTop: 3 }} numberOfLines={2}>{check.label}</Text>
      <Text style={{ color: colors.mutedForeground, fontSize: 9, textAlign: 'center' }} numberOfLines={1}>{check.value}</Text>
    </View>
  );
}

function Step({ done, title, detail }: { done: boolean; title: string; detail: string }) {
  const colors = useColors();
  return (
    <View style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-start', marginTop: 6 }}>
      <Ionicons name={done ? 'checkmark-circle' : 'ellipse-outline'} size={16} color={done ? DEMO : colors.mutedForeground} style={{ marginTop: 1 }} />
      <View style={{ flex: 1 }}>
        <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]}>{title}</Text>
        <Text style={[s.small, { color: colors.mutedForeground }]}>{detail}</Text>
      </View>
    </View>
  );
}
