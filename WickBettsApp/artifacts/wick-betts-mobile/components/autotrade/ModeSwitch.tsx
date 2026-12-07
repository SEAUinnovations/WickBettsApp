// The one DEMO ↔ LIVE switch for both bots, pinned at the top of the screen.
// It glows green in DEMO and pulses orange-red in LIVE. Going LIVE is a
// press-and-hold (a ring fills for ~1.2s), so real money can't be switched
// on by a stray tap; going back to DEMO is a single tap.
import React, { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Pressable, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { s, type Api } from './shared';

export interface ModeStatus {
  mode: 'demo' | 'live';
  futures: { ready: boolean; reason: string | null };
  crypto: { ready: boolean; reason: string | null };
  anyReady: boolean;
  accounts: { live: number; demo: number; liveOn: number; demoOn: number };
  cryptoOn: boolean;
}

const DEMO = '#34D399';
const LIVE = '#FF5A36';
const HOLD_MS = 1200;

export function ModeSwitch({ status, api, onChanged }: { status: ModeStatus | null; api: Api; onChanged: () => void }) {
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
      setError(`LIVE is locked. Futures: ${status.futures.reason}. Crypto: ${status.crypto.reason}.`);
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
        {live ? 'REAL MONEY · tap DEMO to stop live trading' : status?.anyReady ? 'Press and hold LIVE to trade real money' : 'LIVE unlocks once a live account or bot wallet is set up'}
      </Text>
      {status ? (
        <Text style={[s.small, { color: live ? LIVE : colors.mutedForeground, textAlign: 'center' }]}>{futuresLine} · {cryptoLine}</Text>
      ) : null}
      {error ? <Text style={[s.error, { color: colors.destructive, textAlign: 'center' }]}>{error}</Text> : null}
    </View>
  );
}
