// "Estimate profits" for an open options trade: the probability model
// (server: alpaca/targetProb.ts) projected from now to the time stop.
// Expected P&L line over time, with the chance of the take-profit (green) and
// of the stop (red) by each checkpoint.
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Text, View, useWindowDimensions } from 'react-native';
import Svg, { Circle, Line, Polyline, Rect, Text as SvgText } from 'react-native-svg';
import { useColors } from '@/hooks/useColors';
import { GREEN, s, type Api } from './shared';
import { useActive } from '@/hooks/useActive';

const RED = '#F87171';

interface Point { min: number; clock: string; pTp: number; pStop: number; holdValue: number; expPnlUsd: number }
interface Estimate {
  contract: string; underlying: string; type: 'call' | 'put'; strike: number; expiry: string; qty: number;
  spot: number; entry: number; now: number; tpPrice: number; stopPrice: number; trailing: boolean;
  greeks: { delta: number | null; gamma: number | null; theta: number | null; iv: number | null; estimated: boolean };
  evidence: { flow: number | null; close: number; rvol: number | null };
  minutesLeft: number;
  points: Point[];
  summary: { pTp: number; pStop: number; expPnlUsd: number; pnlNowUsd: number; underlyingTarget?: number; pTarget?: number };
  explain: string;
}

const money = (v: number) => `${v >= 0 ? '+' : '−'}$${Math.abs(v).toFixed(0)}`;
const pct = (p: number) => `${Math.round(p * 100)}%`;

export function OptionEstimate({ api, tradeId }: { api: Api; tradeId: string }) {
  const active = useActive();
  const colors = useColors();
  const { width } = useWindowDimensions();
  const [e, setE] = useState<Estimate | null>(null);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!active) return; // paused while not visible
    let alive = true;
    const load = () =>
      api<Estimate>(`/options-lab/trades/${encodeURIComponent(tradeId.replace(/^opt:/, ''))}/estimate`)
        .then((x) => alive && (setE(x), setErr('')))
        .catch((x) => alive && setErr(x instanceof Error ? x.message : String(x)));
    void load();
    const h = setInterval(load, 30_000);
    return () => {
      alive = false;
      clearInterval(h);
    };
  }, [api, tradeId, active]);

  if (err) return <Text style={[s.small, { color: colors.destructive, marginTop: 6 }]}>{err}</Text>;
  if (!e) return <ActivityIndicator color={colors.primary} style={{ marginTop: 8 }} />;

  const W = Math.min(width - 64, 520);
  const H = 150;
  const padL = 40;
  const padB = 22;
  const pts = [{ min: 0, clock: 'now', pTp: 0, pStop: 0, holdValue: e.now, expPnlUsd: e.summary.pnlNowUsd }, ...e.points];
  const lo = Math.min(0, ...pts.map((p) => p.expPnlUsd), (e.stopPrice - e.entry) * 100 * e.qty);
  const hi = Math.max(0, ...pts.map((p) => p.expPnlUsd), (e.tpPrice - e.entry) * 100 * e.qty);
  const y = (v: number) => 6 + (H - padB - 6) * (1 - (v - lo) / (hi - lo || 1));
  const x = (i: number) => padL + ((W - padL - 8) * i) / (pts.length - 1);
  const barW = Math.max(4, (W - padL - 8) / (pts.length - 1) / 3);
  const end = e.summary;

  return (
    <View style={{ marginTop: 8, padding: 10, borderRadius: 12, borderWidth: 1, borderColor: colors.border }}>
      <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]}>
        Estimated profits · {e.underlying} {e.strike} {e.type.toUpperCase()} exp {e.expiry}
      </Text>
      <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
        <Stat label="Take-profit" value={pct(end.pTp)} sub={`by the time stop · $${e.tpPrice.toFixed(2)}`} tone={GREEN} />
        <Stat label={e.trailing ? 'Trailing stop' : 'Stop'} value={pct(end.pStop)} sub={`$${e.stopPrice.toFixed(2)}`} tone={RED} />
        <Stat label="Expected P&L" value={money(end.expPnlUsd)} sub={`now ${money(end.pnlNowUsd)}`} tone={end.expPnlUsd >= 0 ? GREEN : RED} />
      </View>

      <Svg width={W} height={H} style={{ marginTop: 8 }}>
        {/* Zero, take-profit and stop lines */}
        <Line x1={padL} x2={W - 8} y1={y(0)} y2={y(0)} stroke={colors.border} strokeWidth={1} />
        <Line x1={padL} x2={W - 8} y1={y((e.tpPrice - e.entry) * 100 * e.qty)} y2={y((e.tpPrice - e.entry) * 100 * e.qty)} stroke={GREEN} strokeDasharray="4 4" strokeWidth={1} opacity={0.6} />
        <Line x1={padL} x2={W - 8} y1={y((e.stopPrice - e.entry) * 100 * e.qty)} y2={y((e.stopPrice - e.entry) * 100 * e.qty)} stroke={RED} strokeDasharray="4 4" strokeWidth={1} opacity={0.6} />
        <SvgText x={2} y={y((e.tpPrice - e.entry) * 100 * e.qty) + 3} fill={GREEN} fontSize={9}>{money((e.tpPrice - e.entry) * 100 * e.qty)}</SvgText>
        <SvgText x={2} y={y((e.stopPrice - e.entry) * 100 * e.qty) + 3} fill={RED} fontSize={9}>{money((e.stopPrice - e.entry) * 100 * e.qty)}</SvgText>
        <SvgText x={2} y={y(0) + 3} fill={colors.mutedForeground} fontSize={9}>$0</SvgText>
        {/* Odds by each checkpoint: green = take-profit, red = stop (bar height = probability) */}
        {pts.slice(1).map((p, i) => {
          const cx = x(i + 1);
          const full = H - padB - 6;
          return (
            <React.Fragment key={p.min}>
              <Rect x={cx - barW - 1} y={H - padB - full * p.pTp} width={barW} height={full * p.pTp} fill={GREEN} opacity={0.18} />
              <Rect x={cx + 1} y={H - padB - full * p.pStop} width={barW} height={full * p.pStop} fill={RED} opacity={0.18} />
            </React.Fragment>
          );
        })}
        {/* Expected P&L over time */}
        <Polyline points={pts.map((p, i) => `${x(i)},${y(p.expPnlUsd)}`).join(' ')} fill="none" stroke={colors.primary} strokeWidth={2} />
        {pts.map((p, i) => (
          <Circle key={`c${p.min}`} cx={x(i)} cy={y(p.expPnlUsd)} r={2.5} fill={colors.primary} />
        ))}
        {pts.map((p, i) =>
          i === 0 || i === pts.length - 1 || i === Math.floor(pts.length / 2) ? (
            <SvgText key={`l${p.min}`} x={x(i)} y={H - 6} fill={colors.mutedForeground} fontSize={9} textAnchor={i === 0 ? 'start' : i === pts.length - 1 ? 'end' : 'middle'}>
              {p.clock}
            </SvgText>
          ) : null,
        )}
      </Svg>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Line: expected P&L if managed to its take-profit and stop · bars: chance of the take-profit (green) and stop (red) by then.
      </Text>

      <Text style={[s.small, { color: colors.foreground, marginTop: 6 }]}>
        {e.underlying} {e.spot.toFixed(2)}
        {end.underlyingTarget !== undefined && end.pTarget !== undefined ? ` · liquidity target ${end.underlyingTarget.toFixed(2)}: ${pct(end.pTarget)} to trade` : ''}
      </Text>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Tape: volume {e.evidence.rvol === null ? 'n/a' : `${e.evidence.rvol.toFixed(1)}× normal`} · order flow {e.evidence.flow === null ? 'n/a' : `${e.evidence.flow >= 0 ? '+' : ''}${e.evidence.flow.toFixed(2)}`} · last close {e.evidence.close >= 0 ? '+' : ''}{e.evidence.close.toFixed(2)}
      </Text>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Greeks{e.greeks.estimated ? ' (estimated)' : ''}: Δ {e.greeks.delta?.toFixed(2) ?? '—'} · Γ {e.greeks.gamma?.toFixed(3) ?? '—'} · Θ {e.greeks.theta?.toFixed(2) ?? '—'} · IV {e.greeks.iv !== null ? `${Math.round(e.greeks.iv * 100)}%` : '—'}
      </Text>
      <Text style={[s.small, { color: colors.mutedForeground, marginTop: 4 }]}>{e.explain} Updates every 30 seconds; an estimate, not a promise.</Text>
    </View>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub: string; tone: string }) {
  const colors = useColors();
  return (
    <View style={{ flex: 1, padding: 8, borderRadius: 10, borderWidth: 1, borderColor: colors.border }}>
      <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>{label}</Text>
      <Text style={{ color: tone, fontFamily: 'Inter_700Bold', fontSize: 16 }}>{value}</Text>
      <Text style={{ color: colors.mutedForeground, fontSize: 10 }} numberOfLines={1}>{sub}</Text>
    </View>
  );
}
