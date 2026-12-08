// The bot's built-in strategy pipeline for one account: every playbook on
// every symbol, graded on recent history, with what's trading, what's still
// learning and what's benched. Replaces hand-made strategies.
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { Btn, Chips, GREEN, ORANGE, fmtTime, s, type Api } from './shared';

type Stage = 'learning' | 'probation' | 'active' | 'benched' | 'retired';

interface Lane {
  id: string;
  symbol: string;
  playbook: string | null;
  timeframe: string;
  stage: Stage;
  reason: string | null;
  trading: boolean;
  riskPct: number | null;
  stats: {
    trades: number;
    winRate: number;
    avgR: number;
    profitFactor: number | null;
    score: number;
    recentAvgR: number | null;
    recentTrades: number;
    maxDrawdownR: number;
    lastTradeAt: number | null;
    realOrders?: number;
    settled?: boolean;
    /** Per-confluence backtest split; proven ones are required live. */
    confluence?: Record<string, { with: { n: number; winRate: number; avgR: number }; against: { n: number; winRate: number; avgR: number }; edgeR: number; proven: boolean }>;
  } | null;
  /** Trades the bot actually placed on this account for this lane. */
  real: { taken: number; closed: number; wins: number; pnl: number; avgR: number | null } | null;
  /** What the bot saw the last time it checked this lane (trading lanes only). */
  check: { at: number; bars: number; newestBarAt: number | null; note: string } | null;
  gradedAt: string | null;
}

interface PipelineResponse {
  session?: { active: 'ny' | 'asia' | null; offSessionMinWinRate: number };
  backupPrices?: { configured: boolean; host: string | null; lastUsedAt: number | null; uses: number; lastError: string | null };
  stream?: { enabled: boolean; connected: boolean; fatal: string | null; lastError: string | null; accounts: Array<{ account: string; subscribed: boolean }> };
  playbooks: Array<{ key: string; name: string; timeframe: string; backtestDays?: number }>;
  accounts: Array<{
    id: string;
    label: string;
    environment: 'demo' | 'live';
    status: { at: number; lanes: number; trading: number; error: string | null; running: boolean } | null;
    retired?: number;
    settled?: number;
    lanes: Lane[];
  }>;
}

const STAGE_ORDER: Record<Stage, number> = { active: 0, probation: 1, learning: 2, benched: 3, retired: 4 };
const STAGE_LABEL: Record<Stage, string> = { active: 'ACTIVE', probation: 'PROBATION', learning: 'LEARNING', benched: 'BENCHED', retired: 'RETIRED' };

export function PipelineCard({ api, accountId }: { api: Api; accountId: string }) {
  const colors = useColors();
  const router = useRouter();
  const [data, setData] = useState<PipelineResponse | null>(null);
  const [error, setError] = useState('');
  const [view, setView] = useState<'trading' | 'all' | 'playbooks'>('trading');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api<PipelineResponse>('/pipeline'));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the pipeline');
    }
  }, [api]);
  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 30_000);
    return () => clearInterval(id);
  }, [load]);

  const acct = data?.accounts.find((a) => a.id === accountId);
  const names = new Map((data?.playbooks ?? []).map((p) => [p.key, p.name.includes('→') ? p.name : `${p.name} · ${p.timeframe}`]));
  const lanes = [...(acct?.lanes ?? [])].sort((a, b) => STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage] || (b.stats?.score ?? -9) - (a.stats?.score ?? -9));
  const counts = { active: 0, probation: 0, learning: 0, benched: 0 } as Record<Stage, number>;
  for (const l of lanes) counts[l.stage]++;
  const tradingLanes = lanes.filter((l) => l.trading);

  // Per-playbook totals across symbols: how often it fires and whether it works.
  const byPlaybook = new Map<string, { trades: number; wins: number; sumR: number; lanes: number; good: number }>();
  for (const l of lanes) {
    const k = l.playbook ?? '?';
    const cur = byPlaybook.get(k) ?? { trades: 0, wins: 0, sumR: 0, lanes: 0, good: 0 };
    cur.lanes++;
    if (l.stats) {
      cur.trades += l.stats.trades;
      cur.wins += Math.round(l.stats.winRate * l.stats.trades);
      cur.sumR += l.stats.avgR * l.stats.trades;
    }
    if (l.stage === 'active' || l.stage === 'probation') cur.good++;
    byPlaybook.set(k, cur);
  }

  const regrade = async () => {
    setBusy(true);
    try {
      await api(`/pipeline/${accountId}/regrade`, 'POST');
      setTimeout(() => void load(), 4000);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start grading');
    } finally {
      setBusy(false);
    }
  };

  const shown = view === 'trading' ? tradingLanes : lanes;

  return (
    <View style={{ marginTop: 6 }}>
      <View style={s.rowBetween}>
        <Text style={[s.section, { color: colors.mutedForeground, marginTop: 0 }]}>STRATEGY PIPELINE</Text>
        {acct?.status?.running ? <ActivityIndicator size="small" color={colors.primary} /> : null}
      </View>
      {acct && (acct.settled || acct.retired) ? (
        <Text style={[s.small, { color: colors.mutedForeground }]}>
          {acct.settled ?? 0} settled (no more backtests) · {acct.retired ?? 0} retired (benched for good, hidden)
        </Text>
      ) : null}
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Two kinds of evidence, labelled on every lane: BACKTEST = the playbook replayed on past market data (no money involved), REAL = trades the bot actually placed on this account. Stages come from the backtest until a lane has 8 closed real trades; after that, losing real trades bench it even if the backtest looks good.
        Pattern playbooks take their thesis from 30m, 1H or 4H chart patterns (head & shoulders, double tops/bottoms, cup & handle) and enter on a 5m break of structure.
        All playbooks are replayed on every symbol over recent history and scored in R (profit ÷ risk), with recent trades counting more.
        A lane needs 15 backtest trades to be judged. Probation trades at half risk (demo only), active at full risk, benched lanes stop until they earn it back.
        Re-graded every 6 hours, except settled lanes (backtest wins 40%+ over 90–365 days), which aren't backtested again; their real trades still move them. Benched lanes are retired for good and hidden. Every lane with a backtest win rate of 30% or more (and not losing over 0.2R per trade after costs) trades on demo at half risk; only one position per symbol at a time.
      </Text>

      {data?.session ? (
        <Text style={[s.small, { color: data.session.active ? colors.primary : colors.mutedForeground, marginTop: 6 }]}>
          {data.session.active
            ? `SESSION: ${data.session.active === 'ny' ? 'New York' : 'Asia'} open, trading normally.`
            : `SESSION: closed (trades in New York 8:00–17:00 and Asia 19:00–04:00 NY time). Setups are sent as suggestions; only lanes with ${Math.round(data.session.offSessionMinWinRate * 100)}%+ backtest wins trade. AI analyst paused to save cost.`}
        </Text>
      ) : null}
      {data?.stream ? (
        <Text style={[s.small, { color: data.stream.connected ? colors.primary : colors.mutedForeground, marginTop: 6 }]}>
          {!data.stream.enabled
            ? 'LIVE STREAM: off (no TradeLocker developer key); the bot polls account state.'
            : data.stream.fatal
              ? `LIVE STREAM: ${data.stream.fatal}`
              : data.stream.connected
                ? `LIVE STREAM: on, ${data.stream.accounts.filter((a) => a.subscribed).length} account(s) pushing balance and positions in real time.`
                : `LIVE STREAM: reconnecting (${data.stream.lastError ?? 'starting'}); polling until it is back.`}
          {' '}Prices: TradeLocker (primary)
          {data.backupPrices?.configured
            ? data.backupPrices.lastUsedAt && Date.now() - data.backupPrices.lastUsedAt < 10 * 60_000
              ? '; OANDA backup in use right now: open trades are managed, no new entries until TradeLocker prices return.'
              : '; OANDA backup standing by.'
            : '.'}
        </Text>
      ) : null}
      {error ? <Text style={[s.small, { color: colors.destructive, marginTop: 6 }]}>{error}</Text> : null}
      {!data ? <ActivityIndicator style={{ marginTop: 10 }} color={colors.primary} /> : null}

      {acct ? (
        <>
          <View style={[s.btnRow, { marginTop: 8 }]}>
            <StageCount label="Active" n={counts.active} color={GREEN} />
            <StageCount label="Probation" n={counts.probation} color={colors.primary} />
            <StageCount label="Learning" n={counts.learning} color={colors.mutedForeground} />
            <StageCount label="Benched" n={counts.benched} color={ORANGE} />
          </View>
          <Text style={[s.small, { color: colors.mutedForeground, marginTop: 4 }]}>
            {acct.status?.running
              ? 'Grading now…'
              : lanes[0]?.gradedAt
                ? `Last graded ${fmtTime(lanes.reduce((m, l) => (l.gradedAt && l.gradedAt > m ? l.gradedAt : m), ''))}`
                : 'Not graded yet: first grading starts within a minute of connecting.'}
            {acct.status?.error ? ` · last run failed: ${acct.status.error}` : ''}
          </Text>

          <Chips
            options={['trading', 'all', 'playbooks'] as const}
            value={view}
            onChange={setView}
            labels={{ trading: `Trading · ${tradingLanes.length}`, all: `All lanes · ${lanes.length}`, playbooks: 'By playbook' }}
          />

          {view === 'playbooks' ? (
            [...byPlaybook.entries()].map(([k, v]) => {
              const avg = v.trades ? v.sumR / v.trades : 0;
              return (
                <View key={k} style={[s.subCard, { borderColor: colors.border }]}>
                  <View style={s.rowBetween}>
                    <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13, flex: 1 }}>{names.get(k) ?? k}</Text>
                    <Text style={{ color: avg >= 0 ? GREEN : ORANGE, fontFamily: 'Inter_700Bold' }}>{avg >= 0 ? '+' : ''}{avg.toFixed(2)}R</Text>
                  </View>
                  <Text style={[s.small, { color: colors.mutedForeground }]}>
                    Backtest: {v.trades} simulated trades across {v.lanes} symbols · win {v.trades ? Math.round((v.wins / v.trades) * 100) : 0}% · works on {v.good} symbol{v.good === 1 ? '' : 's'}
                  </Text>
                </View>
              );
            })
          ) : shown.length === 0 ? (
            <Text style={[s.small, { color: colors.mutedForeground, marginTop: 8 }]}>
              {view === 'trading'
                ? lanes.some((l) => l.gradedAt)
                  ? 'No lane has a proven edge right now, so the bot is sitting out. It keeps grading and starts as soon as one qualifies.'
                  : 'Waiting for the first grading.'
                : 'No lanes yet.'}
            </Text>
          ) : (
            shown.map((l) => <LaneRow key={l.id} lane={l} name={names.get(l.playbook ?? '') ?? l.playbook ?? ''} days={data?.playbooks.find((p) => p.key === l.playbook)?.backtestDays ?? null} onChart={() => router.push(`/admin/chart?kind=futures&symbol=${l.symbol}&account=${accountId}&tf=${l.timeframe}` as never)} />)
          )}

          <View style={s.btnRow}>
            <Btn label={acct.status?.running ? 'Grading…' : 'Re-grade now'} icon="refresh" disabled={busy || !!acct.status?.running} onPress={() => void regrade()} />
          </View>
        </>
      ) : null}
    </View>
  );
}

function StageCount({ label, n, color }: { label: string; n: number; color: string }) {
  const colors = useColors();
  return (
    <View style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 8, alignItems: 'center' }}>
      <Text style={{ color, fontFamily: 'Inter_700Bold', fontSize: 16 }}>{n}</Text>
      <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>{label}</Text>
    </View>
  );
}

function LaneRow({ lane: l, name, days, onChart }: { lane: Lane; name: string; days: number | null; onChart: () => void }) {
  const colors = useColors();
  const tone = l.stage === 'active' ? 'green' : l.stage === 'probation' ? 'purple' : l.stage === 'benched' ? 'orange' : 'muted';
  const st = l.stats;
  return (
    <Pressable onPress={onChart} style={[s.subCard, { borderColor: l.trading ? GREEN : colors.border }]} accessibilityHint="Opens the chart">
      <View style={s.rowBetween}>
        <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13, flex: 1 }} numberOfLines={1}>
          {l.symbol} <Text style={{ color: colors.mutedForeground, fontFamily: 'Inter_400Regular' }}>{name}</Text>
        </Text>
        <Tag tone={tone}>{STAGE_LABEL[l.stage]}{l.trading ? ' · ON' : ''}</Tag>
      </View>
      {st ? (
        <Text style={[s.small, { color: colors.mutedForeground, marginTop: 3 }]}>
          <Text style={{ color: colors.primary, fontFamily: 'Inter_700Bold' }}>BACKTEST{days ? ` · ${days}d replay` : ''}{st.settled ? ' · SETTLED' : ''}: </Text>
          {st.trades} simulated trades · win {Math.round(st.winRate * 100)}% · avg {st.avgR >= 0 ? '+' : ''}{st.avgR.toFixed(2)}R · PF {st.profitFactor === null ? '∞' : st.profitFactor.toFixed(2)} · edge{' '}
          <Text style={{ color: st.score >= 0 ? GREEN : ORANGE }}>{st.score >= 0 ? '+' : ''}{st.score.toFixed(2)}R</Text>
          {st.recentAvgR !== null ? ` · 30d ${st.recentAvgR >= 0 ? '+' : ''}${st.recentAvgR.toFixed(2)}R (${st.recentTrades})` : ''}
        </Text>
      ) : null}
      {st?.confluence ? <ConfluenceLine conf={st.confluence} /> : null}
      <Text style={[s.small, { color: colors.mutedForeground, marginTop: 2 }]}>
        <Text style={{ color: l.real && l.real.taken ? GREEN : colors.mutedForeground, fontFamily: 'Inter_700Bold' }}>REAL: </Text>
        {!l.real || l.real.taken === 0
          ? l.trading
            ? 'no trades taken yet; waiting for this setup to appear'
            : 'none'
          : `${l.real.taken} taken · ${l.real.closed} closed${l.real.closed ? ` · ${l.real.wins} won · ${l.real.pnl >= 0 ? '+' : '−'}$${Math.abs(l.real.pnl).toFixed(2)}${l.real.avgR !== null ? ` · avg ${l.real.avgR >= 0 ? '+' : ''}${l.real.avgR.toFixed(2)}R` : ''}` : ''}`}
      </Text>
      {l.trading ? (
        <Text style={[s.small, { color: colors.mutedForeground, marginTop: 2 }]} numberOfLines={3}>
          <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold' }}>LAST CHECK: </Text>
          {l.check
            ? `${new Date(l.check.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · newest closed bar ${l.check.newestBarAt ? new Date(l.check.newestBarAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '—'} · ${l.check.note}`
            : 'not checked yet since the last restart'}
        </Text>
      ) : null}
      <View style={[s.rowBetween, { marginTop: 2 }]}>
        <Text style={[s.small, { color: colors.mutedForeground, flex: 1 }]} numberOfLines={2}>
          {l.reason ?? ''}{l.trading && l.riskPct ? ` · risk ${l.riskPct}%` : ''}
        </Text>
        <Ionicons name="stats-chart" size={13} color={colors.primary} />
      </View>
    </Pressable>
  );
}

const CONF_LABEL: Record<string, string> = { sma: 'SMA stack', volume: 'volume', flow: 'order flow', profile: 'volume profile', rvol: 'RVOL', session: 'session', candles: 'candles' };

/** Which confluences this lane's backtest proved (required live) and which it didn't (shown only). */
function ConfluenceLine({ conf }: { conf: NonNullable<NonNullable<Lane['stats']>['confluence']> }) {
  const colors = useColors();
  const entries = Object.entries(conf).sort((a, b) => b[1].edgeR - a[1].edgeR);
  const proven = entries.filter(([, c]) => c.proven);
  const rest = entries.filter(([, c]) => !c.proven);
  const fmt = ([k, c]: [string, { edgeR: number; with: { winRate: number }; against: { winRate: number } }]) =>
    `${CONF_LABEL[k] ?? k} ${c.edgeR >= 0 ? '+' : ''}${c.edgeR.toFixed(2)}R (${Math.round(c.with.winRate * 100)}% vs ${Math.round(c.against.winRate * 100)}%)`;
  return (
    <Text style={[s.small, { color: colors.mutedForeground, marginTop: 2 }]}>
      <Text style={{ color: proven.length ? GREEN : colors.mutedForeground, fontFamily: 'Inter_700Bold' }}>CONFLUENCES: </Text>
      {proven.length ? <Text style={{ color: GREEN }}>required: {proven.map(fmt).join(' · ')}</Text> : 'none proven, so none block'}
      {rest.length ? ` · not proven (shown only): ${rest.map(([k]) => CONF_LABEL[k] ?? k).join(', ')}` : ''}
    </Text>
  );
}
