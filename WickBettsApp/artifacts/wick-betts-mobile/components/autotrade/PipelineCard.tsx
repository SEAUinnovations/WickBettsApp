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
import { useActive } from '@/hooks/useActive';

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
  const active = useActive();
  const colors = useColors();
  const router = useRouter();
  const [data, setData] = useState<PipelineResponse | null>(null);
  const [error, setError] = useState('');
  const [view, setView] = useState<'strategy' | 'ticker'>('strategy');
  const [filter, setFilter] = useState<'trading' | 'learning' | 'benched' | 'all'>('trading');
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [openLane, setOpenLane] = useState<string | null>(null);
  const [howOpen, setHowOpen] = useState(false);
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
    if (!active) return; // paused while not visible
    void load();
    const id = setInterval(() => void load(), 30_000);
    return () => clearInterval(id);
  }, [load, active]);

  const acct = data?.accounts.find((a) => a.id === accountId);
  const names = new Map((data?.playbooks ?? []).map((p) => [p.key, p.name.includes('→') ? p.name : `${p.name} · ${p.timeframe}`]));
  const lanes = [...(acct?.lanes ?? [])].sort((a, b) => STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage] || (b.stats?.score ?? -9) - (a.stats?.score ?? -9));
  const counts = { active: 0, probation: 0, learning: 0, benched: 0 } as Record<Stage, number>;
  for (const l of lanes) counts[l.stage]++;
  // The count and the list both mean lanes that are switched on and trading now (the risk profile can
  // keep some graded lanes off, e.g. Aggressive on LIVE takes only its best setups).
  const takingNow = lanes.filter((l) => l.trading);
  const fullNow = takingNow.filter((l) => !l.riskPct).length;
  const qualified = counts.active + counts.probation;
  const scalpLanes = lanes.filter((l) => /scalp/i.test(l.playbook ?? ''));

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

  const inFilter = (l: Lane) =>
    filter === 'all' ? true : filter === 'trading' ? l.trading : filter === 'learning' ? !l.trading && l.stage !== 'benched' : l.stage === 'benched';
  const groupMap = new Map<string, Lane[]>();
  for (const l of lanes.filter(inFilter)) {
    const k = view === 'strategy' ? l.playbook ?? '?' : l.symbol;
    (groupMap.get(k) ?? groupMap.set(k, []).get(k)!).push(l);
  }
  const groups = [...groupMap.entries()]
    .map(([key, ls]) => {
      const n = ls.reduce((a, l) => a + (l.stats?.trades ?? 0), 0);
      const avgR = n ? ls.reduce((a, l) => a + (l.stats ? l.stats.avgR * l.stats.trades : 0), 0) / n : 0;
      return { key, title: view === 'strategy' ? names.get(key) ?? key : key, lanes: ls, avgR, taking: ls.filter((l) => l.trading).length };
    })
    .sort((a, b) => b.taking - a.taking || b.avgR - a.avgR);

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
        Every strategy (playbook) is tested on every ticker. Lanes that prove an edge take trades; the rest keep learning or sit on the bench.
      </Text>
      <Pressable onPress={() => setHowOpen((v) => !v)} style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2 }}>
        <Ionicons name={howOpen ? 'chevron-up' : 'help-circle-outline'} size={14} color={colors.primary} />
        <Text style={[s.small, { color: colors.primary }]}>{howOpen ? 'Hide how lanes are graded' : 'How lanes are graded'}</Text>
      </Pressable>
      {howOpen ? (
        <Text style={[s.small, { color: colors.mutedForeground }]}>
        Two kinds of evidence, labelled on every lane: BACKTEST = the playbook replayed on past market data (no money involved), REAL = trades the bot actually placed on this account. Stages come from the backtest until a lane has 8 closed real trades; after that, losing real trades bench it even if the backtest looks good.
        Pattern playbooks take their thesis from 30m, 1H or 4H chart patterns (head & shoulders, double tops/bottoms, cup & handle) and enter on a 5m break of structure.
        All playbooks are replayed on every symbol over recent history and scored in R (profit ÷ risk), with recent trades counting more.
        A lane needs 15 backtest trades to be judged. Probation trades at half risk (demo only), active at full risk, benched lanes stop until they earn it back.
        Re-graded every 6 hours, except settled lanes (backtest wins 40%+ over 90–365 days), which aren't backtested again; their real trades still move them. Benched lanes are retired for good and hidden. Every lane with a backtest win rate of 30% or more (and not losing over 0.2R per trade after costs) trades on demo at half risk; only one position per symbol at a time.
      </Text>
      ) : null}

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
          {scalpLanes.length ? (
            <Text style={[s.small, { color: colors.mutedForeground, marginTop: 6 }]}>
              SCALPING (5m): {scalpLanes.filter((l) => l.trading).length} of {scalpLanes.length} tickers testing now
              {scalpLanes.filter((l) => l.trading).length ? ` (${scalpLanes.filter((l) => l.trading).map((l) => l.symbol).join(', ')})` : ''}
              {' · '}real {scalpLanes.reduce((a, l) => a + (l.real?.taken ?? 0), 0)} trades {(() => { const p = scalpLanes.reduce((a, l) => a + (l.real?.pnl ?? 0), 0); return `${p >= 0 ? '+' : '−'}$${Math.abs(p).toFixed(2)}`; })()}
            </Text>
          ) : null}
          <View style={[s.btnRow, { marginTop: 8 }]}>
            <StageCount label="Taking trades" sub={`${fullNow} full · ${takingNow.length - fullNow} reduced risk${qualified > takingNow.length ? ` · ${qualified - takingNow.length} graded but held off` : ''}`} n={takingNow.length} color={GREEN} on={filter === 'trading'} onPress={() => setFilter('trading')} />
            <StageCount label="Learning" sub="not trading yet" n={lanes.filter((l) => !l.trading && l.stage !== 'benched').length} color={colors.mutedForeground} on={filter === 'learning'} onPress={() => setFilter('learning')} />
            <StageCount label="Benched" sub="lost their edge" n={counts.benched} color={ORANGE} on={filter === 'benched'} onPress={() => setFilter('benched')} />
            <StageCount label="All" sub="every lane" n={lanes.length} color={colors.foreground} on={filter === 'all'} onPress={() => setFilter('all')} />
          </View>
          <Text style={[s.small, { color: colors.mutedForeground, marginTop: 4 }]}>
            {acct.status?.running
              ? 'Grading now…'
              : lanes[0]?.gradedAt
                ? `Last graded ${fmtTime(lanes.reduce((m, l) => (l.gradedAt && l.gradedAt > m ? l.gradedAt : m), ''))}`
                : 'Not graded yet: first grading starts within a minute of connecting.'}
            {acct.status?.error ? ` · last run failed: ${acct.status.error}` : ''}
          </Text>

          <Chips options={['strategy', 'ticker'] as const} value={view} onChange={(v) => { setView(v); setOpenGroup(null); }} labels={{ strategy: 'Group by strategy', ticker: 'Group by ticker' }} />

          {groups.length === 0 ? (
            <Text style={[s.small, { color: colors.mutedForeground, marginTop: 8 }]}>
              {filter === 'trading'
                ? lanes.some((l) => l.gradedAt)
                  ? 'No lane has a proven edge right now, so the bot is sitting out. It keeps grading and starts as soon as one qualifies.'
                  : 'Waiting for the first grading.'
                : 'Nothing here.'}
            </Text>
          ) : (
            groups.map((g) => {
              const open = openGroup === g.key;
              const taking = g.lanes.filter((l) => l.trading).length;
              const realPnl = g.lanes.reduce((a, l) => a + (l.real?.pnl ?? 0), 0);
              const realN = g.lanes.reduce((a, l) => a + (l.real?.taken ?? 0), 0);
              return (
                <View key={g.key} style={[s.subCard, { borderColor: taking ? GREEN : colors.border }]}>
                  <Pressable onPress={() => setOpenGroup(open ? null : g.key)} style={s.rowBetween}>
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13 }} numberOfLines={1}>{g.title}</Text>
                      <Text style={[s.small, { color: colors.mutedForeground }]}>
                        {g.lanes.length} {view === 'strategy' ? 'ticker' : 'strateg'}{view === 'strategy' ? (g.lanes.length === 1 ? '' : 's') : g.lanes.length === 1 ? 'y' : 'ies'}
                        {taking ? <Text style={{ color: GREEN }}> · {taking} taking trades</Text> : null}
                        {' · backtest avg '}<Text style={{ color: g.avgR >= 0 ? GREEN : ORANGE }}>{g.avgR >= 0 ? '+' : ''}{g.avgR.toFixed(2)}R</Text>
                        {realN ? <Text style={{ color: realPnl >= 0 ? GREEN : ORANGE }}> · real {realN} trades {realPnl >= 0 ? '+' : '−'}${Math.abs(realPnl).toFixed(2)}</Text> : null}
                      </Text>
                    </View>
                    <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={16} color={colors.mutedForeground} />
                  </Pressable>
                  {open
                    ? g.lanes.map((l) =>
                        openLane === l.id ? (
                          <View key={l.id}>
                            <LaneRow lane={l} name={names.get(l.playbook ?? '') ?? l.playbook ?? ''} days={data?.playbooks.find((p) => p.key === l.playbook)?.backtestDays ?? null} onChart={() => router.push(`/admin/chart?kind=futures&symbol=${l.symbol}&account=${accountId}&tf=${l.timeframe}` as never)} />
                            <Pressable onPress={() => setOpenLane(null)}><Text style={[s.small, { color: colors.primary }]}>Less</Text></Pressable>
                          </View>
                        ) : (
                          <CompactLane key={l.id} lane={l} title={view === 'strategy' ? l.symbol : names.get(l.playbook ?? '') ?? l.playbook ?? ''} onPress={() => setOpenLane(l.id)} />
                        ),
                      )
                    : null}
                </View>
              );
            })
          )}

          <View style={s.btnRow}>
            <Btn label={acct.status?.running ? 'Grading…' : 'Re-grade now'} icon="refresh" disabled={busy || !!acct.status?.running} onPress={() => void regrade()} />
          </View>
        </>
      ) : null}
    </View>
  );
}

function StageCount({ label, sub, n, color, on, onPress }: { label: string; sub: string; n: number; color: string; on: boolean; onPress: () => void }) {
  const colors = useColors();
  return (
    <Pressable onPress={onPress} style={{ flex: 1, borderWidth: on ? 2 : 1, borderColor: on ? colors.primary : colors.border, borderRadius: 10, padding: 8, alignItems: 'center' }}>
      <Text style={{ color, fontFamily: 'Inter_700Bold', fontSize: 16 }}>{n}</Text>
      <Text style={{ color: colors.foreground, fontSize: 10, fontFamily: 'Inter_600SemiBold' }}>{label}</Text>
      <Text style={{ color: colors.mutedForeground, fontSize: 9, textAlign: 'center' }}>{sub}</Text>
    </Pressable>
  );
}

/** One line per lane inside a group; tap for the full detail. */
function CompactLane({ lane: l, title, onPress }: { lane: Lane; title: string; onPress: () => void }) {
  const colors = useColors();
  const st = l.stats;
  const stage = l.trading ? (l.stage === 'active' ? 'FULL RISK' : 'HALF RISK') : STAGE_LABEL[l.stage];
  const tone = l.trading ? GREEN : l.stage === 'benched' ? ORANGE : colors.mutedForeground;
  return (
    <Pressable onPress={onPress} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 5, borderTopWidth: 1, borderTopColor: colors.border }}>
      <Text style={{ color: colors.foreground, fontSize: 12, fontFamily: 'Inter_600SemiBold', flex: 1 }} numberOfLines={1}>{title}</Text>
      <Text style={{ color: tone, fontSize: 10, fontFamily: 'Inter_700Bold' }}>{stage}</Text>
      {st ? <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>{Math.round(st.winRate * 100)}% · <Text style={{ color: st.avgR >= 0 ? GREEN : ORANGE }}>{st.avgR >= 0 ? '+' : ''}{st.avgR.toFixed(2)}R</Text></Text> : null}
      {l.real?.taken ? <Text style={{ color: l.real.pnl >= 0 ? GREEN : ORANGE, fontSize: 11 }}>{l.real.pnl >= 0 ? '+' : '−'}${Math.abs(l.real.pnl).toFixed(0)}</Text> : null}
      <Ionicons name="chevron-forward" size={12} color={colors.mutedForeground} />
    </Pressable>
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

const CONF_LABEL: Record<string, string> = { sma: 'SMA stack', volume: 'volume', flow: 'order flow', profile: 'volume profile', rvol: 'RVOL', session: 'session', candles: 'candles', pa: 'price action', edge: 'setup edge' };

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
