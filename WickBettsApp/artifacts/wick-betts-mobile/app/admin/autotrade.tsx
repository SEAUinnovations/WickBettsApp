// Admin-only auto-trader (docs/adr/0012-admin-autotrade.md).
// Connect your own GenesisFX (TradeLocker) account, set risk rules and EMA
// crossover strategies, and watch everything the bot does. Members never
// see this screen, and the API behind it is requireAdmin.
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { API_BASE } from '@/lib/apiUrl';

interface Account {
  id: string;
  label: string;
  environment: 'demo' | 'live';
  server: string;
  email: string;
  currency: string | null;
  enabled: boolean;
  riskPerTradePct: number;
  maxDailyLossPct: number;
  maxOpenPositions: number;
  maxTradesPerDay: number;
  maxLotsPerOrder: number;
  sessionStartUtc: string;
  sessionEndUtc: string;
  dayStartEquity: number | null;
  lastEquity: number | null;
  haltedReason: string | null;
  lastTickAt: string | null;
  lastError: string | null;
}

interface Strategy {
  id: string;
  accountId: string;
  symbol: string;
  enabled: boolean;
  timeframe: string;
  fastPeriod: number;
  slowPeriod: number;
  trendPeriod: number;
  atrPeriod: number;
  stopAtrMultiple: number;
  rewardRiskRatio: number;
  direction: 'both' | 'long' | 'short';
  contractSize: number;
}

interface BotEvent {
  id: string;
  accountId: string;
  kind: string;
  symbol: string | null;
  side: string | null;
  message: string;
  createdAt: string;
}

interface Overview {
  runner: { enabled: boolean; allowLive: boolean; encryptionKeySet: boolean };
  timeframes: string[];
  accounts: Account[];
  strategies: Strategy[];
  events: BotEvent[];
}

interface Choice { id: string; accNum: string; name: string; currency: string | null; balance: number | null }

const RISK_FIELDS: Array<{ key: keyof Account; label: string; hint: string }> = [
  { key: 'riskPerTradePct', label: 'Risk per trade %', hint: 'of equity, entry to stop' },
  { key: 'maxDailyLossPct', label: 'Max daily loss %', hint: 'halts and closes everything' },
  { key: 'maxOpenPositions', label: 'Max open positions', hint: 'whole number' },
  { key: 'maxTradesPerDay', label: 'Max trades / day', hint: 'whole number' },
  { key: 'maxLotsPerOrder', label: 'Max lots / order', hint: 'hard cap' },
  { key: 'sessionStartUtc', label: 'Session start (UTC)', hint: 'HH:MM' },
  { key: 'sessionEndUtc', label: 'Session end (UTC)', hint: 'HH:MM' },
];

const STRATEGY_FIELDS: Array<{ key: keyof Strategy; label: string; hint?: string }> = [
  { key: 'symbol', label: 'Symbol', hint: 'e.g. EURUSD' },
  { key: 'timeframe', label: 'Timeframe', hint: '1m 5m 15m 30m 1H 4H 1D' },
  { key: 'fastPeriod', label: 'Fast EMA' },
  { key: 'slowPeriod', label: 'Slow EMA' },
  { key: 'trendPeriod', label: 'Trend EMA (0 = off)' },
  { key: 'atrPeriod', label: 'ATR period' },
  { key: 'stopAtrMultiple', label: 'Stop = ATR ×' },
  { key: 'rewardRiskRatio', label: 'Take profit = stop ×' },
  { key: 'direction', label: 'Direction', hint: 'both / long / short' },
  { key: 'contractSize', label: 'Contract size (1 lot)', hint: '100000 FX, check gold' },
];

const NEW_STRATEGY: Record<string, string> = {
  symbol: 'EURUSD', timeframe: '15m', fastPeriod: '9', slowPeriod: '21', trendPeriod: '200',
  atrPeriod: '14', stopAtrMultiple: '1.5', rewardRiskRatio: '2', direction: 'both', contractSize: '100000',
};

const NUMERIC = new Set(['riskPerTradePct', 'maxDailyLossPct', 'maxOpenPositions', 'maxTradesPerDay', 'maxLotsPerOrder',
  'fastPeriod', 'slowPeriod', 'trendPeriod', 'atrPeriod', 'stopAtrMultiple', 'rewardRiskRatio', 'contractSize']);

function toBody(form: Record<string, string>) {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(form)) out[k] = NUMERIC.has(k) ? Number(v) : v.trim();
  return out;
}

const fmtMoney = (n: number | null, ccy: string | null) =>
  n === null ? '—' : `${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}${ccy ? ` ${ccy}` : ''}`;

const fmtTime = (iso: string | null) => {
  if (!iso) return 'never';
  try {
    return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  } catch {
    return iso;
  }
};

export default function AdminAutotradeScreen() {
  const router = useRouter();
  const colors = useColors();
  const { getToken, user } = useAuth();
  const isAdmin = user?.role === 'admin';

  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null); // two-tap confirm key

  const api = useCallback(
    async <T,>(path: string, method = 'GET', body?: unknown): Promise<T> => {
      const token = await getToken();
      const res = await fetch(`${API_BASE}/admin/autotrade${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as T & { error?: string };
      if (!res.ok) throw Object.assign(new Error(json.error ?? `Request failed (${res.status})`), { status: res.status, json });
      return json;
    },
    [getToken],
  );

  const load = useCallback(async () => {
    setError('');
    try {
      setData(await api<Overview>(''));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the auto-trader.');
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (!isAdmin) return;
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [isAdmin, load]);

  const run = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setError('');
    try {
      await fn();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setBusy(null);
      setArmed(null);
    }
  };

  /** First tap arms, second tap within the same render fires. */
  const confirmTap = (key: string, fn: () => Promise<unknown>) => {
    if (armed !== key) {
      setArmed(key);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      return;
    }
    void run(key, fn);
  };

  if (!isAdmin) {
    return (
      <View style={[styles.root, { backgroundColor: colors.background }]}>
        <View style={styles.gate}>
          <Ionicons name="shield-outline" size={30} color={colors.mutedForeground} />
          <Text style={[styles.gateTitle, { color: colors.foreground }]}>Admin only</Text>
          <Pressable onPress={() => router.back()} style={[styles.btn, { borderColor: colors.border }]} accessibilityRole="button">
            <Text style={[styles.btnText, { color: colors.primary }]}>Go back</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const r = data?.runner;

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
        <View style={styles.topBar}>
          <Pressable onPress={() => router.back()} style={styles.backButton} accessibilityRole="button">
            <Ionicons name="arrow-back" size={21} color={colors.foreground} />
          </Pressable>
          <View style={{ flex: 1 }}>
            <Text style={[styles.eyebrow, { color: colors.primary }]}>WICK BETTS / ADMIN</Text>
            <Text style={[styles.title, { color: colors.foreground }]}>Auto-trader</Text>
          </View>
          <Tag>ADMIN</Tag>
        </View>

        {r ? (
          <View style={[styles.notice, { backgroundColor: colors.secondary, borderColor: colors.border }]}>
            <Ionicons name={r.enabled ? 'flash' : 'flash-off-outline'} size={18} color={r.enabled ? '#7AE2AA' : '#FDBA74'} />
            <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
              {r.enabled ? 'Runner is ON (checks every minute). ' : 'Runner is OFF on the server: set AUTOTRADE_ENABLED=true in Railway. '}
              {r.allowLive ? 'Live accounts are allowed.' : 'Live accounts are blocked (demo only).'}
              {r.encryptionKeySet ? '' : ' AUTOTRADE_ENCRYPTION_KEY is missing, so accounts can\'t be connected yet.'}
            </Text>
          </View>
        ) : null}

        {error ? <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text> : null}

        {loading ? (
          <ActivityIndicator style={{ marginTop: 40 }} color={colors.primary} />
        ) : (
          <>
            {data?.accounts.map((a) => (
              <AccountCard
                key={a.id}
                account={a}
                strategies={data.strategies.filter((s) => s.accountId === a.id)}
                busy={busy}
                armed={armed}
                run={run}
                confirmTap={confirmTap}
                api={api}
              />
            ))}

            <ConnectCard busy={busy} run={run} api={api} disabled={!r?.encryptionKeySet} />

            <Text style={[styles.section, { color: colors.mutedForeground }]}>ACTIVITY</Text>
            {data && data.events.length === 0 ? (
              <Text style={[styles.small, { color: colors.mutedForeground }]}>Nothing yet.</Text>
            ) : (
              data?.events.map((e) => (
                <View key={e.id} style={[styles.eventRow, { borderBottomColor: colors.border }]}>
                  <Tag tone={eventTone(e.kind)}>{e.kind.replace('_', ' ')}</Tag>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.eventMsg, { color: colors.foreground }]}>
                      {e.symbol ? `${e.symbol} · ` : ''}{e.message}
                    </Text>
                    <Text style={[styles.small, { color: colors.mutedForeground }]}>{fmtTime(e.createdAt)}</Text>
                  </View>
                </View>
              ))
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
}

function eventTone(kind: string): 'purple' | 'green' | 'orange' | 'muted' {
  if (kind === 'order_placed' || kind === 'resume' || kind === 'connect') return 'green';
  if (kind === 'halt' || kind === 'flatten' || kind === 'error' || kind === 'order_failed') return 'orange';
  if (kind === 'signal') return 'purple';
  return 'muted';
}

type Api = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
type Run = (key: string, fn: () => Promise<unknown>) => Promise<void>;

function Field({ label, hint, value, onChange, secure, numeric }: {
  label: string; hint?: string; value: string; onChange: (v: string) => void; secure?: boolean; numeric?: boolean;
}) {
  const colors = useColors();
  return (
    <View style={styles.field}>
      <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>{label}{hint ? ` · ${hint}` : ''}</Text>
      <TextInput
        value={value}
        onChangeText={onChange}
        secureTextEntry={secure}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType={numeric ? 'decimal-pad' : 'default'}
        style={[styles.input, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
        placeholderTextColor={colors.mutedForeground}
      />
    </View>
  );
}

function Btn({ label, icon, onPress, tone = 'default', disabled }: {
  label: string; icon?: keyof typeof Ionicons.glyphMap; onPress: () => void; tone?: 'default' | 'danger' | 'go'; disabled?: boolean;
}) {
  const colors = useColors();
  const color = tone === 'danger' ? colors.destructive : tone === 'go' ? '#7AE2AA' : colors.primary;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={[styles.btn, { borderColor: colors.border }, disabled && { opacity: 0.5 }]}
      accessibilityRole="button"
    >
      {icon ? <Ionicons name={icon} size={15} color={color} /> : null}
      <Text style={[styles.btnText, { color }]}>{label}</Text>
    </Pressable>
  );
}

function AccountCard({ account: a, strategies, busy, armed, run, confirmTap, api }: {
  account: Account; strategies: Strategy[]; busy: string | null; armed: string | null;
  run: Run; confirmTap: (key: string, fn: () => Promise<unknown>) => void; api: Api;
}) {
  const colors = useColors();
  const [showRules, setShowRules] = useState(false);
  const [rules, setRules] = useState<Record<string, string>>({});
  const [newStrat, setNewStrat] = useState<Record<string, string> | null>(null);

  const dd = a.dayStartEquity && a.lastEquity !== null
    ? ((a.lastEquity - a.dayStartEquity) / a.dayStartEquity) * 100
    : null;
  const status = a.haltedReason ? 'HALTED' : a.enabled ? 'ON' : 'OFF';

  return (
    <Card style={styles.card}>
      <View style={styles.rowBetween}>
        <Text style={[styles.cardTitle, { color: colors.foreground }]} numberOfLines={1}>{a.label}</Text>
        <View style={styles.tags}>
          <Tag tone={a.environment === 'live' ? 'orange' : 'green'}>{a.environment.toUpperCase()}</Tag>
          <Tag tone={status === 'ON' ? 'green' : status === 'HALTED' ? 'orange' : 'muted'}>{status}</Tag>
        </View>
      </View>
      <Text style={[styles.small, { color: colors.mutedForeground }]}>{a.email} · {a.server}</Text>

      <View style={styles.metrics}>
        <Metric label="Equity" value={fmtMoney(a.lastEquity, a.currency)} />
        <Metric label="Today" value={dd === null ? '—' : `${dd >= 0 ? '+' : ''}${dd.toFixed(2)}%`} />
        <Metric label="Last check" value={fmtTime(a.lastTickAt)} />
      </View>

      {a.haltedReason ? <Text style={[styles.warn]}>Halted: {a.haltedReason}</Text> : null}
      {a.lastError ? <Text style={[styles.error, { color: colors.destructive }]}>Last error: {a.lastError}</Text> : null}

      <View style={styles.btnRow}>
        <Btn
          label={a.enabled ? 'Turn bot off' : armed === `on-${a.id}` ? 'Tap again to start' : 'Turn bot on'}
          icon={a.enabled ? 'pause' : 'play'}
          tone={a.enabled ? 'default' : 'go'}
          disabled={busy !== null}
          onPress={() =>
            a.enabled
              ? void run(`off-${a.id}`, () => api(`/accounts/${a.id}`, 'PATCH', { enabled: false }))
              : confirmTap(`on-${a.id}`, () => api(`/accounts/${a.id}`, 'PATCH', { enabled: true }))
          }
        />
        <Btn
          label={armed === `flat-${a.id}` ? 'Tap again: close ALL' : 'Stop & flatten'}
          icon="hand-left-outline"
          tone="danger"
          disabled={busy !== null}
          onPress={() => confirmTap(`flat-${a.id}`, () => api(`/accounts/${a.id}/flatten`, 'POST'))}
        />
        {a.haltedReason ? (
          <Btn label="Clear halt" icon="refresh" disabled={busy !== null}
            onPress={() => void run(`resume-${a.id}`, () => api(`/accounts/${a.id}/resume`, 'POST'))} />
        ) : null}
      </View>

      <Pressable
        onPress={() => {
          // Snapshot current values on open so the 30s refresh doesn't wipe edits.
          if (!showRules) setRules(Object.fromEntries(RISK_FIELDS.map((f) => [f.key, String(a[f.key] ?? '')])));
          setShowRules((v) => !v);
        }} style={styles.disclosure} accessibilityRole="button">
        <Text style={[styles.section, { color: colors.mutedForeground, marginTop: 0 }]}>RISK RULES</Text>
        <Ionicons name={showRules ? 'chevron-up' : 'chevron-down'} size={14} color={colors.mutedForeground} />
      </Pressable>
      {showRules ? (
        <>
          {RISK_FIELDS.map((f) => (
            <Field key={f.key} label={f.label} hint={f.hint} value={rules[f.key] ?? ''} numeric={NUMERIC.has(f.key)}
              onChange={(v) => setRules((p) => ({ ...p, [f.key]: v }))} />
          ))}
          <View style={styles.btnRow}>
            <Btn label={busy === `rules-${a.id}` ? 'Saving…' : 'Save rules'} icon="save-outline" disabled={busy !== null}
              onPress={() => void run(`rules-${a.id}`, () => api(`/accounts/${a.id}`, 'PATCH', toBody(rules)))} />
            <Btn label={armed === `del-${a.id}` ? 'Tap again to remove' : 'Remove account'} icon="trash-outline" tone="danger"
              disabled={busy !== null}
              onPress={() => confirmTap(`del-${a.id}`, () => api(`/accounts/${a.id}`, 'DELETE'))} />
          </View>
        </>
      ) : null}

      <Text style={[styles.section, { color: colors.mutedForeground }]}>STRATEGIES</Text>
      {strategies.length === 0 ? (
        <Text style={[styles.small, { color: colors.mutedForeground }]}>No strategies yet. Add one below; it starts switched off.</Text>
      ) : null}
      {strategies.map((s) => (
        <StrategyRow key={s.id} s={s} busy={busy} armed={armed} run={run} confirmTap={confirmTap} api={api} />
      ))}

      {newStrat ? (
        <View style={[styles.subCard, { borderColor: colors.border }]}>
          {STRATEGY_FIELDS.map((f) => (
            <Field key={f.key} label={f.label} hint={f.hint} value={newStrat[f.key] ?? ''} numeric={NUMERIC.has(f.key)}
              onChange={(v) => setNewStrat((p) => ({ ...(p ?? {}), [f.key]: v }))} />
          ))}
          <View style={styles.btnRow}>
            <Btn label={busy === `add-${a.id}` ? 'Adding…' : 'Add strategy'} icon="add" disabled={busy !== null}
              onPress={() => void run(`add-${a.id}`, async () => {
                await api('/strategies', 'POST', { accountId: a.id, ...toBody(newStrat) });
                setNewStrat(null);
              })} />
            <Btn label="Cancel" onPress={() => setNewStrat(null)} />
          </View>
        </View>
      ) : (
        <View style={styles.btnRow}>
          <Btn label="New EMA-cross strategy" icon="add" onPress={() => setNewStrat({ ...NEW_STRATEGY })} />
        </View>
      )}
    </Card>
  );
}

function StrategyRow({ s, busy, armed, run, confirmTap, api }: {
  s: Strategy; busy: string | null; armed: string | null; run: Run;
  confirmTap: (key: string, fn: () => Promise<unknown>) => void; api: Api;
}) {
  const colors = useColors();
  const [edit, setEdit] = useState<Record<string, string> | null>(null);
  return (
    <View style={[styles.subCard, { borderColor: colors.border }]}>
      <View style={styles.rowBetween}>
        <Text style={[styles.stratTitle, { color: colors.foreground }]}>{s.symbol} · {s.timeframe}</Text>
        <Tag tone={s.enabled ? 'green' : 'muted'}>{s.enabled ? 'ON' : 'OFF'}</Tag>
      </View>
      <Text style={[styles.small, { color: colors.mutedForeground }]}>
        EMA {s.fastPeriod}/{s.slowPeriod}{s.trendPeriod ? ` · trend ${s.trendPeriod}` : ''} · stop {s.stopAtrMultiple}×ATR{s.atrPeriod} · TP {s.rewardRiskRatio}R · {s.direction}
      </Text>
      {edit ? (
        <>
          {STRATEGY_FIELDS.map((f) => (
            <Field key={f.key} label={f.label} hint={f.hint} value={edit[f.key] ?? ''} numeric={NUMERIC.has(f.key)}
              onChange={(v) => setEdit((p) => ({ ...(p ?? {}), [f.key]: v }))} />
          ))}
          <View style={styles.btnRow}>
            <Btn label="Save" icon="save-outline" disabled={busy !== null}
              onPress={() => void run(`s-${s.id}`, async () => {
                await api(`/strategies/${s.id}`, 'PATCH', toBody(edit));
                setEdit(null);
              })} />
            <Btn label="Cancel" onPress={() => setEdit(null)} />
          </View>
        </>
      ) : (
        <View style={styles.btnRow}>
          <Btn label={s.enabled ? 'Pause' : 'Enable'} icon={s.enabled ? 'pause' : 'play'} tone={s.enabled ? 'default' : 'go'}
            disabled={busy !== null}
            onPress={() => void run(`s-${s.id}`, () => api(`/strategies/${s.id}`, 'PATCH', { enabled: !s.enabled }))} />
          <Btn label="Edit" icon="create-outline"
            onPress={() => setEdit(Object.fromEntries(STRATEGY_FIELDS.map((f) => [f.key, String(s[f.key])])))} />
          <Btn label={armed === `sd-${s.id}` ? 'Tap again' : 'Delete'} icon="trash-outline" tone="danger" disabled={busy !== null}
            onPress={() => confirmTap(`sd-${s.id}`, () => api(`/strategies/${s.id}`, 'DELETE'))} />
        </View>
      )}
    </View>
  );
}

function ConnectCard({ busy, run, api, disabled }: { busy: string | null; run: Run; api: Api; disabled: boolean }) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ label: '', environment: 'demo' as 'demo' | 'live', server: '', email: '', password: '' });
  const [choices, setChoices] = useState<Choice[] | null>(null);

  const submit = (brokerAccountId?: string) =>
    run('connect', async () => {
      try {
        await api('/accounts', 'POST', { ...form, brokerAccountId });
        setForm({ label: '', environment: 'demo', server: '', email: '', password: '' });
        setChoices(null);
        setOpen(false);
      } catch (e) {
        const err = e as Error & { status?: number; json?: { choices?: Choice[] } };
        if (err.status === 409 && err.json?.choices) {
          setChoices(err.json.choices);
          return;
        }
        throw e;
      }
    });

  if (!open) {
    return (
      <View style={styles.btnRow}>
        <Btn label="Connect GenesisFX account" icon="link-outline" disabled={disabled} onPress={() => setOpen(true)} />
      </View>
    );
  }

  return (
    <Card style={styles.card}>
      <Text style={[styles.cardTitle, { color: colors.foreground }]}>Connect GenesisFX (TradeLocker)</Text>
      <Text style={[styles.small, { color: colors.mutedForeground, marginBottom: 10 }]}>
        Use the same email, password and server you sign in to TradeLocker with. The password is encrypted on the server and never shown again. Start with a demo account.
      </Text>
      <View style={styles.btnRow}>
        {(['demo', 'live'] as const).map((env) => (
          <Pressable key={env} onPress={() => setForm((p) => ({ ...p, environment: env }))}
            style={[styles.pill, { borderColor: form.environment === env ? colors.primary : colors.border }]}>
            <Text style={[styles.btnText, { color: form.environment === env ? colors.primary : colors.mutedForeground }]}>
              {env === 'demo' ? 'Demo' : 'Live'}
            </Text>
          </Pressable>
        ))}
      </View>
      <Field label="Label" hint="optional" value={form.label} onChange={(v) => setForm((p) => ({ ...p, label: v }))} />
      <Field label="Server" hint="shown on the TradeLocker login" value={form.server} onChange={(v) => setForm((p) => ({ ...p, server: v }))} />
      <Field label="Email" value={form.email} onChange={(v) => setForm((p) => ({ ...p, email: v }))} />
      <Field label="Password" value={form.password} secure onChange={(v) => setForm((p) => ({ ...p, password: v }))} />

      {choices ? (
        <>
          <Text style={[styles.section, { color: colors.mutedForeground }]}>PICK A TRADING ACCOUNT</Text>
          {choices.map((c) => (
            <Btn key={c.id} label={`${c.name}${c.balance !== null ? ` · ${c.balance} ${c.currency ?? ''}` : ''}`}
              disabled={busy !== null} onPress={() => void submit(c.id)} />
          ))}
        </>
      ) : (
        <View style={styles.btnRow}>
          <Btn label={busy === 'connect' ? 'Checking login…' : 'Connect'} icon="checkmark" disabled={busy !== null}
            onPress={() => void submit()} />
          <Btn label="Cancel" onPress={() => { setOpen(false); setChoices(null); }} />
        </View>
      )}
    </Card>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  const colors = useColors();
  return (
    <View style={{ flex: 1 }}>
      <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <Text style={[styles.metricValue, { color: colors.foreground }]} numberOfLines={1}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: 20, paddingTop: 25, paddingBottom: 60 },
  topBar: { minHeight: 60, flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 18 },
  backButton: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  eyebrow: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1.5, marginBottom: 6 },
  title: { fontSize: 27, fontFamily: 'Inter_700Bold', letterSpacing: -0.7 },
  notice: { borderWidth: 1, borderRadius: 14, padding: 12, flexDirection: 'row', alignItems: 'flex-start', gap: 9, marginBottom: 16 },
  noticeText: { flex: 1, fontSize: 11, lineHeight: 16, fontFamily: 'Inter_400Regular' },
  error: { fontSize: 12, fontFamily: 'Inter_600SemiBold', marginVertical: 8, lineHeight: 17 },
  warn: { fontSize: 12, fontFamily: 'Inter_600SemiBold', marginVertical: 6, color: '#FDBA74' },
  card: { marginBottom: 14 },
  subCard: { borderWidth: 1, borderRadius: 12, padding: 10, marginTop: 8 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  tags: { flexDirection: 'row', gap: 6 },
  cardTitle: { flex: 1, fontSize: 15, fontFamily: 'Inter_700Bold', marginBottom: 4 },
  stratTitle: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  small: { fontSize: 11, lineHeight: 16, fontFamily: 'Inter_400Regular' },
  metrics: { flexDirection: 'row', gap: 10, marginVertical: 12 },
  metricValue: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  section: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1.3, marginTop: 16, marginBottom: 6 },
  disclosure: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 14 },
  btnRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  btn: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9 },
  btnText: { fontSize: 12, fontFamily: 'Inter_600SemiBold' },
  pill: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 7 },
  field: { marginTop: 8 },
  fieldLabel: { fontSize: 10, fontFamily: 'Inter_600SemiBold', marginBottom: 4 },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, fontFamily: 'Inter_400Regular' },
  eventRow: { flexDirection: 'row', gap: 10, alignItems: 'flex-start', paddingVertical: 9, borderBottomWidth: 1 },
  eventMsg: { fontSize: 12, lineHeight: 17, fontFamily: 'Inter_500Medium' },
  gate: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, padding: 24 },
  gateTitle: { fontSize: 18, fontFamily: 'Inter_700Bold' },
});
