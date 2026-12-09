// Risk level chips with a "?" that opens a pop-up simulator. Picking a new
// level opens the same pop-up first: what that level does to the account
// (risk per trade, daily stop, losing and winning streaks), then a live trade
// simulation at that risk on a real symbol. Nothing changes until "Apply".

import React, { useState } from 'react';
import { Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { RiskSimulatorCard } from './RiskSimulatorCard';
import { Btn, Chips, GREEN, ORANGE, s as ui, type Api } from './shared';

export type Level = 'low' | 'moderate' | 'high' | 'aggressive';
export interface Profile { key: Level; label: string; riskPerTradePct: number; maxDailyLossPct: number; maxOpenPositions: number; summary: string }

const LABELS: Record<Level, string> = { low: 'Low', moderate: 'Moderate', high: 'High', aggressive: 'Aggr. 10%' };
const usd = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: n !== 0 && Math.abs(n) < 100 ? 2 : 0 })}`;

/** What a level means for an account of this size. Compounds: each trade risks % of what's left. */
export function scenarios(p: Profile, capital: number) {
  const r = p.riskPerTradePct / 100;
  const after = (wins: number, losses: number, rr = 2) => capital * Math.pow(1 + r * rr, wins) * Math.pow(1 - r, losses);
  return {
    perTrade: capital * r,
    dayStop: capital * (p.maxDailyLossPct / 100),
    lose3: after(0, 3),
    lose5: after(0, 5),
    win3: after(3, 0),
    // 20 trades, 45% wins at 2R: a realistic, decent strategy.
    mixed: after(9, 11),
    // 20 trades, 35% wins at 2R: a weak week.
    weak: after(7, 13),
    lossesToHalf: Math.ceil(Math.log(0.5) / Math.log(1 - r)),
  };
}

export function RiskLevelPicker({ api, profiles, value, capital, maxRiskPct, onApply, applyLabel = 'Apply', note }: {
  api: Api;
  profiles: Profile[] | undefined;
  value: Level;
  capital: number;
  maxRiskPct: number;
  onApply: (level: Level) => void;
  applyLabel?: string;
  note?: string;
}) {
  const colors = useColors();
  const [pending, setPending] = useState<Level | null>(null);
  const shown = pending ?? value;
  const p = profiles?.find((x) => x.key === shown);
  const close = () => setPending(null);
  const [open, setOpen] = useState(false);
  const sc = p ? scenarios(p, capital) : null;

  return (
    <View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <View style={{ flex: 1 }}>
          <Chips
            options={['low', 'moderate', 'high', 'aggressive'] as const}
            value={value}
            labels={LABELS}
            onChange={(v) => {
              if (v === value) return;
              setPending(v);
              setOpen(true);
            }}
          />
        </View>
        <Pressable onPress={() => { setPending(null); setOpen(true); }} accessibilityLabel="Simulate this risk level" hitSlop={8}>
          <Ionicons name="help-circle-outline" size={22} color={colors.primary} />
        </Pressable>
      </View>
      {profiles?.find((x) => x.key === value) ? <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 4 }]}>{profiles.find((x) => x.key === value)!.summary}</Text> : null}

      <Modal visible={open} transparent animationType="fade" onRequestClose={() => { setOpen(false); close(); }}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', padding: 14 }}>
          <View style={{ maxHeight: '92%', backgroundColor: colors.card, borderRadius: 16, borderWidth: 1, borderColor: colors.border }}>
            <ScrollView contentContainerStyle={{ padding: 14 }}>
              <View style={ui.rowBetween}>
                <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 16, flex: 1 }}>
                  {pending ? `Switch to ${p?.label ?? pending}?` : `${p?.label ?? shown} risk`} · on {usd(capital)}
                </Text>
                <Pressable onPress={() => { setOpen(false); close(); }} hitSlop={8}><Ionicons name="close" size={20} color={colors.mutedForeground} /></Pressable>
              </View>
              <Chips options={['low', 'moderate', 'high', 'aggressive'] as const} value={shown} labels={LABELS} onChange={(v) => setPending(v === value ? null : v)} />
              {p && sc ? (
                <>
                  <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 4 }]}>{p.summary}</Text>
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                    <Box label="Risk per trade" value={usd(sc.perTrade)} sub={`${p.riskPerTradePct}%`} />
                    <Box label="Day stops at" value={`−${usd(sc.dayStop)}`} sub={`−${p.maxDailyLossPct}%`} tone={ORANGE} />
                    <Box label="Open at once" value={String(p.maxOpenPositions)} sub="positions max" />
                    <Box label="Losses to halve it" value={String(sc.lossesToHalf)} sub="in a row" tone={sc.lossesToHalf <= 7 ? ORANGE : undefined} />
                  </View>
                  <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 10 }]}>HOW IT GOES (TARGET 2× THE STOP)</Text>
                  <Row label="3 losses in a row" value={sc.lose3} capital={capital} />
                  <Row label="5 losses in a row" value={sc.lose5} capital={capital} />
                  <Row label="3 wins in a row" value={sc.win3} capital={capital} />
                  <Row label="20 trades, 45% win (decent)" value={sc.mixed} capital={capital} />
                  <Row label="20 trades, 35% win (weak run)" value={sc.weak} capital={capital} />
                  {note ? <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>{note}</Text> : null}
                  <View style={[ui.btnRow, { marginTop: 8 }]}>
                    {pending ? <Btn label={applyLabel} icon="checkmark" tone="go" onPress={() => { onApply(pending); setOpen(false); close(); }} /> : null}
                    <Btn label={pending ? 'Keep current' : 'Close'} onPress={() => { setOpen(false); close(); }} />
                  </View>
                  <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 12 }]}>ONE TRADE AT THIS RISK</Text>
                  <RiskSimulatorCard api={api} defaultEquity={capital} maxRiskPct={maxRiskPct} initialRiskPct={p.riskPerTradePct} bare />
                </>
              ) : (
                <Text style={[ui.small, { color: colors.mutedForeground }]}>Loading the risk levels…</Text>
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

function Box({ label, value, sub, tone }: { label: string; value: string; sub: string; tone?: string }) {
  const colors = useColors();
  return (
    <View style={{ flexGrow: 1, minWidth: 120, borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 8 }}>
      <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>{label}</Text>
      <Text style={{ color: tone ?? colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 15 }}>{value}</Text>
      <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>{sub}</Text>
    </View>
  );
}

function Row({ label, value, capital }: { label: string; value: number; capital: number }) {
  const colors = useColors();
  const d = value - capital;
  return (
    <View style={[ui.rowBetween, { paddingVertical: 3 }]}>
      <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>{label}</Text>
      <Text style={[ui.small, { color: d >= 0 ? GREEN : ORANGE, fontFamily: 'Inter_700Bold' }]}>
        {usd(value)} ({d >= 0 ? '+' : '−'}{usd(Math.abs(d))}, {d >= 0 ? '+' : ''}{((d / capital) * 100).toFixed(0)}%)
      </Text>
    </View>
  );
}
