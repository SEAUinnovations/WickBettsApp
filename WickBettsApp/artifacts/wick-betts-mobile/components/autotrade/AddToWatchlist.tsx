// "+ Watchlist" on any trade or idea whose ticker isn't on the options bots'
// watchlist. One shared copy of the list (loaded once, refreshed whenever the
// picker or this button saves), so every row agrees and Bot World updates.
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import type { Api } from './shared';
import { TickerLogo, watchlistBus } from './TickerLogo';

let cache: Set<string> | null = null;
let loading: Promise<void> | null = null;
const subs = new Set<() => void>();

async function loadList(api: Api): Promise<void> {
  if (loading) return loading;
  loading = api<{ tickers: string[]; alwaysOn?: string[] }>('/options-lab/watchlist')
    .then((r) => {
      cache = new Set([...r.tickers, ...(r.alwaysOn ?? ['SPX'])]);
      subs.forEach((s) => s());
    })
    .catch(() => undefined)
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** Underlying of an OCC option symbol (e.g. SOFI261218C00020000 → SOFI); plain tickers pass through. */
export function tickerOf(contractOrTicker: string): string | null {
  const m = /^([A-Z]{1,6})\d{6}[CP]\d{8}$/.exec(contractOrTicker.trim());
  if (m) return m[1]!.replace(/W$/, '') === 'SPX' ? 'SPX' : m[1]!;
  return /^[A-Z]{1,6}$/.test(contractOrTicker.trim()) ? contractOrTicker.trim() : null;
}

/**
 * A small "+ Watchlist" button for a ticker (or an option contract's
 * underlying). Renders nothing while the list loads or when the ticker is
 * already on it.
 */
export function AddToWatchlist({ api, symbol, compact = false }: { api: Api; symbol: string; compact?: boolean }) {
  const colors = useColors();
  const ticker = tickerOf(symbol);
  const [, bump] = useState(0);
  const [saving, setSaving] = useState(false);
  const [added, setAdded] = useState(false);

  useEffect(() => {
    const s = () => bump((n) => n + 1);
    subs.add(s);
    const off = watchlistBus.on(() => void loadList(api));
    if (!cache) void loadList(api);
    return () => {
      subs.delete(s);
      off();
    };
  }, [api]);

  if (!ticker || !cache) return null;
  if (cache.has(ticker)) {
    return added ? <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>✓ On watchlist</Text> : null;
  }

  const add = async () => {
    setSaving(true);
    try {
      const cur = await api<{ tickers: string[] }>('/options-lab/watchlist');
      await api('/options-lab/watchlist', 'PUT', { tickers: [...new Set([...cur.tickers, ticker])] });
      cache?.add(ticker);
      setAdded(true);
      watchlistBus.emit();
    } catch {
      // leave the button so it can be tried again
    } finally {
      setSaving(false);
    }
  };

  return (
    <Pressable
      onPress={add}
      disabled={saving}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={`Add ${ticker} to the bot watchlist`}
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 5, alignSelf: 'flex-start', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 999, borderWidth: 1, borderColor: colors.primary, opacity: pressed ? 0.6 : 1, marginTop: compact ? 0 : 4 })}
    >
      {saving ? <ActivityIndicator size="small" color={colors.primary} /> : <TickerLogo ticker={ticker} size={14} />}
      <Text style={{ color: colors.primary, fontSize: 11, fontFamily: 'Inter_700Bold' }}>+ Add {ticker} to watchlist</Text>
    </Pressable>
  );
}

/** For rows that are plain text: the button on its own line under them. */
export function AddToWatchlistRow({ api, symbol }: { api: Api; symbol: string }) {
  return (
    <View>
      <AddToWatchlist api={api} symbol={symbol} />
    </View>
  );
}
