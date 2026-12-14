// The mail (opened from Bot World's mail truck or mailbox): the top brief, then
// every top story with its thumbnail; breaking stories get a banner over Bot
// World. Server: GET /api/news/mail. The alerts switch is the user's
// notifyNews setting (PATCH /api/auth/notifications), the same one in Settings.

import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { useCallback, useEffect, useState } from 'react';
import { Image, Linking, Platform, Pressable, ScrollView, Switch, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '@/context/AuthContext';
import { API_BASE } from '@/lib/apiUrl';
import { useActive } from '@/hooks/useActive';

export interface Story {
  id: string;
  headline: string;
  source: string;
  url: string;
  publishedAt: string;
  category: string;
  summary: string;
  imageUrl: string | null;
  breaking: boolean;
}
export interface MailData {
  brief: { title: string; text: string; at: number; points: string[] } | null;
  stories: Story[];
  breaking: Story[];
}

const READ_KEY = 'botworld.mail.read';
const SEEN_BREAKING_KEY = 'botworld.breaking.seen';

/** The mail, refreshed every 5 minutes. `locked` = this user has no plan with news. */
export function useMail(enabled = true) {
  const active = useActive();
  const { getToken } = useAuth();
  const [mail, setMail] = useState<MailData | null>(null);
  const [locked, setLocked] = useState(false);
  const [readId, setReadId] = useState<string | null>(null);
  const [seenBreaking, setSeenBreaking] = useState<string[]>([]);
  useEffect(() => {
    AsyncStorage.getItem(READ_KEY).then(setReadId).catch(() => undefined);
    AsyncStorage.getItem(SEEN_BREAKING_KEY).then((v) => setSeenBreaking(v ? (JSON.parse(v) as string[]) : [])).catch(() => undefined);
  }, []);
  const load = useCallback(async () => {
    try {
      const token = await getToken();
      const res = await fetch(`${API_BASE}/news/mail`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (res.status === 401 || res.status === 403) {
        setLocked(true);
        return;
      }
      if (!res.ok) return;
      setLocked(false);
      setMail((await res.json()) as MailData);
    } catch {
      /* keep the last mail */
    }
  }, [getToken]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    if (!enabled) return;
    void load();
    const id = setInterval(() => void load(), 5 * 60_000);
    return () => clearInterval(id);
  }, [enabled, load, active]);

  const newest = mail?.stories[0]?.id ?? null;
  const unread = !!newest && newest !== readId;
  const markRead = () => {
    if (!newest) return;
    setReadId(newest);
    void AsyncStorage.setItem(READ_KEY, newest).catch(() => undefined);
  };
  const freshBreaking = (mail?.breaking ?? []).filter((s) => !seenBreaking.includes(s.id));
  const dismissBreaking = (id: string) => {
    const next = [...seenBreaking, id].slice(-100);
    setSeenBreaking(next);
    void AsyncStorage.setItem(SEEN_BREAKING_KEY, JSON.stringify(next)).catch(() => undefined);
  };
  return { mail, locked, unread, markRead, breaking: (mail?.breaking.length ?? 0) > 0, freshBreaking, dismissBreaking, reload: load };
}

const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};

/** Red banner over Bot World for a breaking story you haven't dismissed. */
export function BreakingBanner({ story, onOpen, onDismiss }: { story: Story; onOpen: () => void; onDismiss: () => void }) {
  return (
    <Pressable onPress={onOpen} accessibilityRole="button" accessibilityLabel={`Breaking news: ${story.headline}`}
      style={{ position: 'absolute', left: 8, right: 56, top: 8, flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: 12, padding: 8, backgroundColor: 'rgba(127,29,29,0.95)', borderWidth: 1, borderColor: '#F87171' }}>
      {story.imageUrl ? <Image source={{ uri: story.imageUrl }} style={{ width: 54, height: 40, borderRadius: 6, backgroundColor: '#450A0A' }} /> : null}
      <View style={{ flex: 1 }}>
        <Text style={{ color: '#FECACA', fontFamily: 'Inter_700Bold', fontSize: 10, letterSpacing: 1 }}>● BREAKING · {story.source} · {ago(story.publishedAt)}</Text>
        <Text style={{ color: '#FFFFFF', fontFamily: 'Inter_700Bold', fontSize: 13 }} numberOfLines={2}>{story.headline}</Text>
      </View>
      <Pressable onPress={onDismiss} hitSlop={10} accessibilityLabel="Dismiss breaking news">
        <Ionicons name="close" size={18} color="#FECACA" />
      </Pressable>
    </Pressable>
  );
}

/** The opened mail: brief, then every top story. `extra` = the admin's market paper (context + analyst). */
export function MailPanel({ mail, locked, extra, onClose }: { mail: MailData | null; locked: boolean; extra?: React.ReactNode; onClose: () => void }) {
  const { user, getToken, updateNotificationPrefs } = useAuth();
  const [alerts, setAlerts] = useState<boolean>(!!user?.notifyNews);
  const [alertMsg, setAlertMsg] = useState('');
  useEffect(() => setAlerts(!!user?.notifyNews), [user?.notifyNews]);
  const toggleAlerts = async (v: boolean) => {
    setAlerts(v);
    setAlertMsg('');
    try {
      const token = await getToken();
      const res = await fetch(`${API_BASE}/auth/notifications`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ notifyNews: v }),
      });
      if (!res.ok) throw new Error('Could not save');
      updateNotificationPrefs({ notifyNews: v });
      setAlertMsg(v ? 'You\'ll get a notification for breaking news.' : 'Breaking news notifications off.');
    } catch {
      setAlerts(!v);
      setAlertMsg('Could not save. Try again.');
    }
  };
  const serif = Platform.OS === 'ios' ? 'Georgia' : 'serif';
  return (
    <ScrollView style={{ position: 'absolute', left: 8, right: 8, top: 8, bottom: 8, borderRadius: 12, backgroundColor: '#F4F1EA' }} contentContainerStyle={{ padding: 12 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', borderBottomWidth: 2, borderBottomColor: '#111827', paddingBottom: 6 }}>
        <Ionicons name="mail-open-outline" size={22} color="#1D4ED8" />
        <View style={{ flex: 1, marginLeft: 8 }}>
          <Text style={{ color: '#111827', fontFamily: serif, fontSize: 22, fontWeight: '800' }}>Today's mail</Text>
          <Text style={{ color: '#4B5563', fontSize: 11 }}>{new Date().toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })} · the top brief, then every top story</Text>
        </View>
        <Pressable onPress={onClose} hitSlop={8} accessibilityLabel="Close mail"><Ionicons name="close" size={20} color="#111827" /></Pressable>
      </View>

      <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 8, padding: 8, borderRadius: 8, backgroundColor: '#E7E2D6' }}>
        <Ionicons name="notifications-outline" size={16} color="#111827" />
        <Text style={{ flex: 1, color: '#111827', fontSize: 12, marginLeft: 6 }}>Notify me about breaking news</Text>
        <Switch value={alerts} onValueChange={(v) => void toggleAlerts(v)} accessibilityLabel="Breaking news notifications" />
      </View>
      {alertMsg ? <Text style={{ color: '#4B5563', fontSize: 11, marginTop: 4 }}>{alertMsg}</Text> : null}

      {locked ? (
        <Text style={{ color: '#7F1D1D', fontSize: 13, marginTop: 10 }}>The news is part of a WickBetts plan. Start Membership or higher to get the mail.</Text>
      ) : !mail ? (
        <Text style={{ color: '#4B5563', fontSize: 13, marginTop: 10 }}>The mail truck is on its way…</Text>
      ) : (
        <>
          {mail.brief ? (
            <View style={{ marginTop: 10, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: '#111827' }}>
              <Text style={{ color: '#1D4ED8', fontSize: 11, fontWeight: '700', letterSpacing: 1 }}>{mail.brief.title.toUpperCase()}</Text>
              <Text style={{ color: '#111827', fontFamily: serif, fontSize: 16, marginTop: 4 }}>{mail.brief.text}</Text>
              {mail.brief.points.map((p) => <Text key={p} style={{ color: '#374151', fontSize: 12, marginTop: 3 }}>• {p}</Text>)}
            </View>
          ) : null}
          {extra ? <View style={{ marginTop: 10, borderRadius: 10, overflow: 'hidden', backgroundColor: '#0B0A12', padding: 6 }}>{extra}</View> : null}

          <Text style={{ color: '#111827', fontFamily: serif, fontSize: 18, fontWeight: '800', marginTop: 14 }}>Top stories</Text>
          {mail.stories.map((s) => (
            <Pressable key={s.id} onPress={() => void Linking.openURL(s.url)} accessibilityRole="link"
              style={{ flexDirection: 'row', gap: 10, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#D6D0C4' }}>
              {s.imageUrl ? <Image source={{ uri: s.imageUrl }} style={{ width: 84, height: 62, borderRadius: 6, backgroundColor: '#D6D0C4' }} /> : null}
              <View style={{ flex: 1 }}>
                <Text style={{ color: s.breaking ? '#B91C1C' : '#6B7280', fontSize: 10, fontWeight: '700' }}>
                  {s.breaking ? '● BREAKING · ' : ''}{s.source} · {s.category} · {ago(s.publishedAt)}
                </Text>
                <Text style={{ color: '#111827', fontFamily: serif, fontSize: 15, fontWeight: '700' }}>{s.headline}</Text>
                {s.summary ? <Text style={{ color: '#374151', fontSize: 12, marginTop: 2 }} numberOfLines={3}>{s.summary}</Text> : null}
              </View>
            </Pressable>
          ))}
        </>
      )}
    </ScrollView>
  );
}
