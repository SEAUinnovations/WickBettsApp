// "Bot watchlist": the tickers the options bots search, picked visually.
// Step 1 pick a starting set, step 2 tap logos on/off by sector (or search to
// add any ticker), step 3 save. Saving seeds and backtests lanes for new
// tickers; tickers taken off stop taking new trades. Bot World shows the
// chosen logos circling the options desk.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { GREEN, type Api, type Run } from './shared';
import { TickerLogo, watchlistBus } from './TickerLogo';

interface WatchlistResp {
  tickers: string[];
  custom: boolean;
  defaults: string[];
  groups: Record<string, { label: string; tickers: string[] }>;
  trading: string[];
  open: string[];
  alwaysOn: string[];
}

const TICKER_RE = /^[A-Z]{1,6}$/;

export function BotWatchlistPicker({ adminApi, run, busy }: { adminApi: Api; run: Run; busy: string | null }) {
  const colors = useColors();
  const [d, setD] = useState<WatchlistResp | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await adminApi<WatchlistResp>('/options-lab/watchlist');
      setD(r);
      setPicked(new Set(r.tickers));
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [adminApi]);
  useEffect(() => {
    void load();
  }, [load]);

  const known = useMemo(() => new Set(Object.values(d?.groups ?? {}).flatMap((g) => g.tickers)), [d]);
  // Tickers added by search (not in a built-in sector).
  const extras = useMemo(() => [...picked].filter((t) => !known.has(t)).sort(), [picked, known]);
  const dirty = useMemo(() => {
    if (!d) return false;
    const a = [...picked].sort().join(',');
    return a !== [...d.tickers].sort().join(',');
  }, [d, picked]);

  const toggle = (t: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(t)) n.delete(t);
      else n.add(t);
      return n;
    });
  const setGroup = (list: string[], on: boolean) =>
    setPicked((s) => {
      const n = new Set(s);
      for (const t of list) on ? n.add(t) : n.delete(t);
      return n;
    });

  const q = query.trim().toUpperCase();
  const canAdd = TICKER_RE.test(q) && !picked.has(q);
  const matches = q ? [...known].filter((t) => t.startsWith(q) && !picked.has(t)).slice(0, 6) : [];
  const add = (t: string) => {
    setPicked((s) => new Set(s).add(t));
    setQuery('');
  };

  const save = () =>
    run('watchlist', async () => {
      await adminApi('/options-lab/watchlist', 'PUT', { tickers: [...picked] });
      await load();
      watchlistBus.emit();
    });

  if (!d) {
    return err ? <Text style={{ color: colors.destructive, fontSize: 12 }}>{err}</Text> : <ActivityIndicator color={colors.primary} />;
  }

  const trading = new Set(d.trading);
  const open = new Set(d.open);
  const presets: Array<{ key: string; label: string; icon: keyof typeof Ionicons.glyphMap; list: () => string[] }> = [
    { key: 'all', label: 'Everything', icon: 'apps-outline', list: () => d.defaults },
    { key: 'index', label: 'SPY + QQQ', icon: 'stats-chart-outline', list: () => d.groups.index?.tickers ?? ['SPY', 'QQQ'] },
    { key: 'tech', label: 'Index + tech + semis', icon: 'hardware-chip-outline', list: () => [...(d.groups.index?.tickers ?? []), ...(d.groups.semis?.tickers ?? []), ...(d.groups.bigtech?.tickers ?? [])] },
    { key: 'none', label: 'Start empty', icon: 'remove-circle-outline', list: () => [] },
  ];

  const Tile = ({ t }: { t: string }) => {
    const on = picked.has(t);
    return (
      <Pressable
        onPress={() => toggle(t)}
        accessibilityRole="button"
        accessibilityState={{ selected: on }}
        accessibilityLabel={`${t} ${on ? 'on' : 'off'} the watchlist`}
        style={({ pressed }) => ({
          width: 72,
          paddingVertical: 10,
          alignItems: 'center',
          gap: 6,
          borderRadius: 14,
          borderWidth: on ? 1.5 : 1,
          borderColor: on ? colors.primary : colors.border,
          backgroundColor: on ? `${colors.primary}1A` : 'transparent',
          transform: [{ scale: pressed ? 0.95 : 1 }],
        })}
      >
        <TickerLogo ticker={t} size={38} dim={!on} />
        <Text style={{ color: on ? colors.foreground : colors.mutedForeground, fontFamily: 'Inter_700Bold', fontSize: 12 }}>{t}</Text>
        {on ? (
          <View style={{ position: 'absolute', top: 5, right: 5, width: 16, height: 16, borderRadius: 8, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center' }}>
            <Ionicons name="checkmark" size={11} color="#fff" />
          </View>
        ) : null}
        {open.has(t) ? <View style={{ position: 'absolute', top: 6, left: 6, width: 8, height: 8, borderRadius: 4, backgroundColor: GREEN }} /> : trading.has(t) && on ? <View style={{ position: 'absolute', top: 6, left: 6, width: 8, height: 8, borderRadius: 4, backgroundColor: '#60A5FA' }} /> : null}
      </Pressable>
    );
  };

  const StepHead = ({ n, title, sub }: { n: number; title: string; sub?: string }) => (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: n > 1 ? 18 : 0, marginBottom: 10 }}>
      <View style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center' }}>
        <Text style={{ color: '#fff', fontFamily: 'Inter_700Bold', fontSize: 12 }}>{n}</Text>
      </View>
      <View style={{ flex: 1 }}>
        <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 14 }}>{title}</Text>
        {sub ? <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>{sub}</Text> : null}
      </View>
    </View>
  );

  return (
    <View>
      {/* Summary: what the bots search right now. */}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 14 }}>
        <View style={{ flexDirection: 'row' }}>
          {[...picked].slice(0, 6).map((t, i) => (
            <View key={t} style={{ marginLeft: i ? -10 : 0, borderRadius: 16, borderWidth: 2, borderColor: colors.card }}>
              <TickerLogo ticker={t} size={28} />
            </View>
          ))}
        </View>
        <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13 }}>
          {picked.size} ticker{picked.size === 1 ? '' : 's'}
        </Text>
        <Text style={{ color: colors.mutedForeground, fontSize: 11, flex: 1 }}>
          {' '}+ SPX 0DTE (always on){d.custom ? '' : ' · built-in list'}
        </Text>
      </View>

      <StepHead n={1} title="Start from a set" sub="Then fine-tune it below." />
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {presets.map((p) => (
          <Pressable
            key={p.key}
            onPress={() => setPicked(new Set(p.list()))}
            style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 999, borderWidth: 1, borderColor: colors.border, opacity: pressed ? 0.6 : 1 })}
            accessibilityRole="button"
          >
            <Ionicons name={p.icon} size={14} color={colors.primary} />
            <Text style={{ color: colors.foreground, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>{p.label}</Text>
          </Pressable>
        ))}
      </View>

      <StepHead n={2} title="Tap the tickers the bots should search" sub="Lit = on. Green dot = a trade is open; blue dot = a lane is trading it." />
      {/* Search to add anything. */}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderColor: colors.border, borderRadius: 12, paddingHorizontal: 10, marginBottom: 10, backgroundColor: colors.background }}>
        <Ionicons name="search" size={16} color={colors.mutedForeground} />
        <TextInput
          value={query}
          onChangeText={(v) => setQuery(v.toUpperCase())}
          onSubmitEditing={() => canAdd && add(q)}
          placeholder="Add a ticker, e.g. AMZN"
          placeholderTextColor={colors.mutedForeground}
          autoCapitalize="characters"
          autoCorrect={false}
          style={{ flex: 1, color: colors.foreground, paddingVertical: 10, fontSize: 14 }}
        />
      </View>
      {q ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
          {canAdd && !known.has(q) ? (
            <Pressable onPress={() => add(q)} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, padding: 8, paddingRight: 12, borderRadius: 12, borderWidth: 1, borderColor: colors.primary }} accessibilityRole="button">
              <TickerLogo ticker={q} size={30} />
              <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold' }}>Add {q}</Text>
            </Pressable>
          ) : null}
          {matches.map((t) => (
            <Pressable key={t} onPress={() => add(t)} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, padding: 8, paddingRight: 12, borderRadius: 12, borderWidth: 1, borderColor: colors.border }} accessibilityRole="button">
              <TickerLogo ticker={t} size={30} />
              <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold' }}>{t}</Text>
            </Pressable>
          ))}
          {!canAdd && !matches.length ? <Text style={{ color: colors.mutedForeground, fontSize: 12 }}>{picked.has(q) ? `${q} is already on.` : 'Tickers are 1–6 letters.'}</Text> : null}
        </View>
      ) : null}

      {extras.length ? (
        <Section title="Your adds" count={extras.length} on={extras.length} onAll={() => setGroup(extras, true)} onNone={() => setGroup(extras, false)}>
          {extras.map((t) => <Tile key={t} t={t} />)}
        </Section>
      ) : null}
      {Object.entries(d.groups).map(([g, grp]) => {
        const on = grp.tickers.filter((t) => picked.has(t)).length;
        return (
          <Section key={g} title={grp.label} count={grp.tickers.length} on={on} onAll={() => setGroup(grp.tickers, true)} onNone={() => setGroup(grp.tickers, false)}>
            {grp.tickers.map((t) => <Tile key={t} t={t} />)}
          </Section>
        );
      })}

      <StepHead n={3} title="Save" sub="New tickers get their lanes seeded and backtested right away. Tickers you turn off stop taking new trades; open trades keep their exits." />
      <View style={{ flexDirection: 'row', gap: 10, alignItems: 'center' }}>
        <Pressable
          onPress={save}
          disabled={!dirty || busy === 'watchlist'}
          style={({ pressed }) => ({ flex: 1, flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 8, paddingVertical: 12, borderRadius: 12, backgroundColor: dirty ? colors.primary : colors.secondary, opacity: pressed ? 0.8 : 1 })}
          accessibilityRole="button"
        >
          {busy === 'watchlist' ? <ActivityIndicator color="#fff" size="small" /> : <Ionicons name="save-outline" size={16} color={dirty ? '#fff' : colors.mutedForeground} />}
          <Text style={{ color: dirty ? '#fff' : colors.mutedForeground, fontFamily: 'Inter_700Bold' }}>{dirty ? `Save ${picked.size} tickers` : 'Saved'}</Text>
        </Pressable>
        {dirty ? (
          <Pressable onPress={() => setPicked(new Set(d.tickers))} style={{ paddingHorizontal: 14, paddingVertical: 12, borderRadius: 12, borderWidth: 1, borderColor: colors.border }} accessibilityRole="button">
            <Text style={{ color: colors.mutedForeground, fontFamily: 'Inter_600SemiBold' }}>Undo</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function Section({ title, count, on, onAll, onNone, children }: { title: string; count: number; on: number; onAll: () => void; onNone: () => void; children: React.ReactNode }) {
  const colors = useColors();
  return (
    <View style={{ marginBottom: 14 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 8 }}>
        <Text style={{ color: colors.foreground, fontFamily: 'Inter_600SemiBold', fontSize: 13, flex: 1 }}>
          {title} <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>{on}/{count}</Text>
        </Text>
        <Pressable onPress={on === count ? onNone : onAll} hitSlop={8} accessibilityRole="button">
          <Text style={{ color: colors.primary, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>{on === count ? 'None' : 'All'}</Text>
        </Pressable>
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>{children}</View>
    </View>
  );
}
