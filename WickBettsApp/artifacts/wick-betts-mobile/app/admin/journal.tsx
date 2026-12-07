// Admin trade journal: a month calendar with green days (made money) and red
// days (lost money) across both bots. Tap a day for every trade closed that
// day: why it was taken, the grade, P&L, the review and what to do next.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { API_BASE } from '@/lib/apiUrl';
import { Chips, s as ui } from '@/components/autotrade/shared';

type Grade = 'A' | 'B' | 'C' | 'D' | 'F';
interface Entry {
  id: string;
  source: 'genesisfx' | 'pumpfun';
  account: string;
  live: boolean;
  symbol: string;
  name: string;
  side: 'long' | 'short';
  playbook: string | null;
  openedAt: string;
  closedAt: string;
  holdMinutes: number;
  entry: number;
  exit: number | null;
  stop: number | null;
  target: number | null;
  r: number | null;
  pnlUsd: number | null;
  pnlNative: number | null;
  pnlUnit: string;
  exitReason: string;
  estimated: boolean;
  why: string[];
  grade: Grade;
  review: string[];
  next: string;
}
interface Journal {
  tz: string;
  entries: Entry[];
  days: Record<string, { pnlUsd: number; trades: number; wins: number }>;
  totals: { trades: number; wins: number; pnlUsd: number; grades: Record<Grade, number> };
}

const GREEN = '#22C55E';
const RED = '#EF4444';
const GRADE_COLOR: Record<Grade, string> = { A: '#22C55E', B: '#84CC16', C: '#EAB308', D: '#F97316', F: '#EF4444' };
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const usd = (n: number | null) => (n === null || !Number.isFinite(n) ? '—' : `${n >= 0 ? '+' : '−'}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const compactUsd = (n: number) => (Math.abs(n) >= 1000 ? `${n >= 0 ? '+' : '−'}$${(Math.abs(n) / 1000).toFixed(1)}k` : `${n >= 0 ? '+' : '−'}$${Math.abs(n).toFixed(0)}`);
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const price = (n: number | null) => (n === null ? '—' : Math.abs(n) < 0.001 ? n.toExponential(3) : n.toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) >= 100 ? 2 : 5 }));

export default function AdminJournalScreen() {
  const router = useRouter();
  const colors = useColors();
  const { getToken, user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const tz = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Chicago', []);
  const [month, setMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const [data, setData] = useState<Journal | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [day, setDay] = useState<string>(() => ymd(new Date()));
  const [source, setSource] = useState<'all' | 'genesisfx' | 'pumpfun'>('all');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const from = new Date(month.getFullYear(), month.getMonth(), 1);
      const to = new Date(month.getFullYear(), month.getMonth() + 1, 1);
      const token = await getToken();
      const res = await fetch(`${API_BASE}/admin/journal?from=${from.toISOString()}&to=${to.toISOString()}&tz=${encodeURIComponent(tz)}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const json = (await res.json().catch(() => ({}))) as Journal & { error?: string };
      if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
      setData(json);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the journal');
    } finally {
      setLoading(false);
    }
  }, [getToken, month, tz]);

  useEffect(() => {
    if (!isAdmin) return;
    void load();
    const id = setInterval(() => void load(), 60_000);
    return () => clearInterval(id);
  }, [isAdmin, load]);

  // Filter by bot, and recompute day totals for the filter.
  const entries = (data?.entries ?? []).filter((e) => source === 'all' || e.source === source);
  const days = useMemo(() => {
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    const out: Record<string, { pnl: number; trades: number; wins: number }> = {};
    for (const e of entries) {
      const k = f.format(new Date(e.closedAt));
      const cur = (out[k] ??= { pnl: 0, trades: 0, wins: 0 });
      cur.trades++;
      cur.pnl += e.pnlUsd ?? 0;
      if ((e.pnlUsd ?? e.r ?? 0) > 0) cur.wins++;
    }
    return out;
  }, [entries, tz]);
  const dayEntries = useMemo(() => {
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    return entries.filter((e) => f.format(new Date(e.closedAt)) === day);
  }, [entries, day, tz]);

  if (!isAdmin) {
    return (
      <View style={[styles.root, { backgroundColor: colors.background, alignItems: 'center', justifyContent: 'center' }]}>
        <Text style={{ color: colors.foreground }}>Admin only</Text>
      </View>
    );
  }

  // Calendar grid
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells: Array<Date | null> = [...Array(first.getDay()).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => new Date(month.getFullYear(), month.getMonth(), i + 1))];
  while (cells.length % 7) cells.push(null);
  const monthPnl = Object.values(days).reduce((a, d) => a + d.pnl, 0);
  const monthTrades = entries.length;
  const monthWins = entries.filter((e) => (e.pnlUsd ?? e.r ?? 0) > 0).length;
  const greenDays = Object.values(days).filter((d) => d.pnl > 0).length;
  const redDays = Object.values(days).filter((d) => d.pnl < 0).length;
  const today = ymd(new Date());

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.topBar}>
          <Pressable onPress={() => router.back()} style={styles.back} accessibilityRole="button" accessibilityLabel="Back">
            <Ionicons name="arrow-back" size={21} color={colors.foreground} />
          </Pressable>
          <View style={{ flex: 1 }}>
            <Text style={[styles.eyebrow, { color: colors.primary }]}>WICK BETTS / ADMIN</Text>
            <Text style={[styles.title, { color: colors.foreground }]}>Trade journal</Text>
          </View>
          {loading ? <ActivityIndicator color={colors.primary} /> : null}
        </View>

        <Chips options={['all', 'genesisfx', 'pumpfun'] as const} value={source} onChange={setSource} labels={{ all: 'Both bots', genesisfx: 'GenesisFX', pumpfun: 'pump.fun' }} />

        <Card style={{ marginTop: 10 }}>
          <View style={ui.rowBetween}>
            <Pressable onPress={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))} hitSlop={10} accessibilityLabel="Previous month">
              <Ionicons name="chevron-back" size={20} color={colors.foreground} />
            </Pressable>
            <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 16 }}>
              {month.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
            </Text>
            <Pressable onPress={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))} hitSlop={10} accessibilityLabel="Next month">
              <Ionicons name="chevron-forward" size={20} color={colors.foreground} />
            </Pressable>
          </View>

          <View style={[ui.rowBetween, { marginTop: 8 }]}>
            <Stat label="Month P&L" value={usd(monthPnl)} color={monthPnl >= 0 ? GREEN : RED} />
            <Stat label="Trades" value={String(monthTrades)} />
            <Stat label="Win rate" value={monthTrades ? `${Math.round((monthWins / monthTrades) * 100)}%` : '—'} />
            <Stat label="Days" value={`${greenDays}G / ${redDays}R`} />
          </View>

          <View style={{ flexDirection: 'row', marginTop: 10 }}>
            {WEEKDAYS.map((w) => (
              <Text key={w} style={{ flex: 1, textAlign: 'center', color: colors.mutedForeground, fontSize: 10, fontFamily: 'Inter_600SemiBold' }}>{w}</Text>
            ))}
          </View>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginTop: 4 }}>
            {cells.map((d, i) => {
              if (!d) return <View key={`e${i}`} style={styles.cell} />;
              const k = ymd(d);
              const t = days[k];
              const bg = t ? (t.pnl > 0 ? GREEN : t.pnl < 0 ? RED : colors.mutedForeground) : 'transparent';
              const selected = k === day;
              return (
                <Pressable key={k} onPress={() => setDay(k)} style={styles.cell} accessibilityRole="button"
                  accessibilityLabel={`${d.toDateString()}${t ? `, ${t.trades} trades, ${usd(t.pnl)}` : ', no trades'}`}>
                  <View style={[styles.cellInner, { backgroundColor: t ? `${bg}2E` : 'transparent', borderColor: selected ? colors.primary : t ? bg : colors.border, borderWidth: selected ? 2 : 1 }]}>
                    <Text style={{ color: k === today ? colors.primary : colors.foreground, fontSize: 11, fontFamily: k === today ? 'Inter_700Bold' : 'Inter_500Medium' }}>{d.getDate()}</Text>
                    {t ? (
                      <>
                        <Text style={{ color: bg, fontSize: 10, fontFamily: 'Inter_700Bold' }} numberOfLines={1}>{compactUsd(t.pnl)}</Text>
                        <Text style={{ color: colors.mutedForeground, fontSize: 9 }}>{t.trades} tr</Text>
                      </>
                    ) : null}
                  </View>
                </Pressable>
              );
            })}
          </View>
          {error ? <Text style={[ui.small, { color: RED, marginTop: 8 }]}>{error}</Text> : null}
        </Card>

        <Text style={[ui.section, { color: colors.mutedForeground }]}>
          {new Date(`${day}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' }).toUpperCase()}
          {days[day] ? ` · ${usd(days[day]!.pnl)} · ${days[day]!.wins}/${days[day]!.trades} won` : ''}
        </Text>
        {dayEntries.length === 0 ? (
          <Text style={[ui.small, { color: colors.mutedForeground }]}>No trades closed this day.</Text>
        ) : (
          dayEntries.map((e) => <TradeCard key={e.id} e={e} />)
        )}
      </ScrollView>
    </View>
  );
}

function Stat({ label, value, color }: { label: string; value: string; color?: string }) {
  const colors = useColors();
  return (
    <View style={{ alignItems: 'center', flex: 1 }}>
      <Text style={{ color: color ?? colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 14 }}>{value}</Text>
      <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>{label}</Text>
    </View>
  );
}

function TradeCard({ e }: { e: Entry }) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const up = (e.pnlUsd ?? e.pnlNative ?? e.r ?? 0) > 0;
  const pnlMain = e.pnlUnit === 'SOL' ? `${(e.pnlNative ?? 0) >= 0 ? '+' : '−'}${Math.abs(e.pnlNative ?? 0).toFixed(4)} SOL` : usd(e.pnlNative);
  return (
    <Card style={{ marginTop: 10, borderColor: up ? GREEN : RED, borderWidth: 1 }}>
      <Pressable onPress={() => setOpen((v) => !v)} accessibilityRole="button">
        <View style={ui.rowBetween}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
            <View style={[styles.grade, { backgroundColor: GRADE_COLOR[e.grade] }]}>
              <Text style={{ color: '#0B0F17', fontFamily: 'Inter_700Bold', fontSize: 16 }}>{e.grade}</Text>
            </View>
            <View style={{ flex: 1 }}>
              <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 14 }} numberOfLines={1}>
                {e.side === 'long' ? '▲' : '▼'} {e.symbol} <Text style={{ color: colors.mutedForeground, fontFamily: 'Inter_400Regular', fontSize: 12 }}>{e.playbook ?? ''}</Text>
              </Text>
              <Text style={[ui.small, { color: colors.mutedForeground }]} numberOfLines={1}>
                {e.account} · {new Date(e.closedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · {e.exitReason}
              </Text>
            </View>
          </View>
          <View style={{ alignItems: 'flex-end' }}>
            <Text style={{ color: up ? GREEN : RED, fontFamily: 'Inter_700Bold' }}>{pnlMain}</Text>
            {e.r !== null ? <Text style={{ color: up ? GREEN : RED, fontSize: 11 }}>{e.r >= 0 ? '+' : ''}{e.r.toFixed(2)}R</Text> : null}
          </View>
        </View>

        <Text style={[styles.label, { color: colors.mutedForeground }]}>WHY</Text>
        {(open ? e.why : e.why.slice(0, 1)).map((w, i) => (
          <Text key={i} style={[ui.small, { color: colors.foreground }]} numberOfLines={open ? undefined : 2}>• {w}</Text>
        ))}

        <Text style={[styles.label, { color: colors.mutedForeground }]}>NEXT</Text>
        <Text style={[ui.small, { color: colors.foreground }]}>{e.next}</Text>

        {open ? (
          <>
            <Text style={[styles.label, { color: colors.mutedForeground }]}>REVIEW</Text>
            {e.review.map((r, i) => (
              <Text key={i} style={[ui.small, { color: colors.foreground }]}>• {r}</Text>
            ))}
            <Text style={[styles.label, { color: colors.mutedForeground }]}>LEVELS</Text>
            <Text style={[ui.small, { color: colors.foreground }]}>
              Entry {price(e.entry)} · Exit {price(e.exit)}{e.estimated ? ' (est.)' : ''} · Stop {price(e.stop)} · Target {price(e.target)}
            </Text>
            <Text style={[ui.small, { color: colors.mutedForeground }]}>
              Opened {new Date(e.openedAt).toLocaleString()} · held {e.holdMinutes < 60 ? `${Math.round(e.holdMinutes)} min` : `${(e.holdMinutes / 60).toFixed(1)} h`}
              {e.pnlUnit === 'SOL' && e.pnlUsd !== null ? ` · ≈ ${usd(e.pnlUsd)}` : ''}
            </Text>
          </>
        ) : null}
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 6 }}>
          {e.live ? <Tag tone="orange">LIVE</Tag> : <Tag tone="muted">DEMO</Tag>}
          <Text style={{ color: colors.primary, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>{open ? 'Less' : 'Full review'}</Text>
        </View>
      </Pressable>
    </Card>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: 16, paddingTop: 56, paddingBottom: 60 },
  topBar: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 },
  back: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  eyebrow: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1 },
  title: { fontSize: 22, fontFamily: 'Inter_700Bold' },
  cell: { width: `${100 / 7}%`, aspectRatio: 0.82, padding: 2 },
  cellInner: { flex: 1, borderRadius: 8, alignItems: 'center', justifyContent: 'center', gap: 1 },
  grade: { width: 32, height: 32, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  label: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1, marginTop: 8, marginBottom: 2 },
});
