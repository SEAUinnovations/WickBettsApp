// Robinhood options desk: connect, limits, the 0DTE study, and proposals with
// their Greeks/theta projections and Approve / Decline.

import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { useColors } from '@/hooks/useColors';
import { Btn, Chips, GREEN, Metric, ORANGE, Stepper, fmtTime, s as ui, type Api, type ConfirmTap, type Run } from './shared';
import { LiveReadinessView, type Horizon, type Readiness } from './LiveReadinessView';

interface Stats { trades: number; winRate: number; avgPnlPct: number; expectancyUsd: number; profitFactor: number | null; maxDrawdownUsd: number; avgEntry: number }
interface Study { at: number; days: number; model: string; base: Stats; byEntryHour: Record<string, Stats>; byCap: Record<string, Stats>; byCutoff: Record<string, Stats>; byExit: Record<string, number>; verdict: string }
interface Settings {
  enabled: boolean; mode: 'propose' | 'auto'; maxPremiumUsd: number; maxNewPerDay: number; maxExitsPerDay: number; maxOpen: number;
  zeroDte: { enabled: boolean; priceCap: number; contracts: number; underlying: 'SPX' | 'XSP' | 'SPY' };
}
interface Row { day: number; atTarget: number; flat: number; atStop: number; thetaBurn: number }
interface Proposal {
  id: string; action: 'open' | 'close'; symbol: string; status: string; createdAt: string; decidedAt: string | null;
  data: {
    kind?: string; contract?: string; quantity?: number; limitPrice?: number; maxLossUsd?: number; reason?: string;
    projection?: { premium: number; expectedPct: number; pnlAtTargetPct: number; pnlAtStopPct: number; pnlFlatPct: number; thetaPctPerDay: number; breakevenAtHorizon: number; decayAccelDay: number | null; rows: Row[]; greeks: { delta: number; gamma: number; theta: number; vega: number } };
  };
  result: { detail?: string } | null;
}
interface Status {
  connected: boolean; connectedAt: string | null; lastError: string | null; redirectUri: string;
  tools: { read: string[]; order: string[] } | null; settings: Settings; autoAllowed: boolean; anthropicKeySet: boolean;
  lastRunAt: string | null; lastRun: { theses: number; candidates: number; passed: number; proposed: number; exits: number; note: string; rejected: Array<{ ticker: string; contract: string; why: string }> } | null;
  zeroDte: { study: Study | null; gate: { ok: boolean; why: string } };
  readiness?: Record<Horizon, Readiness> | null;
  proposals: Proposal[];
}

const pct = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(0)}%`;
const usd = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(n).toFixed(0)}`;

export function OptionsDeskCard({ adminApi, run, busy, confirmTap }: { adminApi: Api; run: Run; busy: string | null; confirmTap: ConfirmTap }) {
  const colors = useColors();
  const api: Api = useCallback(<T,>(p: string, m = 'GET', b?: unknown) => adminApi<T>(`/robinhood${p}`, m, b), [adminApi]);
  const [st, setSt] = useState<Status | null>(null);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const load = useCallback(() => api<Status>('').then((s) => { setSt(s); setErr(''); }).catch((e) => setErr((e as Error).message)), [api]);
  useEffect(() => { void load(); }, [load]);

  const act = (key: string, fn: () => Promise<unknown>, msg?: string) =>
    run(key, async () => {
      setErr('');
      try {
        await fn();
        if (msg) setNote(msg);
      } catch (e) {
        setErr((e as Error).message);
        throw e;
      } finally {
        await load();
      }
    });
  const patch = (body: Partial<Settings> & { confirm?: string }) => act('rh-settings', () => api('/settings', 'PATCH', body));

  if (!st) return <Text style={[ui.small, { color: err ? colors.destructive : colors.mutedForeground }]}>{err || 'Loading the options desk…'}</Text>;
  const s = st.settings;
  const pending = st.proposals.filter((p) => p.status === 'pending');
  const recent = st.proposals.filter((p) => p.status !== 'pending').slice(0, 8);

  return (
    <View>
      {note ? <Text style={[ui.small, { color: GREEN, marginBottom: 6 }]}>{note}</Text> : null}
      {err ? <Text style={[ui.small, { color: colors.destructive, marginBottom: 6 }]}>{err}</Text> : null}

      {/* Connection */}
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        {st.connected
          ? `Robinhood Agentic account connected ${fmtTime(st.connectedAt)} · ${st.tools?.read.length ?? 0} read / ${st.tools?.order.length ?? 0} order tools.`
          : 'Connect your Robinhood Agentic account (a separate, funded account you create in the Robinhood app). The desk trades single-leg calls and puts, so the most you can lose on a trade is its premium.'}
      </Text>
      {st.lastError ? <Text style={[ui.small, { color: ORANGE }]}>Last error: {st.lastError}</Text> : null}
      {!st.anthropicKeySet ? <Text style={[ui.small, { color: ORANGE }]}>ANTHROPIC_API_KEY isn't set in Railway: the agents can't run.</Text> : null}
      <View style={ui.btnRow}>
        {st.connected ? (
          <>
            <Btn label={busy === 'rh-run' ? 'Running…' : 'Run desk now'} icon="play" disabled={!!busy} onPress={() => act('rh-run', () => api('/run', 'POST'), 'Desk ran: see proposals below.')} />
            <Btn label="Disconnect" icon="log-out-outline" tone="danger" disabled={!!busy} onPress={() => act('rh-off', () => api('/disconnect', 'POST'), 'Disconnected from Robinhood.')} />
          </>
        ) : (
          <Btn label="Sign in with Robinhood" icon="link-outline" disabled={!!busy} onPress={() => act('rh-connect', async () => {
            const r = await api<{ url: string }>('/connect', 'POST');
            await WebBrowser.openBrowserAsync(r.url);
          }, 'Finish on the Robinhood page. When it says Connected, come back and pull to refresh.')} />
        )}
      </View>

      {/* Swing desk settings */}
      <Text style={[styles.h, { color: colors.foreground }]}>Swing options (14–60 DTE)</Text>
      <Chips options={['off', 'on'] as const} value={s.enabled ? 'on' : 'off'} onChange={(v) => patch({ enabled: v === 'on' })} labels={{ off: 'Desk off', on: 'Desk on' }} />
      <Chips options={['propose', 'auto'] as const} value={s.mode} labels={{ propose: 'Propose (I approve)', auto: 'Auto (real money)' }}
        onChange={(v) => (v === 'auto' ? confirmTap('rh-auto', () => patch({ mode: 'auto', confirm: 'LIVE' })) : patch({ mode: 'propose' }))} />
      {!st.autoAllowed ? <Text style={[ui.small, { color: colors.mutedForeground }]}>Auto mode stays locked until ROBINHOOD_AGENT_ALLOW_AUTO=true is set in Railway.</Text> : null}
      <Text style={[ui.small, { color: colors.mutedForeground }]}>New real-money entries on a horizon open only after its paper record on Alpaca meets every standard below (exits are never blocked). Auto mode also needs at least one horizon unlocked.</Text>
      <LiveReadinessView readiness={st.readiness} />
      <View style={[ui.btnRow, { gap: 8 }]}>
        <Stepper label="MAX PREMIUM / TRADE" value={s.maxPremiumUsd} step={50} min={50} max={5000} format={(v) => `$${v}`} onChange={(v) => patch({ maxPremiumUsd: v })} />
        <Stepper label="ENTRIES / DAY" value={s.maxNewPerDay} step={1} min={0} max={10} format={String} onChange={(v) => patch({ maxNewPerDay: v })} />
        <Stepper label="EXITS / DAY" value={s.maxExitsPerDay} step={1} min={1} max={20} format={String} onChange={(v) => patch({ maxExitsPerDay: v })} />
        <Stepper label="MAX OPEN" value={s.maxOpen} step={1} min={1} max={20} format={String} onChange={(v) => patch({ maxOpen: v })} />
      </View>
      {st.lastRun ? (
        <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>
          Last run {fmtTime(st.lastRunAt)}: {st.lastRun.theses} theses → {st.lastRun.candidates} contracts → {st.lastRun.passed} passed the Greeks/theta rules → {st.lastRun.proposed} proposed, {st.lastRun.exits} exits. {st.lastRun.note}
        </Text>
      ) : null}
      {st.lastRun?.rejected?.length ? (
        <Text style={[ui.small, { color: colors.mutedForeground }]}>
          Rejected: {st.lastRun.rejected.slice(0, 4).map((r) => `${r.ticker} ${r.contract} (${r.why})`).join(' · ')}
        </Text>
      ) : null}

      {/* 0DTE */}
      <Text style={[styles.h, { color: colors.foreground }]}>0DTE · same-day {s.zeroDte.underlying}</Text>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        One trade a day on the 15-minute opening-range breakout, strike closest to the money with an ask ≤ ${s.zeroDte.priceCap.toFixed(2)} (never above $2.00), +100% target, −50% stop, out by 3:30 pm ET. It only trades while the study below shows a positive expectancy.
      </Text>
      <Chips options={['off', 'on'] as const} value={s.zeroDte.enabled ? 'on' : 'off'} onChange={(v) => patch({ zeroDte: { ...s.zeroDte, enabled: v === 'on' } })} labels={{ off: '0DTE off', on: '0DTE on' }} />
      <Chips options={['SPX', 'XSP', 'SPY'] as const} value={s.zeroDte.underlying} onChange={(v) => patch({ zeroDte: { ...s.zeroDte, underlying: v } })} />
      <View style={[ui.btnRow, { gap: 8 }]}>
        <Stepper label="MAX ENTRY PRICE" value={s.zeroDte.priceCap} step={0.25} min={0.25} max={2} format={(v) => `$${v.toFixed(2)}`} onChange={(v) => patch({ zeroDte: { ...s.zeroDte, priceCap: v } })} />
        <Stepper label="CONTRACTS" value={s.zeroDte.contracts} step={1} min={1} max={10} format={String} onChange={(v) => patch({ zeroDte: { ...s.zeroDte, contracts: v } })} />
      </View>
      <View style={ui.btnRow}>
        <Btn label={busy === 'rh-study' ? 'Crunching ~60 sessions…' : 'Run 0DTE study'} icon="calculator-outline" disabled={!!busy} onPress={() => act('rh-study', () => api('/zero-dte/study', 'POST'))} />
      </View>
      <Text style={[ui.small, { color: st.zeroDte.gate.ok ? GREEN : ORANGE, marginTop: 6 }]}>{st.zeroDte.gate.ok ? 'Trading allowed: ' : 'Not trading: '}{st.zeroDte.gate.why}</Text>
      {st.zeroDte.study ? <StudyView study={st.zeroDte.study} /> : null}

      {/* Proposals */}
      <Text style={[styles.h, { color: colors.foreground }]}>Proposals {pending.length ? `· ${pending.length} to approve` : ''}</Text>
      {!pending.length && !recent.length ? <Text style={[ui.small, { color: colors.mutedForeground }]}>Nothing yet.</Text> : null}
      {pending.map((p) => (
        <ProposalView key={p.id} p={p}>
          <View style={ui.btnRow}>
            <Btn label={p.action === 'open' ? 'Approve buy' : 'Approve sell'} icon="checkmark" tone="go" disabled={!!busy}
              onPress={() => confirmTap(`rh-ok-${p.id}`, () => act(`rh-ok-${p.id}`, () => api(`/proposals/${p.id}/approve`, 'POST'), 'Sent to Robinhood.'))} />
            <Btn label="Decline" icon="close" tone="danger" disabled={!!busy} onPress={() => act(`rh-no-${p.id}`, () => api(`/proposals/${p.id}/decline`, 'POST'))} />
          </View>
        </ProposalView>
      ))}
      {recent.map((p) => <ProposalView key={p.id} p={p} />)}
    </View>
  );
}

function ProposalView({ p, children }: { p: Proposal; children?: React.ReactNode }) {
  const colors = useColors();
  const [open, setOpen] = useState(p.status === 'pending');
  const d = p.data;
  const pr = d.projection;
  const tone = p.status === 'placed' ? GREEN : p.status === 'pending' ? colors.primary : p.status === 'failed' ? colors.destructive : colors.mutedForeground;
  const rows = pr ? pickRows(pr.rows) : [];
  const max = rows.reduce((m, r) => Math.max(m, r.atTarget, r.flat), 0.01);
  return (
    <View style={[styles.prop, { borderColor: colors.border }]}>
      <Pressable onPress={() => setOpen((o) => !o)} accessibilityRole="button">
        <Text style={[ui.small, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>
          {p.action === 'open' ? 'Buy' : 'Sell to close'} {d.quantity}× {d.contract} {d.limitPrice ? `@ ≤ $${d.limitPrice}` : ''}
          <Text style={{ color: tone }}>  {p.status.toUpperCase()}</Text>
        </Text>
      </Pressable>
      {open ? (
        <>
          {d.maxLossUsd ? <Text style={[ui.small, { color: colors.mutedForeground }]}>Max loss {usd(d.maxLossUsd)} · {fmtTime(p.createdAt)}</Text> : null}
          {d.reason ? <Text style={[ui.small, { color: colors.mutedForeground }]}>{d.reason}</Text> : null}
          {pr ? (
            <>
              <View style={[ui.btnRow, { gap: 12 }]}>
                <Metric label="EXPECTED" value={pct(pr.expectedPct)} tone={pr.expectedPct >= 0 ? 'good' : 'bad'} />
                <Metric label="AT TARGET" value={pct(pr.pnlAtTargetPct)} tone="good" />
                <Metric label="FLAT" value={pct(pr.pnlFlatPct)} tone="bad" />
                <Metric label="AT STOP" value={pct(pr.pnlAtStopPct)} tone="bad" />
                <Metric label="THETA / DAY" value={`−${pr.thetaPctPerDay.toFixed(1)}%`} />
                <Metric label="DELTA" value={pr.greeks.delta.toFixed(2)} />
              </View>
              <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>
                Value by day (green = at target, grey = price flat, so the grey shrinking is theta){pr.decayAccelDay !== null ? `; decay speeds up from day ${pr.decayAccelDay}` : ''}. Breakeven at the horizon: {pr.breakevenAtHorizon.toFixed(2)}.
              </Text>
              {rows.map((r) => (
                <View key={r.day} style={styles.barRow}>
                  <Text style={[styles.day, { color: colors.mutedForeground }]}>d{r.day}</Text>
                  <View style={{ flex: 1 }}>
                    <View style={[styles.bar, { width: `${(r.atTarget / max) * 100}%`, backgroundColor: GREEN }]} />
                    <View style={[styles.bar, { width: `${(r.flat / max) * 100}%`, backgroundColor: colors.mutedForeground }]} />
                  </View>
                  <Text style={[styles.val, { color: colors.foreground }]}>${r.flat.toFixed(2)}</Text>
                </View>
              ))}
            </>
          ) : null}
          {p.result?.detail ? <Text style={[ui.small, { color: colors.mutedForeground }]}>Robinhood: {p.result.detail}</Text> : null}
        </>
      ) : null}
      {children}
    </View>
  );
}

function pickRows(rows: Row[]): Row[] {
  if (rows.length <= 7) return rows;
  const step = (rows.length - 1) / 6;
  return Array.from({ length: 7 }, (_, i) => rows[Math.round(i * step)]!);
}

function StudyView({ study }: { study: Study }) {
  const colors = useColors();
  const b = study.base;
  const table = (title: string, m: Record<string, Stats>) => (
    <View style={{ marginTop: 6 }}>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground }]}>{title}</Text>
      {Object.entries(m).map(([k, v]) => (
        <Text key={k} style={[ui.small, { color: v.expectancyUsd > 0 ? GREEN : colors.mutedForeground }]}>
          {k}: {v.trades} trades · {(v.winRate * 100).toFixed(0)}% wins · {usd(v.expectancyUsd)}/contract · PF {v.profitFactor === null ? '∞' : v.profitFactor.toFixed(2)}
        </Text>
      ))}
    </View>
  );
  return (
    <View style={{ marginTop: 6 }}>
      <Text style={[ui.small, { color: colors.foreground }]}>{study.verdict}</Text>
      <View style={[ui.btnRow, { gap: 12 }]}>
        <Metric label="SESSIONS" value={String(study.days)} />
        <Metric label="TRADES" value={String(b.trades)} />
        <Metric label="WIN RATE" value={`${(b.winRate * 100).toFixed(0)}%`} />
        <Metric label="EXPECTANCY" value={usd(b.expectancyUsd)} tone={b.expectancyUsd > 0 ? 'good' : 'bad'} />
        <Metric label="AVG ENTRY" value={`$${b.avgEntry.toFixed(2)}`} />
        <Metric label="MAX DD" value={usd(-b.maxDrawdownUsd)} tone="bad" />
      </View>
      <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 4 }]}>
        Exits: {study.byExit.target ?? 0} targets · {study.byExit.stop ?? 0} stops · {study.byExit.time ?? 0} time. Ran {fmtTime(study.at)}.
      </Text>
      {table('BY ENTRY PRICE CAP', study.byCap)}
      {table('BY ENTRY HOUR (ET)', study.byEntryHour)}
      {table('BY LAST ENTRY TIME (ET)', study.byCutoff)}
      <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6, fontStyle: 'italic' }]}>{study.model}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  h: { fontSize: 13, fontFamily: 'Inter_700Bold', marginTop: 16, marginBottom: 2 },
  prop: { borderWidth: 1, borderRadius: 10, padding: 10, marginTop: 8 },
  barRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 3 },
  day: { width: 28, fontSize: 10, fontFamily: 'Inter_600SemiBold' },
  bar: { height: 4, borderRadius: 2, marginVertical: 1 },
  val: { width: 52, fontSize: 10, textAlign: 'right', fontFamily: 'Inter_600SemiBold' },
});
