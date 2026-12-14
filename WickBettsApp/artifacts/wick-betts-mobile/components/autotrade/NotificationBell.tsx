// The bell at the top of the auto-trader screen: everything worth knowing
// from the last 3 days (orders, closes, suggestions, goal requests, halts,
// errors, pump.fun buys/sells, analyst reports), with an unread count.
// Alert delivery settings (push / email, test) live at the bottom of the sheet.
import React, { useCallback, useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useColors } from '@/hooks/useColors';
import { AlertsCard } from './AlertsCard';
import { GREEN, ORANGE, fmtTime, s, type Api, type Overview } from './shared';
import { useActive } from '@/hooks/useActive';

interface Note {
  id: string;
  at: number;
  source: 'futures' | 'crypto' | 'analyst' | 'options';
  kind: string;
  level: 'info' | 'warning' | 'critical' | 'good';
  title: string;
  body: string;
}

const SEEN_KEY = 'autotrade:notifications:seen';
const ICON: Record<Note['source'], keyof typeof Ionicons.glyphMap> = { futures: 'trending-up', crypto: 'flash', analyst: 'sparkles', options: 'git-branch' };

export function NotificationBell({ api, alerts, busy }: { api: Api; alerts: Overview['alerts'] | null; busy: string | null }) {
  const active = useActive();
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Note[]>([]);
  const [seen, setSeen] = useState(0);

  useEffect(() => {
    AsyncStorage.getItem(SEEN_KEY)
      .then((v) => setSeen(Number(v) || 0))
      .catch(() => undefined);
  }, []);

  const load = useCallback(async () => {
    try {
      const r = await api<{ items: Note[] }>('/notifications');
      setItems(r.items);
    } catch {
      /* keep last */
    }
  }, [api]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [load, active]);

  const unread = items.filter((n) => n.at > seen).length;
  const markSeen = () => {
    const now = Date.now();
    setSeen(now);
    AsyncStorage.setItem(SEEN_KEY, String(now)).catch(() => undefined);
  };
  const tone = (l: Note['level']) => (l === 'critical' ? colors.destructive : l === 'warning' ? ORANGE : l === 'good' ? GREEN : colors.primary);

  return (
    <>
      <Pressable
        onPress={() => {
          setOpen(true);
          void load();
        }}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={unread ? `Notifications, ${unread} unread` : 'Notifications'}
        style={{ width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: colors.border }}>
        <Ionicons name={unread ? 'notifications' : 'notifications-outline'} size={20} color={unread ? colors.primary : colors.foreground} />
        {unread ? (
          <View style={{ position: 'absolute', top: -2, right: -2, minWidth: 18, height: 18, borderRadius: 9, paddingHorizontal: 4, backgroundColor: colors.destructive, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: '#fff', fontSize: 10, fontFamily: 'Inter_700Bold' }}>{unread > 99 ? '99+' : unread}</Text>
          </View>
        ) : null}
      </Pressable>

      <Modal
        visible={open}
        animationType="slide"
        transparent
        onRequestClose={() => {
          markSeen();
          setOpen(false);
        }}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' }}>
          <View style={{ maxHeight: '88%', borderTopLeftRadius: 18, borderTopRightRadius: 18, backgroundColor: colors.background, padding: 16, borderWidth: 1, borderColor: colors.border }}>
            <View style={[s.rowBetween, { marginBottom: 8 }]}>
              <Text style={[s.cardTitle, { color: colors.foreground }]}>Notifications</Text>
              <Pressable
                onPress={() => {
                  markSeen();
                  setOpen(false);
                }}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Close notifications">
                <Ionicons name="close" size={22} color={colors.foreground} />
              </Pressable>
            </View>
            <ScrollView keyboardShouldPersistTaps="handled">
              {items.length === 0 ? <Text style={[s.small, { color: colors.mutedForeground }]}>Nothing in the last 3 days.</Text> : null}
              {items.map((n) => (
                <View key={n.id} style={{ flexDirection: 'row', gap: 10, paddingVertical: 9, borderBottomWidth: 1, borderBottomColor: colors.border, opacity: n.at > seen ? 1 : 0.75 }}>
                  <Ionicons name={ICON[n.source]} size={16} color={tone(n.level)} style={{ marginTop: 2 }} />
                  <View style={{ flex: 1 }}>
                    <View style={s.rowBetween}>
                      <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13, flex: 1 }} numberOfLines={1}>
                        {n.at > seen ? '● ' : ''}
                        {n.title}
                      </Text>
                      <Text style={[s.small, { color: colors.mutedForeground }]}>{fmtTime(n.at)}</Text>
                    </View>
                    <Text style={[s.small, { color: colors.mutedForeground, marginTop: 2 }]} numberOfLines={4}>
                      {n.body}
                    </Text>
                  </View>
                </View>
              ))}
              {alerts ? (
                <View style={{ marginTop: 14 }}>
                  <AlertsCard status={alerts} api={api} busy={busy} />
                </View>
              ) : null}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}
