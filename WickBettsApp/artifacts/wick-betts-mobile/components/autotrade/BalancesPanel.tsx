// Balances: every demo / paper bot's own account (starting capital, equity
// now, P&L, trades, setups skipped for size) next to the broker's own figure,
// plus a reset and top-up for each bot on its own, and a reset-all. Used in Bot World
// (overlay) and on the auto-trading screen. Takes the admin API (/api/admin).

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { GREEN, ORANGE, LIVE_RED, type Api } from './shared';
import { useActive } from '@/hooks/useActive';

export interface BalanceRow {
  key: string;
  bot: 'genesisfx' | 'tradovate' | 'pumpfun' | 'optionslab';
  label: string;
  startUsd: number;
  equityUsd: number | null;
  pnlUsd: number | null;
  pnlPct: number | null;
  brokerEquityUsd: number | null;
  trades: number;
  sizeSkips: number;
  resetAt: string;
  note: string;
}
export interface Capital { startUsd: number | null; defaultStartUsd: number; rows: BalanceRow[] }

/** A real-money account (LIVE view): cash with trade credit out, never demo capital. */
export interface LiveBalanceRow {
  accountId: string;
  label: string;
  bot: 'genesisfx' | 'tradovate';
  equityUsd: number | null;
  cashUsd: number | null;
  creditUsd: number | null;
  freeMarginUsd: number | null;
  botBalanceUsd: number | null;
  todayPnlUsd: number | null;
  todayPnlPct: number | null;
  tradesToday: number;
  tradesTotal: number;
  realizedUsd: number;
  enabled: boolean;
  halted: string | null;
}

function useLiveBalances(api: Api, enabled: boolean) {
  const active = useActive();
  const [rows, setRows] = useState<LiveBalanceRow[] | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => api<{ rows: LiveBalanceRow[] }>('/autotrade/capital?view=live').then((r) => { setRows(r.rows); setError(''); }).catch((e) => setError((e as Error).message)), [api]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    if (!enabled) return;
    void load();
    const id = setInterval(() => void load(), 30_000);
    return () => clearInterval(id);
  }, [load, enabled, active]);
  return { rows, error };
}

const BOT_COLOR: Record<BalanceRow['bot'], string> = { genesisfx: '#60A5FA', tradovate: '#F59E0B', pumpfun: '#A78BFA', optionslab: '#34D399' };
const BOT_ICON: Record<BalanceRow['bot'], React.ComponentProps<typeof Ionicons>['name']> = { genesisfx: 'trending-up', tradovate: 'speedometer-outline', pumpfun: 'flame-outline', optionslab: 'layers-outline' };
const money = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** enabled = false skips the request entirely (a member's Bot World has no admin capital). */
export function useCapital(api: Api, enabled = true) {
  const active = useActive();
  const [cap, setCap] = useState<Capital | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => api<Capital>('/autotrade/capital').then((c) => { setCap(c); setError(''); }).catch((e) => setError((e as Error).message)), [api]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    if (!enabled) return;
    void load();
    const id = setInterval(() => void load(), 30_000);
    return () => clearInterval(id);
  }, [load, enabled, active]);
  return { cap, error, load };
}

/** Dark panel (Bot World) or app-themed (screen) via `theme`. */
export function BalancesPanel({ api, theme = 'dark', onClose }: { api: Api; theme?: 'dark' | 'app'; onClose?: () => void }) {
  const [view, setViewState] = useState<'demo' | 'live'>('demo');
  // LIVE shows by default once a live account is connected (until you pick a side yourself).
  const picked = useRef(false);
  const setView = (v: 'demo' | 'live') => { picked.current = true; setViewState(v); };
  const { cap, error, load } = useCapital(api);
  const live = useLiveBalances(api, true);
  useEffect(() => { if (!picked.current && live.rows?.length) setViewState('live'); }, [live.rows]);
  const [open, setOpen] = useState<string | null>(null);
  const [amount, setAmount] = useState(500);
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const fg = theme === 'dark' ? '#E2E8F0' : undefined;
  const muted = '#94A3B8';
  const total = cap?.rows.reduce((a, r) => a + (r.equityUsd ?? r.startUsd), 0) ?? 0;
  const start = cap?.rows.reduce((a, r) => a + r.startUsd, 0) ?? 0;

  const reset = async () => {
    if (!armed) {
      setArmed(true);
      setTimeout(() => setArmed(false), 6000);
      return;
    }
    setBusy(true);
    setArmed(false);
    try {
      await api('/autotrade/capital/reset', 'POST', { startUsd: amount, confirm: 'RESET' });
      setMsg(`Every demo / paper bot now starts from $${amount}.`);
      await load();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // One bot at a time (Dec 17): each demo starts, resets and gets topped up on its own.
  const [rowArmed, setRowArmed] = useState<string | null>(null);
  const resetOne = async (r: BalanceRow) => {
    if (rowArmed !== r.key) {
      setRowArmed(r.key);
      setTimeout(() => setRowArmed((k) => (k === r.key ? null : k)), 6000);
      return;
    }
    setRowArmed(null);
    setBusy(true);
    try {
      await api('/autotrade/capital/reset', 'POST', { startUsd: amount, confirm: 'RESET', keys: [r.key] });
      setMsg(`${r.label} now starts over from $${amount}; the other bots keep going.`);
      await load();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const addTo = async (r: BalanceRow, usd: number) => {
    setBusy(true);
    try {
      await api('/autotrade/capital/add', 'POST', { key: r.key, amountUsd: usd });
      setMsg(`Added $${usd} to ${r.label} (not counted as profit; its trades and P&L stay).`);
      await load();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ borderRadius: 14, padding: 12, backgroundColor: theme === 'dark' ? 'rgba(7,11,20,0.94)' : 'transparent', borderWidth: theme === 'dark' ? 1 : 0, borderColor: '#334155' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text style={{ color: fg ?? '#E2E8F0', fontFamily: 'Inter_700Bold', fontSize: 14 }}>Balances</Text>
        <View style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
          {(['demo', 'live'] as const).map((v) => (
            <Pressable key={v} onPress={() => setView(v)} accessibilityRole="radio" accessibilityState={{ selected: view === v }}
              style={{ paddingHorizontal: 9, paddingVertical: 3, borderRadius: 999, borderWidth: 1, borderColor: view === v ? (v === 'live' ? LIVE_RED : GREEN) : '#334155' }}>
              <Text style={{ color: view === v ? (v === 'live' ? LIVE_RED : GREEN) : muted, fontSize: 11, fontFamily: 'Inter_700Bold' }}>{v === 'demo' ? 'DEMO' : 'LIVE'}</Text>
            </Pressable>
          ))}
          {onClose ? <Pressable onPress={onClose} hitSlop={8}><Ionicons name="close" size={18} color={muted} /></Pressable> : null}
        </View>
      </View>
      {view === 'live' ? <LiveBalances rows={live.rows} error={live.error} muted={muted} /> : null}
      {view === 'demo' ? (
      <>
      {error ? <Text style={{ color: '#F87171', fontSize: 11 }}>{error}</Text> : null}
      {!cap ? <ActivityIndicator color={GREEN} style={{ marginTop: 8 }} /> : null}
      {cap && !cap.rows.length ? (
        <Text style={{ color: muted, fontSize: 11, marginTop: 4 }}>No starting capital set: each demo bot sizes from its broker's demo balance. Set one below so every bot starts from the same, realistic amount.</Text>
      ) : null}
      {cap && cap.rows.length ? (
        <>
          <Text style={{ color: muted, fontSize: 11, marginTop: 2 }}>
            Each demo / paper bot trades its own {cap.startUsd !== null ? `${money(cap.startUsd).replace('.00', '')} ` : ''}account (live is never affected).{' '}
            <Text style={{ color: total >= start ? GREEN : ORANGE, fontFamily: 'Inter_700Bold' }}>All bots {money(total)} ({total >= start ? '+' : '−'}{money(Math.abs(total - start))})</Text>
          </Text>
          {cap.rows.map((r) => {
            const up = (r.pnlUsd ?? 0) >= 0;
            const isOpen = open === r.key;
            const fill = r.equityUsd !== null ? Math.max(0.02, Math.min(1, r.equityUsd / (r.startUsd * 2))) : 0.5;
            return (
              <Pressable key={r.key} onPress={() => setOpen(isOpen ? null : r.key)} style={{ marginTop: 8, borderRadius: 10, borderWidth: 1, borderColor: isOpen ? BOT_COLOR[r.bot] : '#1E293B', padding: 8, backgroundColor: 'rgba(15,23,42,0.6)' }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Ionicons name={BOT_ICON[r.bot]} size={14} color={BOT_COLOR[r.bot]} />
                  <Text style={{ color: '#E2E8F0', fontSize: 12, fontFamily: 'Inter_600SemiBold', flex: 1 }} numberOfLines={1}>{r.label}</Text>
                  <Text style={{ color: '#E2E8F0', fontSize: 13, fontFamily: 'Inter_700Bold' }}>{r.equityUsd !== null ? money(r.equityUsd) : '—'}</Text>
                </View>
                {/* Bar: start sits in the middle; right = up, left = down. */}
                <View style={{ height: 5, borderRadius: 3, backgroundColor: '#1E293B', marginTop: 6, overflow: 'hidden' }}>
                  <View style={{ width: `${fill * 100}%`, height: 5, backgroundColor: up ? GREEN : ORANGE }} />
                  <View style={{ position: 'absolute', left: '50%', top: 0, bottom: 0, width: 1, backgroundColor: '#E2E8F0' }} />
                </View>
                <Text style={{ color: up ? GREEN : ORANGE, fontSize: 11, marginTop: 3 }}>
                  {r.pnlUsd !== null ? `${up ? '+' : '−'}${money(Math.abs(r.pnlUsd))} (${up ? '+' : ''}${(r.pnlPct ?? 0).toFixed(1)}%)` : 'no data yet'} since {new Date(r.resetAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}
                  <Text style={{ color: muted }}> · {r.trades} trade{r.trades === 1 ? '' : 's'}{r.sizeSkips ? ` · ${r.sizeSkips} skipped for size` : ''}</Text>
                </Text>
                {isOpen ? (
                  <View style={{ marginTop: 4 }}>
                    <Text style={{ color: muted, fontSize: 11 }}>Started with {money(r.startUsd)}{r.brokerEquityUsd !== null ? ` · the broker's own demo balance: ${money(r.brokerEquityUsd)} (not used for sizing)` : ''}</Text>
                    {r.note ? <Text style={{ color: muted, fontSize: 11 }}>{r.note}</Text> : null}
                    {r.sizeSkips ? <Text style={{ color: ORANGE, fontSize: 11 }}>Skipped setups are what this account size can't take yet; the lanes keep learning from the ones it can.</Text> : null}
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                      <Text style={{ color: muted, fontSize: 11 }}>Add</Text>
                      {[100, 250, 500].map((v) => (
                        <Pressable key={v} disabled={busy} onPress={() => void addTo(r, v)} style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, borderWidth: 1, borderColor: '#334155' }}>
                          <Text style={{ color: GREEN, fontSize: 11 }}>+${v}</Text>
                        </Pressable>
                      ))}
                      <Pressable disabled={busy} onPress={() => void resetOne(r)} style={{ paddingHorizontal: 10, paddingVertical: 3, borderRadius: 999, backgroundColor: rowArmed === r.key ? '#F87171' : '#1E293B' }}>
                        <Text style={{ color: rowArmed === r.key ? '#0B1220' : '#E2E8F0', fontSize: 11, fontFamily: 'Inter_700Bold' }}>{rowArmed === r.key ? `Tap again: reset this bot to $${amount}` : `Reset this bot to $${amount}`}</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </>
      ) : null}

      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10, flexWrap: 'wrap' }}>
        <Text style={{ color: muted, fontSize: 11 }}>Reset amount (open a bot above to reset just that one)</Text>
        {[250, 500, 1000, 2500].map((v) => (
          <Pressable key={v} onPress={() => setAmount(v)} style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, borderWidth: 1, borderColor: amount === v ? GREEN : '#334155' }}>
            <Text style={{ color: amount === v ? GREEN : muted, fontSize: 11 }}>${v.toLocaleString()}</Text>
          </Pressable>
        ))}
        <Pressable disabled={busy} onPress={() => void reset()} style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, backgroundColor: armed ? '#F87171' : '#1E293B' }}>
          <Text style={{ color: armed ? '#0B1220' : '#E2E8F0', fontSize: 11, fontFamily: 'Inter_700Bold' }}>{busy ? 'Working…' : armed ? `Tap again: reset ALL to $${amount}` : 'Reset all'}</Text>
        </Pressable>
      </View>
      {msg ? <Text style={{ color: muted, fontSize: 11, marginTop: 4 }}>{msg}</Text> : null}
      </>
      ) : null}
    </View>
  );
}

/** LIVE view: each real-money account's own numbers. Demo capital and resets never apply here. */
function LiveBalances({ rows, error, muted }: { rows: LiveBalanceRow[] | null; error: string; muted: string }) {
  if (error) return <Text style={{ color: '#F87171', fontSize: 11 }}>{error}</Text>;
  if (!rows) return <ActivityIndicator color={LIVE_RED} style={{ marginTop: 8 }} />;
  if (!rows.length) return <Text style={{ color: muted, fontSize: 11, marginTop: 4 }}>No live accounts connected.</Text>;
  const total = rows.reduce((a, r) => a + (r.equityUsd ?? 0), 0);
  const today = rows.reduce((a, r) => a + (r.todayPnlUsd ?? 0), 0);
  return (
    <>
      <Text style={{ color: muted, fontSize: 11, marginTop: 2 }}>
        Real money. Balances are cash only (trade credit out).{' '}
        <Text style={{ color: today >= 0 ? GREEN : ORANGE, fontFamily: 'Inter_700Bold' }}>All live {money(total)} ({today >= 0 ? '+' : '−'}{money(Math.abs(today))} today)</Text>
      </Text>
      {rows.map((r) => {
        const up = (r.todayPnlUsd ?? 0) >= 0;
        return (
          <View key={r.accountId} style={{ marginTop: 8, borderRadius: 10, borderWidth: 1, borderColor: LIVE_RED, padding: 8, backgroundColor: 'rgba(15,23,42,0.6)' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Ionicons name={BOT_ICON[r.bot]} size={14} color={LIVE_RED} />
              <Text style={{ color: '#E2E8F0', fontSize: 12, fontFamily: 'Inter_600SemiBold', flex: 1 }} numberOfLines={1}>
                {r.label} <Text style={{ color: muted, fontFamily: 'Inter_400Regular' }}>{r.halted ? '· halted' : r.enabled ? '· bot on' : '· bot off'}</Text>
              </Text>
              <Text style={{ color: '#E2E8F0', fontSize: 13, fontFamily: 'Inter_700Bold' }}>{r.equityUsd !== null ? money(r.equityUsd) : '—'}</Text>
            </View>
            <LiveBar row={r} />
            <Text style={{ color: up ? GREEN : ORANGE, fontSize: 11, marginTop: 3 }}>
              {r.todayPnlUsd !== null ? `${up ? '+' : '−'}${money(Math.abs(r.todayPnlUsd))} (${up ? '+' : ''}${(r.todayPnlPct ?? 0).toFixed(1)}%) today` : 'no data yet'}
              <Text style={{ color: muted }}> · {r.tradesToday} today · {r.tradesTotal} total · realized {r.realizedUsd >= 0 ? '+' : '−'}{money(Math.abs(r.realizedUsd))}</Text>
            </Text>
            <Text style={{ color: muted, fontSize: 11 }}>
              Cash {r.cashUsd !== null ? money(r.cashUsd) : '—'} · trade credit {r.creditUsd ? money(r.creditUsd) : '—'} · free margin {r.freeMarginUsd !== null ? money(r.freeMarginUsd) : '—'}
            </Text>
            {r.halted ? <Text style={{ color: '#F87171', fontSize: 11 }}>{r.halted}</Text> : null}
          </View>
        );
      })}
    </>
  );
}

/**
 * The whole account in one bar: cash (solid, green up / orange down today), then trade
 * credit (lighter, never risked). The tick marks where today's cash started.
 */
export function liveBarParts(r: Pick<LiveBalanceRow, 'cashUsd' | 'equityUsd' | 'creditUsd' | 'todayPnlUsd'>): { cash: number; credit: number; start: number | null } {
  const cash = Math.max(0, r.cashUsd ?? r.equityUsd ?? 0);
  const credit = Math.max(0, r.creditUsd ?? 0);
  const total = cash + credit;
  if (total <= 0) return { cash: 0, credit: 0, start: null };
  const startCash = r.todayPnlUsd !== null ? cash - r.todayPnlUsd : null;
  return { cash: cash / total, credit: credit / total, start: startCash !== null ? Math.max(0, Math.min(1, startCash / total)) : null };
}

function LiveBar({ row }: { row: LiveBalanceRow }) {
  const { cash, credit, start } = liveBarParts(row);
  const up = (row.todayPnlUsd ?? 0) >= 0;
  return (
    <View style={{ marginTop: 6 }}>
      <View style={{ height: 6, borderRadius: 3, backgroundColor: '#1E293B', overflow: 'hidden', flexDirection: 'row' }}>
        <View style={{ width: `${cash * 100}%`, height: 6, backgroundColor: up ? GREEN : ORANGE }} />
        <View style={{ width: `${credit * 100}%`, height: 6, backgroundColor: 'rgba(248,113,113,0.35)' }} />
        {start !== null ? <View style={{ position: 'absolute', left: `${start * 100}%`, top: 0, bottom: 0, width: 1, backgroundColor: '#E2E8F0' }} /> : null}
      </View>
      {credit > 0 ? <Text style={{ color: '#94A3B8', fontSize: 10, marginTop: 2 }}>Cash {Math.round(cash * 100)}% · credit {Math.round(credit * 100)}% of the account</Text> : null}
    </View>
  );
}
