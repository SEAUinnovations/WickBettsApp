// Strategy editor, strategy row and backtest results for the admin auto-trader.
import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import {
  Btn, Chips, Field, GREEN, Metric, fmtMoney, fmtPct, fmtTime, s,
  type Api, type BacktestSummary, type ConfirmTap, type Overview, type Run, type Strategy,
} from './shared';

const TYPE_LABELS = { ema_cross: 'EMA crossover', smc_confluence: 'S/R + FVG + RSI' } as const;
type StrategyType = keyof typeof TYPE_LABELS;

const EMA_FIELDS: Array<[keyof Strategy, string, string?]> = [
  ['fastPeriod', 'Fast EMA'],
  ['slowPeriod', 'Slow EMA'],
  ['trendPeriod', 'Trend EMA', '0 = off'],
  ['atrPeriod', 'ATR period'],
  ['stopAtrMultiple', 'Stop = ATR ×'],
  ['rewardRiskRatio', 'Target = stop ×'],
];

const SMC_FIELDS: Array<[string, string, string?]> = [
  ['trendPeriod', 'Trend EMA', '0 = off'],
  ['rsiPeriod', 'RSI period'],
  ['rsiPullback', 'RSI pullback level', 'longs need RSI ≤ this; shorts ≥ 100 − this'],
  ['pivotStrength', 'Swing strength', 'bars each side'],
  ['minZoneTouches', 'Min touches per S/R zone'],
  ['zoneToleranceAtr', 'Zone width', '× ATR'],
  ['fvgLookback', 'FVG lookback', 'bars'],
  ['minFvgAtr', 'Min FVG size', '× ATR'],
  ['stopBufferAtr', 'Stop buffer beyond zone', '× ATR'],
  ['minRewardRisk', 'Min room to next zone', '× stop'],
  ['fallbackRewardRisk', 'Target if no zone ahead', '× stop'],
  ['atrPeriod', 'ATR period'],
];

const DEFAULT_CONTRACT: Record<string, string> = { NAS100: '1', US30: '1', SPX500: '1', XAUUSD: '100', XAGUSD: '5000', GBPJPY: '100000', EURUSD: '100000', GBPUSD: '100000', USDJPY: '100000', AUDUSD: '100000', USDCAD: '100000', USDCHF: '100000', NZDUSD: '100000' };

interface FormState {
  type: StrategyType;
  symbol: string;
  timeframe: string;
  direction: 'both' | 'long' | 'short';
  useMarketContext: boolean;
  /** 20/50/100 SMA confluence on 15m, 1H, 4H, 1D. */
  smaFilter: boolean;
  smaMinScore: string;
  fields: Record<string, string>;
  params: Record<string, string>;
}

function formFrom(o: Overview, s?: Strategy): FormState {
  const smc = Object.fromEntries(Object.entries(o.smcDefaults).filter(([k]) => k !== 'direction').map(([k, v]) => [k, String(v)]));
  const notSma = (k: string) => k !== 'smaFilter' && k !== 'smaMinScore';
  if (!s) {
    return {
      type: 'smc_confluence',
      symbol: 'XAUUSD',
      timeframe: '15m',
      direction: 'both',
      useMarketContext: true,
      smaFilter: true,
      smaMinScore: '0.25',
      fields: { fastPeriod: '9', slowPeriod: '21', trendPeriod: '200', atrPeriod: '14', stopAtrMultiple: '1.5', rewardRiskRatio: '2', contractSize: DEFAULT_CONTRACT.XAUUSD, riskPerTradePct: '', commissionPerLot: '0' },
      params: smc,
    };
  }
  return {
    type: s.type,
    symbol: s.symbol,
    timeframe: s.timeframe,
    direction: s.direction,
    useMarketContext: s.useMarketContext,
    smaFilter: s.params?.smaFilter === undefined ? true : s.params.smaFilter === 1,
    smaMinScore: s.params?.smaMinScore === undefined ? '0.25' : String(s.params.smaMinScore),
    fields: {
      ...Object.fromEntries(EMA_FIELDS.map(([k]) => [k, String(s[k])])),
      contractSize: String(s.contractSize),
      riskPerTradePct: s.riskPerTradePct === null ? '' : String(s.riskPerTradePct),
      commissionPerLot: String(s.commissionPerLot ?? 0),
    },
    params: { ...smc, ...Object.fromEntries(Object.entries(s.params ?? {}).filter(([k]) => notSma(k)).map(([k, v]) => [k, String(v)])) },
  };
}

function bodyFrom(f: FormState) {
  const num = (v: string) => Number(v);
  const body: Record<string, unknown> = {
    type: f.type,
    symbol: f.symbol,
    timeframe: f.timeframe,
    direction: f.direction,
    useMarketContext: f.useMarketContext,
    contractSize: num(f.fields.contractSize),
    commissionPerLot: num(f.fields.commissionPerLot || '0'),
    riskPerTradePct: f.fields.riskPerTradePct.trim() === '' ? null : num(f.fields.riskPerTradePct),
  };
  const sma = { smaFilter: f.smaFilter ? 1 : 0, smaMinScore: num(f.smaMinScore || '0.25') };
  if (f.type === 'ema_cross') {
    for (const [k] of EMA_FIELDS) body[k] = num(f.fields[k]);
    body.params = sma;
  } else body.params = { ...Object.fromEntries(Object.entries(f.params).map(([k, v]) => [k, num(v)])), ...sma };
  return body;
}

export function StrategyEditor({ overview, initial, onSave, onCancel, saving }: {
  overview: Overview; initial?: Strategy; onSave: (body: Record<string, unknown>) => void; onCancel: () => void; saving: boolean;
}) {
  const colors = useColors();
  const [f, setF] = useState<FormState>(() => formFrom(overview, initial));
  const set = (patch: Partial<FormState>) => setF((p) => ({ ...p, ...patch }));
  const setField = (k: string, v: string) => setF((p) => ({ ...p, fields: { ...p.fields, [k]: v } }));
  const setParam = (k: string, v: string) => setF((p) => ({ ...p, params: { ...p.params, [k]: v } }));
  const symbols = overview.symbols.map((x) => x.symbol);

  return (
    <View style={[s.subCard, { borderColor: colors.border }]}>
      <Text style={[s.section, { color: colors.mutedForeground, marginTop: 0 }]}>STRATEGY</Text>
      <Chips options={['smc_confluence', 'ema_cross'] as const} value={f.type} onChange={(type) => set({ type })} labels={TYPE_LABELS} />
      <Text style={[s.small, { color: colors.mutedForeground, marginTop: 6 }]}>
        {f.type === 'smc_confluence'
          ? 'Enters when price retests an unfilled fair value gap sitting on a support/resistance zone, RSI turns from a pullback, and there is room to the next zone. Stop goes beyond the zone; target is the next zone.'
          : 'Enters when the fast EMA crosses the slow EMA in the direction of the trend EMA. Stop = ATR × multiple; target = stop × reward:risk.'}
      </Text>

      <Text style={[s.section, { color: colors.mutedForeground }]}>SYMBOL</Text>
      <Chips options={symbols} value={f.symbol} onChange={(symbol) => setF((p) => ({ ...p, symbol, fields: { ...p.fields, contractSize: initial?.symbol === symbol ? p.fields.contractSize : DEFAULT_CONTRACT[symbol] ?? p.fields.contractSize } }))} />
      <Text style={[s.section, { color: colors.mutedForeground }]}>TIMEFRAME</Text>
      <Chips options={overview.timeframes} value={f.timeframe} onChange={(timeframe) => set({ timeframe })} />
      <Text style={[s.section, { color: colors.mutedForeground }]}>DIRECTION</Text>
      <Chips options={['both', 'long', 'short'] as const} value={f.direction} onChange={(direction) => set({ direction })} labels={{ both: 'Long & short', long: 'Long only', short: 'Short only' }} />

      <Text style={[s.section, { color: colors.mutedForeground }]}>RISK FOR THIS SYMBOL</Text>
      <Field label="Risk per trade %" hint={`blank = account default, max ${overview.limits.maxRiskPerTradePct}%`} numeric value={f.fields.riskPerTradePct} placeholder="use account default" onChange={(v) => setField('riskPerTradePct', v)} />
      <Field label="Contract size (units per 1.00 lot)" hint="used only if the broker doesn't report it" numeric value={f.fields.contractSize} onChange={(v) => setField('contractSize', v)} />
      <Field label="Commission per lot, round turn" hint="for backtests" numeric value={f.fields.commissionPerLot} onChange={(v) => setField('commissionPerLot', v)} />
      <Pressable onPress={() => set({ useMarketContext: !f.useMarketContext })} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10 }} accessibilityRole="checkbox">
        <Ionicons name={f.useMarketContext ? 'checkbox' : 'square-outline'} size={16} color={colors.primary} />
        <Text style={[s.small, { color: colors.foreground }]}>Let market-context agents block or downsize trades</Text>
      </Pressable>
      <Pressable onPress={() => set({ smaFilter: !f.smaFilter })} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10 }} accessibilityRole="checkbox">
        <Ionicons name={f.smaFilter ? 'checkbox' : 'square-outline'} size={16} color={colors.primary} />
        <Text style={[s.small, { color: colors.foreground, flex: 1 }]}>Require 20/50/100 SMA confluence (15m, 1H, 4H, 1D)</Text>
      </Pressable>
      {f.smaFilter ? (
        <>
          <Text style={[s.small, { color: colors.mutedForeground, marginTop: 4 }]}>
            Each timeframe scores −1 (price under a falling 20 &lt; 50 &lt; 100 stack) to +1 (above a rising stack); higher timeframes count more. A long needs the blend at or above this number, a short at or below minus it.
          </Text>
          <Field label="Minimum SMA agreement" hint="0–1, default 0.25" numeric value={f.smaMinScore} onChange={(v) => set({ smaMinScore: v })} />
        </>
      ) : null}

      <Text style={[s.section, { color: colors.mutedForeground }]}>SETTINGS</Text>
      {f.type === 'ema_cross'
        ? EMA_FIELDS.map(([k, label, hint]) => (
            <Field key={k} label={label} hint={hint} numeric value={f.fields[k] ?? ''} onChange={(v) => setField(k, v)} />
          ))
        : SMC_FIELDS.map(([k, label, hint]) => (
            <Field key={k} label={label} hint={hint} numeric value={f.params[k] ?? ''} onChange={(v) => setParam(k, v)} />
          ))}

      <View style={s.btnRow}>
        <Btn label={saving ? 'Saving…' : initial ? 'Save strategy' : 'Add strategy (starts off)'} icon="save-outline" disabled={saving} onPress={() => onSave(bodyFrom(f))} />
        <Btn label="Cancel" onPress={onCancel} />
      </View>
    </View>
  );
}

export function StrategyRow({ s: st, overview, accountRiskPct, backtest, busy, armed, run, confirmTap, api }: {
  s: Strategy; overview: Overview; accountRiskPct: number; backtest?: BacktestSummary;
  busy: string | null; armed: string | null; run: Run; confirmTap: ConfirmTap; api: Api;
}) {
  const colors = useColors();
  const [editing, setEditing] = useState(false);
  const [days, setDays] = useState<'30' | '90' | '180' | '365'>('90');
  const risk = st.riskPerTradePct ?? accountRiskPct;
  const summary =
    st.type === 'smc_confluence'
      ? `S/R + FVG + RSI · RSI ${st.params?.rsiPeriod ?? 14} · min ${st.params?.minRewardRisk ?? 1.5}R`
      : `EMA ${st.fastPeriod}/${st.slowPeriod}${st.trendPeriod ? ` · trend ${st.trendPeriod}` : ''} · stop ${st.stopAtrMultiple}×ATR · ${st.rewardRiskRatio}R`;

  if (editing) {
    return (
      <StrategyEditor
        overview={overview}
        initial={st}
        saving={busy === `s-${st.id}`}
        onCancel={() => setEditing(false)}
        onSave={(body) => void run(`s-${st.id}`, async () => { await api(`/strategies/${st.id}`, 'PATCH', body); setEditing(false); })}
      />
    );
  }

  return (
    <View style={[s.subCard, { borderColor: colors.border }]}>
      <View style={s.rowBetween}>
        <Text style={{ fontSize: 13, fontFamily: 'Inter_700Bold', color: colors.foreground }}>{st.symbol} · {st.timeframe}</Text>
        <View style={{ flexDirection: 'row', gap: 6 }}>
          {backtest ? <Tag tone={backtest.pass ? 'green' : 'orange'}>{backtest.pass ? 'BACKTEST PASS' : 'BACKTEST FAIL'}</Tag> : <Tag tone="muted">UNTESTED</Tag>}
          <Tag tone={st.enabled ? 'green' : 'muted'}>{st.enabled ? 'ON' : 'OFF'}</Tag>
        </View>
      </View>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        {summary} · {st.direction} · {risk}% risk{st.riskPerTradePct === null ? ' (account)' : ''}{st.useMarketContext ? ' · context-gated' : ''}{st.params?.smaFilter === 0 ? '' : ' · SMA 20/50/100'}
      </Text>

      <View style={s.btnRow}>
        <Btn
          label={st.enabled ? 'Pause' : armed === `se-${st.id}` ? 'Not backtested / failed: tap again' : 'Enable'}
          icon={st.enabled ? 'pause' : 'play'}
          tone={st.enabled ? 'default' : 'go'}
          disabled={busy !== null}
          onPress={() =>
            st.enabled
              ? void run(`s-${st.id}`, () => api(`/strategies/${st.id}`, 'PATCH', { enabled: false }))
              : backtest?.pass
                ? void run(`se-${st.id}`, () => api(`/strategies/${st.id}`, 'PATCH', { enabled: true }))
                : confirmTap(`se-${st.id}`, () => api(`/strategies/${st.id}`, 'PATCH', { enabled: true }))
          }
        />
        <Btn label="Edit" icon="create-outline" onPress={() => setEditing(true)} />
        <Btn label={armed === `sd-${st.id}` ? 'Tap again' : 'Delete'} icon="trash-outline" tone="danger" disabled={busy !== null}
          onPress={() => confirmTap(`sd-${st.id}`, () => api(`/strategies/${st.id}`, 'DELETE'))} />
      </View>

      <Text style={[s.section, { color: colors.mutedForeground }]}>BACKTEST</Text>
      <Chips options={['30', '90', '180', '365'] as const} value={days} onChange={setDays} labels={{ '30': '30 days', '90': '90 days', '180': '6 months', '365': '1 year' }} />
      <View style={s.btnRow}>
        <Btn
          label={busy === `bt-${st.id}` ? 'Backtesting… (can take a minute)' : 'Run backtest'}
          icon="analytics-outline"
          disabled={busy !== null}
          onPress={() => void run(`bt-${st.id}`, () => api(`/strategies/${st.id}/backtest`, 'POST', { days: Number(days) }))}
        />
      </View>
      {backtest ? <BacktestResultView bt={backtest} benchmark={overview.benchmark} /> : null}
    </View>
  );
}

function BacktestResultView({ bt, benchmark }: { bt: BacktestSummary; benchmark: Overview['benchmark'] }) {
  const colors = useColors();
  const r = bt.result;
  const ccy = '';
  const oos = r.outOfSample;
  const blocked = Object.entries(r.blocked ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 4);
  const curve = r.equityCurve ?? [];
  const lo = Math.min(r.startEquity, ...curve.map((p) => p.equity));
  const hi = Math.max(r.startEquity, ...curve.map((p) => p.equity));

  return (
    <View style={{ marginTop: 10 }}>
      <View style={[s.rowBetween, { marginBottom: 6 }]}>
        <Text style={{ fontSize: 14, fontFamily: 'Inter_700Bold', color: bt.pass ? GREEN : colors.destructive }}>
          {bt.pass ? 'Meets the benchmark' : 'Does not meet the benchmark'}
        </Text>
        <Text style={[s.small, { color: colors.mutedForeground }]}>{fmtTime(bt.createdAt)} · {bt.config.days}d</Text>
      </View>

      <View style={[s.subCard, { borderColor: r.winRateTarget.met ? GREEN : colors.border, marginTop: 0 }]}>
        <Text style={[s.small, { color: colors.mutedForeground }]}>Your {r.winRateTarget.target}% win-rate target</Text>
        <Text style={{ fontSize: 20, fontFamily: 'Inter_700Bold', color: r.winRateTarget.met ? GREEN : colors.foreground }}>
          {fmtPct(r.winRateTarget.actual)} <Text style={[s.small, { color: colors.mutedForeground }]}>won ({r.all.wins}/{r.all.trades})</Text>
        </Text>
        <Text style={[s.small, { color: colors.mutedForeground }]}>
          Win rate alone can't show profitability: a 90% win rate with small wins and big losses still loses money. The checks below decide pass/fail.
        </Text>
      </View>

      <View style={[s.btnRow, { marginTop: 8 }]}>
        <Metric label="Net" value={`${fmtMoney(r.all.netProfit, ccy)} (${fmtPct(r.all.returnPct)})`} tone={r.all.netProfit >= 0 ? 'good' : 'bad'} />
        <Metric label="Profit factor" value={r.all.profitFactor === null ? '—' : Number.isFinite(r.all.profitFactor) ? r.all.profitFactor.toFixed(2) : '∞'} />
        <Metric label="Avg per trade" value={`${r.all.expectancyR >= 0 ? '+' : ''}${r.all.expectancyR.toFixed(2)}R`} tone={r.all.expectancyR >= 0 ? 'good' : 'bad'} />
        <Metric label="Max drawdown" value={fmtPct(r.all.maxDrawdownPct)} tone={r.all.maxDrawdownPct > benchmark.maxDrawdownPct ? 'bad' : undefined} />
      </View>

      {curve.length > 1 ? (
        <View style={{ flexDirection: 'row', alignItems: 'flex-end', height: 48, gap: 1, marginTop: 10 }}>
          {curve.map((p, i) => (
            <View key={i} style={{ flex: 1, height: `${hi > lo ? Math.max(4, ((p.equity - lo) / (hi - lo)) * 100) : 50}%` as `${number}%`, backgroundColor: p.equity >= r.startEquity ? GREEN : colors.destructive, opacity: 0.8 }} />
          ))}
        </View>
      ) : null}

      <Text style={[s.section, { color: colors.mutedForeground }]}>IN-SAMPLE vs OUT-OF-SAMPLE (LAST 30%)</Text>
      {(['inSample', 'outOfSample'] as const).map((k) => {
        const m = r[k];
        return (
          <Text key={k} style={[s.small, { color: colors.foreground }]}>
            {k === 'inSample' ? 'In-sample' : 'Out-of-sample'}: {m.trades} trades · {fmtPct(m.winRate)} won · PF {m.profitFactor === null ? '—' : Number.isFinite(m.profitFactor) ? m.profitFactor.toFixed(2) : '∞'} · {m.expectancyR >= 0 ? '+' : ''}{m.expectancyR.toFixed(2)}R avg
          </Text>
        );
      })}

      <Text style={[s.section, { color: colors.mutedForeground }]}>CHECKS</Text>
      {r.checks.map((c) => (
        <View key={c.name} style={{ flexDirection: 'row', gap: 6, alignItems: 'center', marginBottom: 3 }}>
          <Ionicons name={c.pass ? 'checkmark-circle' : 'close-circle'} size={14} color={c.pass ? GREEN : colors.destructive} />
          <Text style={[s.small, { color: colors.foreground, flex: 1 }]}>{c.name}</Text>
          <Text style={[s.small, { color: colors.mutedForeground }]}>{c.value}</Text>
        </View>
      ))}

      <Text style={[s.small, { color: colors.mutedForeground, marginTop: 6 }]}>
        {r.signals} signals · {r.all.trades} trades · longest losing streak {r.all.maxConsecutiveLosses}
        {blocked.length ? ` · skipped: ${blocked.map(([k, n]) => `${k} (${n})`).join(', ')}` : ''}
      </Text>
      {(bt.config.contextNotes ?? []).map((n) => (
        <Text key={n} style={[s.small, { color: colors.mutedForeground }]}>{n}</Text>
      ))}
      {bt.config.contractSizeSource && bt.config.contractSizeSource !== 'broker' ? (
        <Text style={[s.small, { color: '#FDBA74' }]}>Contract size wasn't reported by the broker; dollar figures assume your setting.</Text>
      ) : null}
    </View>
  );
}
