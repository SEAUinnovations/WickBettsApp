// Stock bot (Robinhood Agentic): strategy lanes on stocks. DEMO = paper trades on
// Robinhood prices; LIVE = real orders after the paper record passes.
// Server: api-server routes/stocks.ts, services/stocks/stockBot.ts.

import React, { useCallback, useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { Btn, Chips, EnvToggle, Field, GREEN, Metric, ORANGE, LIVE_RED, fmtTime, s as ui, type Api, type ConfirmTap, type Run } from './shared';
import { useActive } from '@/hooks/useActive';
import { TradeBasisCard, type TradeBasis } from './TradeBasisCard';

interface Settings {
  enabled: boolean;
  mode: 'paper' | 'live';
  approval: 'propose' | 'auto';
  stopPct: number;
  breakEvenPct: number;
  riskPct: number;
  maxPositions: number;
  maxPositionPct: number;
  paperStartUsd: number;
  tickers: string[];
}
interface Position {
  id: string;
  mode: 'paper' | 'live';
  symbol: string;
  qty: number;
  entryPrice: number;
  stopPrice: number;
  status: 'open' | 'closed';
  exitPrice: number | null;
  exitReason: string | null;
  pnl: number | null;
  last: number | null;
  openPnl: number | null;
  openedAt: string;
  closedAt: string | null;
  /** Open positions: the lane and stat card the bot bought on. */
  basis?: TradeBasis | null;
}
interface Order { id: string; action: 'buy' | 'sell'; symbol: string; qty: number; limitPrice: number | null; stopPrice: number | null; reason: string | null; status: string; createdAt: string; result: { error?: string } | null }
interface Lane { id: string; symbol: string; playbook: string; stage: string; stageReason: string | null; enabled: boolean; stats: { trades?: number; winRate?: number; avgR?: number } | null }
interface Overview {
  settings: Settings;
  connected: boolean;
  autoAllowed: boolean;
  lastRunAt: string | null;
  lastRun: { skipped?: string; entries?: string[]; exits?: string[]; grading?: { graded: number; trading: number; errors: string[] } } | null;
  lastError: string | null;
  lastGradedAt: string | null;
  gate: { ready: boolean; checks: Array<{ key: string; label: string; value: string; done: boolean }> };
  paper: { startUsd: number; equity: number; cash: number; realized: number };
  live: { buyingPower: number | null; totalValue: number | null } | null;
  lanes: Lane[];
  positions: Position[];
  orders: Order[];
  playbooks: Array<{ key: string; name: string }>;
}

const usd = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? '—' : `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const signed = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${n >= 0 ? '+' : '−'}$${Math.abs(n).toFixed(2)}`);

export function StockBotCard({ adminApi, run, busy, confirmTap, armed }: { adminApi: Api; run: Run; busy: string | null; confirmTap: ConfirmTap; armed: string | null }) {
  const visible = useActive();
  const colors = useColors();
  const api: Api = useCallback(<T,>(p: string, m = 'GET', b?: unknown) => adminApi<T>(`/stocks${p}`, m, b), [adminApi]);
  const [o, setO] = useState<Overview | null>(null);
  const [err, setErr] = useState('');
  const [view, setView] = useState<'demo' | 'live' | null>(null);
  const [form, setForm] = useState<Record<string, string> | null>(null);
  const load = useCallback(() => api<Overview>('').then((x) => { setO(x); setErr(''); }).catch((e) => setErr((e as Error).message)), [api]);
  useEffect(() => {
    if (!visible) return; // paused while not visible
    void load();
    const id = setInterval(() => void load(), 30_000);
    return () => clearInterval(id);
  }, [load, visible]);

  const act = (key: string, fn: () => Promise<unknown>) =>
    run(key, async () => {
      setErr('');
      try {
        await fn();
      } catch (e) {
        setErr((e as Error).message);
        throw e;
      } finally {
        await load();
      }
    });

  if (!o) return <Text style={[ui.small, { color: err ? colors.destructive : colors.mutedForeground }]}>{err || 'Loading the stock bot…'}</Text>;
  const st = o.settings;
  const active: 'demo' | 'live' = st.mode === 'live' ? 'live' : 'demo';
  const shown = view ?? active;
  const mode = shown === 'live' ? 'live' : 'paper';
  const open = o.positions.filter((p) => p.mode === mode && p.status === 'open');
  const closed = o.positions.filter((p) => p.mode === mode && p.status === 'closed').slice(0, 15);
  const pending = o.orders.filter((x) => x.status === 'pending');
  const recentOrders = o.orders.filter((x) => x.status !== 'pending').slice(0, 8);
  const trading = o.lanes.filter((l) => l.enabled);
  const openPnl = open.reduce((a, p) => a + (p.openPnl ?? 0), 0);

  const startEdit = () =>
    setForm({
      stopPct: String(st.stopPct),
      breakEvenPct: String(st.breakEvenPct),
      riskPct: String(st.riskPct),
      maxPositions: String(st.maxPositions),
      maxPositionPct: String(st.maxPositionPct),
      paperStartUsd: String(st.paperStartUsd),
      tickers: st.tickers.join(', '),
    });

  return (
    <View>
      <EnvToggle value={shown} onChange={setView} demoLabel="DEMO · paper" liveLabel="LIVE · Robinhood" active={active} />

      {!o.connected ? <Text style={[ui.small, { color: ORANGE }]}>Connect Robinhood (Connect brokers → Robinhood Agentic) for prices and orders.</Text> : null}
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        Trades the best strategy lane on each stock (1H playbooks, long only), with your stop. Prices come from your own Robinhood connection.
        {st.mode === 'live' ? (st.approval === 'propose' ? ' LIVE buys wait for your Approve; stop exits go straight through.' : ' LIVE buys are automatic; stop exits too.') : ''}
      </Text>

      <View style={[ui.btnRow, { marginTop: 8 }]}>
        {shown === 'demo' ? (
          <>
            <Metric label="Paper equity" value={usd(o.paper.equity)} tone={o.paper.equity >= o.paper.startUsd ? 'good' : 'bad'} />
            <Metric label="Cash" value={usd(o.paper.cash)} />
            <Metric label="Realized" value={signed(o.paper.realized)} tone={o.paper.realized >= 0 ? 'good' : 'bad'} />
          </>
        ) : (
          <>
            <Metric label="Robinhood value" value={usd(o.live?.totalValue)} />
            <Metric label="Buying power" value={usd(o.live?.buyingPower)} />
          </>
        )}
        <Metric label="Open P&L" value={signed(openPnl)} tone={openPnl >= 0 ? 'good' : 'bad'} />
      </View>

      <View style={ui.btnRow}>
        <Btn label={st.enabled ? 'Turn bot off' : 'Turn bot on'} icon={st.enabled ? 'pause' : 'play'} tone={st.enabled ? 'default' : 'go'} disabled={busy !== null || !o.connected}
          onPress={() => void act('stk-on', () => api('/settings', 'PATCH', { enabled: !st.enabled }))} />
        <Btn label={busy === 'stk-grade' ? 'Grading…' : 'Grade lanes now'} icon="analytics-outline" disabled={busy !== null || !o.connected} onPress={() => void act('stk-grade', () => api('/regrade', 'POST'))} />
      </View>
      {o.lastRunAt ? (
        <Text style={[ui.small, { color: colors.mutedForeground }]}>
          Last check {fmtTime(o.lastRunAt)}{o.lastRun?.skipped ? ` · ${o.lastRun.skipped}` : ''}{o.lastRun?.entries?.length ? ` · ${o.lastRun.entries.join('; ')}` : ''}{o.lastRun?.exits?.length ? ` · ${o.lastRun.exits.join('; ')}` : ''}
        </Text>
      ) : null}
      {o.lastError ? <Text style={[ui.error, { color: colors.destructive }]}>Last error: {o.lastError}</Text> : null}
      {err ? <Text style={[ui.error, { color: colors.destructive }]}>{err}</Text> : null}

      {/* LIVE unlock */}
      <Text style={[ui.section, { color: colors.mutedForeground }]}>LIVE UNLOCK · PAPER RECORD</Text>
      {o.gate.checks.map((c) => (
        <Text key={c.key} style={[ui.small, { color: c.done ? GREEN : colors.mutedForeground }]}>{c.done ? '✓' : '○'} {c.label}: {c.value}</Text>
      ))}
      <View style={ui.btnRow}>
        {st.mode === 'paper' ? (
          <Btn label={armed === 'stk-live' ? 'Tap again: real money' : 'Switch to LIVE'} icon="flash-outline" tone="danger" disabled={busy !== null || !o.gate.ready}
            onPress={() => confirmTap('stk-live', () => api('/settings', 'PATCH', { mode: 'live', confirm: 'LIVE' }).then(load))} />
        ) : (
          <Btn label="Back to DEMO (paper)" icon="school-outline" disabled={busy !== null} onPress={() => void act('stk-paper', () => api('/settings', 'PATCH', { mode: 'paper' }))} />
        )}
      </View>
      {st.mode === 'live' ? (
        <>
          <Text style={[ui.fieldLabel, { color: colors.mutedForeground }]}>LIVE BUYS</Text>
          <Chips options={['propose', 'auto'] as const} value={st.approval} onChange={(v) => void act('stk-approval', () => api('/settings', 'PATCH', { approval: v }))}
            labels={{ propose: 'I approve each buy', auto: o.autoAllowed ? 'Automatic' : 'Automatic (needs STOCK_BOT_ALLOW_AUTO)' }} />
        </>
      ) : null}

      {/* Approvals */}
      {pending.length ? <Text style={[ui.section, { color: ORANGE }]}>WAITING FOR YOUR APPROVAL ({pending.length})</Text> : null}
      {pending.map((x) => (
        <View key={x.id} style={[ui.subCard, { borderColor: ORANGE }]}>
          <Text style={[ui.small, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]}>Buy {x.qty} {x.symbol} · limit {usd(x.limitPrice)} · stop {usd(x.stopPrice)}</Text>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>{x.reason} · {fmtTime(x.createdAt)} (expires after 30 min)</Text>
          <View style={ui.btnRow}>
            <Btn label="Approve (real money)" icon="checkmark" tone="go" disabled={busy !== null} onPress={() => void act(`stk-ok-${x.id}`, () => api(`/orders/${x.id}/approve`, 'POST'))} />
            <Btn label="Decline" icon="close" disabled={busy !== null} onPress={() => void act(`stk-no-${x.id}`, () => api(`/orders/${x.id}/decline`, 'POST'))} />
          </View>
        </View>
      ))}

      {/* Positions */}
      <Text style={[ui.section, { color: colors.mutedForeground }]}>OPEN · {shown === 'live' ? 'LIVE' : 'PAPER'} ({open.length})</Text>
      {!open.length ? <Text style={[ui.small, { color: colors.mutedForeground }]}>None.</Text> : null}
      {open.map((p) => (
        <View key={p.id} style={[ui.subCard, { borderColor: p.mode === 'live' ? LIVE_RED : colors.border }]}>
          <View style={ui.rowBetween}>
            <Text style={[ui.small, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]}>{p.symbol} · {p.qty} sh @ {usd(p.entryPrice)}</Text>
            <Text style={{ color: (p.openPnl ?? 0) >= 0 ? GREEN : colors.destructive, fontFamily: 'Inter_700Bold' }}>{signed(p.openPnl)}</Text>
          </View>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>Now {usd(p.last)} · stop {usd(p.stopPrice)}{p.stopPrice >= p.entryPrice ? ' (break-even)' : ''} · since {fmtTime(p.openedAt)}</Text>
          <TradeBasisCard basis={p.basis} />
          <Btn label={armed === `stk-close-${p.id}` ? `Tap again: sell${p.mode === 'live' ? ' (LIVE)' : ''}` : 'Close'} icon="close-circle-outline" tone="danger" disabled={busy !== null}
            onPress={() => confirmTap(`stk-close-${p.id}`, () => api(`/positions/${p.id}/close`, 'POST').then(load))} />
        </View>
      ))}
      {closed.length ? <Text style={[ui.section, { color: colors.mutedForeground }]}>CLOSED · {shown === 'live' ? 'LIVE' : 'PAPER'}</Text> : null}
      {closed.map((p) => (
        <Text key={p.id} style={[ui.small, { color: (p.pnl ?? 0) >= 0 ? GREEN : colors.destructive }]}>
          {p.symbol} {p.qty} sh · {usd(p.entryPrice)} → {usd(p.exitPrice)} · {signed(p.pnl)} · {p.exitReason} · {fmtTime(p.closedAt)}
        </Text>
      ))}
      {shown === 'live' && recentOrders.length ? (
        <>
          <Text style={[ui.section, { color: colors.mutedForeground }]}>LIVE ORDERS</Text>
          {recentOrders.map((x) => (
            <Text key={x.id} style={[ui.small, { color: x.status === 'failed' ? colors.destructive : colors.mutedForeground }]}>
              {x.action} {x.qty} {x.symbol} · {x.status}{x.result?.error ? `: ${x.result.error}` : ''} · {fmtTime(x.createdAt)}
            </Text>
          ))}
        </>
      ) : null}

      {/* Lanes */}
      <Text style={[ui.section, { color: colors.mutedForeground }]}>
        LANES · {trading.length} TRADING OF {o.lanes.length}{o.lastGradedAt ? ` · graded ${fmtTime(o.lastGradedAt)}` : ''}
      </Text>
      {o.lanes.length === 0 ? <Text style={[ui.small, { color: colors.mutedForeground }]}>Not graded yet. Tap "Grade lanes now".</Text> : null}
      {trading.map((l) => (
        <Text key={l.id} style={[ui.small, { color: colors.foreground }]}>
          <Text style={{ fontFamily: 'Inter_700Bold' }}>{l.symbol}</Text> · {o.playbooks.find((p) => p.key === l.playbook)?.name ?? l.playbook} · {l.stage}
          {l.stats?.trades ? ` · ${Math.round((l.stats.winRate ?? 0) * 100)}% wins, ${(l.stats.avgR ?? 0).toFixed(2)}R over ${l.stats.trades}` : ''}
        </Text>
      ))}
      {o.lastRun?.grading?.errors?.length ? <Text style={[ui.small, { color: ORANGE }]}>Couldn't read: {o.lastRun.grading.errors.slice(0, 3).join('; ')}</Text> : null}

      {/* Settings */}
      {!form ? (
        <View style={ui.btnRow}>
          <Btn label="Settings: stop, risk, tickers" icon="options-outline" disabled={busy !== null} onPress={startEdit} />
        </View>
      ) : (
        <>
          <Text style={[ui.section, { color: colors.mutedForeground }]}>SETTINGS</Text>
          <Field label="Stop (% below entry)" value={form.stopPct} numeric onChange={(v) => setForm({ ...form, stopPct: v })} help="Your stop. Suggested 20%." />
          <Field label="Move stop to break-even at (% up)" value={form.breakEvenPct} numeric onChange={(v) => setForm({ ...form, breakEvenPct: v })} />
          <Field label="Risk per trade (% of account)" value={form.riskPct} numeric onChange={(v) => setForm({ ...form, riskPct: v })} help="Loss if the stop is hit. Probation lanes use half on paper." />
          <Field label="Max open positions" value={form.maxPositions} numeric onChange={(v) => setForm({ ...form, maxPositions: v })} />
          <Field label="Max in one stock (% of account)" value={form.maxPositionPct} numeric onChange={(v) => setForm({ ...form, maxPositionPct: v })} />
          <Field label="Paper account size ($)" value={form.paperStartUsd} numeric onChange={(v) => setForm({ ...form, paperStartUsd: v })} />
          <Field label="Tickers (comma separated)" value={form.tickers} onChange={(v) => setForm({ ...form, tickers: v })} help="Blank = major ETFs + the bot watchlist." />
          <View style={ui.btnRow}>
            <Btn label="Save" icon="save-outline" tone="go" disabled={busy !== null}
              onPress={() => void act('stk-save', async () => {
                await api('/settings', 'PATCH', {
                  stopPct: Number(form.stopPct),
                  breakEvenPct: Number(form.breakEvenPct),
                  riskPct: Number(form.riskPct),
                  maxPositions: Number(form.maxPositions),
                  maxPositionPct: Number(form.maxPositionPct),
                  paperStartUsd: Number(form.paperStartUsd),
                  tickers: form.tickers.split(/[\s,]+/).filter(Boolean),
                });
                setForm(null);
              })} />
            <Btn label="Cancel" icon="close" disabled={busy !== null} onPress={() => setForm(null)} />
          </View>
        </>
      )}
    </View>
  );
}
