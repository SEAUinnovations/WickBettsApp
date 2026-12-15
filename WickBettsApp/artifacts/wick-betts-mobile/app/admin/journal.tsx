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
import { Btn, Chips, EnvToggle, Field, s as ui } from '@/components/autotrade/shared';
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
}
interface Journal {
  tz: string;
  entries: Entry[];
  days: Record<string, { pnlUsd: number; trades: number; wins: number }>;
  totals: { trades: number; wins: number; pnlUsd: number; grades: Record<Grade, number> };
  /** This month's statistics (broker-dashboard style). */
  stats?: Stats;
  /** All-time statistics per broker account, with deposits / withdrawals. */
  accountStats?: Array<{ accountId: string; account: string; live: boolean; stats: Stats; depositsUsd: number | null; withdrawalsUsd: number | null; cashUsd: number | null; creditUsd: number | null }>;
}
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

        {data?.accountStats?.length ? (
          <AccountStatsCard
            rows={data.accountStats}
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
          {e.live ? <Tag tone="red">LIVE</Tag> : <Tag tone="muted">DEMO</Tag>}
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

/** Trading statistics per account (all time), like the broker's dashboard, with deposits / withdrawals. */
type CashFlowRow = { id: string; at: string; kind: 'deposit' | 'withdrawal'; amount: number; source: 'auto' | 'manual'; note: string | null; status: string };

function AccountStatsCard({ rows, call, onChanged }: {
  rows: NonNullable<Journal['accountStats']>;
  call: (path: string, method?: 'GET' | 'POST' | 'PATCH', body?: unknown) => Promise<any>;
  onChanged: () => void;
}) {
  const colors = useColors();
  const [pick, setPick] = useState(rows.find((r) => r.live)?.accountId ?? rows[0]!.accountId);
  const [edit, setEdit] = useState<{ d: string; w: string } | null>(null);
  const [msg, setMsg] = useState('');
  // Log a deposit / withdrawal by hand (counted once; on live it moves the session start, never P&L).
  const [flow, setFlow] = useState<{ kind: 'deposit' | 'withdrawal'; amount: string; note: string } | null>(null);
  const [flows, setFlows] = useState<CashFlowRow[] | null>(null);
  const [saving, setSaving] = useState(false);
  // The parent passes a new function each render: keep the latest in a ref so the history loads once per account.
  const callRef = React.useRef(call);
  callRef.current = call;
  const loadFlows = useCallback(() => {
    callRef.current(`/accounts/${pick}/cash-flows`).then((j: { rows: CashFlowRow[] }) => setFlows(j.rows ?? [])).catch(() => setFlows([]));
  }, [pick]);
  useEffect(() => { setFlows(null); loadFlows(); }, [loadFlows]);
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
  const saveFlow = async () => {
    if (!flow) return;
    const amountUsd = Number(flow.amount);
    if (!(amountUsd > 0)) { setMsg('Enter an amount above 0.'); return; }
    setSaving(true);
    try {
      const j = (await call(`/accounts/${pick}/cash-flows`, 'POST', { kind: flow.kind, amountUsd, note: flow.note.trim() || null })) as { note?: string };
      setMsg(j.note ?? 'Logged.');
      setFlow(null);
      loadFlows();
      onChanged();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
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
        All time, from the bot's closed trades. Cash {plain(r.cashUsd)}{r.creditUsd ? ` · trade credit ${plain(r.creditUsd)}` : ''}. Log deposits and withdrawals with the buttons (counted once, even if the bot also spots them in the cash). They never count as profit or loss.
      </Text>
      {flow ? (
        <View style={{ marginTop: 8, gap: 6 }}>
          <Text style={{ color: flow.kind === 'deposit' ? GREEN : RED, fontFamily: 'Inter_700Bold', fontSize: 13 }}>
            {flow.kind === 'deposit' ? 'Log a deposit' : 'Log a withdrawal'} · {r.account}{r.live ? ' (LIVE)' : ''}
          </Text>
          <Field label="Amount ($)" value={flow.amount} numeric onChange={(v) => setFlow({ ...flow, amount: v })} />
          <Field label="Note (optional)" value={flow.note} onChange={(v) => setFlow({ ...flow, note: v })} />
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Btn label={saving ? 'Saving…' : 'Save'} icon="save-outline" tone="go" disabled={saving} onPress={() => void saveFlow()} />
            <Btn label="Cancel" icon="close" onPress={() => setFlow(null)} />
          </View>
        </View>
      ) : (
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
          <Btn label="Deposit" icon="arrow-down-circle-outline" tone="go" onPress={() => { setMsg(''); setFlow({ kind: 'deposit', amount: '', note: '' }); }} />
          <Btn label="Withdrawal" icon="arrow-up-circle-outline" onPress={() => { setMsg(''); setFlow({ kind: 'withdrawal', amount: '', note: '' }); }} />
        </View>
      )}
      {flows && flows.length ? (
        <View style={{ marginTop: 8 }}>
          <Text style={{ color: colors.mutedForeground, fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1 }}>DEPOSITS & WITHDRAWALS</Text>
          {flows.slice(0, 12).map((f) => (
            <View key={f.id} style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4, borderBottomWidth: 1, borderBottomColor: colors.border }}>
              <Text style={{ color: colors.mutedForeground, fontSize: 12, flex: 1 }} numberOfLines={1}>
                {new Date(f.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · {f.source === 'manual' ? 'logged' : 'found'} · {f.status}{f.note ? ` · ${f.note}` : ''}
              </Text>
              <Text style={{ color: f.kind === 'deposit' ? GREEN : RED, fontFamily: 'Inter_700Bold', fontSize: 12 }}>
                {f.kind === 'deposit' ? '+' : '−'}{plain(f.amount)}
              </Text>
            </View>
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
