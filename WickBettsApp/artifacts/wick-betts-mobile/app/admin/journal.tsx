// Admin trade journal: a month calendar with green days (made money) and red
// days (lost money) across both bots. Tap a day for every trade closed that
// day: why it was taken, the grade, P&L, the review and what to do next.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Linking, Platform, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { API_BASE } from '@/lib/apiUrl';
import { Btn, Chips, EnvToggle, Field, LIVE_RED, s as ui } from '@/components/autotrade/shared';
import { useActive } from '@/hooks/useActive';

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
  lots?: number | null;
  points?: number | null;
  /** Your strategy tag (or the lane's name / "Opened by hand"). */
  strategyTag?: string | null;
  /** Your review: emotion tags, strategy, note (server: services/tradeReview.ts). */
  tradeReview?: { emotions: string[]; strategy: string | null; note: string; reviewedAt: string } | null;
}
type Driver = { tag: string; trades: number; pnlUsd: number };
interface Journal {
  emotionTags?: string[];
  tz: string;
  entries: Entry[];
  days: Record<string, { pnlUsd: number; trades: number; wins: number }>;
  totals: { trades: number; wins: number; pnlUsd: number; grades: Record<Grade, number> };
  /** This month's statistics (broker-dashboard style). */
  stats?: Stats;
  /** All-time statistics per broker account, with deposits / withdrawals. */
  accountStats?: Array<{ accountId: string; account: string; live: boolean; stats: Stats; depositsUsd: number | null; withdrawalsUsd: number | null; cashUsd: number | null; creditUsd: number | null }>;
  /** Deposits, withdrawals and internal transfers (never P&L). */
  cashFlows?: Array<{ id: string; at: string; day: string; account: string; live: boolean; kind: 'deposit' | 'withdrawal'; amount: number; source: 'auto' | 'manual'; note: string | null; waiting: boolean }>;
  /** Daily session review per day, live and demo apart. */
  reviews?: Record<string, { live: SessionReview; demo: SessionReview }>;
  /** Your own note per day. */
  notes?: Record<string, { live: string; demo: string }>;
}
interface SessionReview { date: string; live: boolean; headline: string; pnlUsd: number; trades: number; wins: number; lines: string[]; transfers: string[]; lessons: string[] }
interface Stats {
  totalTrades: number;
  winRate: number;
  profitFactor: number | null;
  totalVolume: number;
  consecutiveWins: number;
  consecutiveLosses: number;
  netProfit: number;
  averageWin: number;
  averageLoss: number;
  riskReward: number | null;
  bestTrade: number;
  worstTrade: number;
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
  const active = useActive();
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
  // DEMO / LIVE calendars kept apart; opens on LIVE once a live account exists (until you pick).
  const [envPick, setEnvPick] = useState<'demo' | 'live' | null>(null);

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
    if (!active) return; // paused while not visible
    if (!isAdmin) return;
    void load();
    const id = setInterval(() => void load(), 60_000);
    return () => clearInterval(id);
  }, [isAdmin, load, active]);

  // Filter by bot, and recompute day totals for the filter.
  const hasLive = (data?.accountStats ?? []).some((a) => a.live) || (data?.entries ?? []).some((e) => e.live);
  const env: 'demo' | 'live' = envPick ?? (hasLive ? 'live' : 'demo');
  // Trading statistics, transfers and the balance follow the side being viewed.
  const envStats = (data?.accountStats ?? []).filter((r) => (env === 'live' ? r.live : !r.live));
  const balRows = envStats.filter((r) => r.cashUsd !== null);
  const balTotal = balRows.reduce((a, r) => a + (r.cashUsd ?? 0), 0);
  const creditTotal = balRows.reduce((a, r) => a + (r.creditUsd ?? 0), 0);
  const entries = (data?.entries ?? []).filter((e) => (source === 'all' || e.source === source) && (env === 'live' ? e.live : !e.live));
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

  const flowDays = new Set((data?.cashFlows ?? []).filter((f) => (env === 'live' ? f.live : !f.live)).map((f) => f.day));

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
          <Pressable onPress={() => (router.canGoBack() ? router.back() : router.replace('/admin/autotrade'))} style={styles.back} accessibilityRole="button" accessibilityLabel="Back">
            <Ionicons name="arrow-back" size={21} color={colors.foreground} />
          </Pressable>
          <View style={{ flex: 1 }}>
            <Text style={[styles.eyebrow, { color: colors.primary }]}>WICK BETTS / ADMIN</Text>
            <Text style={[styles.title, { color: colors.foreground }]}>Trade journal</Text>
          </View>
          {loading ? <ActivityIndicator color={colors.primary} /> : null}
        </View>

        <EnvToggle value={env} onChange={setEnvPick} demoLabel="DEMO · paper" liveLabel="LIVE · real money" />
        <Chips options={['all', 'genesisfx', 'pumpfun'] as const} value={source} onChange={setSource} labels={{ all: 'Both bots', genesisfx: 'GenesisFX', pumpfun: 'pump.fun' }} />

        {/* Current balance of the side being viewed (cash at the broker; trade credit never counted). */}
        {balRows.length ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 14, marginTop: 8, marginBottom: 2 }}>
            <View>
              <Text style={{ color: colors.mutedForeground, fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1 }}>{env === 'live' ? 'LIVE BALANCE' : 'DEMO BALANCE'}</Text>
              <Text style={{ color: env === 'live' ? LIVE_RED : colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 22 }}>${balTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</Text>
            </View>
            {balRows.length > 1 ? balRows.map((r) => (
              <View key={r.accountId} style={{ justifyContent: 'flex-end' }}>
                <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>{r.account}</Text>
                <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 14 }}>${(r.cashUsd ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</Text>
              </View>
            )) : <Text style={{ color: colors.mutedForeground, fontSize: 11, alignSelf: 'flex-end' }}>{balRows[0]!.account} · cash at the broker</Text>}
            {creditTotal > 0 ? (
              <View style={{ justifyContent: 'flex-end' }}>
                <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>Trade credit (fixed, margin only)</Text>
                <Text style={{ color: colors.mutedForeground, fontFamily: 'Inter_700Bold', fontSize: 14 }}>{usd(creditTotal).replace(/^\+/, '')}</Text>
              </View>
            ) : null}
          </View>
        ) : null}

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
            <Stat label="Month trade P&L" value={usd(monthPnl)} color={monthPnl >= 0 ? GREEN : RED} />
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
                    {flowDays.has(k) ? <Ionicons name="swap-horizontal" size={9} color={colors.primary} /> : null}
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
        {envStats.length ? (
          <AccountStatsCard
            key={env}
            rows={envStats}
            call={async (path, method = 'GET', body) => {
              const token = await getToken();
              const res = await fetch(`${API_BASE}/admin/autotrade${path}`, {
                method,
                headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
              });
              const j = (await res.json().catch(() => ({}))) as { error?: string };
              if (!res.ok) throw new Error(j.error ?? 'Could not save');
              return j;
            }}
            onChanged={() => void load()}
          />
        ) : null}

        <Text style={[ui.section, { color: colors.mutedForeground }]}>
          {new Date(`${day}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' }).toUpperCase()}
          {days[day] ? ` · ${usd(days[day]!.pnl)} · ${days[day]!.wins}/${days[day]!.trades} won` : ''}
        </Text>
        <SessionReviewCard
          day={day}
          env={env}
          review={data?.reviews?.[day]?.[env] ?? null}
          flows={(data?.cashFlows ?? []).filter((f) => f.day === day && (env === 'live' ? f.live : !f.live))}
          note={data?.notes?.[day]?.[env] ?? ''}
          save={async (text) => {
            const token = await getToken();
            const res = await fetch(`${API_BASE}/admin/journal/notes`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
              body: JSON.stringify({ date: day, env, text }),
            });
            const j = (await res.json().catch(() => ({}))) as { error?: string };
            if (!res.ok) throw new Error(j.error ?? 'Could not save');
            await load();
          }}
        />
        {dayEntries.length === 0 ? (
          <Text style={[ui.small, { color: colors.mutedForeground }]}>No trades closed this day.</Text>
        ) : (
          dayEntries.map((e) => <TradeCard key={e.id} e={e} tags={data?.emotionTags ?? []} onSaved={load} />)
        )}

        <DriversCard entries={entries} />
        <ExportCsv env={env} month={month} getToken={getToken} />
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

function TradeCard({ e, tags, onSaved }: { e: Entry; tags: string[]; onSaved: () => Promise<void> | void }) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const [reviewing, setReviewing] = useState(false);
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
              <Text style={[ui.small, { color: colors.mutedForeground }]} numberOfLines={1}>
                {e.lots ? `${e.lots} lots · ` : ''}{price(e.entry)} → {price(e.exit)} · SL {price(e.stop)} · TP {price(e.target)}
                {e.points !== null && e.points !== undefined ? ` · ${e.points >= 0 ? '+' : ''}${e.points} pts` : ''} · {e.holdMinutes < 60 ? `${Math.round(e.holdMinutes)}m` : `${(e.holdMinutes / 60).toFixed(1)}h`}
              </Text>
            </View>
          </View>
          <View style={{ alignItems: 'flex-end' }}>
            <Text style={{ color: up ? GREEN : RED, fontFamily: 'Inter_700Bold' }}>{pnlMain}</Text>
            {e.r !== null ? <Text style={{ color: up ? GREEN : RED, fontSize: 11 }}>{e.r >= 0 ? '+' : ''}{e.r.toFixed(2)}R</Text> : null}
          </View>
        </View>

        {e.source === 'genesisfx' ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8, alignItems: 'center' }}>
            {e.tradeReview?.emotions.length ? e.tradeReview.emotions.map((t) => <Tag key={t} tone={/followed|patience|confident/i.test(t) ? 'green' : 'red'}>{t}</Tag>) : <Text style={[ui.small, { color: colors.mutedForeground }]}>Not reviewed</Text>}
            {e.strategyTag ? <Tag tone="muted">{e.strategyTag}</Tag> : null}
            <Pressable onPress={() => setReviewing((v) => !v)} hitSlop={8} accessibilityRole="button">
              <Text style={{ color: colors.primary, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>{reviewing ? 'Close' : e.tradeReview ? 'Edit review' : 'Review'}</Text>
            </Pressable>
          </View>
        ) : null}
        {e.tradeReview?.note ? <Text style={[ui.small, { color: colors.foreground, marginTop: 4 }]}>“{e.tradeReview.note}”</Text> : null}
        {reviewing ? <ReviewEditor e={e} tags={tags} onDone={async () => { setReviewing(false); await onSaved(); }} /> : null}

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
          {e.live ? <Tag tone="red">LIVE</Tag> : <Tag tone="muted">DEMO</Tag>}
          <Text style={{ color: colors.primary, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>{open ? 'Less' : 'Full review'}</Text>
        </View>
      </Pressable>
    </Card>
  );
}

/** Your review of a trade: what drove it (emotion tags), the strategy, a note. */
function ReviewEditor({ e, tags, onDone }: { e: Entry; tags: string[]; onDone: () => Promise<void> | void }) {
  const colors = useColors();
  const { getToken } = useAuth();
  const [picked, setPicked] = useState<string[]>(e.tradeReview?.emotions ?? []);
  const [strategy, setStrategy] = useState(e.tradeReview?.strategy ?? e.strategyTag ?? '');
  const [note, setNote] = useState(e.tradeReview?.note ?? '');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const save = async () => {
    setBusy(true);
    try {
      const token = await getToken();
      const res = await fetch(`${API_BASE}/admin/journal/trades/${e.id}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ emotions: picked, strategy, note }),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(j.error ?? 'Could not save');
      await onDone();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={{ marginTop: 8, borderTopWidth: 1, borderColor: colors.border, paddingTop: 8 }}>
      <Text style={[styles.label, { color: colors.mutedForeground, marginTop: 0 }]}>WHAT DROVE THIS TRADE</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
        {tags.map((t) => {
          const on = picked.includes(t);
          return (
            <Pressable key={t} onPress={() => setPicked((p) => (on ? p.filter((x) => x !== t) : p.length >= 5 ? p : [...p, t]))} accessibilityRole="checkbox" accessibilityState={{ checked: on }}
              style={{ borderWidth: 1, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 5, borderColor: on ? colors.primary : colors.border, backgroundColor: on ? `${colors.primary}22` : 'transparent' }}>
              <Text style={{ color: colors.foreground, fontSize: 12 }}>{t}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text style={[styles.label, { color: colors.mutedForeground }]}>STRATEGY</Text>
      <TextInput value={strategy} onChangeText={setStrategy} maxLength={60} placeholder="e.g. Key-level reversal" placeholderTextColor={colors.mutedForeground}
        style={[ui.input, { color: colors.foreground, borderColor: colors.border }]} />
      <Text style={[styles.label, { color: colors.mutedForeground }]}>NOTE</Text>
      <TextInput value={note} onChangeText={setNote} multiline maxLength={2000} placeholder="What happened, what you'd do differently" placeholderTextColor={colors.mutedForeground}
        style={[ui.input, { color: colors.foreground, borderColor: colors.border, minHeight: 60, textAlignVertical: 'top' }]} />
      <View style={ui.btnRow}>
        <Btn label={busy ? 'Saving…' : 'Save review'} icon="save-outline" tone="go" onPress={() => void save()} disabled={busy} />
      </View>
      {msg ? <Text style={ui.warn}>{msg}</Text> : null}
    </View>
  );
}

/** "What drove your trades": P&L per emotion tag or strategy for this month (like GenesisFX's journal). */
function DriversCard({ entries }: { entries: Entry[] }) {
  const colors = useColors();
  const [by, setBy] = useState<'emotions' | 'strategy'>('emotions');
  const rows = useMemo(() => {
    const m = new Map<string, Driver>();
    for (const e of entries) {
      const tags = by === 'emotions' ? e.tradeReview?.emotions ?? [] : e.strategyTag ? [e.strategyTag] : [];
      for (const t of tags) {
        const r = m.get(t) ?? { tag: t, trades: 0, pnlUsd: 0 };
        r.trades++;
        r.pnlUsd += e.pnlUsd ?? 0;
        m.set(t, r);
      }
    }
    return [...m.values()].sort((a, b) => a.pnlUsd - b.pnlUsd);
  }, [entries, by]);
  const max = Math.max(1, ...rows.map((r) => Math.abs(r.pnlUsd)));
  return (
    <Card style={{ marginTop: 14 }}>
      <View style={ui.rowBetween}>
        <Text style={[ui.cardTitle, { color: colors.foreground }]}>What drove your trades</Text>
        <Chips options={['emotions', 'strategy'] as const} value={by} onChange={setBy} labels={{ emotions: 'Emotions', strategy: 'Strategy' }} />
      </View>
      {rows.length === 0 ? (
        <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>
          {by === 'emotions' ? 'Review your trades (tap Review on a trade) to see which emotions cost or made you money.' : 'No closed trades this month.'}
        </Text>
      ) : null}
      {rows.map((r) => (
        <View key={r.tag} style={{ marginTop: 10 }}>
          <View style={ui.rowBetween}>
            <Text style={[ui.small, { color: colors.foreground }]}>{r.tag} <Text style={{ color: colors.mutedForeground }}>({r.trades} trade{r.trades === 1 ? '' : 's'})</Text></Text>
            <Text style={{ color: r.pnlUsd >= 0 ? GREEN : RED, fontFamily: 'Inter_700Bold', fontSize: 13 }}>{usd(r.pnlUsd)}</Text>
          </View>
          <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.secondary, marginTop: 4, overflow: 'hidden' }}>
            <View style={{ height: 6, width: `${(Math.abs(r.pnlUsd) / max) * 100}%`, backgroundColor: r.pnlUsd >= 0 ? GREEN : RED }} />
          </View>
        </View>
      ))}
    </Card>
  );
}

/** Closed positions with your reviews as CSV: a download on web, the share sheet on phones. */
function ExportCsv({ env, month, getToken }: { env: 'live' | 'demo'; month: Date; getToken: () => Promise<string | null> }) {
  const [msg, setMsg] = useState('');
  const run = async () => {
    try {
      const from = new Date(month.getFullYear(), month.getMonth(), 1);
      const to = new Date(month.getFullYear(), month.getMonth() + 1, 1);
      const token = await getToken();
      const res = await fetch(`${API_BASE}/admin/journal/export.csv?env=${env}&from=${from.toISOString()}&to=${to.toISOString()}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const csv = await res.text();
      const name = `wickbetts-journal-${env}-${ymd(from).slice(0, 7)}.csv`;
      if (Platform.OS === 'web' && typeof document !== 'undefined') {
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        URL.revokeObjectURL(url);
      } else {
        await Share.share({ title: name, message: csv });
      }
      setMsg('');
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Export failed');
    }
  };
  return (
    <View style={[ui.btnRow, { marginTop: 10 }]}>
      <Btn label="Export CSV" icon="download-outline" onPress={() => void run()} />
      {msg ? <Text style={ui.warn}>{msg}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: 16, paddingTop: 56, paddingBottom: 60 },
  topBar: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 },
  back: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  eyebrow: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1 },
  title: { fontSize: 22, fontFamily: 'Inter_700Bold' },
  cell: { width: `${100 / 7}%`, aspectRatio: 0.82, maxHeight: 92, padding: 2 },
  cellInner: { flex: 1, borderRadius: 8, alignItems: 'center', justifyContent: 'center', gap: 1 },
  grade: { width: 32, height: 32, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  label: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1, marginTop: 8, marginBottom: 2 },
});

/** Trading statistics per account (all time), like the broker's dashboard, with deposits / withdrawals. */
type CashFlowRow = { id: string; at: string; kind: 'deposit' | 'withdrawal'; amount: number; source: 'auto' | 'manual'; note: string | null; status: string };

function AccountStatsCard({ rows, call, onChanged }: {
  rows: NonNullable<Journal['accountStats']>;
  call: (path: string, method?: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown) => Promise<any>;
  onChanged: () => void;
}) {
  const colors = useColors();
  const [pick, setPick] = useState(rows.find((r) => r.live)?.accountId ?? rows[0]!.accountId);
  const [edit, setEdit] = useState<{ d: string; w: string } | null>(null);
  const [msg, setMsg] = useState('');
  // Correct a logged entry's amount.
  const [fix, setFix] = useState<{ id: string; amount: string } | null>(null);
  const [flows, setFlows] = useState<CashFlowRow[] | null>(null);
  // The parent passes a new function each render: keep the latest in a ref so the history loads once per account.
  const callRef = React.useRef(call);
  callRef.current = call;
  const loadFlows = useCallback(() => {
    callRef.current(`/accounts/${pick}/cash-flows`).then((j: { rows: CashFlowRow[] }) => setFlows(j.rows ?? [])).catch(() => setFlows([]));
  }, [pick]);
  useEffect(() => { setFlows(null); setFix(null); loadFlows(); }, [loadFlows]);
  // While a logged flow waits for the broker's cash, re-check every 30s and refresh the balances
  // shown elsewhere once it lands.
  const waitingFlow = !!flows?.some((f) => f.status === 'waiting for the cash');
  const onChangedRef = React.useRef(onChanged);
  onChangedRef.current = onChanged;
  useEffect(() => {
    if (!waitingFlow) return;
    const t = setInterval(loadFlows, 30_000);
    return () => { clearInterval(t); onChangedRef.current(); };
  }, [waitingFlow, loadFlows]);
  const r = rows.find((x) => x.accountId === pick) ?? rows[0]!;
  const s = r.stats;
  const plain = (n: number | null) => (n === null ? '—' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  const cells: Array<[string, string, string?]> = [
    ['Total trades', String(s.totalTrades)],
    ['Profit factor', s.profitFactor === null ? '∞' : s.profitFactor.toFixed(2)],
    ['Total volume', s.totalVolume.toFixed(2)],
    ['Consecutive wins', String(s.consecutiveWins)],
    ['Consecutive losses', String(s.consecutiveLosses)],
    ['Net profit', usd(s.netProfit), s.netProfit >= 0 ? GREEN : RED],
    ['Total deposits', plain(r.depositsUsd)],
    ['Win rate', `${(s.winRate * 100).toFixed(2)}%`],
    ['Risk-reward ratio', s.riskReward === null ? '—' : s.riskReward.toFixed(2)],
    ['Average loss', usd(s.averageLoss), s.averageLoss < 0 ? RED : undefined],
    ['Average win', usd(s.averageWin), s.averageWin > 0 ? GREEN : undefined],
    ['Best trade', usd(s.bestTrade), s.bestTrade > 0 ? GREEN : undefined],
    ['Worst trade', usd(s.worstTrade), s.worstTrade < 0 ? RED : undefined],
    ['Total withdrawals', plain(r.withdrawalsUsd)],
  ];
  return (
    <Card style={{ marginTop: 10 }}>
      <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 15 }}>Trading statistics</Text>
      <Chips options={rows.map((x) => x.accountId) as readonly string[]} value={pick} onChange={(v) => { setPick(v); setEdit(null); }}
        labels={Object.fromEntries(rows.map((x) => [x.accountId, `${x.account}${x.live ? ' · LIVE' : ''}`]))} />
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginTop: 6 }}>
        {cells.map(([label, value, color]) => (
          <View key={label} style={{ width: '50%', paddingVertical: 5, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>{label}</Text>
            <Text style={{ color: color ?? colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 14 }}>{value}</Text>
          </View>
        ))}
      </View>
      <Text style={{ color: colors.mutedForeground, fontSize: 11, marginTop: 6 }}>
        All time, from the bot's closed trades. Cash {plain(r.cashUsd)}{r.creditUsd ? ` · trade credit ${plain(r.creditUsd)}` : ''}. Deposits, transfers and withdrawals are done on GenesisFX; the bot reads the balance after and never counts money moved as profit or loss.
      </Text>
      {r.live ? <GenesisFxLinks /> : null}
      {flows && flows.length ? (
        <View style={{ marginTop: 8 }}>
          <Text style={{ color: colors.mutedForeground, fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1 }}>DEPOSITS & WITHDRAWALS</Text>
          {flows.slice(0, 12).map((f) => fix?.id === f.id ? (
            <View key={f.id} style={{ paddingVertical: 4, gap: 6, borderBottomWidth: 1, borderBottomColor: colors.border }}>
              <Field label={`Correct the ${f.kind} amount ($)`} value={fix.amount} numeric onChange={(v) => setFix({ ...fix, amount: v })} />
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <Btn label="Save" icon="save-outline" tone="go" onPress={() => void call(`/accounts/${pick}/cash-flows/${f.id}`, 'PATCH', { amountUsd: Number(fix.amount) }).then(() => { setFix(null); setMsg('Corrected.'); loadFlows(); onChanged(); }).catch((e) => setMsg((e as Error).message))} />
                <Btn label="Remove" icon="trash-outline" onPress={() => void call(`/accounts/${pick}/cash-flows/${f.id}`, 'DELETE').then(() => { setFix(null); setMsg('Removed.'); loadFlows(); onChanged(); }).catch((e) => setMsg((e as Error).message))} />
                <Btn label="Cancel" icon="close" onPress={() => setFix(null)} />
              </View>
            </View>
          ) : (
            <Pressable key={f.id} disabled={f.source !== 'manual'} onPress={() => setFix({ id: f.id, amount: String(f.amount) })} style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4, borderBottomWidth: 1, borderBottomColor: colors.border }}>
              <Text style={{ color: colors.mutedForeground, fontSize: 12, flex: 1 }} numberOfLines={1}>
                {new Date(f.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · {f.source === 'manual' ? 'logged' : 'found'} · {f.status}{f.note ? ` · ${f.note}` : ''}
              </Text>
              <Text style={{ color: f.kind === 'deposit' ? GREEN : RED, fontFamily: 'Inter_700Bold', fontSize: 12 }}>
                {f.kind === 'deposit' ? '+' : '−'}{plain(f.amount)}{f.source === 'manual' ? ' ✎' : ''}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : flows ? <Text style={{ color: colors.mutedForeground, fontSize: 11, marginTop: 6 }}>No deposits or withdrawals logged yet.</Text> : null}
      {!edit ? (
        <Pressable onPress={() => setEdit({ d: r.depositsUsd !== null ? String(r.depositsUsd) : '', w: r.withdrawalsUsd !== null ? String(r.withdrawalsUsd) : '0' })} style={{ marginTop: 6 }}>
          <Text style={{ color: colors.primary, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>Correct the totals</Text>
        </Pressable>
      ) : (
        <View style={{ marginTop: 6, gap: 6 }}>
          <Field label="Total deposits ($)" value={edit.d} numeric onChange={(v) => setEdit({ ...edit, d: v })} />
          <Field label="Total withdrawals ($)" value={edit.w} numeric onChange={(v) => setEdit({ ...edit, w: v })} />
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Btn label="Save" icon="save-outline" tone="go" onPress={() => void call(`/accounts/${r.accountId}`, 'PATCH', { depositsUsd: Number(edit.d) || 0, withdrawalsUsd: Number(edit.w) || 0 }).then(() => { setEdit(null); setMsg('Saved.'); onChanged(); }).catch((e) => setMsg((e as Error).message))} />
            <Btn label="Cancel" icon="close" onPress={() => setEdit(null)} />
          </View>
        </View>
      )}
      {msg ? <Text style={{ color: colors.mutedForeground, fontSize: 11, marginTop: 4 }}>{msg}</Text> : null}
    </Card>
  );
}

/** GenesisFX's own pages: money moves there (the app doesn't move or record it by hand). */
const GFX = 'https://dashboard.genesisfxmarkets.com';
function GenesisFxLinks() {
  const colors = useColors();
  const go = (path: string) => void Linking.openURL(`${GFX}${path}`);
  return (
    <View style={{ marginTop: 10 }}>
      <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
        <Btn label="Deposit" icon="arrow-down-circle-outline" tone="go" onPress={() => go('/deposit')} />
        <Btn label="Transfer" icon="swap-horizontal" onPress={() => go('/transfer')} />
        <Btn label="Withdraw" icon="arrow-up-circle-outline" onPress={() => go('/withdrawal')} />
      </View>
      <Text style={{ color: colors.mutedForeground, fontSize: 11, marginTop: 6 }}>
        Opens GenesisFX. Crypto deposits land in the GenesisFX wallet; a transfer moves money between the wallet and WICKBOT. The bot picks up the new balance on its next read.
      </Text>
    </View>
  );
}

/** The day's trading session review (auto), its transfers (never P&L), and your own note. */
function SessionReviewCard({ day, env, review, flows, note, save }: {
  day: string;
  env: 'demo' | 'live';
  review: SessionReview | null;
  flows: NonNullable<Journal['cashFlows']>;
  note: string;
  save: (text: string) => Promise<void>;
}) {
  const colors = useColors();
  const [text, setText] = useState(note);
  const [editing, setEditing] = useState(false);
  const [msg, setMsg] = useState('');
  useEffect(() => { setText(note); setEditing(false); setMsg(''); }, [note, day, env]);
  if (!review && !flows.length && !note && !editing) {
    return (
      <Pressable onPress={() => setEditing(true)} style={{ marginTop: 4 }}>
        <Text style={{ color: colors.primary, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>Add a note for this day</Text>
      </Pressable>
    );
  }
  return (
    <Card style={{ marginTop: 8 }}>
      <Text style={{ color: colors.mutedForeground, fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1 }}>SESSION REVIEW · {env === 'live' ? 'LIVE' : 'DEMO'}</Text>
      {review ? (
        <>
          <Text style={{ color: review.pnlUsd > 0 ? GREEN : review.pnlUsd < 0 ? RED : colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 14, marginTop: 2 }}>{review.headline}</Text>
          {review.lines.map((l, i) => <Text key={i} style={[ui.small, { color: colors.foreground }]}>• {l}</Text>)}
          {review.lessons.length ? <Text style={[styles.label, { color: colors.mutedForeground }]}>LESSONS</Text> : null}
          {review.lessons.map((l, i) => <Text key={`l${i}`} style={[ui.small, { color: colors.foreground }]}>• {l}</Text>)}
        </>
      ) : null}
      {flows.length ? (
        <>
          <Text style={[styles.label, { color: colors.mutedForeground }]}>TRANSFERS (NOT P&L)</Text>
          {flows.map((f) => (
            <View key={f.id} style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 2 }}>
              <Text style={[ui.small, { color: colors.mutedForeground, flex: 1 }]} numberOfLines={2}>
                {new Date(f.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })} · {f.account} · {f.kind === 'deposit' ? 'deposit' : 'withdrawal'}{f.waiting ? ' (waiting for the cash)' : ''}{f.note ? ` · ${f.note}` : ''}
              </Text>
              <Text style={{ color: f.kind === 'deposit' ? GREEN : RED, fontFamily: 'Inter_700Bold', fontSize: 12 }}>{f.kind === 'deposit' ? '+' : '−'}${f.amount.toFixed(2)}</Text>
            </View>
          ))}
        </>
      ) : null}
      <Text style={[styles.label, { color: colors.mutedForeground }]}>YOUR NOTE</Text>
      {editing ? (
        <>
          <Field label="What went well, what to change" value={text} onChange={setText} />
          <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
            <Btn label="Save note" icon="save-outline" tone="go" onPress={() => void save(text).then(() => { setEditing(false); setMsg('Saved.'); }).catch((e) => setMsg((e as Error).message))} />
            <Btn label="Cancel" icon="close" onPress={() => { setText(note); setEditing(false); }} />
          </View>
        </>
      ) : (
        <Pressable onPress={() => setEditing(true)}>
          <Text style={[ui.small, { color: note ? colors.foreground : colors.primary }]}>{note || 'Add a note for this session'}</Text>
        </Pressable>
      )}
      {msg ? <Text style={[ui.small, { color: colors.mutedForeground }]}>{msg}</Text> : null}
    </Card>
  );
}
