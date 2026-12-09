// Live-unlock checklist for the options bot: per horizon (0DTE, day trade,
// swing), the paper record on Alpaca against the standards it must meet before
// real-money (Robinhood) entries are allowed.

import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { GREEN, ORANGE, s as ui, type Api } from './shared';

export type Horizon = '0dte' | 'day' | 'swing';
export interface ReadinessCheck { key: string; label: string; need: string; have: string; ok: boolean }
export interface Readiness { horizon: Horizon; ready: boolean; checks: ReadinessCheck[]; summary: string; progress: number }

const NAME: Record<Horizon, string> = { '0dte': '0DTE (priority)', day: 'Day trades', swing: 'Swings' };

export function LiveReadinessView({ readiness }: { readiness: Record<Horizon, Readiness> | null | undefined }) {
  const colors = useColors();
  const [open, setOpen] = useState<Horizon | null>(null);
  if (!readiness) return <Text style={[ui.small, { color: colors.mutedForeground }]}>Live unlock: waiting for the options lab's paper record (add the Alpaca paper keys to start it).</Text>;
  return (
    <View style={{ marginTop: 6 }}>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground }]}>LIVE UNLOCK · PAPER RECORD VS STANDARDS</Text>
      {(['0dte', 'day', 'swing'] as Horizon[]).map((h) => {
        const r = readiness[h];
        if (!r) return null;
        const passed = r.checks.filter((c) => c.ok).length;
        return (
          <View key={h} style={{ borderWidth: 1, borderColor: r.ready ? GREEN : colors.border, borderRadius: 10, padding: 8, marginTop: 6 }}>
            <Pressable onPress={() => setOpen(open === h ? null : h)}>
              <Text style={[ui.small, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>
                <Text style={{ color: r.ready ? GREEN : ORANGE }}>{r.ready ? 'LIVE UNLOCKED' : 'LOCKED'}</Text> · {NAME[h]} · {passed}/{r.checks.length} standards met
              </Text>
              <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.border, marginTop: 4, overflow: 'hidden' }}>
                <View style={{ width: `${Math.round(r.progress * 100)}%`, height: 4, backgroundColor: r.ready ? GREEN : ORANGE }} />
              </View>
            </Pressable>
            {open === h
              ? r.checks.map((c) => (
                  <Text key={c.key} style={[ui.small, { color: c.ok ? GREEN : colors.mutedForeground }]}>
                    {c.ok ? '✓' : '○'} {c.label}: {c.have} (needs {c.need})
                  </Text>
                ))
              : <Text style={[ui.small, { color: colors.mutedForeground }]}>{r.summary}</Text>}
          </View>
        );
      })}
    </View>
  );
}

/** The live-unlock locks, loaded on their own (admin API), for the top of the Options bot section. */
export function OptionsLocks({ adminApi }: { adminApi: Api }) {
  const colors = useColors();
  const [r, setR] = useState<Record<Horizon, Readiness> | null | undefined>(undefined);
  const load = useCallback(() => adminApi<{ readiness: Record<Horizon, Readiness> | null }>('/options-lab').then((x) => setR(x.readiness)).catch(() => setR(null)), [adminApi]);
  useEffect(() => {
    void load();
    const h = setInterval(() => void load(), 60_000);
    return () => clearInterval(h);
  }, [load]);
  if (r === undefined) return <Text style={[ui.small, { color: colors.mutedForeground }]}>Checking the live unlocks…</Text>;
  return (
    <View style={{ marginBottom: 10 }}>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        Real money (Robinhood) stays locked per horizon until the last 7 days of paper trading meet every standard. The $500 practice reset doesn't touch this record.
      </Text>
      <LiveReadinessView readiness={r} />
    </View>
  );
}
