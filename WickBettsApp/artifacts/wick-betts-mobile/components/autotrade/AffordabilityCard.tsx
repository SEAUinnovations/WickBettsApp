// "Which tickers fit my balance": every watchlist ticker plus sector names not
// on it, priced live (the contract the bot would buy, next weekly expiry), and
// ranked for an account balance: fits with room to spare, fits, or too big.
// Not-on-watchlist names that fit can be added with one tap.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { GREEN, type Api, type Run } from './shared';

const RED = '#F87171';
import { TickerLogo, watchlistBus } from './TickerLogo';
import { fmtClock } from '@/lib/displayTime';

type Fit = 'comfortable' | 'fits' | 'too_big' | 'no_data';
interface Choice { strike: number; ask: number; delta: number | null; cost: number; spreadPct: number | null; movePays: number | null }
interface Row {
  ticker: string;
  group: string;
  onWatchlist: boolean;
  spot: number;
  expiry: string;
  call: Choice | null;
  put: Choice | null;
  cost: number | null;
  fit: Fit;
  contracts: number;
  score: number;
  note: string;
}
interface Resp { balance: number; openCost: number; budget: number; at: number | null; scanning: boolean; error: string | null; rows: Row[] }

const GROUP: Record<string, string> = { index: 'Index ETFs', semis: 'Semis', cyber: 'Cyber', banks: 'Financials', industrials: 'Industrials', bigtech: 'Tech' };
const FIT_LABEL: Record<Fit, string> = { comfortable: 'Room to spare', fits: 'Fits', too_big: 'Too big', no_data: 'No data' };
const BLUE = '#60A5FA';
const fitColor = (f: Fit) => (f === 'comfortable' ? GREEN : f === 'fits' ? BLUE : f === 'too_big' ? RED : '#94A3B8');

type Filter = 'new' | 'fits' | 'watch' | 'all';

export function AffordabilityCard({ adminApi, run, busy }: { adminApi: Api; run: Run; busy: string | null }) {
  const colors = useColors();
  const [d, setD] = useState<Resp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [balanceText, setBalanceText] = useState('');
  const [filter, setFilter] = useState<Filter>('new');
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(
    async (refresh = false) => {
      try {
        const b = Number(balanceText);
        const q = new URLSearchParams();
        if (b > 0) q.set('balance', String(b));
        if (refresh) q.set('refresh', '1');
        const r = await adminApi<Resp>(`/options-lab/affordability?${q}`);
        setD(r);
        setErr(r.error);
        if (!balanceText) setBalanceText(String(Math.round(r.balance)));
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    },
    [adminApi, balanceText],
  );
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // While the first scan runs (about a minute), check back.
  useEffect(() => {
    if (!d?.scanning) return;
    const h = setTimeout(() => void load(), 8000);
    return () => clearTimeout(h);
  }, [d, load]);

  const rows = useMemo(() => {
    const all = (d?.rows ?? []).filter((r) => r.fit !== 'no_data');
    if (filter === 'new') return all.filter((r) => !r.onWatchlist && r.fit !== 'too_big');
    if (filter === 'fits') return all.filter((r) => r.fit !== 'too_big');
    if (filter === 'watch') return all.filter((r) => r.onWatchlist);
    return all;
  }, [d, filter]);
  const watchTooBig = (d?.rows ?? []).filter((r) => r.onWatchlist && r.fit === 'too_big');
  const newFits = (d?.rows ?? []).filter((r) => !r.onWatchlist && (r.fit === 'comfortable' || r.fit === 'fits'));

  const addToWatchlist = (tickers: string[]) =>
    run(`afford-add`, async () => {
      const cur = await adminApi<{ tickers: string[] }>('/options-lab/watchlist');
      await adminApi('/options-lab/watchlist', 'PUT', { tickers: [...new Set([...cur.tickers, ...tickers])] });
      watchlistBus.emit();
      await load();
    });

  const Chip = ({ k, label }: { k: Filter; label: string }) => (
    <Pressable onPress={() => setFilter(k)} style={{ paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999, borderWidth: 1, borderColor: filter === k ? colors.primary : colors.border, backgroundColor: filter === k ? `${colors.primary}1A` : 'transparent' }} accessibilityRole="button" accessibilityState={{ selected: filter === k }}>
      <Text style={{ color: filter === k ? colors.foreground : colors.mutedForeground, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>{label}</Text>
    </Pressable>
  );

  const shown = showAll ? rows : rows.slice(0, 15);
  return (
    <View>
      <Text style={{ color: colors.mutedForeground, fontSize: 12, marginBottom: 10 }}>
        Each ticker is priced live: the contract the bot would buy (the nearest strike at or just out of the money, next weekly expiry). Ranked by today's volume and move first; Greeks are shown for reference only. One entry may use half the account.
      </Text>

      {/* Balance */}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: colors.border, borderRadius: 12, paddingHorizontal: 10, backgroundColor: colors.background }}>
          <Text style={{ color: colors.mutedForeground, fontSize: 16 }}>$</Text>
          <TextInput
            value={balanceText}
            onChangeText={(v) => setBalanceText(v.replace(/[^0-9.]/g, ''))}
            onSubmitEditing={() => void load()}
            keyboardType="numeric"
            placeholder="Account balance"
            placeholderTextColor={colors.mutedForeground}
            style={{ flex: 1, color: colors.foreground, paddingVertical: 10, paddingHorizontal: 6, fontSize: 16, fontFamily: 'Inter_700Bold' }}
            accessibilityLabel="Account balance"
          />
        </View>
        <Pressable onPress={() => void load()} style={{ paddingHorizontal: 14, paddingVertical: 11, borderRadius: 12, backgroundColor: colors.primary }} accessibilityRole="button">
          <Text style={{ color: '#fff', fontFamily: 'Inter_700Bold' }}>Check</Text>
        </Pressable>
        <Pressable onPress={() => void load(true)} style={{ padding: 11, borderRadius: 12, borderWidth: 1, borderColor: colors.border }} accessibilityRole="button" accessibilityLabel="Re-price now">
          {d?.scanning ? <ActivityIndicator size="small" color={colors.primary} /> : <Ionicons name="refresh" size={16} color={colors.foreground} />}
        </Pressable>
      </View>

      {err ? <Text style={{ color: colors.destructive, fontSize: 12, marginBottom: 8 }}>{err}</Text> : null}
      {!d || (!d.rows.length && d.scanning) ? (
        <View style={{ alignItems: 'center', padding: 20, gap: 8 }}>
          <ActivityIndicator color={colors.primary} />
          <Text style={{ color: colors.mutedForeground, fontSize: 12 }}>Pricing options on ~110 tickers (about a minute the first time)…</Text>
        </View>
      ) : (
        <>
          {/* Summary */}
          <View style={{ flexDirection: 'row', gap: 8, marginBottom: 12 }}>
            <Stat label="Per-entry budget" value={`$${Math.round(d.budget)}`} sub={d.openCost > 0 ? `$${Math.round(d.openCost)} in open trades` : `of $${Math.round(d.balance)}`} />
            <Stat label="Watchlist too big" value={String(watchTooBig.length)} sub="get skipped for size" tone={watchTooBig.length ? RED : undefined} />
            <Stat label="New names that fit" value={String(newFits.length)} sub="not on the watchlist" tone={newFits.length ? GREEN : undefined} />
          </View>
          {newFits.length ? (
            <Pressable onPress={() => addToWatchlist(newFits.slice(0, 5).map((r) => r.ticker))} disabled={busy === 'afford-add'} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, padding: 10, borderRadius: 12, borderWidth: 1, borderColor: GREEN, marginBottom: 12 }} accessibilityRole="button">
              <View style={{ flexDirection: 'row' }}>
                {newFits.slice(0, 5).map((r, i) => (
                  <View key={r.ticker} style={{ marginLeft: i ? -8 : 0, borderRadius: 14, borderWidth: 2, borderColor: colors.card }}>
                    <TickerLogo ticker={r.ticker} size={24} />
                  </View>
                ))}
              </View>
              <Text style={{ color: colors.foreground, fontFamily: 'Inter_600SemiBold', fontSize: 13, flex: 1 }}>Add the top {Math.min(5, newFits.length)} that fit to the watchlist</Text>
              {busy === 'afford-add' ? <ActivityIndicator size="small" color={GREEN} /> : <Ionicons name="add-circle" size={20} color={GREEN} />}
            </Pressable>
          ) : null}

          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
            <Chip k="new" label="New names that fit" />
            <Chip k="fits" label="Everything that fits" />
            <Chip k="watch" label="My watchlist" />
            <Chip k="all" label="All" />
          </View>

          {shown.map((r) => (
            <View key={r.ticker} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: colors.border }}>
              <TickerLogo ticker={r.ticker} size={34} />
              <View style={{ flex: 1 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 14 }}>{r.ticker}</Text>
                  <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>${r.spot.toFixed(2)} · {GROUP[r.group] ?? r.group}</Text>
                </View>
                <Text style={{ color: colors.mutedForeground, fontSize: 11 }} numberOfLines={2}>{r.note}</Text>
              </View>
              <View style={{ alignItems: 'flex-end', gap: 4 }}>
                <View style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, backgroundColor: `${fitColor(r.fit)}22` }}>
                  <Text style={{ color: fitColor(r.fit), fontSize: 11, fontFamily: 'Inter_700Bold' }}>{FIT_LABEL[r.fit]}</Text>
                </View>
                {r.onWatchlist ? (
                  <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>On watchlist</Text>
                ) : r.fit !== 'too_big' ? (
                  <Pressable onPress={() => addToWatchlist([r.ticker])} hitSlop={8} accessibilityRole="button" accessibilityLabel={`Add ${r.ticker} to the watchlist`}>
                    <Text style={{ color: colors.primary, fontSize: 12, fontFamily: 'Inter_700Bold' }}>+ Add</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ))}
          {!rows.length ? <Text style={{ color: colors.mutedForeground, fontSize: 12, paddingVertical: 12 }}>Nothing in this view for ${Math.round(d.balance)}.</Text> : null}
          {rows.length > 15 ? (
            <Pressable onPress={() => setShowAll((v) => !v)} style={{ paddingVertical: 10, alignItems: 'center' }} accessibilityRole="button">
              <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: 12 }}>{showAll ? 'Show fewer' : `Show all ${rows.length}`}</Text>
            </Pressable>
          ) : null}
          <Text style={{ color: colors.mutedForeground, fontSize: 10, marginTop: 6 }}>
            {d.at ? `Priced ${fmtClock(d.at)}` : ''}{d.scanning ? ' · re-pricing…' : ''} · prices move; the bot re-checks at every entry.
          </Text>
        </>
      )}
    </View>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub: string; tone?: string }) {
  const colors = useColors();
  return (
    <View style={{ flex: 1, padding: 10, borderRadius: 12, borderWidth: 1, borderColor: colors.border }}>
      <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>{label}</Text>
      <Text style={{ color: tone ?? colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 18 }}>{value}</Text>
      <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>{sub}</Text>
    </View>
  );
}
