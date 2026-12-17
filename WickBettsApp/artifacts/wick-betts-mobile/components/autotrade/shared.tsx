// Shared types and small UI pieces for the admin auto-trader screen
// (app/admin/autotrade.tsx). Admin-only.
import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { fmtDateTime } from '@/lib/displayTime';

// ── Types mirroring api-server/src/routes/autotrade.ts ───────────────────────

export interface Account {
  /** Hand-trade cap for this session (TradeLocker accounts). */
  handLimit?: { enabled?: boolean; used: number; limit: number; locked: boolean; sessionLabel: string; unlocksAt: string } | null;
  /** Prop firm account (Lucid) traded by the prop bot; null = normal account. */
  propFirm?: string | null;
  propPlan?: string | null;
  /** "eval" | "funded" (Lucid). */
  propPhase?: string | null;
  propSize?: number | null;
  id: string;
  label: string;
  environment: 'demo' | 'live';
  server: string;
  email: string;
  currency: string | null;
  enabled: boolean;
  riskPerTradePct: number;
  /** Fixed money risk per trade; replaces the % when set. */
  riskPerTradeAmount: number | null;
  maxDailyLossPct: number;
  maxOpenPositions: number;
  maxTradesPerDay: number;
  riskProfile?: 'low' | 'moderate' | 'high' | 'aggressive';
  maxLotsPerOrder: number;
  sessionStartUtc: string;
  sessionEndUtc: string;
  dayStartEquity: number | null;
  lastEquity: number | null;
  /** Push / email alerts for this account (critical LIVE alerts always send). */
  notificationsEnabled?: boolean;
  /** LIVE only: most of the cash the bot may trade with (null = all of it). */
  liveCapitalUsd?: number | null;
  /** Broker trade credit (null = read from the broker). Adds margin, never risked. */
  tradeCreditUsd?: number | null;
  /** e.g. 500 for 1:500. */
  leverage?: number;
  lastCashBalance?: number | null;
  /** Auto risk engine state (0053): on/off, peak cash, latest plan. */
  riskState?: {
    auto?: boolean;
    peakCash?: number;
    /** Small account mode (smallAccount.ts): auto = on under $1,000 cash. */
    small?: { mode?: 'auto' | 'on' | 'off'; maxLots?: number | null };
    /** Sprint risk level (sprint.ts), demo only. */
    sprint?: { on?: boolean; startCash?: number; graduatedAt?: string };
    /** Optional hand-trade lockout (handLimit.ts), off by default. */
    handLockout?: { on?: boolean; limit?: number };
    last?: { riskPct: number; tierRiskPct: number; maxOpen: number; sessionLossPct: number; drawdownPct: number; lossesInARow: number; cash: number; note: string; block: string | null };
  } | null;
  lastCredit?: number | null;
  lastMarginAvailable?: number | null;
  /** When this LIVE account last copied its demo's lanes. */
  lanesSyncedAt?: string | null;
  haltedReason: string | null;
  lastTickAt: string | null;
  lastError: string | null;
}

export interface Strategy {
  id: string;
  accountId: string;
  symbol: string;
  enabled: boolean;
  type: 'ema_cross' | 'smc_confluence';
  timeframe: string;
  fastPeriod: number;
  slowPeriod: number;
  trendPeriod: number;
  atrPeriod: number;
  stopAtrMultiple: number;
  rewardRiskRatio: number;
  direction: 'both' | 'long' | 'short';
  contractSize: number;
  params: Record<string, number>;
  useMarketContext: boolean;
  riskPerTradePct: number | null;
  commissionPerLot: number;
}

export interface BotEvent {
  id: string;
  accountId: string;
  kind: string;
  symbol: string | null;
  side: string | null;
  message: string;
  createdAt: string;
}

export interface Metrics {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  profitFactor: number | null;
  expectancyR: number;
  avgWinR: number;
  avgLossR: number;
  netProfit: number;
  returnPct: number;
  maxDrawdownPct: number;
  maxConsecutiveLosses: number;
}

export interface BacktestSummary {
  id: string;
  pass: boolean;
  createdAt: string;
  config: Record<string, unknown> & { days?: number; spread?: number; contextNotes?: string[]; contractSizeSource?: string };
  result: {
    from: number;
    to: number;
    oosFrom: number;
    startEquity: number;
    endEquity: number;
    all: Metrics;
    inSample: Metrics;
    outOfSample: Metrics;
    checks: Array<{ name: string; pass: boolean; value: string }>;
    pass: boolean;
    winRateTarget: { target: number; actual: number; met: boolean };
    signals: number;
    blocked: Record<string, number>;
    equityCurve: Array<{ t: number; equity: number }>;
  };
}

export interface SymbolInfo {
  symbol: string;
  label: string;
  assetClass: 'index' | 'metal' | 'fx';
}

export interface AgentStatus {
  name: string;
  status: 'ok' | 'unavailable' | 'error';
  detail: string;
  ms: number;
}

export interface ContextSnapshot {
  at: number;
  priceSources?: Record<string, string>;
  agents: AgentStatus[];
  equityBreadth: number | null;
  macro: { regime: string; score: number; note: string } | null;
  intermarket: {
    scores: { vix: number | null; dollar: number | null; rates: number | null };
    vix: number | null;
    vixChange24hPct: number | null;
    dollarIndex: number | null;
    dollarChange24hPct: number | null;
    yield10y: number | null;
    yieldChange5dBps: number | null;
  } | null;
  relationships: Array<{ id: string; label: string; r20d: number | null; r5d: number | null; factor: number | null; status: 'holding' | 'weak' | 'broken' | 'inverted' | 'unknown' }>;
  news: { equities: number; metals: number; yenHaven: number; summary: string; headlineCount: number } | null;
  events: Array<{ name: string; at: number; approximate: boolean; impact?: 'high' | 'medium'; scope?: string; beforeMs?: number; afterMs?: number }>;
  blackout: { name: string; at: number } | null;
  symbols: Record<string, { bias: number; confidence: number; drivers: string[] }>;
}

export interface AnalystReport {
  kind: 'daily' | 'intraday';
  at: number;
  model: string;
  regime: string;
  summary: string;
  relationships: string;
  risks: string[];
  symbols: Record<string, { bias: number; confidence: number; rationale: string; keyLevels: string }>;
}

export interface SectorGroupStats {
  id: string;
  label: string;
  etf: string | null;
  rs1d: number | null;
  rs5d: number | null;
  rs20d: number | null;
  breadthUpToday: number | null;
  breadthAbove20d: number | null;
  cohesion: number | null;
  score: number;
  status: 'Leading' | 'Lagging' | 'In line';
  note: string;
}

export interface OptionIdea {
  id: string;
  ticker: string;
  group: string | null;
  direction: 'Long' | 'Short';
  optionType: 'Call' | 'Put';
  contract: string;
  expiration: string;
  dte: number;
  strike: number;
  premium: number;
  bid: number;
  ask: number;
  iv: number;
  delta: number;
  theta: number;
  openInterest: number;
  underlying: { price: number; target: number; stop: number };
  option: { target: number; stop: number };
  score: number;
  reasons: string[];
  contextNote: string | null;
  publishedSignalId: string | null;
}

export interface SectorScan {
  at: number;
  universe?: { asOf: number; source: 'market-cap' | 'fallback'; note: string };
  groups: SectorGroupStats[];
  headline: string;
  ideas: OptionIdea[];
  skipped: string[];
  missingData: string[];
}

export interface Overview {
  marketData?: {
    series: Array<{ key: string; source: string | null; bars: number; lastBarAt: number | null; fetchedAt: number | null; error: string | null }>;
    twelveData: { configured: boolean; creditsToday: number };
  };
  runner: {
    enabled: boolean;
    allowLive: boolean;
    encryptionKeySet: boolean;
    encryptionKeySource?: 'explicit' | 'derived' | 'none';
    anthropicKeySet?: boolean;
    lastMarketTickAt?: number | null;
    lastMarketError?: string | null;
  };
  limits: { maxRiskPerTradePct: number };
  riskProfiles?: Array<{ key: 'low' | 'moderate' | 'high' | 'aggressive'; label: string; riskPerTradePct: number; maxDailyLossPct: number; maxOpenPositions: number; goalAutoMax: number; summary: string }>;
  benchmark: { minOosTrades: number; minProfitFactor: number; maxDrawdownPct: number; targetWinRate: number };
  timeframes: string[];
  symbols: SymbolInfo[];
  strategyTypes: string[];
  smcDefaults: Record<string, number | string>;
  accounts: Account[];
  strategies: Strategy[];
  latestBacktest: Record<string, BacktestSummary>;
  context: ContextSnapshot | null;
  analyst: { latest: AnalystReport | null; daily: AnalystReport | null };
  sectorScan: SectorScan | null;
  alerts: {
    emailConfigured: boolean;
    expoAccessTokenSet: boolean;
    admins: number;
    adminDevices: number;
    emailRecipients: number;
    demoOrderAlerts: boolean;
    dailyBriefAlerts: boolean;
  } | null;
  events: BotEvent[];
}

export type Api = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
export type Run = (key: string, fn: () => Promise<unknown>) => Promise<void>;
export type ConfirmTap = (key: string, fn: () => Promise<unknown>) => void;

// ── Formatting ───────────────────────────────────────────────────────────────

export const fmtMoney = (n: number | null | undefined, ccy?: string | null) =>
  n === null || n === undefined || !Number.isFinite(n)
    ? '—'
    : `${n < 0 ? '-' : ''}${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: Math.abs(n) < 1000 ? 2 : 0 })}${ccy ? ` ${ccy}` : ''}`;

export const fmtPrice = (n: number | null | undefined) =>
  n === null || n === undefined || !Number.isFinite(n) ? '—' : n >= 1000 ? n.toFixed(1) : n >= 10 ? n.toFixed(3) : n.toFixed(5);

export const fmtPct = (n: number | null | undefined, digits = 1) =>
  n === null || n === undefined || !Number.isFinite(n) ? '—' : `${n.toFixed(digits)}%`;

export const fmtSigned = (n: number | null | undefined, digits = 2) =>
  n === null || n === undefined || !Number.isFinite(n) ? '—' : `${n >= 0 ? '+' : ''}${n.toFixed(digits)}`;

export const fmtTime = (iso: string | number | null) => {
  if (iso === null) return 'never';
  try {
    return fmtDateTime(iso);
  } catch {
    return String(iso);
  }
};

export const GREEN = '#7AE2AA';
export const ORANGE = '#FDBA74';
/** LIVE (real money) is red everywhere in the app. */
export const LIVE_RED = '#F87171';

// ── Small components ─────────────────────────────────────────────────────────

export function Field({ label, hint, value, onChange, secure, numeric, placeholder, kind, help }: {
  label: string; hint?: string; value: string; onChange: (v: string) => void; secure?: boolean; numeric?: boolean; placeholder?: string;
  /** email / password set the right keyboard, autofill and (for password) a show/hide eye. */
  kind?: 'email' | 'password';
  /** One line under the box. */
  help?: string;
}) {
  const colors = useColors();
  const isPassword = kind === 'password' || secure;
  const [show, setShow] = useState(false);
  return (
    <View style={s.field}>
      <Text style={[s.fieldLabel, { color: colors.mutedForeground }]}>{label}{hint ? ` · ${hint}` : ''}</Text>
      <View style={{ justifyContent: 'center' }}>
        <TextInput
          value={value}
          onChangeText={onChange}
          secureTextEntry={isPassword && !show}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          placeholder={placeholder}
          keyboardType={numeric ? 'decimal-pad' : kind === 'email' ? 'email-address' : 'default'}
          textContentType={kind === 'email' ? 'username' : kind === 'password' ? 'password' : undefined}
          autoComplete={kind === 'email' ? 'email' : kind === 'password' ? 'current-password' : undefined}
          style={[s.input, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }, isPassword ? { paddingRight: 40 } : null]}
          placeholderTextColor={colors.mutedForeground}
        />
        {isPassword ? (
          <Pressable onPress={() => setShow((v) => !v)} hitSlop={10} accessibilityRole="button" accessibilityLabel={show ? 'Hide password' : 'Show password'}
            style={{ position: 'absolute', right: 10 }}>
            <Ionicons name={show ? 'eye-off-outline' : 'eye-outline'} size={18} color={colors.mutedForeground} />
          </Pressable>
        ) : null}
      </View>
      {help ? <Text style={{ color: colors.mutedForeground, fontSize: 10, marginTop: 3 }}>{help}</Text> : null}
    </View>
  );
}

export function Btn({ label, icon, onPress, tone = 'default', disabled }: {
  label: string; icon?: keyof typeof Ionicons.glyphMap; onPress: () => void; tone?: 'default' | 'danger' | 'go'; disabled?: boolean;
}) {
  const colors = useColors();
  const color = tone === 'danger' ? colors.destructive : tone === 'go' ? GREEN : colors.primary;
  return (
    <Pressable onPress={onPress} disabled={disabled} hitSlop={6} unstable_pressDelay={0}
      style={({ pressed }) => [s.btn, { borderColor: pressed ? color : colors.border }, pressed && { opacity: 0.6, transform: [{ scale: 0.97 }] }, disabled && { opacity: 0.5 }]}
      accessibilityRole="button" accessibilityState={{ disabled: !!disabled }}>
      {icon ? <Ionicons name={icon} size={15} color={color} /> : null}
      <Text style={[s.btnText, { color }]}>{label}</Text>
    </Pressable>
  );
}

export function Chips<T extends string>({ options, value, onChange, labels }: {
  options: readonly T[]; value: T; onChange: (v: T) => void; labels?: Partial<Record<T, string>>;
}) {
  const colors = useColors();
  return (
    <View style={s.chips}>
      {options.map((o) => {
        const on = o === value;
        return (
          <Pressable key={o} onPress={() => onChange(o)} style={[s.chip, { borderColor: on ? colors.primary : colors.border, backgroundColor: on ? colors.secondary : 'transparent' }]} accessibilityRole="button" accessibilityState={{ selected: on }} hitSlop={6}>
            <Text style={[s.chipText, { color: on ? colors.primary : colors.mutedForeground }]}>{labels?.[o] ?? o}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** − value + control for quick risk tweaks. */
export function Stepper({ label, value, step, min, max, format, onChange }: {
  label: string; value: number; step: number; min: number; max: number; format: (v: number) => string; onChange: (v: number) => void;
}) {
  const colors = useColors();
  const set = (v: number) => onChange(Math.min(max, Math.max(min, Math.round(v / step) * step)));
  return (
    <View style={s.stepper}>
      <Text style={[s.fieldLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <View style={[s.stepperRow, { borderColor: colors.border }]}>
        <Pressable onPress={() => set(value - step)} style={s.stepBtn} accessibilityRole="button" accessibilityLabel={`Decrease ${label}`}>
          <Ionicons name="remove" size={16} color={colors.primary} />
        </Pressable>
        <Text style={[s.stepValue, { color: colors.foreground }]}>{format(value)}</Text>
        <Pressable onPress={() => set(value + step)} style={s.stepBtn} accessibilityRole="button" accessibilityLabel={`Increase ${label}`}>
          <Ionicons name="add" size={16} color={colors.primary} />
        </Pressable>
      </View>
    </View>
  );
}

/** Horizontal bar from −1 to +1 with the center marked. */
export function BiasBar({ value }: { value: number }) {
  const colors = useColors();
  const v = Math.max(-1, Math.min(1, value));
  const width = `${Math.abs(v) * 50}%` as `${number}%`;
  return (
    <View style={[s.biasTrack, { backgroundColor: colors.secondary }]}>
      <View style={[s.biasCenter, { backgroundColor: colors.border }]} />
      <View
        style={[
          s.biasFill,
          { width, backgroundColor: v >= 0 ? GREEN : colors.destructive },
          v >= 0 ? { left: '50%' } : { right: '50%' },
        ]}
      />
    </View>
  );
}

/** Simple filled bar for a 0..1 share, e.g. risk vs. a cap. */
export function Meter({ share, tone = 'purple' }: { share: number; tone?: 'purple' | 'green' | 'orange' | 'red' }) {
  const colors = useColors();
  const color = tone === 'green' ? GREEN : tone === 'orange' ? ORANGE : tone === 'red' ? colors.destructive : colors.primary;
  return (
    <View style={[s.meterTrack, { backgroundColor: colors.secondary }]}>
      <View style={[s.meterFill, { width: `${Math.max(2, Math.min(100, share * 100))}%` as `${number}%`, backgroundColor: color }]} />
    </View>
  );
}

export function Metric({ label, value, tone }: { label: string; value: string; tone?: 'good' | 'bad' }) {
  const colors = useColors();
  const color = tone === 'good' ? GREEN : tone === 'bad' ? colors.destructive : colors.foreground;
  return (
    <View style={{ flex: 1, minWidth: 90 }}>
      <Text style={[s.fieldLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <Text style={[s.metricValue, { color }]} numberOfLines={1}>{value}</Text>
    </View>
  );
}

export const s = StyleSheet.create({
  field: { marginTop: 8 },
  fieldLabel: { fontSize: 10, fontFamily: 'Inter_600SemiBold', marginBottom: 4 },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, fontFamily: 'Inter_400Regular' },
  btn: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, minHeight: 44, flexShrink: 1 },
  btnText: { fontSize: 12, fontFamily: 'Inter_600SemiBold', flexShrink: 1 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 },
  chip: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6, minHeight: 34, justifyContent: 'center' },
  chipText: { fontSize: 11, fontFamily: 'Inter_600SemiBold' },
  stepper: { flex: 1, minWidth: 110 },
  stepperRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 1, borderRadius: 10 },
  stepBtn: { paddingHorizontal: 10, paddingVertical: 8 },
  stepValue: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  biasTrack: { height: 8, borderRadius: 4, overflow: 'hidden', position: 'relative', flex: 1 },
  biasCenter: { position: 'absolute', left: '50%', top: 0, bottom: 0, width: 1 },
  biasFill: { position: 'absolute', top: 0, bottom: 0 },
  meterTrack: { height: 6, borderRadius: 3, overflow: 'hidden', flex: 1 },
  meterFill: { height: 6, borderRadius: 3 },
  metricValue: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  section: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1.3, marginTop: 16, marginBottom: 6 },
  small: { fontSize: 11, lineHeight: 16, fontFamily: 'Inter_400Regular' },
  btnRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  subCard: { borderWidth: 1, borderRadius: 12, padding: 10, marginTop: 8 },
  cardTitle: { flex: 1, fontSize: 15, fontFamily: 'Inter_700Bold', marginBottom: 4 },
  error: { fontSize: 12, fontFamily: 'Inter_600SemiBold', marginVertical: 8, lineHeight: 17 },
  warn: { fontSize: 12, fontFamily: 'Inter_600SemiBold', marginVertical: 6, color: ORANGE },
});


/** DEMO / LIVE toggle inside a bot's panel (what the panel shows; the bot's mode is set at the top). */
export function EnvToggle({ value, onChange, liveLabel = 'LIVE · real money', demoLabel = 'DEMO', note, active }: {
  value: 'demo' | 'live'; onChange: (v: 'demo' | 'live') => void; liveLabel?: string; demoLabel?: string; note?: string | null;
  /** The side the bot is actually trading on now: marked "● TRADING", the other "idle". */
  active?: 'demo' | 'live';
}) {
  const colors = useColors();
  return (
    <View style={{ marginBottom: 8 }}>
      <View style={{ flexDirection: 'row', gap: 6 }}>
        {(['demo', 'live'] as const).map((v) => {
          const on = value === v;
          const tint = v === 'live' ? LIVE_RED : GREEN;
          return (
            <Pressable key={v} onPress={() => onChange(v)} accessibilityRole="radio" accessibilityState={{ selected: on }}
              style={{ paddingHorizontal: 12, paddingVertical: 5, borderRadius: 999, borderWidth: 1, borderColor: on ? tint : colors.border, backgroundColor: on ? `${tint}22` : 'transparent' }}>
              <Text style={{ color: on ? tint : colors.mutedForeground, fontSize: 12, fontFamily: 'Inter_700Bold' }}>
                {v === 'live' ? liveLabel : demoLabel}
                {active === v ? <Text style={{ color: tint, fontFamily: 'Inter_700Bold' }}>  ● TRADING</Text> : null}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {active && value === active ? (
        <Text style={{ color: active === 'live' ? LIVE_RED : GREEN, fontSize: 12, fontFamily: 'Inter_700Bold', marginTop: 6 }}>
          {active === 'live' ? '● LIVE is active: taking real-money trades.' : '● DEMO is active: taking paper trades.'}
          <Text style={{ color: colors.mutedForeground, fontFamily: 'Inter_400Regular' }}>
            {' '}Change which side trades at Mode.
          </Text>
        </Text>
      ) : null}
      {note ? <Text style={{ color: colors.mutedForeground, fontSize: 11, marginTop: 4 }}>{note}</Text> : null}
    </View>
  );
}
