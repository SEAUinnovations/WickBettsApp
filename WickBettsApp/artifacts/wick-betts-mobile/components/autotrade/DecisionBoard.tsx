// Live decision board: for every market the bot is trading, what it reads on each chart
// (5m, 15m, 1H, 4H: trend, candle, nearest key level), a bias needle across the timeframes,
// and each strategy's track Scan → Setup → Checks → Trade with a dot that moves to the step
// its latest pass reached (and why it stopped). Refreshes every few seconds.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Animated, Easing, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useActive } from '@/hooks/useActive';
import { GREEN, ORANGE, fmtPrice, s, type Api } from './shared';
import { ReadRow, type ChartRead as AiRead } from './ChartReads';

type Tf = '5m' | '15m' | '1H' | '4H';
interface ChartRead {
  at: number;
  trend: 'up' | 'down' | 'flat';
  strength: number;
  candle: { name: string; bias: 1 | -1 | 0; why: string } | null;
  level: { label: string; price: number; atr: number } | null;
  close: number;
}
type Step = 'scan' | 'setup' | 'checks' | 'blocked' | 'asking' | 'placed';
interface Lane {
  id: string;
  name: string;
  timeframe: string;
  stage: string | null;
  decision: { at: number; step: Step; side: 'buy' | 'sell' | null; message: string; blockedBy: string | null } | null;
}
interface Board {
  at: number;
  session: string | null;
  enabled: boolean;
  halted: string | null;
  symbols: Array<{ symbol: string; reads: Partial<Record<Tf, ChartRead>>; lanes: Lane[]; ai?: AiRead | null }>;
}

const TFS: Tf[] = ['5m', '15m', '1H', '4H'];
const TF_WEIGHT: Record<Tf, number> = { '5m': 0.15, '15m': 0.2, '1H': 0.3, '4H': 0.35 };
const STEPS = ['Scan', 'Setup', 'Checks', 'Trade'];
const stepIndex = (st: Step | undefined) => (st === 'placed' ? 3 : st === 'blocked' || st === 'asking' || st === 'checks' ? 2 : st === 'setup' ? 1 : 0);
const BLUE = '#60A5FA';
const PURPLE = '#A78BFA';
const SESSION_NAME: Record<string, string> = { ny: 'New York', london: 'London', asia: 'Asia' };

const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
};

/** −1 (all timeframes down) … +1 (all up), weighted toward the higher timeframes. */
function biasOf(reads: Partial<Record<Tf, ChartRead>>): number | null {
  let w = 0;
  let v = 0;
  for (const tf of TFS) {
    const r = reads[tf];
    if (!r) continue;
    w += TF_WEIGHT[tf];
    v += TF_WEIGHT[tf] * (r.trend === 'up' ? 1 : r.trend === 'down' ? -1 : 0);
  }
  return w ? v / w : null;
}

export function DecisionBoard({ api, accountId }: { api: Api; accountId: string }) {
  const colors = useColors();
  const visible = useActive();
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setBoard(await api<Board>(`/accounts/${accountId}/decisions`));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the board');
    }
  }, [api, accountId]);
  useEffect(() => {
    if (!visible) return;
    void load();
    const t = setInterval(() => void load(), 4_000);
    return () => clearInterval(t);
  }, [load, visible]);

  // The "live" dot breathes.
  const pulse = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(pulse, { toValue: 1, duration: 900, easing: Easing.inOut(Easing.quad), useNativeDriver: false }),
      Animated.timing(pulse, { toValue: 0, duration: 900, easing: Easing.inOut(Easing.quad), useNativeDriver: false }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [pulse]);

  if (error && !board) return <Text style={[s.small, { color: colors.destructive }]}>{error}</Text>;
  if (!board) return <Text style={[s.small, { color: colors.mutedForeground }]}>Loading the board…</Text>;

  return (
    <View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <Animated.View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: board.halted ? colors.destructive : board.enabled ? GREEN : colors.mutedForeground, opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.35, 1] }) }} />
        <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]}>
          {board.halted ? 'HALTED' : board.enabled ? 'LIVE' : 'OFF'} · {board.session ? `${SESSION_NAME[board.session] ?? board.session} session` : 'between sessions'}
        </Text>
        <Text style={[s.small, { color: colors.mutedForeground }]}>· {board.symbols.length} markets · {board.symbols.reduce((a, x) => a + x.lanes.length, 0)} strategies scanning</Text>
      </View>
      {board.halted ? <Text style={[s.small, { color: colors.destructive, marginBottom: 6 }]}>{board.halted}</Text> : null}
      {!board.symbols.length ? <Text style={[s.small, { color: colors.mutedForeground }]}>No strategies are trading on this account right now.</Text> : null}
      {board.symbols.map((m) => (
        <Market key={m.symbol} m={m} open={open === m.symbol} onToggle={() => setOpen((cur) => (cur === m.symbol ? null : m.symbol))} />
      ))}
    </View>
  );
}

function Market({ m, open, onToggle }: { m: Board['symbols'][number]; open: boolean; onToggle: () => void }) {
  const colors = useColors();
  const bias = biasOf(m.reads);
  const furthest = m.lanes.reduce((x, l) => Math.max(x, stepIndex(l.decision?.step)), 0);
  const hot = m.lanes.find((l) => l.decision?.step === 'placed') ?? m.lanes.find((l) => l.decision?.step === 'asking') ?? m.lanes.find((l) => l.decision?.step === 'blocked' || l.decision?.step === 'setup');
  return (
    <View style={{ borderWidth: 1, borderColor: furthest >= 3 ? GREEN : furthest >= 1 ? ORANGE : colors.border, borderRadius: 12, padding: 10, marginTop: 8 }}>
      <Pressable onPress={onToggle} accessibilityRole="button" accessibilityLabel={`${m.symbol} decision details`}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 14, minWidth: 64 }}>{m.symbol}</Text>
          <BiasMeter bias={bias} />
          <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={16} color={colors.mutedForeground} />
        </View>
        {m.ai ? <ReadRow r={m.ai} compact={!open} /> : null}
        {/* Timeframe strip */}
        <View style={{ flexDirection: 'row', gap: 6, marginTop: 8 }}>
          {TFS.map((tf) => <TfTile key={tf} tf={tf} r={m.reads[tf]} />)}
        </View>
        {!open && hot?.decision ? (
          <Text style={[s.small, { color: colors.mutedForeground, marginTop: 6 }]} numberOfLines={1}>
            {hot.name} · {hot.timeframe}: {labelOf(hot.decision.step, hot.decision.blockedBy)} · {hot.decision.message}
          </Text>
        ) : null}
      </Pressable>
      {open ? (
        <View style={{ marginTop: 8, gap: 10 }}>
          {TFS.map((tf) => m.reads[tf] ? (
            <Text key={tf} style={[s.small, { color: colors.mutedForeground }]}>
              <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold' }}>{tf}</Text> {trendWord(m.reads[tf]!)}
              {m.reads[tf]!.candle ? ` · ${m.reads[tf]!.candle!.why}` : ' · no candle signal'}
              {m.reads[tf]!.level ? ` · nearest level ${m.reads[tf]!.level!.label} ${fmtPrice(m.reads[tf]!.level!.price)} (${m.reads[tf]!.level!.atr} ATR away)` : ''}
            </Text>
          ) : null)}
          {m.lanes.map((l) => <LaneTrack key={l.id} l={l} />)}
        </View>
      ) : (
        <View style={{ marginTop: 6, gap: 6 }}>
          {m.lanes.map((l) => <LaneTrack key={l.id} l={l} compact />)}
        </View>
      )}
    </View>
  );
}

function trendWord(r: ChartRead) {
  return r.trend === 'up' ? `uptrend (EMA20 ${r.strength} ATR over EMA50)` : r.trend === 'down' ? `downtrend (EMA20 ${Math.abs(r.strength)} ATR under EMA50)` : 'flat / ranging';
}

/** A needle on a red → grey → green track: where the timeframes lean. */
function BiasMeter({ bias }: { bias: number | null }) {
  const colors = useColors();
  const x = useRef(new Animated.Value(0.5)).current;
  useEffect(() => {
    Animated.spring(x, { toValue: bias === null ? 0.5 : (bias + 1) / 2, useNativeDriver: false, friction: 7 }).start();
  }, [bias, x]);
  const label = bias === null ? 'reading…' : bias > 0.35 ? 'leaning long' : bias < -0.35 ? 'leaning short' : 'mixed';
  const color = bias === null ? colors.mutedForeground : bias > 0.35 ? GREEN : bias < -0.35 ? colors.destructive : ORANGE;
  return (
    <View style={{ flex: 1 }}>
      <View style={{ height: 6, borderRadius: 3, flexDirection: 'row', overflow: 'hidden' }}>
        <View style={{ flex: 1, backgroundColor: 'rgba(239,68,68,0.45)' }} />
        <View style={{ flex: 1, backgroundColor: 'rgba(148,163,184,0.35)' }} />
        <View style={{ flex: 1, backgroundColor: 'rgba(34,197,94,0.45)' }} />
      </View>
      <Animated.View style={{ position: 'absolute', top: -3, width: 4, height: 12, borderRadius: 2, marginLeft: -2, backgroundColor: colors.foreground, left: x.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }) }} />
      <Text style={{ color, fontSize: 10, fontFamily: 'Inter_700Bold', marginTop: 3 }}>{label}</Text>
    </View>
  );
}

function TfTile({ tf, r }: { tf: Tf; r?: ChartRead }) {
  const colors = useColors();
  const c = !r ? colors.mutedForeground : r.trend === 'up' ? GREEN : r.trend === 'down' ? colors.destructive : ORANGE;
  return (
    <View style={{ flex: 1, borderWidth: 1, borderColor: c, borderRadius: 8, paddingVertical: 5, paddingHorizontal: 6, backgroundColor: r ? `${c}14` : 'transparent' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text style={{ color: colors.foreground, fontSize: 11, fontFamily: 'Inter_700Bold' }}>{tf}</Text>
        <Ionicons name={!r ? 'ellipsis-horizontal' : r.trend === 'up' ? 'trending-up' : r.trend === 'down' ? 'trending-down' : 'remove'} size={13} color={c} />
      </View>
      <Text style={{ color: r?.candle ? (r.candle.bias > 0 ? GREEN : r.candle.bias < 0 ? colors.destructive : colors.mutedForeground) : colors.mutedForeground, fontSize: 9 }} numberOfLines={1}>
        {r ? (r.candle ? r.candle.name : r.level ? `${r.level.label} ${r.level.atr}ATR` : '—') : 'no read'}
      </Text>
    </View>
  );
}

function labelOf(step: Step, by: string | null) {
  return step === 'placed' ? 'trade placed' : step === 'asking' ? 'asking you' : step === 'blocked' ? `stopped at ${by ?? 'a check'}` : step === 'setup' ? 'setup found' : step === 'checks' ? 'checking' : 'scanning';
}

/** Scan → Setup → Checks → Trade, with a dot that moves to where the latest pass got. */
function LaneTrack({ l, compact }: { l: Lane; compact?: boolean }) {
  const colors = useColors();
  const d = l.decision;
  const idx = stepIndex(d?.step);
  const pos = useRef(new Animated.Value(idx / 3)).current;
  const breathe = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.spring(pos, { toValue: idx / 3, useNativeDriver: false, friction: 8, tension: 60 }).start();
  }, [idx, pos]);
  useEffect(() => {
    if (idx !== 0) return;
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(breathe, { toValue: 1, duration: 700, useNativeDriver: false }),
      Animated.timing(breathe, { toValue: 0, duration: 700, useNativeDriver: false }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [idx, breathe]);
  const color = !d ? colors.mutedForeground : d.step === 'placed' ? GREEN : d.step === 'blocked' ? ORANGE : d.step === 'asking' ? PURPLE : d.step === 'setup' ? BLUE : colors.mutedForeground;
  const side = d?.side === 'buy' ? '▲' : d?.side === 'sell' ? '▼' : '';
  return (
    <View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text style={{ color: colors.foreground, fontSize: 11, fontFamily: 'Inter_600SemiBold', width: compact ? 130 : 150 }} numberOfLines={1}>
          {side} {l.name} · {l.timeframe}
        </Text>
        <View style={{ flex: 1, height: 18, justifyContent: 'center' }}>
          <View style={{ height: 2, backgroundColor: colors.border }} />
          <Animated.View style={{ position: 'absolute', height: 2, left: 0, backgroundColor: color, width: pos.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }) }} />
          {STEPS.map((_, i) => (
            <View key={i} style={{ position: 'absolute', left: `${(i / 3) * 100}%`, marginLeft: -3, width: 6, height: 6, borderRadius: 3, backgroundColor: i <= idx ? color : colors.border }} />
          ))}
          <Animated.View style={{ position: 'absolute', marginLeft: -7, width: 14, height: 14, borderRadius: 7, borderWidth: 2, borderColor: colors.background, backgroundColor: color, left: pos.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }), opacity: idx === 0 ? breathe.interpolate({ inputRange: [0, 1], outputRange: [0.45, 1] }) : 1 }} />
        </View>
        {!compact ? <Text style={{ color, fontSize: 10, fontFamily: 'Inter_700Bold', width: 92, textAlign: 'right' }} numberOfLines={1}>{d ? labelOf(d.step, d.blockedBy) : 'waiting'}</Text> : null}
      </View>
      {!compact ? (
        <>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginLeft: 158 }}>
            {STEPS.map((x) => <Text key={x} style={{ color: colors.mutedForeground, fontSize: 9 }}>{x}</Text>)}
          </View>
          {d ? <Text style={[s.small, { color: colors.mutedForeground }]} numberOfLines={2}>{d.message} · {ago(d.at)}</Text> : null}
        </>
      ) : null}
    </View>
  );
}
