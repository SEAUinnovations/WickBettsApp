// Risk calculator: adjust risk %, stop size and reward:risk, and see what a
// trade would look like on each symbol right now (lots, money at risk, stop
// as % of price). Numbers come from the same sizing code the bot uses.
import React, { useCallback, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { Btn, Chips, Field, Meter, ORANGE, Stepper, fmtMoney, fmtPct, fmtPrice, s, type Account, type Api, type Run } from './shared';

interface PreviewRow {
  symbol: string;
  label: string;
  available: boolean;
  ok: boolean;
  reason?: string | null;
  brokerName?: string;
  riskPct: number;
  hasStrategy?: boolean;
  price?: number;
  spread?: number;
  atr?: number;
  stopDistance?: number;
  stopPct?: number;
  lots?: number;
  rawLots?: number;
  riskAmount?: number;
  targetAmount?: number;
  spreadCost?: number;
  valuePerPointPerLot?: number;
  contractSize?: number;
  contractSizeSource?: 'broker' | 'strategy' | 'default';
  quoteCurrency?: string;
}

interface Preview {
  equity: number;
  currency: string;
  timeframe: string;
  stopAtr: number;
  rewardRisk: number;
  rows: PreviewRow[];
}

export function RiskPreviewCard({ account, timeframes, maxRiskPct, api, run, busy }: {
  account: Account; timeframes: string[]; maxRiskPct: number; api: Api; run: Run; busy: string | null;
}) {
  const colors = useColors();
  const [riskPct, setRiskPct] = useState(account.riskPerTradePct);
  const [mode, setMode] = useState<'pct' | 'money'>(account.riskPerTradeAmount ? 'money' : 'pct');
  const [amount, setAmount] = useState(account.riskPerTradeAmount ? String(account.riskPerTradeAmount) : '');
  const [perSymbol, setPerSymbol] = useState(true);
  const [stopAtr, setStopAtr] = useState(1.5);
  const [rr, setRr] = useState(2);
  const [timeframe, setTimeframe] = useState('15m');
  const [data, setData] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const equityNow = account.lastEquity ?? 0;
  const amountNum = Number(amount) || 0;
  // Money risk is sent as the % it equals on today's equity (same as the bot does).
  const effectivePct =
    mode === 'money' && amountNum > 0 && equityNow > 0
      ? Math.min(maxRiskPct, Math.max(0.01, Number(((amountNum / equityNow) * 100).toFixed(3))))
      : riskPct;

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const qs = new URLSearchParams({ stopAtr: String(stopAtr), rr: String(rr), timeframe });
      if (!perSymbol) qs.set('riskPct', String(effectivePct));
      setData(await api<Preview>(`/accounts/${account.id}/risk-preview?${qs.toString()}`));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load estimates.');
    } finally {
      setLoading(false);
    }
  }, [api, account.id, stopAtr, rr, timeframe, perSymbol, effectivePct]);

  const ccy = data?.currency ?? account.currency ?? 'USD';

  return (
    <View>
      <Text style={[s.section, { color: colors.mutedForeground }]}>RISK CALCULATOR</Text>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Stop = ATR(14) × multiple on the chosen timeframe, which is how the EMA strategy sets stops. The confluence strategy uses structure, so its real stops vary per trade.
      </Text>

      <Chips options={['pct', 'money'] as const} value={mode} onChange={(m) => { setMode(m); setPerSymbol(false); }} labels={{ pct: 'Risk as %', money: 'Risk as money' }} />
      {mode === 'money' ? (
        <Field
          label={`Risk per trade (${account.currency ?? 'USD'})`}
          hint={equityNow > 0 && amountNum > 0 ? `= ${((amountNum / equityNow) * 100).toFixed(2)}% of ${fmtMoney(equityNow, account.currency)}${(amountNum / equityNow) * 100 > maxRiskPct ? `, capped at ${maxRiskPct}%` : ''}` : undefined}
          value={amount}
          numeric
          onChange={(v) => { setAmount(v); setPerSymbol(false); }}
        />
      ) : null}
      <View style={[s.btnRow, { marginTop: 8 }]}>
        {mode === 'pct' ? (
          <Stepper label="Risk per trade" value={riskPct} step={0.25} min={0.25} max={maxRiskPct}
            format={(v) => `${v.toFixed(2)}%${equityNow > 0 ? ` = ${fmtMoney((equityNow * v) / 100, account.currency)}` : ''}`}
            onChange={(v) => { setRiskPct(v); setPerSymbol(false); }} />
        ) : null}
        <Stepper label="Stop = ATR ×" value={stopAtr} step={0.25} min={0.5} max={5} format={(v) => v.toFixed(2)} onChange={setStopAtr} />
        <Stepper label="Target = stop ×" value={rr} step={0.25} min={0.5} max={6} format={(v) => `${v.toFixed(2)}R`} onChange={setRr} />
      </View>
      <Chips options={timeframes} value={timeframe} onChange={setTimeframe} />
      <Pressable onPress={() => setPerSymbol((v) => !v)} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 }} accessibilityRole="checkbox">
        <Ionicons name={perSymbol ? 'checkbox' : 'square-outline'} size={16} color={colors.primary} />
        <Text style={[s.small, { color: colors.foreground }]}>Use each symbol's own risk setting (from its strategy)</Text>
      </Pressable>

      <View style={s.btnRow}>
        <Btn label={loading ? 'Calculating…' : data ? 'Update estimates' : 'Show estimates'} icon="calculator-outline" disabled={loading} onPress={() => void load()} />
        {!perSymbol && mode === 'pct' && (riskPct !== account.riskPerTradePct || account.riskPerTradeAmount) ? (
          <Btn
            label={busy === `riskdef-${account.id}` ? 'Saving…' : `Save ${riskPct.toFixed(2)}% as account default`}
            icon="save-outline"
            disabled={busy !== null}
            onPress={() => void run(`riskdef-${account.id}`, () => api(`/accounts/${account.id}`, 'PATCH', { riskPerTradePct: riskPct, riskPerTradeAmount: null }))}
          />
        ) : null}
        {!perSymbol && mode === 'money' && amountNum > 0 && amountNum !== account.riskPerTradeAmount ? (
          <Btn
            label={busy === `riskdef-${account.id}` ? 'Saving…' : `Save ${fmtMoney(amountNum, account.currency)} per trade as default`}
            icon="save-outline"
            disabled={busy !== null}
            onPress={() => void run(`riskdef-${account.id}`, () => api(`/accounts/${account.id}`, 'PATCH', { riskPerTradeAmount: amountNum }))}
          />
        ) : null}
      </View>

      {error ? <Text style={[s.error, { color: colors.destructive }]}>{error}</Text> : null}
      {loading && !data ? <ActivityIndicator style={{ marginTop: 12 }} color={colors.primary} /> : null}

      {data ? (
        <>
          <Text style={[s.small, { color: colors.mutedForeground, marginTop: 10 }]}>
            Equity {fmtMoney(data.equity, ccy)} · {data.timeframe} · stop {data.stopAtr}×ATR · target {data.rewardRisk}R
          </Text>
          {data.rows.map((r) => (
            <View key={r.symbol} style={[s.subCard, { borderColor: colors.border }]}>
              <View style={s.rowBetween}>
                <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13 }]}>
                  {r.symbol} <Text style={{ color: colors.mutedForeground, fontFamily: 'Inter_400Regular' }}>{r.label}{r.brokerName && r.brokerName !== r.symbol ? ` (${r.brokerName})` : ''}</Text>
                </Text>
                <Tag tone={r.hasStrategy ? 'purple' : 'muted'}>{fmtPct(r.riskPct, 2)} risk</Tag>
              </View>

              {!r.available ? (
                <Text style={[s.small, { color: colors.destructive, marginTop: 4 }]}>{r.reason}</Text>
              ) : (
                <>
                  <View style={[s.rowBetween, { marginTop: 6 }]}>
                    <Text style={[s.small, { color: colors.mutedForeground }]}>Price {fmtPrice(r.price)} · spread {fmtPrice(r.spread)}</Text>
                    <Text style={[s.small, { color: colors.mutedForeground }]}>ATR {fmtPrice(r.atr)}</Text>
                  </View>

                  <View style={{ marginTop: 8 }}>
                    <View style={s.rowBetween}>
                      <Text style={[s.small, { color: colors.foreground }]}>Stop distance {fmtPrice(r.stopDistance)}</Text>
                      <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]}>{fmtPct(r.stopPct, 2)} of price</Text>
                    </View>
                    <Meter share={(r.stopPct ?? 0) / 3} tone={(r.stopPct ?? 0) > 2 ? 'orange' : 'purple'} />
                  </View>

                  {r.ok ? (
                    <>
                      <View style={{ marginTop: 8 }}>
                        <View style={s.rowBetween}>
                          <Text style={[s.small, { color: colors.foreground }]}>Size <Text style={{ fontFamily: 'Inter_700Bold' }}>{r.lots} lots</Text></Text>
                          <Text style={[s.small, { color: colors.destructive, fontFamily: 'Inter_700Bold' }]}>
                            −{fmtMoney(r.riskAmount, ccy)} at stop
                          </Text>
                        </View>
                        <Meter share={data.equity > 0 ? (r.riskAmount ?? 0) / data.equity / (maxRiskPct / 100) : 0} tone="red" />
                      </View>
                      <View style={[s.rowBetween, { marginTop: 6 }]}>
                        <Text style={[s.small, { color: '#7AE2AA', fontFamily: 'Inter_700Bold' }]}>+{fmtMoney(r.targetAmount, ccy)} at target</Text>
                        <Text style={[s.small, { color: colors.mutedForeground }]}>spread cost {fmtMoney(r.spreadCost, ccy)}</Text>
                      </View>
                      <Text style={[s.small, { color: colors.mutedForeground, marginTop: 2 }]}>
                        1 lot = {fmtMoney(r.valuePerPointPerLot, ccy)} per 1.00 move{r.quoteCurrency && r.quoteCurrency !== ccy ? ` (converted from ${r.quoteCurrency})` : ''}
                      </Text>
                    </>
                  ) : (
                    <Text style={[s.small, { color: ORANGE, marginTop: 6 }]}>
                      {r.reason} Your settings call for {r.rawLots?.toFixed(4)} lots.
                    </Text>
                  )}

                  {r.contractSizeSource !== 'broker' ? (
                    <Text style={[s.small, { color: ORANGE, marginTop: 4 }]}>
                      Contract size {r.contractSize} is {r.contractSizeSource === 'strategy' ? 'from your strategy' : 'a default'}; the broker didn't report one. Check GenesisFX's contract specs.
                    </Text>
                  ) : null}
                </>
              )}
            </View>
          ))}
        </>
      ) : null}
    </View>
  );
}
