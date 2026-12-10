// A section of the admin screen that can be minimized. The open/closed state
// is remembered per section on this device.
import React, { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useColors } from '@/hooks/useColors';
import { onOpenSection, setSectionPosition } from './sectionBus';

const KEY = (id: string) => `autotrade.section.${id}`;

export function Collapsible({ id, title, summary, summaryColor, defaultOpen = true, children }: {
  id: string;
  title: string;
  /** Shown next to the title, mainly useful when minimized. */
  summary?: string | null;
  summaryColor?: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const colors = useColors();
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => {
    let alive = true;
    AsyncStorage.getItem(KEY(id))
      .then((v) => {
        if (alive && (v === '0' || v === '1')) setOpen(v === '1');
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [id]);
  // The setup guide can open this section ("Open copy trading").
  useEffect(
    () =>
      onOpenSection((target) => {
        if (target !== id) return;
        setOpen(true);
        void AsyncStorage.setItem(KEY(id), '1').catch(() => undefined);
      }),
    [id],
  );
  const toggle = () => {
    setOpen((o) => {
      void AsyncStorage.setItem(KEY(id), o ? '0' : '1').catch(() => undefined);
      return !o;
    });
  };
  return (
    <View style={{ marginBottom: open ? 4 : 10 }} onLayout={(e) => setSectionPosition(id, e.nativeEvent.layout.y)}>
      <Pressable onPress={toggle} accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={`${open ? 'Minimize' : 'Expand'} ${title}`} hitSlop={6}
        style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6, paddingHorizontal: 4, opacity: pressed ? 0.6 : 1, borderBottomWidth: open ? 0 : 1, borderBottomColor: colors.border })}>
        <Ionicons name={open ? 'chevron-down' : 'chevron-forward'} size={15} color={colors.mutedForeground} />
        <Text style={{ flex: 1, color: colors.mutedForeground, fontSize: 11, fontFamily: 'Inter_700Bold', letterSpacing: 1 }} numberOfLines={1}>{title.toUpperCase()}</Text>
        {summary ? <Text style={{ color: summaryColor ?? colors.mutedForeground, fontSize: 12, fontFamily: 'Inter_600SemiBold' }} numberOfLines={1}>{summary}</Text> : null}
      </Pressable>
      {open ? children : null}
    </View>
  );
}
