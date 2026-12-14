// Risk simulator: works with no account connected. Pick a symbol, account
// size, risk as % or money, stop and target, and see the move (entry, stop
// and target prices on a ladder), what you lose at the stop, what you win at
// the target, and how 20 trades would play out at a given win rate. Uses live
// prices (Yahoo) and the same sizing code the bot trades with.
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { Card } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { Chips, Field, GREEN, ORANGE, Stepper, fmtPct, fmtPrice, s, type Api } from './shared';

interface Sim {
  symbol: string;
  label: string;
  priceSource: string;
  riskPctUsed: number;
  ok: boolean;
  reason: string | null;
  price: number;
  atr: number;
  stopDistance: number;
  stopPct: number;
  targetDistance: number;
  targetPct: number;
  stopInAtr: number;
  long: { entry: number; stop: number; target: number };
  short: { entry: number; stop: number; target: number };
  lots: number;
  riskAmount: number;
  rewardAmount: number;
  riskPctOfEquity: number;
  rewardPctOfEquity: number;
  moneyPerPoint: number;
  moneyPerAtr: number;
  breakevenWinRatePct: number;
  example: { trades: number; wins: number; losses: number; net: number; netPct: number; endEquity: number };
  fiveLossStreak: { amount: number; pct: number };
}

/** $1,234.56 (no sign; callers add + or −). */
const usd = (n: number) => `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const SYMBOLS = ['NAS100', 'US30', 'SPX500', 'XAUUSD', 'XAGUSD', 'GBPJPY', 'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD', 'BTCUSD', 'ETHUSD', 'SOLUSD'] as const;
type Sym = (typeof SYMBOLS)[number];

export function RiskSimulatorCard({ api, defaultEquity, maxRiskPct, initialRiskPct, bare }: { api: Api; defaultEquity: number | null; maxRiskPct: number; initialRiskPct?: number; bare?: boolean }) {
  const colors = useColors();
  const [symbol, setSymbol] = useState<Sym>('XAUUSD');
  const [equity, setEquity] = useState(String(Math.round(defaultEquity ?? 10_000)));
  const [mode, setMode] = useState<'pct' | 'money'>('pct');
  const [riskPct, setRiskPct] = useState(initialRiskPct ?? 1);
  useEffect(() => { if (initialRiskPct) setRiskPct(initialRiskPct); }, [initialRiskPct]);
  useEffect(() => { if (defaultEquity) setEquity(String(Math.round(defaultEquity))); }, [defaultEquity]);
  const [riskAmount, setRiskAmount] = useState('100');
  const [stopMode, setStopMode] = useState<'atr' | 'pct'>('atr');
  const [stopAtr, setStopAtr] = useState(1.5);
  const [stopPct, setStopPct] = useState(0.5);
  const [rr, setRr] = useState(2);
  const [winRate, setWinRate] = useState(50);
  const [side, setSide] = useState<'long' | 'short'>('long');
  const [sim, setSim] = useState<Sim | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const qs = new URLSearchParams({ symbol, equity: equity || '10000', rr: String(rr), winRate: String(winRate) });
      if (mode === 'pct') qs.set('riskPct', String(riskPct));
      else qs.set('riskAmount', riskAmount || '0');
      if (stopMode === 'atr') qs.set('stopAtr', String(stopAtr));
      else qs.set('stopPct', String(stopPct));
      setSim(await api<Sim>(`/risk-sim?${qs.toString()}`));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not run the simulation.');
    } finally {
      setLoading(false);
    }
  }, [api, symbol, equity, mode, riskPct, riskAmount, stopMode, stopAtr, stopPct, rr, winRate]);

  // Recalculate shortly after any change, so the picture follows the controls.
  useEffect(() => {
    const t = setTimeout(() => void load(), 400);
    return () => clearTimeout(t);
  }, [load]);

  const eq = Number(equity) || 0;
  const legs = sim ? (side === 'long' ? sim.long : sim.short) : null;

  return (
    <Wrap bare={bare}>
      {bare ? null : <Text style={[s.cardTitle, { color: colors.foreground }]}>Risk simulator</Text>}
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        One trade on a real symbol at this risk: the move, the loss at the stop and the win at the target, with the same sizing code the bot trades with. Live prices.
      </Text>

      <Chips options={SYMBOLS} value={symbol} onChange={setSymbol} />
      <Field label="Account size" hint="USD" value={equity} numeric onChange={setEquity} />

      <Text style={[s.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>RISK PER TRADE</Text>
      <Chips options={['pct', 'money'] as const} value={mode} onChange={setMode} labels={{ pct: '% of account', money: 'Fixed $' }} />
      {mode === 'pct' ? (
        <View style={s.btnRow}>
          <Stepper label="Risk" value={riskPct} step={0.25} min={0.25} max={maxRiskPct} format={(v) => `${v.toFixed(2)}% = ${usd((eq * v) / 100)}`} onChange={setRiskPct} />
        </View>
      ) : (
        <Field
          label="Risk per trade ($)"
          hint={eq > 0 && Number(riskAmount) > 0 ? `${((Number(riskAmount) / eq) * 100).toFixed(2)}% of account${(Number(riskAmount) / eq) * 100 > maxRiskPct ? `, capped at ${maxRiskPct}%` : ''}` : undefined}
          value={riskAmount}
          numeric
          onChange={setRiskAmount}
        />
      )}

      <Text style={[s.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>STOP AND TARGET</Text>
      <Chips options={['atr', 'pct'] as const} value={stopMode} onChange={setStopMode} labels={{ atr: 'Stop by volatility (ATR)', pct: 'Stop by % of price' }} />
      <View style={s.btnRow}>
        {stopMode === 'atr' ? (
          <Stepper label="Stop = 1h ATR ×" value={stopAtr} step={0.25} min={0.5} max={6} format={(v) => v.toFixed(2)} onChange={setStopAtr} />
        ) : (
          <Stepper label="Stop % of price" value={stopPct} step={0.05} min={0.05} max={5} format={(v) => `${v.toFixed(2)}%`} onChange={setStopPct} />
        )}
        <Stepper label="Target = stop ×" value={rr} step={0.25} min={0.5} max={6} format={(v) => `${v.toFixed(2)}R`} onChange={setRr} />
        <Stepper label="Win rate (example)" value={winRate} step={5} min={5} max={95} format={(v) => `${v}%`} onChange={setWinRate} />
      </View>
      <Chips options={['long', 'short'] as const} value={side} onChange={setSide} labels={{ long: 'Long (buy)', short: 'Short (sell)' }} />

      {error ? <Text style={[s.error, { color: colors.destructive }]}>{error}</Text> : null}
      {loading && !sim ? <ActivityIndicator style={{ marginTop: 12 }} color={colors.primary} /> : null}

      {sim && legs ? (
        <View style={{ marginTop: 12, opacity: loading ? 0.6 : 1 }}>
          <Text style={[s.small, { color: colors.mutedForeground }]}>
            {sim.label} {fmtPrice(sim.price)} · typical hourly move (ATR) {fmtPrice(sim.atr)} · risking {fmtPct(sim.riskPctUsed, 2)}
          </Text>

          <Ladder side={side} legs={legs} sim={sim} />

          {sim.ok ? (
            <>
              <View style={[s.rowBetween, { marginTop: 10 }]}>
                <Outcome label="If it hits the target" amount={sim.rewardAmount} pct={sim.rewardPctOfEquity} good />
                <Outcome label="If it hits the stop" amount={-sim.riskAmount} pct={-sim.riskPctOfEquity} />
              </View>
              <Text style={[s.small, { color: colors.foreground, marginTop: 8 }]}>
                Size <Text style={{ fontFamily: 'Inter_700Bold' }}>{sim.lots} lots</Text> · every 1.00 move = {usd(sim.moneyPerPoint)} · a typical hourly move = {usd(sim.moneyPerAtr)}
              </Text>
              <Text style={[s.small, { color: sim.stopInAtr < 1 ? ORANGE : colors.mutedForeground, marginTop: 2 }]}>
                Stop is {sim.stopInAtr.toFixed(2)}× the typical hourly move{sim.stopInAtr < 1 ? ': tight, normal noise can hit it' : ''}.
              </Text>

              <Text style={[s.section, { color: colors.mutedForeground }]}>20 TRADES AT {winRate}% WINS</Text>
              <WinLossBars sim={sim} />
              <Text style={[s.small, { color: colors.mutedForeground, marginTop: 6 }]}>
                Break-even win rate at {rr.toFixed(2)}R is {sim.breakevenWinRatePct.toFixed(0)}%. Five losses in a row would cost {usd(sim.fiveLossStreak.amount)} ({fmtPct(sim.fiveLossStreak.pct, 1)}). Example only: same size every trade, no spread or slippage.
              </Text>
            </>
          ) : (
            <Text style={[s.small, { color: ORANGE, marginTop: 8 }]}>{sim.reason}. Raise the risk or widen the account size.</Text>
          )}
        </View>
      ) : null}
    </Wrap>
  );
}

function Wrap({ bare, children }: { bare?: boolean; children: React.ReactNode }) {
  return bare ? <View>{children}</View> : <Card style={{ marginBottom: 14 }}>{children}</Card>;
}

function Outcome({ label, amount, pct, good }: { label: string; amount: number; pct: number; good?: boolean }) {
  const colors = useColors();
  const color = good ? GREEN : colors.destructive;
  return (
    <View style={{ flex: 1 }}>
      <Text style={[s.small, { color: colors.mutedForeground }]}>{label}</Text>
      <Text style={{ color, fontFamily: 'Inter_700Bold', fontSize: 20 }}>
        {amount >= 0 ? '+' : '−'}{usd(Math.abs(amount))}
      </Text>
      <Text style={[s.small, { color }]}>{pct >= 0 ? '+' : '−'}{Math.abs(pct).toFixed(2)}% of account</Text>
    </View>
  );
}

/** Target, entry and stop as a price ladder, with zone heights to scale. */
function Ladder({ side, legs, sim }: { side: 'long' | 'short'; legs: Sim['long']; sim: Sim }) {
  const colors = useColors();
  const total = sim.targetDistance + sim.stopDistance;
  const H = 150;
  const win = Math.max(18, (sim.targetDistance / total) * H);
  const lose = Math.max(18, (sim.stopDistance / total) * H);
  const winZone = (
    <View style={{ height: win, backgroundColor: 'rgba(122,226,170,0.16)', borderColor: GREEN, borderWidth: 1, borderRadius: 6, justifyContent: 'center', paddingHorizontal: 8 }}>
      <Text style={[s.small, { color: GREEN, fontFamily: 'Inter_700Bold' }]}>
        Target {fmtPrice(legs.target)} · {side === 'long' ? '+' : '−'}{fmtPrice(sim.targetDistance)} ({sim.targetPct.toFixed(2)}%) → +{usd(sim.rewardAmount)}
      </Text>
    </View>
  );
  const loseZone = (
    <View style={{ height: lose, backgroundColor: 'rgba(239,68,68,0.14)', borderColor: colors.destructive, borderWidth: 1, borderRadius: 6, justifyContent: 'center', paddingHorizontal: 8 }}>
      <Text style={[s.small, { color: colors.destructive, fontFamily: 'Inter_700Bold' }]}>
        Stop {fmtPrice(legs.stop)} · {side === 'long' ? '−' : '+'}{fmtPrice(sim.stopDistance)} ({sim.stopPct.toFixed(2)}%) → −{usd(sim.riskAmount)}
      </Text>
    </View>
  );
  const entry = (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginVertical: 3 }}>
      <View style={{ flex: 1, height: 2, backgroundColor: colors.foreground }} />
      <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]}>{side === 'long' ? 'Buy' : 'Sell'} {fmtPrice(legs.entry)}</Text>
      <View style={{ flex: 1, height: 2, backgroundColor: colors.foreground }} />
    </View>
  );
  // Long: target above entry, stop below. Short: stop above, target below.
  return <View style={{ marginTop: 10 }}>{side === 'long' ? <>{winZone}{entry}{loseZone}</> : <>{loseZone}{entry}{winZone}</>}</View>;
}

/** Wins vs losses over the example trades, and where the account ends up. */
function WinLossBars({ sim }: { sim: Sim }) {
  const colors = useColors();
  const won = sim.example.wins * sim.rewardAmount;
  const lost = sim.example.losses * sim.riskAmount;
  const max = Math.max(won, lost, 1);
  const bar = (value: number, color: string, label: string) => (
    <View style={{ marginTop: 6 }}>
      <View style={s.rowBetween}>
        <Text style={[s.small, { color: colors.foreground }]}>{label}</Text>
        <Text style={[s.small, { color, fontFamily: 'Inter_700Bold' }]}>{usd(value)}</Text>
      </View>
      <View style={[s.meterTrack, { backgroundColor: colors.secondary }]}>
        <View style={[s.meterFill, { width: `${Math.max(2, (value / max) * 100)}%` as `${number}%`, backgroundColor: color }]} />
      </View>
    </View>
  );
  const net = sim.example.net;
  return (
    <View>
      {bar(won, GREEN, `${sim.example.wins} wins × ${usd(sim.rewardAmount)}`)}
      {bar(lost, colors.destructive, `${sim.example.losses} losses × ${usd(sim.riskAmount)}`)}
      <Text style={{ marginTop: 8, color: net >= 0 ? GREEN : colors.destructive, fontFamily: 'Inter_700Bold', fontSize: 15 }}>
        Net {net >= 0 ? '+' : '−'}{usd(Math.abs(net))} ({net >= 0 ? '+' : '−'}{Math.abs(sim.example.netPct).toFixed(1)}%) → account {usd(sim.example.endEquity)}
      </Text>
    </View>
  );
}
