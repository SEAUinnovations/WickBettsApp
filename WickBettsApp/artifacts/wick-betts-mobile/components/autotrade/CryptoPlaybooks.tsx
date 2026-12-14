// Crypto playbooks (v3): each one's stage (study → test → active), its record
// on shadow trades (real price paths of every coin it would have bought) and
// on paper, and the evidence: tap a shadow trade for its price chart with the
// entry and the replayed exit marked.

import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import Svg, { Circle, Line, Polyline, Text as SvgText } from 'react-native-svg';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { GREEN, ORANGE, s, type Api } from './shared';
import { useActive } from '@/hooks/useActive';

interface Stats { n: number; winRate: number; avgPct: number; profitFactor: number | null; days: number }
interface Shadow {
  id: string; mint: string; symbol: string; strategy: string; passed: boolean; entryPriceSol: number; status: string; createdAt: string;
  result: { pnlPct: number; reason: string; exitSec: number; highPct: number } | null;
  features: { timing?: string; rug?: string; top10Share?: number | null; uniqueBuyers2m?: number | null; marketCapUsd?: number | null } | null;
}
interface Snapshot {
  playbooks: Array<{ id: string; stage: 'study' | 'test' | 'active'; note: string | null; stats: { shadow?: Stats; paper?: Stats } | null; size: number }>;
  shadows: Shadow[];
  costPct: number;
}

const STAGE_COLOR = { study: '#A78BFA', test: '#38BDF8', active: GREEN } as const;
const NAME: Record<string, string> = { new_launch: 'New launches', trending: 'Trending / graduated' };
const pct = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(1)}%`;
const line = (st?: Stats) => (st && st.n ? `${st.n} trades · ${Math.round(st.winRate * 100)}% wins · ${pct(st.avgPct)} avg · PF ${st.profitFactor === null ? '∞' : st.profitFactor.toFixed(2)}` : 'none yet');

export function CryptoPlaybooks({ api }: { api: Api }) {
  const active = useActive();
  const colors = useColors();
  const [d, setD] = useState<Snapshot | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const load = useCallback(() => api<Snapshot>('/cryptobot/playbooks').then(setD).catch(() => undefined), [api]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    void load();
    const h = setInterval(() => void load(), 60_000);
    return () => clearInterval(h);
  }, [load, active]);
  if (!d) return null;
  return (
    <View>
      <Text style={[s.section, { color: colors.mutedForeground }]}>PLAYBOOKS · STUDY → TEST → ACTIVE</Text>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Study = shadow trades only (every coin the rules would buy is followed on its real price path). Test = paper at half size. Active = full size, and the only stage allowed live. Results include ~{d.costPct}% costs per round trip.
      </Text>
      {d.playbooks.map((p) => {
        const isOpen = open === p.id;
        const mine = d.shadows.filter((x) => x.strategy === p.id);
        return (
          <View key={p.id} style={{ borderWidth: 1, borderColor: STAGE_COLOR[p.stage] ?? colors.border, borderRadius: 10, padding: 8, marginTop: 6 }}>
            <Pressable onPress={() => setOpen(isOpen ? null : p.id)} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Text style={{ color: STAGE_COLOR[p.stage], fontFamily: 'Inter_700Bold', fontSize: 11 }}>{p.stage.toUpperCase()}</Text>
              <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13, flex: 1 }}>{NAME[p.id] ?? p.id}</Text>
              <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>{p.size ? `${p.size === 1 ? 'full' : 'half'} size` : 'shadow only'}</Text>
              <Ionicons name={isOpen ? 'chevron-up' : 'chevron-down'} size={14} color={colors.mutedForeground} />
            </Pressable>
            <Text style={[s.small, { color: colors.mutedForeground }]}>Shadow: {line(p.stats?.shadow)}</Text>
            <Text style={[s.small, { color: colors.mutedForeground }]}>Paper: {line(p.stats?.paper)}</Text>
            {p.note ? <Text style={[s.small, { color: colors.mutedForeground }]}>{p.note}</Text> : null}
            {isOpen ? (
              <View style={{ marginTop: 4 }}>
                {pick && mine.some((x) => x.id === pick) ? <ShadowChart api={api} id={pick} /> : null}
                {mine.length ? null : <Text style={[s.small, { color: colors.mutedForeground }]}>No shadow trades yet.</Text>}
                {mine.slice(0, 25).map((x) => (
                  <Pressable key={x.id} onPress={() => setPick(pick === x.id ? null : x.id)} style={{ borderTopWidth: 1, borderTopColor: colors.border, paddingVertical: 4, backgroundColor: pick === x.id ? colors.border : 'transparent' }}>
                    <Text style={[s.small, { color: x.result ? (x.result.pnlPct >= 0 ? GREEN : colors.destructive) : colors.foreground }]} numberOfLines={1}>
                      {x.passed ? '●' : '○'} {x.symbol} · {new Date(x.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} ·{' '}
                      {x.result ? `${pct(x.result.pnlPct)} (${x.result.reason.split(':')[0]}, high ${pct(x.result.highPct)})` : 'tracking…'}
                    </Text>
                    {!x.passed && x.features ? <Text style={[s.small, { color: colors.mutedForeground }]} numberOfLines={1}>skipped: {x.features.rug && !/dev hasn't sold|unavailable/.test(x.features.rug) ? x.features.rug : x.features.timing}</Text> : null}
                  </Pressable>
                ))}
                <Text style={[s.small, { color: colors.mutedForeground }]}>● passed every entry rule (counts toward the stage) · ○ screened but skipped (kept to check the filters are worth it). Tap one for its price chart.</Text>
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function ShadowChart({ api, id }: { api: Api; id: string }) {
  const colors = useColors();
  const [r, setR] = useState<(Shadow & { path: Array<[number, number]> }) | null>(null);
  useEffect(() => {
    setR(null);
    api<Shadow & { path: Array<[number, number]> }>(`/cryptobot/shadow/${id}`).then(setR).catch(() => undefined);
  }, [api, id]);
  if (!r) return <Text style={[s.small, { color: colors.mutedForeground }]}>Loading the price path…</Text>;
  const W = 300, H = 120, P = 8;
  const pts = r.path;
  if (pts.length < 2) return <Text style={[s.small, { color: colors.mutedForeground }]}>Only {pts.length} price sample so far.</Text>;
  const t1 = pts[pts.length - 1]![0] || 1;
  const prices = pts.map((p) => p[1]);
  const lo = Math.min(...prices, r.entryPriceSol) * 0.95, hi = Math.max(...prices, r.entryPriceSol) * 1.05;
  const x = (t: number) => P + (W - 2 * P) * (t / t1);
  const y = (v: number) => P + (H - 2 * P) * (1 - (v - lo) / (hi - lo || 1));
  const exitT = r.result?.exitSec ?? null;
  const exitP = exitT !== null ? pts.reduce((best, p) => (Math.abs(p[0] - exitT) < Math.abs(best[0] - exitT) ? p : best), pts[0]!)[1] : null;
  return (
    <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 6, marginBottom: 4 }}>
      <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>{r.symbol} · recorded price ({pts.length} samples over {Math.round(t1 / 60)} min)</Text>
      <Svg width={W} height={H}>
        <Line x1={P} x2={W - P} y1={y(r.entryPriceSol)} y2={y(r.entryPriceSol)} stroke="#38BDF8" strokeDasharray="4,3" strokeWidth={1} />
        <Polyline points={pts.map((p) => `${x(p[0])},${y(p[1])}`).join(' ')} fill="none" stroke="#E2E8F0" strokeWidth={1.5} />
        <Circle cx={x(0)} cy={y(r.entryPriceSol)} r={4} fill="#38BDF8" />
        {exitT !== null && exitP !== null ? <Circle cx={x(exitT)} cy={y(exitP)} r={4} fill={(r.result?.pnlPct ?? 0) >= 0 ? GREEN : ORANGE} /> : null}
        <SvgText x={P + 2} y={y(r.entryPriceSol) - 4} fill="#38BDF8" fontSize={9}>entry</SvgText>
      </Svg>
      {r.result ? <Text style={[s.small, { color: r.result.pnlPct >= 0 ? GREEN : colors.destructive }]}>Replayed: {pct(r.result.pnlPct)} after costs · {r.result.reason} · high {pct(r.result.highPct)}</Text> : null}
      {r.features ? <Text style={[s.small, { color: colors.mutedForeground }]}>At entry: {r.features.timing} · {r.features.rug}{r.features.marketCapUsd ? ` · mcap $${Math.round(r.features.marketCapUsd).toLocaleString()}` : ''}</Text> : null}
    </View>
  );
}
