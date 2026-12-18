// Options lab performance report (GET /options-lab/report): the paper record the way a quant
// report shows it (return, Sharpe, Sortino, drawdown, streaks), plus the edge guide's checks:
// could it be luck (t), what Kelly says, and how well the bot's probabilities were calibrated.

import React, { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import Svg, { Polyline, Line } from 'react-native-svg';
import { useColors } from '@/hooks/useColors';
import { GREEN, ORANGE, s as ui, type Api } from './shared';

interface Group { group: string; trades: number; totalUsd: number; winRate: number; expectancyR: number; tStat: number }
interface Calib { n: number; brier: number | null; trusted: boolean; verdict: string }
interface Report {
  trades: number; days: number; startEquity: number; endEquity: number; totalUsd: number; returnPct: number;
  winRate: number; avgWinUsd: number; avgLossUsd: number; payoff: number | null; profitFactor: number | null;
  expectancyUsd: number; expectancyR: number; sharpe: number | null; sortino: number | null; volatilityPct: number | null;
  maxDrawdownUsd: number; maxDrawdownPct: number; maxDrawdownDays: number; calmar: number | null;
  bestDay: { day: string; usd: number } | null; worstDay: { day: string; usd: number } | null; winningDaysPct: number;
  longestLosingStreak: number; streakOdds: number | null; tStat: number; yearsToT2: number | null; kellyFull: number;
  verdict: string; equity: Array<{ day: string; equity: number; drawdownPct: number }>;
  byGroup: Group[]; byTicker: Group[]; since: string | null; calibration: Record<string, Calib>;
}

const usd = (n: number) => `${n < 0 ? '−' : '+'}$${Math.abs(n).toFixed(0)}`;
const num = (n: number | null, d = 2) => (n === null ? '—' : n.toFixed(d));
const H: Record<string, string> = { '0dte': '0DTE', day: 'Day trade', swing: 'Swing' };

export function LabReportView({ api }: { api: Api }) {
  const colors = useColors();
  const [r, setR] = useState<Report | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api<Report>('/report').then(setR).catch((e) => setErr((e as Error).message));
  }, [api]);
  if (err) return <Text style={[ui.small, { color: colors.destructive }]}>{err}</Text>;
  if (!r) return <Text style={[ui.small, { color: colors.mutedForeground }]}>Building the report…</Text>;

  const Row = ({ k, v, c }: { k: string; v: string; c?: string }) => (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 2 }}>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>{k}</Text>
      <Text style={[ui.small, { color: c ?? colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>{v}</Text>
    </View>
  );
  const W = 300;
  const Hh = 70;
  const eq = [{ day: 'start', equity: r.startEquity, drawdownPct: 0 }, ...r.equity];
  const lo = Math.min(...eq.map((e) => e.equity));
  const hi = Math.max(...eq.map((e) => e.equity));
  const pts = eq.map((e, i) => `${(i / Math.max(1, eq.length - 1)) * W},${Hh - ((e.equity - lo) / Math.max(1, hi - lo)) * (Hh - 6) - 3}`).join(' ');
  const baseY = Hh - ((r.startEquity - lo) / Math.max(1, hi - lo)) * (Hh - 6) - 3;
  const good = (x: boolean) => (x ? GREEN : ORANGE);

  return (
    <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 10, marginTop: 8 }}>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground }]}>PAPER RECORD{r.since ? ` · SINCE ${r.since.slice(0, 10)}` : ''}</Text>
      <Text style={[ui.small, { color: r.tStat >= 2 ? GREEN : colors.foreground, marginTop: 4 }]}>{r.verdict}</Text>
      {eq.length > 1 ? (
        <Svg width="100%" height={Hh} viewBox={`0 0 ${W} ${Hh}`} style={{ marginTop: 6 }}>
          <Line x1={0} x2={W} y1={baseY} y2={baseY} stroke={colors.border} strokeDasharray="3,3" />
          <Polyline points={pts} fill="none" stroke={r.totalUsd >= 0 ? GREEN : colors.destructive} strokeWidth={2} />
        </Svg>
      ) : null}
      <Row k="Trades · days" v={`${r.trades} · ${r.days}`} />
      <Row k="Net P&L · return" v={`${usd(r.totalUsd)} · ${r.returnPct.toFixed(1)}%`} c={r.totalUsd >= 0 ? GREEN : colors.destructive} />
      <Row k="Win rate · payoff (avg win ÷ loss)" v={`${Math.round(r.winRate * 100)}% · ${num(r.payoff)}`} />
      <Row k="Profit factor · expectancy" v={`${r.profitFactor === null ? '∞' : r.profitFactor.toFixed(2)} · ${r.expectancyR >= 0 ? '+' : ''}${r.expectancyR.toFixed(2)}R`} />
      <Row k="Sharpe · Sortino (annualized)" v={`${num(r.sharpe)} · ${num(r.sortino)}`} />
      <Row k="Max drawdown" v={`${usd(-r.maxDrawdownUsd)} · ${r.maxDrawdownPct.toFixed(1)}% · ${r.maxDrawdownDays} days`} c={r.maxDrawdownPct > 20 ? colors.destructive : undefined} />
      <Row k="Calmar · winning days" v={`${num(r.calmar)} · ${r.winningDaysPct.toFixed(0)}%`} />
      <Row k="Best · worst day" v={`${r.bestDay ? usd(r.bestDay.usd) : '—'} · ${r.worstDay ? usd(r.worstDay.usd) : '—'}`} />
      <Row k="Longest losing streak" v={`${r.longestLosingStreak}${r.streakOdds !== null ? ` (${Math.round(r.streakOdds * 100)}% likely by chance)` : ''}`} />
      <Row k="Luck check: t (needs 2)" v={`${r.tStat.toFixed(2)}${r.yearsToT2 !== null ? ` · ~${r.yearsToT2.toFixed(1)} yrs to t = 2` : ''}`} c={good(r.tStat >= 2)} />
      <Row k="Kelly on the record (stake ½ or less)" v={`${(r.kellyFull * 100).toFixed(1)}%`} c={good(r.kellyFull > 0)} />

      {Object.keys(r.calibration ?? {}).length ? <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>CALIBRATION · P(TAKE-PROFIT) VS WHAT HAPPENED</Text> : null}
      {Object.entries(r.calibration ?? {}).map(([h, c]) => (
        <Text key={h} style={[ui.small, { color: c.trusted && c.brier !== null && c.brier > 0.25 ? ORANGE : colors.mutedForeground }]}>{H[h] ?? h}: {c.verdict}</Text>
      ))}

      {[['BY HORIZON', r.byGroup], ['BY TICKER', r.byTicker]].map(([title, gs]) => (gs as Group[]).length ? (
        <View key={title as string}>
          <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>{title as string}</Text>
          {(gs as Group[]).map((g) => (
            <Row key={g.group} k={`${g.group} · ${g.trades} trades · ${Math.round(g.winRate * 100)}% wins`} v={`${usd(g.totalUsd)} · ${g.expectancyR >= 0 ? '+' : ''}${g.expectancyR.toFixed(2)}R · t ${g.tStat.toFixed(1)}`} c={g.totalUsd >= 0 ? GREEN : colors.destructive} />
          ))}
        </View>
      ) : null)}
    </View>
  );
}
