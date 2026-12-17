// The trade rail: stop ── entry ── target as one bar, with the live price riding along it.
// Red side = toward the stop, green side = toward the target; the stretch between entry and
// price fills in the trade's colour. Under each end: what the position makes or loses there
// (estimates, from the live P&L). A trailed stop past entry shows as profit locked in.
import React from 'react';
import { Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { GREEN, ORANGE, fmtPrice } from './shared';

export interface RailTrade {
  side: 'long' | 'short';
  entry: number;
  current: number | null;
  pnlUsd: number | null;
  stop?: number | null;
  target?: number | null;
  stopUsd?: number | null;
  targetUsd?: number | null;
  riskUsd?: number | null;
  trailed?: boolean;
}

const money = (n: number) => `${n >= 0 ? '+' : '−'}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const clamp = (x: number) => Math.max(0, Math.min(1, x));

export function TradeRail({ t }: { t: RailTrade }) {
  const colors = useColors();
  const RED = colors.destructive;
  const stop = t.stop ?? null;
  const target = t.target ?? null;

  if (stop === null && target === null) {
    return (
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 6 }}>
        <Ionicons name="warning-outline" size={13} color={ORANGE} />
        <Text style={{ color: ORANGE, fontSize: 11, fontFamily: 'Inter_600SemiBold' }}>No stop or target the bot knows of: open risk is unlimited</Text>
      </View>
    );
  }

  // Price → 0..1 along the rail, the stop on the left, the target on the right (whatever the side).
  const lo = stop ?? (t.side === 'long' ? t.entry - Math.abs(target! - t.entry) : t.entry + Math.abs(target! - t.entry));
  const hi = target ?? (t.side === 'long' ? t.entry + Math.abs(t.entry - stop!) * 2 : t.entry - Math.abs(t.entry - stop!) * 2);
  const span = hi - lo;
  const pos = (p: number) => (span === 0 ? 0.5 : clamp((p - lo) / span));
  const e = pos(t.entry);
  const c = t.current !== null ? pos(t.current) : null;
  const locked = t.trailed && t.stopUsd !== null && t.stopUsd !== undefined && t.stopUsd > 0;
  const r = t.pnlUsd !== null && t.riskUsd ? t.pnlUsd / Math.abs(t.riskUsd) : null;
  const toTarget = c !== null && target !== null && 1 - e > 0 ? clamp((c - e) / (1 - e)) : null;
  const up = (t.pnlUsd ?? 0) >= 0;
  const rr = t.targetUsd && t.riskUsd ? Math.abs(t.targetUsd / t.riskUsd) : null;

  return (
    <View style={{ marginTop: 8 }} accessibilityLabel={`Stop ${stop ?? 'none'}${t.stopUsd != null ? ` (${money(t.stopUsd)})` : ''}, target ${target ?? 'none'}${t.targetUsd != null ? ` (${money(t.targetUsd)})` : ''}`}>
      {/* Headline: where the trade sits */}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        {r !== null ? (
          <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, backgroundColor: up ? 'rgba(34,197,94,0.15)' : 'rgba(239,68,68,0.15)' }}>
            <Text style={{ color: up ? GREEN : RED, fontSize: 11, fontFamily: 'Inter_700Bold' }}>{r >= 0 ? '+' : ''}{r.toFixed(2)}R</Text>
          </View>
        ) : null}
        {toTarget !== null && up ? (
          <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>{Math.round(toTarget * 100)}% of the way to target</Text>
        ) : c !== null && !up && stop !== null ? (
          <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>{Math.round(clamp((e - c) / Math.max(1e-9, e)) * 100)}% of the way to the stop</Text>
        ) : null}
        {rr !== null ? <Text style={{ color: colors.mutedForeground, fontSize: 11, marginLeft: 'auto' }}>1:{rr.toFixed(1)} planned</Text> : null}
      </View>

      {/* The rail */}
      <View style={{ height: 10, borderRadius: 5, overflow: 'hidden', flexDirection: 'row', backgroundColor: colors.border }}>
        <View style={{ width: `${e * 100}%`, backgroundColor: locked ? 'rgba(34,197,94,0.25)' : 'rgba(239,68,68,0.22)' }} />
        <View style={{ flex: 1, backgroundColor: 'rgba(34,197,94,0.18)' }} />
      </View>
      {/* Fill from entry to price, the entry tick and the price marker, laid over the rail */}
      <View style={{ position: 'relative', height: 0 }}>
        {c !== null ? (
          <View
            style={{
              position: 'absolute',
              top: -10,
              height: 10,
              left: `${Math.min(e, c) * 100}%`,
              width: `${Math.abs(c - e) * 100}%`,
              backgroundColor: up ? GREEN : RED,
              opacity: 0.75,
            }}
          />
        ) : null}
        <View style={{ position: 'absolute', top: -14, left: `${e * 100}%`, width: 2, height: 18, marginLeft: -1, backgroundColor: colors.foreground }} />
        {c !== null ? (
          <View style={{ position: 'absolute', top: -15, left: `${c * 100}%`, marginLeft: -7, width: 14, height: 14, borderRadius: 7, borderWidth: 2, borderColor: colors.background, backgroundColor: up ? GREEN : RED }} />
        ) : null}
      </View>

      {/* Ends: price and money at each */}
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 8 }}>
        <View style={{ maxWidth: '40%' }}>
          <Text style={{ color: locked ? GREEN : RED, fontSize: 12, fontFamily: 'Inter_700Bold' }}>
            {locked ? <Ionicons name="lock-closed" size={11} color={GREEN} /> : null}
            {t.stopUsd !== null && t.stopUsd !== undefined ? ` ${locked ? 'Locked ' : 'SL '}${money(t.stopUsd)}` : stop === null ? ' No stop' : ' SL'}
          </Text>
          <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>{stop !== null ? fmtPrice(stop) : '—'}{t.trailed && !locked ? ' · trailed' : ''}</Text>
        </View>
        <View style={{ alignItems: 'center' }}>
          <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>in {fmtPrice(t.entry)}</Text>
          {t.current !== null ? <Text style={{ color: colors.foreground, fontSize: 10, fontFamily: 'Inter_600SemiBold' }}>now {fmtPrice(t.current)}</Text> : null}
        </View>
        <View style={{ alignItems: 'flex-end', maxWidth: '40%' }}>
          <Text style={{ color: GREEN, fontSize: 12, fontFamily: 'Inter_700Bold' }}>
            {t.targetUsd !== null && t.targetUsd !== undefined ? `TP ${money(t.targetUsd)}` : target === null ? 'No target (trailing)' : 'TP'}
          </Text>
          <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>{target !== null ? fmtPrice(target) : '—'}</Text>
        </View>
      </View>
    </View>
  );
}
