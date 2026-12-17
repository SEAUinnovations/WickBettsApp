// Admin: Auto Trader subscribers, live from Stripe (status, tier, trial end, renewal, MRR).
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { API_BASE } from '@/lib/apiUrl';
import { SignupFunnel } from '@/components/admin/SignupFunnel';

interface Row {
  subscriptionId: string;
  email: string | null;
  name: string | null;
  status: string;
  tier: string | null;
  interval: 'month' | 'year' | null;
  amountCents: number;
  currency: string;
  trialEnd: string | null;
  renewsAt: string | null;
  cancelAtPeriodEnd: boolean;
  createdAt: string;
}
interface Summary { total: number; active: number; trialing: number; pastDue: number; cancelling: number; mrrCents: number; trialMrrCents: number }

type Filter = 'all' | 'active' | 'trialing' | 'past_due' | 'canceled';
const FILTERS: { key: Filter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'active', label: 'Paying' },
  { key: 'trialing', label: 'Trial' },
  { key: 'past_due', label: 'Past due' },
  { key: 'canceled', label: 'Ended' },
];
const TONE: Record<string, 'green' | 'purple' | 'orange' | 'muted'> = { active: 'green', trialing: 'purple', past_due: 'orange', unpaid: 'orange' };
const TIER: Record<string, string> = { standalone: 'Standalone', membership: 'Membership', signals: 'Signals' };

const money = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { maximumFractionDigits: cents % 100 ? 2 : 0 })}`;
const date = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—');

export default function AdminSubscribersScreen() {
  const router = useRouter();
  const colors = useColors();
  const { getToken, user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [rows, setRows] = useState<Row[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [configured, setConfigured] = useState(true);
  const [filter, setFilter] = useState<Filter>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const token = await getToken();
      const res = await fetch(`${API_BASE}/admin/autotrader-subscribers`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (!res.ok) throw new Error('Could not load subscribers.');
      const json = (await res.json()) as { configured: boolean; rows: Row[]; summary: Summary };
      setRows(json.rows ?? []);
      setSummary(json.summary);
      setConfigured(json.configured);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load subscribers.');
    } finally {
      setLoading(false);
    }
  }, [getToken]);

  useEffect(() => {
    if (isAdmin) void load();
  }, [isAdmin, load]);

  const shown = useMemo(
    () => rows.filter((r) => filter === 'all' || r.status === filter || (filter === 'past_due' && r.status === 'unpaid') || (filter === 'canceled' && (r.status === 'canceled' || r.status === 'incomplete_expired'))),
    [rows, filter],
  );
  const back = () => (router.canGoBack() ? router.back() : router.replace('/(tabs)'));

  if (!isAdmin) {
    return (
      <View style={[styles.root, styles.gate, { backgroundColor: colors.background }]}>
        <Ionicons name="shield-outline" size={30} color={colors.mutedForeground} />
        <Text style={[styles.title, { color: colors.foreground, fontSize: 17 }]}>Admin only</Text>
        <Pressable onPress={back} style={[styles.chip, { borderColor: colors.border }]} accessibilityRole="button">
          <Text style={{ color: colors.primary }}>Go back</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <ScrollView contentContainerStyle={styles.content} refreshControl={<RefreshControl refreshing={false} onRefresh={() => void load()} />}>
        <View style={styles.topBar}>
          <Pressable onPress={back} style={styles.backButton} accessibilityRole="button" accessibilityLabel="Back">
            <Ionicons name="arrow-back" size={21} color={colors.foreground} />
          </Pressable>
          <View style={{ flex: 1 }}>
            <Text style={[styles.eyebrow, { color: colors.primary }]}>WICK BETTS / ADMIN</Text>
            <Text style={[styles.title, { color: colors.foreground }]}>Auto Trader subscribers</Text>
          </View>
        </View>

        <SignupFunnel />

        {!configured ? <Text style={[styles.note, { color: colors.mutedForeground }]}>Stripe isn't configured in this environment.</Text> : null}
        {error ? <Text style={[styles.note, { color: colors.destructive }]}>{error}</Text> : null}

        {summary ? (
          <View style={styles.stats}>
            <Stat label="MRR" value={money(summary.mrrCents)} />
            <Stat label="If trials convert" value={`+${money(summary.trialMrrCents)}`} />
            <Stat label="Paying" value={String(summary.active)} />
            <Stat label="On trial" value={String(summary.trialing)} />
            <Stat label="Past due" value={String(summary.pastDue)} warn={summary.pastDue > 0} />
            <Stat label="Cancelling" value={String(summary.cancelling)} />
          </View>
        ) : null}

        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingVertical: 10 }}>
          {FILTERS.map((f) => (
            <Pressable key={f.key} onPress={() => setFilter(f.key)} accessibilityRole="button" accessibilityState={{ selected: filter === f.key }}
              style={[styles.chip, { borderColor: filter === f.key ? colors.primary : colors.border, backgroundColor: filter === f.key ? colors.secondary : 'transparent' }]}>
              <Text style={{ color: filter === f.key ? colors.primary : colors.mutedForeground, fontFamily: 'Inter_600SemiBold', fontSize: 12 }}>{f.label}</Text>
            </Pressable>
          ))}
        </ScrollView>

        {loading ? (
          <ActivityIndicator style={{ marginTop: 30 }} color={colors.primary} />
        ) : shown.length === 0 ? (
          <Card><Text style={[styles.note, { color: colors.mutedForeground }]}>No subscribers here yet.</Text></Card>
        ) : (
          shown.map((r) => (
            <Card key={r.subscriptionId} style={{ marginBottom: 10 }}>
              <View style={styles.rowTop}>
                <Text style={[styles.name, { color: colors.foreground }]} numberOfLines={1}>{r.name ?? r.email ?? 'Not linked to a member'}</Text>
                <Tag tone={TONE[r.status] ?? 'muted'}>{r.cancelAtPeriodEnd && (r.status === 'active' || r.status === 'trialing') ? 'CANCELLING' : r.status.replace('_', ' ').toUpperCase()}</Tag>
              </View>
              {r.name && r.email ? <Text style={[styles.meta, { color: colors.mutedForeground }]} numberOfLines={1}>{r.email}</Text> : null}
              <Text style={[styles.meta, { color: colors.foreground, marginTop: 4 }]}>
                {TIER[r.tier ?? ''] ?? 'Auto Trader'} · {money(r.amountCents)}/{r.interval === 'year' ? 'yr' : 'mo'}
              </Text>
              <Text style={[styles.meta, { color: colors.mutedForeground }]}>
                {r.status === 'trialing' && r.trialEnd ? `Trial ends ${date(r.trialEnd)}` : r.cancelAtPeriodEnd ? `Ends ${date(r.renewsAt)}` : `Renews ${date(r.renewsAt)}`} · since {date(r.createdAt)}
              </Text>
            </Card>
          ))
        )}
      </ScrollView>
    </View>
  );
}

function Stat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  const colors = useColors();
  return (
    <View style={[styles.stat, { borderColor: colors.border }]}>
      <Text style={[styles.statValue, { color: warn ? colors.destructive : colors.foreground }]} numberOfLines={1} adjustsFontSizeToFit>{value}</Text>
      <Text style={[styles.meta, { color: colors.mutedForeground }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: 16, paddingTop: 25, paddingBottom: 50, width: '100%', maxWidth: 760, alignSelf: 'center' },
  topBar: { minHeight: 60, flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 12 },
  backButton: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  eyebrow: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1.5, marginBottom: 4 },
  title: { fontSize: 24, fontFamily: 'Inter_700Bold', letterSpacing: -0.5 },
  note: { fontSize: 12, fontFamily: 'Inter_400Regular', marginBottom: 8 },
  stats: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  stat: { flexBasis: '31%', flexGrow: 1, minWidth: 100, borderWidth: 1, borderRadius: 12, padding: 10 },
  statValue: { fontSize: 18, fontFamily: 'Inter_700Bold' },
  chip: { borderWidth: 1, borderRadius: 18, paddingHorizontal: 14, minHeight: 36, justifyContent: 'center' },
  rowTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  name: { flex: 1, fontSize: 14, fontFamily: 'Inter_700Bold' },
  meta: { fontSize: 11, fontFamily: 'Inter_400Regular', marginTop: 2 },
  gate: { alignItems: 'center', justifyContent: 'center', gap: 12, padding: 32 },
});
