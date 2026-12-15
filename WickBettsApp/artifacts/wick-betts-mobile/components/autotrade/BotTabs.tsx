// Top tabs on the auto-trader screen: All · Futures · Crypto · Options.
// Each tab shows only its bot's sections; All shows everything plus one trades
// list with every bot. Each tab carries its bot's open-trade count (demo + live),
// so a running trade is never out of sight. The choice is remembered per device.
import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useColors } from '@/hooks/useColors';
import { useActive } from '@/hooks/useActive';

export type BotTab = 'all' | 'futures' | 'crypto' | 'options';
export const BOT_TABS: readonly BotTab[] = ['all', 'futures', 'crypto', 'options'];
const LABEL: Record<BotTab, string> = { all: 'All', futures: 'Futures', crypto: 'Crypto', options: 'Options' };
const KEY = 'autotrade.botTab';

/**
 * Which tabs show each section (by Collapsible id). Anything not listed shows on every tab.
 * "all" always shows every section.
 */
export const SECTION_TABS: Record<string, readonly BotTab[]> = {
  signin: ['futures'],
  accounts: ['futures'],
  copy: ['futures'],
  capital: ['futures'],
  prop: ['futures'],
  'futures-accounts': ['futures'],
  'prop-accounts': ['futures'],
  activity: ['futures'],
  crypto: ['crypto'],
  options: ['options'],
  watchlist: ['options'],
  stocks: [],
  connect: ['futures', 'options'],
};

/** Whether a section shows on this tab. */
export function sectionOn(tab: BotTab, id: string): boolean {
  if (tab === 'all') return true;
  const on = SECTION_TABS[id];
  return on === undefined || on.includes(tab);
}

type Counts = Record<'futures' | 'crypto' | 'options', number>;
type Api = <T = unknown>(path: string, method?: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown) => Promise<T>;
type Dash = { totals?: { byCategory?: Partial<Record<'futures' | 'crypto' | 'options', { open: number }>> } };

/** The remembered tab (defaults to All). */
export function useBotTab(): [BotTab, (t: BotTab) => void] {
  const [tab, setTabState] = useState<BotTab>('all');
  useEffect(() => {
    AsyncStorage.getItem(KEY)
      .then((v) => {
        if (v && (BOT_TABS as readonly string[]).includes(v)) setTabState(v as BotTab);
      })
      .catch(() => undefined);
  }, []);
  const setTab = useCallback((t: BotTab) => {
    setTabState(t);
    AsyncStorage.setItem(KEY, t).catch(() => undefined);
  }, []);
  return [tab, setTab];
}

/** Open trades per bot, demo and live together, refreshed every 20 s while the screen is in view. */
function useOpenCounts(api: Api): Counts | null {
  const active = useActive();
  const [counts, setCounts] = useState<Counts | null>(null);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    const load = async () => {
      const [live, demo] = await Promise.all([
        api<Dash>('/trades?filter=all&view=live').catch(() => null),
        api<Dash>('/trades?filter=all&view=demo').catch(() => null),
      ]);
      if (!alive || (!live && !demo)) return;
      const n = (c: keyof Counts) => (live?.totals?.byCategory?.[c]?.open ?? 0) + (demo?.totals?.byCategory?.[c]?.open ?? 0);
      setCounts({ futures: n('futures'), crypto: n('crypto'), options: n('options') });
    };
    void load();
    const t = setInterval(() => void load(), 20_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [api, active]);
  return counts;
}

export function BotTabs({ api, tab, onChange }: { api: Api; tab: BotTab; onChange: (t: BotTab) => void }) {
  const colors = useColors();
  const counts = useOpenCounts(api);
  const total = counts ? counts.futures + counts.crypto + counts.options : null;
  return (
    <View
      accessibilityRole="tablist"
      style={{ flexDirection: 'row', gap: 6, paddingVertical: 8, marginHorizontal: -4, paddingHorizontal: 4, backgroundColor: colors.background, borderBottomWidth: 1, borderBottomColor: colors.border, marginBottom: 6 }}>
      {BOT_TABS.map((t) => {
        const on = tab === t;
        const n = counts === null ? null : t === 'all' ? total : counts[t];
        return (
          <Pressable
            key={t}
            onPress={() => onChange(t)}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            accessibilityLabel={`${LABEL[t]}${n ? `, ${n} open trade${n === 1 ? '' : 's'}` : ''}`}
            style={{
              flex: 1,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 5,
              paddingVertical: 8,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: on ? colors.primary : colors.border,
              backgroundColor: on ? `${colors.primary}22` : 'transparent',
            }}>
            <Text style={{ color: on ? colors.primary : colors.foreground, fontSize: 13, fontFamily: 'Inter_700Bold' }} numberOfLines={1}>
              {LABEL[t]}
            </Text>
            {n ? (
              <View style={{ minWidth: 18, paddingHorizontal: 5, height: 18, borderRadius: 9, alignItems: 'center', justifyContent: 'center', backgroundColor: on ? colors.primary : colors.muted }}>
                <Text style={{ color: on ? colors.primaryForeground : colors.foreground, fontSize: 11, fontFamily: 'Inter_700Bold' }}>{n}</Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}
