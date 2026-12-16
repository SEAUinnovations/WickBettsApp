// Prop firm bot (Lucid on Tradovate): pick which Lucid account each
// Tradovate login is, then watch the bot trade inside that account's rules.
// Numbers come from the server's guard (services/autotrade/propfirm/guard.ts),
// the same ones the bot obeys.

import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { Btn, Chips, Field, GREEN, Meter, Metric, ORANGE, Stepper, fmtTime, s as ui, type Api, type ConfirmTap, type Run } from './shared';
import { useActive } from '@/hooks/useActive';
import { TradeBasisCard, type TradeBasis } from './TradeBasisCard';

type Plan = 'flex' | 'pro' | 'direct' | 'daily';
type Phase = 'eval' | 'funded';

interface Catalog {
  firms: Array<{ key: string; label: string; verifiedAt: string; plans: Array<{ plan: Plan; label: string; phases: Phase[]; sizes: number[]; blurb: string; options: { dll: string; consistency50: string | null; drawdown: string[] | null } }> }>;
  connect: { platforms: Array<{ key: string; label: string; ready: boolean; how: string }>; notTradelocker: string };
  rrs: number[];
  bot: { minHoldSecDefault: number; flattenEt: string; lastEntryEt: string; maxEntriesPerDay: number; minEntryGapMin: number; dllUse: number; mllCushion: number; capUse: number };
}

interface Status {
  balance: number; equity: number; mll: number; mllLocked: boolean; roomToMll: number; dll: number | null; dayPnl: number; lossBudget: number; stopForDay: string | null;
  profit: number; goal: number; goalLabel: string; consistency: number | null; consistencyLimit: number | null; dayCap: number | null; capIsConsistency: boolean;
  maxMicros: number; tradingDays: number; minDays: number; qualifyingDays: number | null; goalReached: boolean; microscalpShare: number; inactiveDays: number | null;
  window: 'open' | 'no_new_entries' | 'flatten' | 'closed'; flatByEt: string;
}
interface Settings { minHoldSec: number; stopMode: 'immediate' | 'after_hold'; maxEntriesPerDay: number; rrs: number[]; maxRiskUsd: number | null }
interface PropAccount {
  id: string; label: string; environment: string; enabled?: boolean; haltedReason?: string | null; lastError?: string | null;
  prop: null | {
    plan: Plan; phase: Phase; size: number; options: { dll?: boolean; consistency50?: boolean; drawdown?: 'eod' | 'intraday' }; settings: Settings;
    rules: { label: string; mll: { amount: number; type: string; trailUntil: number; lockedAt: number }; consistencyPct: number | null; maxMinis: number; sources: string[]; newsIsHardBreach: boolean };
    status: Status; statusAt: number | null; days: Array<{ date: string; pnl: number }>; payouts: number;
    open: Array<{ contract: string; side: string; qty: number; entry: number; stop: number; target: number; targetSet: boolean; rr: number; openedAt: number; holdUntil: number; basis?: TradeBasis | null }>;
    lanes: number;
  };
}
interface Lane { id: string; playbook: string; symbol: string; rr: number; stage: string; why: string | null; stats: { trades: number; winRate: number; avgR: number; score: number; shared?: { stage: string; combinedAvgR: number } | null } | null; tradesPerDay: number }

const usd = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? '—' : `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString(undefined, { maximumFractionDigits: 0 })}`);
const pctTxt = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${Math.round(n * 100)}%`);
const STAGE_COLOR: Record<string, string> = { active: GREEN, probation: '#38BDF8', learning: '#A78BFA', benched: '#94A3B8' };
const WINDOW_TXT: Record<Status['window'], string> = { open: 'Trading', no_new_entries: 'No new entries (after 4:00 PM ET)', flatten: 'Flattening for Lucid close', closed: 'Market closed (reopens 6 PM ET)' };
const SYM: Record<string, string> = { NAS100: 'MNQ', SPX500: 'MES', US30: 'MYM', XAUUSD: 'MGC', XAGUSD: 'SIL' };

export function PropFirmCard({ api, run, busy, confirmTap }: { api: Api; run: Run; busy: string | null; confirmTap: ConfirmTap }) {
  const active = useActive();
  const colors = useColors();
  const [cat, setCat] = useState<Catalog | null>(null);
  const [accts, setAccts] = useState<PropAccount[] | null>(null);
  const [lanes, setLanes] = useState<{ lanes: Lane[]; grading: { running: boolean; lastRun: number | null } } | null>(null);
  const [edit, setEdit] = useState<string | null>(null);
  const [showLanes, setShowLanes] = useState(false);
  const load = useCallback(async () => {
    const [c, a, l] = await Promise.all([
      api<Catalog>('/prop/catalog').catch(() => null),
      api<{ accounts: PropAccount[] }>('/prop').catch(() => null),
      api<{ lanes: Lane[]; grading: { running: boolean; lastRun: number | null } }>('/prop/lanes').catch(() => null),
    ]);
    if (c) setCat(c);
    if (a) setAccts(a.accounts);
    if (l) setLanes(l);
  }, [api]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    void load();
    const h = setInterval(() => void load(), 20_000);
    return () => clearInterval(h);
  }, [load, active]);
  if (!cat || !accts) return <Text style={[ui.small, { color: colors.mutedForeground }]}>Loading…</Text>;
  const lucid = cat.firms[0]!;

  return (
    <View>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        Trades Lucid Trading accounts with the GenesisFX playbooks at 1:2, 1:3 and 1:4, inside each account's own rules: Max Loss Limit trail and lock, daily loss limit, consistency, contract limits and scaling, flat by {cat.bot.flattenEt} PM ET, no hedging across accounts. Every trade has a stop from the fill, goes to break-even once it's 20% of the way to its target, trails from the first profit, and is held at least {cat.bot.minHoldSecDefault / 60} minutes before it can take profit; at most {cat.bot.maxEntriesPerDay} entries a day, {cat.bot.minEntryGapMin}+ min apart. Lucid rules checked {lucid.verifiedAt}.
      </Text>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>HOW LUCID CONNECTS</Text>
      {cat.connect.platforms.map((p) => (
        <Text key={p.key} style={[ui.small, { color: p.ready ? colors.foreground : ORANGE }]}>
          {p.ready ? '✓' : '✕'} {p.label}: {p.how}
        </Text>
      ))}
      <Text style={[ui.small, { color: colors.mutedForeground }]}>{cat.connect.notTradelocker}</Text>

      {accts.length === 0 ? (
        <Text style={[ui.warn]}>No Tradovate login connected yet. Open Connect brokers → Tradovate → Sign in with Tradovate (Demo) with your Lucid login.</Text>
      ) : null}

      {accts.map((a) =>
        edit === a.id ? (
          <SetupForm key={a.id} acct={a} cat={cat} busy={busy} onCancel={() => setEdit(null)}
            onSave={(body) => void run(`prop-${a.id}`, async () => { await api(`/prop/accounts/${a.id}`, 'PUT', body); setEdit(null); await load(); })} />
        ) : !a.prop ? (
          <View key={a.id} style={[ui.subCard, { borderColor: colors.border }]}>
            <View style={ui.rowBetween}>
              <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>{a.label} · Tradovate {a.environment} · regular futures bot</Text>
              <Btn label="Set up as Lucid account" icon="shield-checkmark-outline" disabled={busy !== null} onPress={() => setEdit(a.id)} />
            </View>
          </View>
        ) : (
          <AccountStatus key={a.id} a={a} onEdit={() => setEdit(a.id)} busy={busy}
            onToggle={() => void run(`prop-on-${a.id}`, async () => { await api(`/accounts/${a.id}`, 'PATCH', { enabled: !a.enabled }); await load(); })}
            onPayout={(amount) => confirmTap(`prop-pay-${a.id}`, async () => { await api(`/prop/accounts/${a.id}/payout`, 'POST', { amount }); await load(); })}
            onClear={() => confirmTap(`prop-clear-${a.id}`, async () => { await api(`/prop/accounts/${a.id}`, 'PUT', { firm: null }); await load(); })} />
        ),
      )}

      <Pressable onPress={() => setShowLanes((v) => !v)} style={{ marginTop: 12 }}>
        <Text style={[ui.fieldLabel, { color: colors.primary }]}>
          PROP LANES · 1:2 / 1:3 / 1:4 {lanes ? `· ${lanes.lanes.filter((l) => l.stage === 'active').length} active, ${lanes.lanes.filter((l) => l.stage === 'probation').length} probation of ${lanes.lanes.length}` : ''} {showLanes ? '▲' : '▼'}
        </Text>
      </Pressable>
      {showLanes && lanes ? (
        <View>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>
            Each playbook replayed on 60 days of CME micro futures with the prop rules (no profit inside the hold, trail from the first profit, 2 ticks of costs). Active lanes trade every Lucid account; probation lanes trade evaluations at half risk. Last graded {lanes.grading.lastRun ? fmtTime(lanes.grading.lastRun) : 'not yet'}{lanes.grading.running ? ' (grading now…)' : ''}.
          </Text>
          <View style={ui.btnRow}>
            <Btn label={busy === 'prop-grade' ? 'Starting…' : 'Re-grade lanes now'} icon="refresh" disabled={busy !== null || lanes.grading.running} onPress={() => void run('prop-grade', async () => { await api('/prop/lanes/grade', 'POST'); await load(); })} />
          </View>
          {lanes.lanes.slice(0, 24).map((l) => (
            <View key={l.id} style={{ flexDirection: 'row', gap: 6, marginTop: 4, alignItems: 'center' }}>
              <Text style={{ color: STAGE_COLOR[l.stage] ?? colors.mutedForeground, fontFamily: 'Inter_700Bold', fontSize: 10, width: 66 }}>{l.stage.toUpperCase()}</Text>
              <Text style={[ui.small, { color: colors.foreground, flex: 1 }]} numberOfLines={1}>
                {SYM[l.symbol] ?? l.symbol} · {l.playbook} · 1:{l.rr}
              </Text>
              <Text style={[ui.small, { color: colors.mutedForeground }]}>
                {l.stats ? `${l.stats.trades} tr · ${pctTxt(l.stats.winRate)} · ${l.stats.avgR >= 0 ? '+' : ''}${l.stats.avgR.toFixed(2)}R${l.stats.shared ? ` (w/ CFD ${l.stats.shared.combinedAvgR >= 0 ? '+' : ''}${l.stats.shared.combinedAvgR.toFixed(2)}R)` : ''} · ${l.tradesPerDay.toFixed(1)}/day` : 'not graded'}
              </Text>
            </View>
          ))}
          {lanes.lanes.length === 0 ? <Text style={[ui.small, { color: colors.mutedForeground }]}>No lanes graded yet: needs DATABENTO_API_KEY; grading runs on the first prop tick or with the button.</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

function AccountStatus({ a, onEdit, onPayout, onClear, onToggle, busy }: { a: PropAccount; onEdit: () => void; onPayout: (amount: number) => void; onClear: () => void; onToggle: () => void; busy: string | null }) {
  const colors = useColors();
  const [payout, setPayout] = useState('');
  const now = Date.now();
  const p = a.prop!;
  const st = p.status;
  const goalShare = st.goal > 0 ? Math.max(0, st.profit) / st.goal : 0;
  const capShare = st.dayCap ? Math.max(0, st.dayPnl) / st.dayCap : 0;
  return (
    <View style={[ui.subCard, { borderColor: st.stopForDay ? colors.destructive : st.goalReached ? GREEN : colors.border }]}>
      <View style={ui.rowBetween}>
        <Text style={[ui.cardTitle, { color: colors.foreground }]}>{a.label}</Text>
        <Btn label={a.enabled ? 'Bot on · turn off' : 'Turn bot on'} icon={a.enabled ? 'pause-outline' : 'play-outline'} tone={a.enabled ? 'default' : 'go'} disabled={busy !== null} onPress={onToggle} />
      </View>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        {p.statusAt ? `Updated ${Math.max(0, Math.round((now - p.statusAt) / 60_000))} min ago` : 'Not read from Tradovate yet'}
        {a.enabled ? '' : ' · bot off: still tracking the Lucid rules (every 5 min), not trading'}
        {a.haltedReason ? ` · halted: ${a.haltedReason}` : ''}
      </Text>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        {p.rules.label} · {p.rules.mll.type === 'eod' ? 'EOD' : 'intraday'} drawdown · max {p.rules.maxMinis} minis ({st.maxMicros} micros now) · hold ≥ {p.settings.minHoldSec}s · lanes 1:{p.settings.rrs.join(', 1:')} · {p.lanes} tradable lanes
      </Text>
      <Text style={[ui.small, { color: st.window === 'open' ? GREEN : ORANGE }]}>{WINDOW_TXT[st.window]}{st.flatByEt !== '16:45' ? ` · early close ${st.flatByEt} ET` : ''}</Text>
      {st.stopForDay ? <Text style={[ui.error, { color: colors.destructive }]}>Done for today: {st.stopForDay}</Text> : null}
      {st.goalReached ? <Text style={[ui.small, { color: GREEN, fontFamily: 'Inter_700Bold' }]}>{st.goalLabel} reached. {p.phase === 'eval' ? 'Lucid upgrades the account in 5–30 min: then edit the phase to funded.' : 'Request the payout in Lucid, then tap Payout taken.'}</Text> : null}
      {a.lastError ? <Text style={[ui.small, { color: colors.destructive }]}>{a.lastError}</Text> : null}

      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
        <Metric label="EQUITY" value={usd(st.equity)} />
        <Metric label={`MAX LOSS LIMIT${st.mllLocked ? ' · LOCKED' : ''}`} value={usd(st.mll)} />
        <Metric label="ROOM TO MLL" value={usd(st.roomToMll)} tone={st.roomToMll < p.rules.mll.amount * 0.35 ? 'bad' : undefined} />
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
        <Metric label="TODAY" value={usd(st.dayPnl)} tone={st.dayPnl >= 0 ? 'good' : 'bad'} />
        <Metric label="LUCID DLL" value={st.dll === null ? 'none' : usd(st.dll)} />
        <Metric label="BOT CAN STILL LOSE" value={usd(st.lossBudget)} tone={st.lossBudget <= 0 ? 'bad' : undefined} />
      </View>

      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 10 }]}>{st.goalLabel.toUpperCase()} · {usd(st.profit)} OF {usd(st.goal)}</Text>
      <Meter share={goalShare} tone={goalShare >= 1 ? 'green' : 'purple'} />
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>
        {st.capIsConsistency ? `TODAY VS CONSISTENCY CAP (${pctTxt(st.consistencyLimit)} RULE)` : 'TODAY VS DAILY TARGET'} · {usd(st.dayPnl)} OF {usd(st.dayCap)}
      </Text>
      <Meter share={capShare} tone={capShare >= 0.85 ? 'orange' : 'green'} />
      <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>
        Consistency {pctTxt(st.consistency)}{st.consistencyLimit !== null ? ` (limit ${pctTxt(st.consistencyLimit)})` : ' (no rule)'} · days {st.tradingDays}/{st.minDays}
        {st.qualifyingDays !== null ? ` · qualifying days ${st.qualifyingDays}/5` : ''} · payouts {p.payouts} · quick-trade profit share {pctTxt(st.microscalpShare)} (Lucid flags over 50% from ≤5s holds)
        {st.inactiveDays !== null && st.inactiveDays > 7 ? ` · ${st.inactiveDays} days since a closed trade` : ''}
      </Text>
      {p.rules.newsIsHardBreach ? <Text style={[ui.small, { color: ORANGE }]}>LucidDaily funded: the bot is flat 3 min before high-impact USD news and takes no entries 15 min before to 5 min after.</Text> : null}

      {p.open.length ? <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>OPEN</Text> : null}
      {p.open.map((t) => (
        <View key={`${t.contract}${t.openedAt}`} style={{ marginBottom: 6 }}>
          <Text style={[ui.small, { color: colors.foreground }]}>
            {t.side.toUpperCase()} {t.qty} {t.contract} @ {t.entry} · stop {t.stop}{(t.side === 'buy' ? t.stop >= t.entry : t.stop <= t.entry) ? ' (break-even or better)' : ` · break-even at ${(t.entry + (t.target - t.entry) * 0.2).toFixed(2)}`} · 1:{t.rr} target {t.target} {t.targetSet ? '(set)' : `(held back: hold ends in ${Math.max(0, Math.round((t.holdUntil - now) / 1000))}s)`}
          </Text>
          <TradeBasisCard basis={t.basis} />
        </View>
      ))}
      {p.days.length ? (
        <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]} numberOfLines={2}>
          Days: {p.days.slice(-8).map((d) => `${d.date.slice(5)} ${d.pnl >= 0 ? '+' : '−'}$${Math.abs(d.pnl).toFixed(0)}`).join(' · ')}
        </Text>
      ) : null}

      {p.phase === 'funded' ? (
        <Field label="Payout amount" hint="when Lucid pays one" numeric placeholder="e.g. 2000" value={payout} onChange={setPayout}
          help="Tap Payout taken after requesting it in Lucid: the withdrawal isn't counted as a trading loss, and a new payout cycle starts." />
      ) : null}
      <View style={ui.btnRow}>
        <Btn label="Edit account" icon="create-outline" disabled={busy !== null} onPress={onEdit} />
        {p.phase === 'funded' ? <Btn label="Payout taken" icon="cash-outline" tone="go" disabled={busy !== null || !(Number(payout) >= 500)} onPress={() => onPayout(Number(payout))} /> : null}
        <Btn label="Not a prop account" icon="close-circle-outline" tone="danger" disabled={busy !== null} onPress={onClear} />
      </View>
    </View>
  );
}

function SetupForm({ acct, cat, busy, onSave, onCancel }: { acct: PropAccount; cat: Catalog; busy: string | null; onSave: (body: unknown) => void; onCancel?: () => void }) {
  const colors = useColors();
  const cur = acct.prop;
  const plans = cat.firms[0]!.plans;
  const [plan, setPlan] = useState<Plan>(cur?.plan ?? 'flex');
  const [phase, setPhase] = useState<Phase>(cur?.phase ?? 'eval');
  const [size, setSize] = useState<string>(String(cur?.size ?? 50000));
  const [dll, setDll] = useState<'on' | 'off'>(cur?.options.dll === false ? 'off' : cur?.options.dll ? 'on' : plan === 'pro' ? 'on' : 'off');
  const [c50, setC50] = useState<'40' | '50'>(cur?.options.consistency50 ? '50' : '40');
  const [dd, setDd] = useState<'intraday' | 'eod'>(cur?.options.drawdown ?? 'intraday');
  const [hold, setHold] = useState<number>(cur?.settings.minHoldSec ?? cat.bot.minHoldSecDefault);
  const [stopMode, setStopMode] = useState<'immediate' | 'after_hold'>(cur?.settings.stopMode ?? 'immediate');
  const [perDay, setPerDay] = useState<number>(cur?.settings.maxEntriesPerDay ?? 4);
  const [rrs, setRrs] = useState<number[]>(cur?.settings.rrs ?? cat.rrs);
  const [maxRisk, setMaxRisk] = useState<string>(cur?.settings.maxRiskUsd ? String(cur.settings.maxRiskUsd) : '');
  const meta = plans.find((p) => p.plan === plan)!;
  const phaseNow: Phase = meta.phases.includes(phase) ? phase : meta.phases[0]!;
  const sizeLabels = Object.fromEntries(meta.sizes.map((z) => [String(z), `${z / 1000}K`]));
  const showDll = plan === 'flex' || plan === 'daily' || (plan === 'pro' && phaseNow === 'funded');
  return (
    <View style={[ui.subCard, { borderColor: colors.primary }]}>
      <Text style={[ui.cardTitle, { color: colors.foreground }]}>{acct.label}: which Lucid account is this?</Text>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>PLAN</Text>
      <Chips options={plans.map((p) => p.plan)} value={plan} onChange={setPlan} labels={Object.fromEntries(plans.map((p) => [p.plan, p.label])) as Record<Plan, string>} />
      <Text style={[ui.small, { color: colors.mutedForeground }]}>{meta.blurb}</Text>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>PHASE</Text>
      <Chips options={meta.phases} value={phaseNow} onChange={setPhase} labels={{ eval: 'Evaluation', funded: 'Funded' }} />
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>SIZE</Text>
      <Chips options={meta.sizes.map(String)} value={size} onChange={setSize} labels={sizeLabels} />
      {showDll ? (
        <>
          <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>DAILY LOSS LIMIT (CHOSEN AT CHECKOUT)</Text>
          <Chips options={['on', 'off'] as const} value={dll} onChange={setDll} labels={{ on: 'DLL on', off: 'DLL off' }} />
        </>
      ) : null}
      {plan === 'flex' && phaseNow === 'eval' ? (
        <>
          <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>CONSISTENCY</Text>
          <Chips options={['40', '50'] as const} value={c50} onChange={setC50} labels={{ '40': '40% (standard)', '50': '50% add-on' }} />
        </>
      ) : null}
      {plan === 'daily' ? (
        <>
          <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>DRAWDOWN</Text>
          <Chips options={['intraday', 'eod'] as const} value={dd} onChange={setDd} labels={{ intraday: 'Intraday', eod: 'End of day (add-on)' }} />
        </>
      ) : null}

      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 10 }]}>BOT SETTINGS</Text>
      <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
        <Stepper label="MIN HOLD BEFORE PROFIT" value={hold} step={15} min={30} max={900} format={(v) => (v % 60 ? `${Math.floor(v / 60)}m ${v % 60}s` : `${v / 60} min`)} onChange={setHold} />
        <Stepper label="MAX ENTRIES / DAY" value={perDay} step={1} min={1} max={cat.bot.maxEntriesPerDay} format={(v) => String(v)} onChange={setPerDay} />
      </View>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>STOP LOSS DURING THE HOLD</Text>
      <Chips options={['immediate', 'after_hold'] as const} value={stopMode} onChange={setStopMode} labels={{ immediate: 'Strategy stop from the fill', after_hold: 'Wider safety stop, strategy stop after the hold' }} />
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        Lucid's flag is about quick profits, not quick losses, so a stop from the fill can't trigger it; the take-profit is what the hold holds back. "Wider safety stop" keeps a stop on the broker at all times (up to 2× the strategy stop, inside the day's loss budget) and tightens it when the hold ends. The bot never trades with no stop.
      </Text>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>LANES (REWARD : RISK)</Text>
      <View style={ui.chips}>
        {cat.rrs.map((r) => {
          const on = rrs.includes(r);
          return (
            <Pressable key={r} onPress={() => setRrs(on ? rrs.filter((x) => x !== r) : [...rrs, r].sort())} style={[ui.chip, { borderColor: on ? colors.primary : colors.border, backgroundColor: on ? colors.secondary : 'transparent' }]}>
              <Text style={[ui.chipText, { color: on ? colors.primary : colors.mutedForeground }]}>1:{r}</Text>
            </Pressable>
          );
        })}
      </View>
      <Field label="Max $ risk per trade" hint="optional" numeric placeholder="Bot picks the risk with the best pass odds" value={maxRisk} onChange={setMaxRisk} />
      <View style={ui.btnRow}>
        <Btn label={busy === `prop-${acct.id}` ? 'Saving…' : 'Save Lucid account'} icon="shield-checkmark-outline" tone="go" disabled={busy !== null || rrs.length === 0}
          onPress={() =>
            onSave({
              firm: 'lucid',
              plan,
              phase: phaseNow,
              size: Number(size),
              options: { ...(showDll ? { dll: dll === 'on' } : {}), ...(plan === 'flex' && phaseNow === 'eval' && c50 === '50' ? { consistency50: true } : {}), ...(plan === 'daily' ? { drawdown: dd } : {}) },
              settings: { minHoldSec: hold, stopMode, maxEntriesPerDay: perDay, rrs, ...(Number(maxRisk) > 0 ? { maxRiskUsd: Number(maxRisk) } : {}) },
            })
          } />
        {onCancel ? <Btn label="Cancel" onPress={onCancel} /> : null}
      </View>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>Changing the plan, size or phase restarts the rule tracking (EOD peak, day history) from the current balance. If Lucid gives the funded account its own Tradovate account, connect that one and set it up here. Turn the bot on from the account's own card.</Text>
    </View>
  );
}
