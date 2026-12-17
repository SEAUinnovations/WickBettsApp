// Admin: where new members stop on the way to their first approved order
// (GET /admin/signup-funnel). Each bar is the share of sign-ups that reached the step.
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { Card } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { API_BASE } from '@/lib/apiUrl';

interface Row { key: string; label: string; count: number; pctOfSignups: number; pctOfPrevious: number }
const RANGES: { days: number | null; label: string }[] = [
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
  { days: null, label: 'All time' },
];

export function SignupFunnel() {
  const colors = useColors();
  const { getToken } = useAuth();
  const [days, setDays] = useState<number | null>(30);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [drop, setDrop] = useState<string | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const token = await getToken();
      const res = await fetch(`${API_BASE}/admin/signup-funnel${days ? `?days=${days}` : ''}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (!res.ok) throw new Error('Could not load the sign-up funnel.');
      const json = (await res.json()) as { rows: Row[]; biggestDrop: string | null };
      setRows(json.rows);
      setDrop(json.biggestDrop);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the sign-up funnel.');
    }
  }, [getToken, days]);

  useEffect(() => {
    setRows(null);
    void load();
  }, [load]);

  return (
    <Card style={{ marginBottom: 14 }}>
      <Text style={[styles.title, { color: colors.foreground }]}>Sign-up funnel</Text>
      <Text style={[styles.note, { color: colors.mutedForeground }]}>Members who signed up in the period, and how many reached each step.</Text>
      <View style={styles.ranges}>
        {RANGES.map((r) => {
          const on = r.days === days;
          return (
            <Pressable key={r.label} onPress={() => setDays(r.days)} accessibilityRole="button" accessibilityState={{ selected: on }}
              style={[styles.chip, { borderColor: on ? colors.primary : colors.border, backgroundColor: on ? colors.secondary : 'transparent' }]}>
              <Text style={{ color: on ? colors.primary : colors.mutedForeground, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>{r.label}</Text>
            </Pressable>
          );
        })}
      </View>
      {error ? <Text style={[styles.note, { color: colors.destructive }]}>{error}</Text> : null}
      {!rows && !error ? <ActivityIndicator color={colors.primary} style={{ marginVertical: 12 }} /> : null}
      {rows?.map((r, i) => {
        const worst = r.key === drop;
        return (
          <View key={r.key} style={styles.row} accessibilityLabel={`${r.label}: ${r.count}, ${r.pctOfSignups}% of sign-ups`}>
            <View style={styles.rowHead}>
              <Text style={[styles.label, { color: colors.foreground }]}>{r.label}</Text>
              <Text style={[styles.count, { color: colors.foreground }]}>{r.count}</Text>
            </View>
            <View style={[styles.track, { backgroundColor: colors.secondary }]}>
              <View style={[styles.fill, { width: `${Math.max(r.pctOfSignups, r.count ? 2 : 0)}%`, backgroundColor: worst ? colors.destructive : colors.primary }]} />
            </View>
            <Text style={[styles.meta, { color: worst ? colors.destructive : colors.mutedForeground }]}>
              {i === 0 ? '100% of sign-ups' : `${r.pctOfSignups}% of sign-ups · ${r.pctOfPrevious}% of the step before`}
              {worst ? ' · most people stop here' : ''}
            </Text>
          </View>
        );
      })}
    </Card>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 15, fontFamily: 'Inter_700Bold' },
  note: { fontSize: 12, marginTop: 4 },
  ranges: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10, marginBottom: 4 },
  chip: { borderWidth: 1, borderRadius: 14, paddingVertical: 5, paddingHorizontal: 10 },
  row: { marginTop: 10 },
  rowHead: { flexDirection: 'row', justifyContent: 'space-between' },
  label: { fontSize: 13, fontFamily: 'Inter_600SemiBold' },
  count: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  track: { height: 8, borderRadius: 4, marginTop: 4, overflow: 'hidden' },
  fill: { height: 8, borderRadius: 4 },
  meta: { fontSize: 11, marginTop: 3 },
});
