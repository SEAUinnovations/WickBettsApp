// Admin: greenlight proven pipeline lanes as member templates, withdraw them,
// and grant AI-builder credits. Members copy a template and must review and
// adopt their own copy; withdrawing never touches anyone's copy.
// The admin auto-trader keeps running unchanged and fully automated.
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Btn, Field, Metric, s as ui } from '@/components/autotrade/shared';
import { useMemberApi } from '@/components/members/api';

interface Lane {
  id: string;
  symbol: string;
  playbook: string;
  name: string;
  timeframe: string;
  stage: string;
  stageReason: string | null;
  stats: { trades?: number; winRate?: number; avgR?: number; profitFactor?: number | null } | null;
  template: { id: string; title: string; publishedAt: string } | null;
}

export default function AdminLaneTemplatesScreen() {
  const router = useRouter();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const api = useMemberApi();
  const isAdmin = user?.role === 'admin';
  const [lanes, setLanes] = useState<Lane[] | null>(null);
  const [note, setNote] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [credits, setCredits] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await api<{ lanes: Lane[]; note: string }>('/members/admin/lanes');
      setLanes(r.lanes);
      setNote(r.note);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not load lanes');
    }
  }, [api]);

  useEffect(() => {
    if (isAdmin) void load();
  }, [isAdmin, load]);

  const run = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    try {
      await fn();
      setMsg(done ?? '');
      await load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Failed');
    } finally {
      setBusy(null);
    }
  };

  if (!isAdmin) {
    return (
      <View style={[styles.root, { backgroundColor: colors.background, alignItems: 'center', justifyContent: 'center' }]}>
        <Text style={{ color: colors.foreground }}>Admin only</Text>
      </View>
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: colors.background, paddingTop: insets.top }]}>
      <View style={styles.headerRow}>
        <Pressable onPress={() => (router.canGoBack() ? router.back() : router.replace('/admin/autotrade'))} style={styles.back} accessibilityRole="button" accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={21} color={colors.foreground} />
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text style={[styles.eyebrow, { color: colors.mutedForeground }]}>ADMIN · MEMBER BOTS</Text>
          <Text style={[styles.title, { color: colors.foreground }]}>Lane templates</Text>
        </View>
      </View>
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 60 + insets.bottom }}>
        <Text style={[ui.small, { color: colors.mutedForeground }]}>
          Greenlight a proven lane to show it in the members' template catalog. Members copy it, review every rule and adopt their own copy; they choose their own tickers and approve every order. Withdrawing hides it from the catalog and leaves members' copies alone. Your auto-trader is not affected.
        </Text>
        {note ? <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>{note}</Text> : null}
        {msg ? <Text style={ui.warn}>{msg}</Text> : null}
        {lanes === null ? <ActivityIndicator color={colors.primary} style={{ marginTop: 16 }} /> : null}
        {lanes?.length === 0 ? <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 12 }]}>No active lanes can be greenlit right now.</Text> : null}
        {lanes?.map((l) => (
          <Card key={l.id} style={{ marginTop: 10 }}>
            <View style={ui.rowBetween}>
              <Text style={[ui.cardTitle, { color: colors.foreground }]}>{l.name} · {l.symbol}</Text>
              {l.template ? <Tag tone="green">greenlit</Tag> : <Tag tone="muted">{l.stage}</Tag>}
            </View>
            {l.stageReason ? <Text style={[ui.small, { color: colors.mutedForeground }]}>{l.stageReason}</Text> : null}
            {l.stats ? (
              <View style={styles.metrics}>
                <Metric label="Trades" value={String(l.stats.trades ?? '—')} />
                <Metric label="Win rate" value={l.stats.winRate !== undefined ? `${Math.round(l.stats.winRate * 100)}%` : '—'} />
                <Metric label="Avg" value={l.stats.avgR !== undefined ? `${l.stats.avgR.toFixed(2)}R` : '—'} />
              </View>
            ) : null}
            <View style={ui.btnRow}>
              {l.template ? (
                <Btn label="Withdraw" icon="eye-off-outline" tone="danger" disabled={!!busy}
                  onPress={() => run('w' + l.id, () => api(`/members/admin/templates/${l.template!.id}/withdraw`, 'POST'), 'Withdrawn. Members keep their copies.')} />
              ) : (
                <Btn label="Greenlight as template" icon="checkmark-done-outline" tone="go" disabled={!!busy}
                  onPress={() => run('g' + l.id, () => api('/members/admin/templates', 'POST', { strategyId: l.id }), 'Greenlit. Members can copy it now.')} />
              )}
            </View>
          </Card>
        ))}

        <Text style={[ui.section, { color: colors.mutedForeground }]}>GRANT AI BUILDER CREDITS</Text>
        <Card>
          <Field label="Member email" value={email} onChange={setEmail} kind="email" />
          <Field label="Credits" value={credits} onChange={setCredits} numeric />
          <View style={ui.btnRow}>
            <Btn label="Grant" icon="gift-outline" disabled={!!busy || !email || !credits}
              onPress={() => run('grant', () => api('/members/admin/credits/grant', 'POST', { email, credits: Number(credits), note: 'admin grant' }), 'Credits granted.')} />
          </View>
        </Card>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8 },
  back: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  eyebrow: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1.3 },
  title: { fontSize: 24, fontFamily: 'Inter_700Bold', letterSpacing: -0.5 },
  metrics: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 6 },
});
