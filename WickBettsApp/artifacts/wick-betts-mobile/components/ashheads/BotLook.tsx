// The member bot's look. Free bots are plain: a rounded head, simple eyes and
// mouth, and a plain top, in two colors from a short palette. That's all the
// free customizer offers. A member who holds an ASHHEAD sees it instead.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
import { Card } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { s as ui } from '@/components/autotrade/shared';
import { useMemberApi } from '@/components/members/api';
import { lookBus, type Look, type PaletteColor } from './api';

export function PlainBot({ head, top, size = 140 }: { head: string; top: string; size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 100 100" accessibilityLabel="Plain bot">
      <Path d="M18 100 C18 76 30 68 50 68 C70 68 82 76 82 100 Z" fill={top} />
      <Rect x="20" y="14" width="60" height="50" rx="18" fill={head} />
      <Circle cx="38" cy="37" r="7" fill="#FFFFFF" />
      <Circle cx="62" cy="37" r="7" fill="#FFFFFF" />
      <Circle cx="39" cy="38" r="3.2" fill="#111111" />
      <Circle cx="63" cy="38" r="3.2" fill="#111111" />
      <Path d="M40 52 Q50 58 60 52" stroke="#111111" strokeWidth="3" strokeLinecap="round" fill="none" />
    </Svg>
  );
}

function Swatches({ palette, value, onPick, label }: { palette: PaletteColor[]; value: string; onPick: (k: string) => void; label: string }) {
  const colors = useColors();
  return (
    <View style={{ marginTop: 8 }}>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <View style={styles.swatches}>
        {palette.map((c) => (
          <Pressable
            key={c.key}
            onPress={() => onPick(c.key)}
            accessibilityRole="button"
            accessibilityLabel={`${label} ${c.key}`}
            accessibilityState={{ selected: c.key === value }}
            style={[styles.swatch, { backgroundColor: c.hex, borderColor: c.key === value ? colors.primary : colors.border, borderWidth: c.key === value ? 3 : 1 }]}
          />
        ))}
      </View>
    </View>
  );
}

export function BotLookCard() {
  const colors = useColors();
  const memberApi = useMemberApi();
  const apiRef = useRef(memberApi);
  apiRef.current = memberApi;
  const api = useCallback(<T,>(path: string, method?: string, body?: unknown) => apiRef.current<T>(path, method, body), []);
  const router = useRouter();
  const [look, setLook] = useState<Look | null>(null);
  const [editing, setEditing] = useState(false);
  const [msg, setMsg] = useState('');

  const load = useCallback(() => api<Look>('/ashheads/look').then(setLook).catch(() => undefined), [api]);
  useEffect(() => {
    void load();
  }, [load]);

  if (!look) return null;
  const hex = (k: string) => look.palette.find((p) => p.key === k)?.hex ?? '#888888';

  const save = async (next: { head: string; top: string }) => {
    setLook({ ...look, plain: next });
    try {
      await api('/ashheads/look', 'PUT', next);
      lookBus.emit();
      setMsg('');
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not save');
    }
  };

  return (
    <Card style={{ marginTop: 12 }}>
      <View style={styles.row}>
        {look.ashhead?.image ? (
          <Image source={{ uri: look.ashhead.image }} style={styles.art} contentFit="cover" accessibilityLabel={look.ashhead.name} />
        ) : (
          <View style={[styles.art, { backgroundColor: colors.secondary, alignItems: 'center', justifyContent: 'center' }]}>
            <PlainBot head={hex(look.plain.head)} top={hex(look.plain.top)} size={120} />
          </View>
        )}
        <View style={{ flex: 1 }}>
          <Text style={[ui.cardTitle, { color: colors.foreground }]}>{look.ashhead ? look.ashhead.name : 'Your bot'}</Text>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>
            {look.ashhead
              ? 'Your ASHHEAD is on your bot while it stays in your linked wallet. Looks never change how the bot trades.'
              : 'Plain bots come in two colors. Looks never change how the bot trades.'}
          </Text>
          <View style={[ui.btnRow, { marginTop: 8 }]}>
            {!look.ashhead ? (
              <Pressable onPress={() => setEditing(!editing)} accessibilityRole="button">
                <Text style={[styles.link, { color: colors.primary }]}>{editing ? 'Done' : 'Change colors'}</Text>
              </Pressable>
            ) : null}
            {Platform.OS === 'web' ? (
              <Pressable onPress={() => router.push('/ashheads')} accessibilityRole="button">
                <Text style={[styles.link, { color: colors.primary }]}>{look.ashhead ? 'My ASHHEADS' : 'ASHHEADS'}</Text>
              </Pressable>
            ) : look.ashhead ? (
              <Pressable onPress={() => router.push('/ashheads')} accessibilityRole="button">
                <Text style={[styles.link, { color: colors.primary }]}>My ASHHEADS</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>
      {editing && !look.ashhead ? (
        <>
          <Swatches palette={look.palette} value={look.plain.head} label="Head" onPick={(k) => save({ ...look.plain, head: k })} />
          <Swatches palette={look.palette} value={look.plain.top} label="Top" onPick={(k) => save({ ...look.plain, top: k })} />
        </>
      ) : null}
      {msg ? <Text style={ui.warn}>{msg}</Text> : null}
    </Card>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: 14, alignItems: 'center' },
  art: { width: 120, height: 120, borderRadius: 16, overflow: 'hidden' },
  swatches: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  swatch: { width: 30, height: 30, borderRadius: 15 },
  link: { fontSize: 13, fontFamily: 'Inter_600SemiBold' },
});
