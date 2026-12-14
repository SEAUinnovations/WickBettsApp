// DEMO ↔ LIVE, one switch per bot (Futures, Prop, Crypto, Options). Each bot
// goes LIVE only once its own demo/paper record passes its evaluation; the
// bubbles fill as each threshold is met. Going LIVE is a press-and-hold (a
// ring fills for ~1.2s) so real money can't start from a stray tap; DEMO is a
// single tap. Each bot's thresholds can be adjusted a little under
// "Evaluation settings": stricter freely, looser only down to a floor.
import React, { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Pressable, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Btn, s, type Api } from './shared';

export interface ReadinessCheck {
  key: string;
  label: string;
  value: string;
  done: boolean;
  progress: number;
}
interface SideStatus {
  ready: boolean;
  reason: string | null;
  /** Track-record bubbles; LIVE stays locked until all are met. */
  checks?: ReadinessCheck[];
  recordReady?: boolean;
}
export type BotId = 'futures' | 'prop' | 'crypto' | 'options';
export interface RuleSpec { key: string; label: string; kind: 'min' | 'max'; default: number; low: number; high: number; step: number; unit?: string }
export interface BotStatus extends SideStatus {
  bot: BotId;
  name: string;
  mode: 'demo' | 'live';
  meaning: { demo: string; live: string };
  now: string;
  rules: { values: Record<string, number>; custom: string[]; specs: RuleSpec[] };
  horizon?: '0dte' | 'day' | 'swing';
  horizons?: Array<{ horizon: '0dte' | 'day' | 'swing'; ready: boolean; met: number; of: number; lanes?: { paper: number; proven: number } | null }>;
  lab?: { configured: boolean; keyCheck: string | null; scansToday: number; lastScanAt: number | null; lastError: string | null };
}
export interface ModeStatus {
  /** One entry per bot (server from Dec 2026). */
  bots?: Record<BotId, BotStatus>;
  /** Futures' mode (kept for older screens). */
  mode: 'demo' | 'live';
  futures: SideStatus;
  crypto: SideStatus;
  options?: SideStatus & {
    horizon?: '0dte' | 'day' | 'swing';
    horizons?: BotStatus['horizons'];
    lab?: BotStatus['lab'];
  };
  anyReady: boolean;
  accounts: { live: number; demo: number; liveOn: number; demoOn: number };
  cryptoOn: boolean;
}

const DEMO = '#34D399';
const LIVE = '#FF5A36';
const HOLD_MS = 1200;
const ORDER: BotId[] = ['futures', 'prop', 'crypto', 'options'];
const ICON: Record<BotId, keyof typeof Ionicons.glyphMap> = { futures: 'trending-up-outline', prop: 'trophy-outline', crypto: 'flash-outline', options: 'layers-outline' };

/** Short summary for the collapsed header: "Futures demo · Prop LIVE · …". */
export function modeSummary(status: ModeStatus | null): { text: string; anyLive: boolean } | null {
  if (!status?.bots) return status ? { text: status.mode === 'live' ? 'LIVE' : 'demo', anyLive: status.mode === 'live' } : null;
  const b = status.bots;
  return { text: ORDER.map((id) => `${b[id].name.replace(' bot', '')} ${b[id].mode === 'live' ? 'LIVE' : 'demo'}`).join(' · '), anyLive: ORDER.some((id) => b[id].mode === 'live') };
}

export function ModeSwitch({ status, api, onChanged, fixes }: { status: ModeStatus | null; api: Api; onChanged: () => void; fixes?: React.ReactNode }) {
  const colors = useColors();
  if (!status) return null;
  if (!status.bots) {
    return <Text style={[s.small, { color: colors.mutedForeground, textAlign: 'center' }]}>Update the server to get a switch per bot.</Text>;
  }
  const bots = status.bots;
  return (
    <View style={{ marginBottom: 16, gap: 12 }}>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Each bot has its own switch. A bot can go LIVE only after its demo or paper record passes its evaluation; switching one never changes the others.
      </Text>
      {ORDER.map((id) => (
        <BotRow key={id} bot={bots[id]} api={api} onChanged={onChanged} fixes={id === 'crypto' ? fixes : undefined} />
      ))}
    </View>
  );
}

function BotRow({ bot, api, onChanged, fixes }: { bot: BotStatus; api: Api; onChanged: () => void; fixes?: React.ReactNode }) {
  const colors = useColors();
  const glow = useRef(new Animated.Value(0)).current;
  const hold = useRef(new Animated.Value(0)).current;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const live = bot.mode === 'live';
  const color = live ? LIVE : DEMO;

  useEffect(() => {
    glow.setValue(0);
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(glow, { toValue: 1, duration: live ? 700 : 1600, easing: Easing.inOut(Easing.sin), useNativeDriver: false }),
        Animated.timing(glow, { toValue: 0, duration: live ? 700 : 1600, easing: Easing.inOut(Easing.sin), useNativeDriver: false }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [live, glow]);

  const set = async (mode: 'demo' | 'live') => {
    setBusy(true);
    setError('');
    try {
      await api('/mode', 'POST', mode === 'live' ? { bot: bot.bot, mode, confirm: 'LIVE' } : { bot: bot.bot, mode });
      void Haptics.notificationAsync(mode === 'live' ? Haptics.NotificationFeedbackType.Warning : Haptics.NotificationFeedbackType.Success);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not switch.');
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setBusy(false);
    }
  };

  const holdAnim = useRef<Animated.CompositeAnimation | null>(null);
  const startHold = () => {
    if (live || busy) return;
    if (!bot.ready) {
      setError(`${bot.name} can't go LIVE yet: ${fixText(bot.reason)}`);
      return;
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    holdAnim.current = Animated.timing(hold, { toValue: 1, duration: HOLD_MS, easing: Easing.linear, useNativeDriver: false });
    holdAnim.current.start(({ finished }) => {
      if (finished) void set('live');
      hold.setValue(0);
    });
  };
  const endHold = () => {
    holdAnim.current?.stop();
    Animated.timing(hold, { toValue: 0, duration: 150, useNativeDriver: false }).start();
  };
  const shadowOpacity = glow.interpolate({ inputRange: [0, 1], outputRange: [0.2, 0.8] });
  const fillWidth = hold.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] });
  const checks = bot.checks ?? [];
  const met = checks.filter((c) => c.done).length;

  return (
    <Animated.View style={{ borderWidth: 1.5, borderColor: color, borderRadius: 16, padding: 12, backgroundColor: colors.card, shadowColor: color, shadowOffset: { width: 0, height: 0 }, shadowRadius: 10, shadowOpacity, elevation: 4 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Ionicons name={ICON[bot.bot]} size={18} color={color} />
        <View style={{ flex: 1 }}>
          <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold' }}>{bot.name}</Text>
          <Text style={[s.small, { color: colors.mutedForeground }]} numberOfLines={2}>{live ? bot.meaning.live : bot.meaning.demo} · {bot.now}</Text>
        </View>
        {/* DEMO | LIVE pill */}
        <View style={{ flexDirection: 'row', borderRadius: 999, borderWidth: 1, borderColor: color, overflow: 'hidden', height: 34 }}>
          <Pressable onPress={() => (live && !busy ? void set('demo') : undefined)} accessibilityRole="button" accessibilityLabel={`Switch ${bot.name} to demo`}
            style={{ paddingHorizontal: 12, justifyContent: 'center', backgroundColor: live ? 'transparent' : DEMO }}>
            <Text style={{ fontFamily: 'Inter_700Bold', fontSize: 11, letterSpacing: 1.5, color: live ? colors.mutedForeground : '#05140E' }}>DEMO</Text>
          </Pressable>
          <Pressable onPressIn={startHold} onPressOut={endHold} accessibilityRole="button" accessibilityLabel={`Press and hold to switch ${bot.name} to live`}
            style={{ paddingHorizontal: 12, justifyContent: 'center', backgroundColor: live ? LIVE : 'transparent' }}>
            {!live ? <Animated.View style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: fillWidth, backgroundColor: 'rgba(255,90,54,0.35)' }} /> : null}
            <Text style={{ fontFamily: 'Inter_700Bold', fontSize: 11, letterSpacing: 1.5, color: live ? '#1A0500' : bot.ready ? LIVE : colors.mutedForeground }}>{busy ? '…' : 'LIVE'}</Text>
          </Pressable>
        </View>
      </View>

      {live ? (
        <Text style={[s.small, { color: LIVE, marginTop: 6 }]}>
          REAL MONEY · tap DEMO to stop{bot.recordReady === false ? ` · note: its record no longer meets the evaluation (${met}/${checks.length})` : ''}
        </Text>
      ) : (
        <Text style={[s.small, { color: bot.ready ? DEMO : colors.mutedForeground, marginTop: 6 }]}>
          {bot.ready ? 'Evaluation passed: press and hold LIVE' : `Evaluation ${met}/${checks.length || '?'}${bot.recordReady ? `; last step: ${fixText(bot.reason)}` : ''}`}
        </Text>
      )}
      {bot.bot === 'options' && bot.horizons ? <Text style={[s.small, { color: colors.mutedForeground }]}>{optionsSub(bot)}</Text> : null}

      {!live && checks.length ? <Side id={bot.bot} side={bot} /> : null}
      {!live && bot.recordReady && !bot.ready ? fixes ?? null : null}
      {error ? <Text style={[s.error, { color: colors.destructive }]}>{error}</Text> : null}

      <Pressable onPress={() => setEditing(!editing)} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 }} accessibilityRole="button" accessibilityState={{ expanded: editing }}>
        <Ionicons name="options-outline" size={14} color={colors.mutedForeground} />
        <Text style={[s.small, { color: colors.mutedForeground, flex: 1 }]}>
          Evaluation settings{bot.rules.custom.length ? ` · ${bot.rules.custom.length} adjusted` : ' · defaults'}
        </Text>
        <Ionicons name={editing ? 'chevron-up' : 'chevron-down'} size={14} color={colors.mutedForeground} />
      </Pressable>
      {editing ? <RulesEditor bot={bot} api={api} onSaved={() => { setEditing(false); onChanged(); }} /> : null}
    </Animated.View>
  );
}

/** Steppers for each threshold, limited to its allowed range; saved together. */
function RulesEditor({ bot, api, onSaved }: { bot: BotStatus; api: Api; onSaved: () => void }) {
  const colors = useColors();
  const [draft, setDraft] = useState<Record<string, number>>(bot.rules.values);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const changed = bot.rules.specs.filter((sp) => Math.abs((draft[sp.key] ?? sp.default) - bot.rules.values[sp.key]!) > 1e-9);
  const fmt = (v: number, sp: RuleSpec) => `${Number(v.toFixed(sp.step < 1 ? 2 : 0))}${sp.unit === '%' ? '%' : sp.unit === 'R' ? 'R' : ''}`;
  const bump = (sp: RuleSpec, dir: 1 | -1) =>
    setDraft((d) => ({ ...d, [sp.key]: Math.min(sp.high, Math.max(sp.low, Math.round(((d[sp.key] ?? sp.default) + dir * sp.step) * 1e6) / 1e6)) }));
  const save = async (patch: Record<string, number | null>) => {
    setBusy(true);
    setError('');
    try {
      await api('/mode/rules', 'PUT', { bot: bot.bot, rules: patch });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={{ marginTop: 6, gap: 6 }}>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Make any check stricter, or a little looser down to its floor. Changes apply the next time {bot.name} is switched to LIVE.
      </Text>
      {bot.rules.specs.map((sp) => {
        const v = draft[sp.key] ?? sp.default;
        const loosest = sp.kind === 'min' ? sp.low : sp.high;
        const atLoosest = Math.abs(v - loosest) < 1e-9;
        return (
          <View key={sp.key} style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <View style={{ flex: 1 }}>
              <Text style={[s.small, { color: colors.foreground }]}>{sp.label} {sp.kind === 'min' ? '≥' : '≤'}</Text>
              <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>
                default {fmt(sp.default, sp)} · {sp.kind === 'min' ? `floor ${fmt(sp.low, sp)}` : `limit ${fmt(sp.high, sp)}`}{atLoosest ? ' (loosest allowed)' : ''}
              </Text>
            </View>
            <Pressable onPress={() => bump(sp, -1)} accessibilityLabel={`Lower ${sp.label}`} hitSlop={8} disabled={v <= sp.low + 1e-9}>
              <Ionicons name="remove-circle-outline" size={22} color={v <= sp.low + 1e-9 ? colors.border : colors.foreground} />
            </Pressable>
            <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', minWidth: 52, textAlign: 'center' }}>{fmt(v, sp)}</Text>
            <Pressable onPress={() => bump(sp, 1)} accessibilityLabel={`Raise ${sp.label}`} hitSlop={8} disabled={v >= sp.high - 1e-9}>
              <Ionicons name="add-circle-outline" size={22} color={v >= sp.high - 1e-9 ? colors.border : colors.foreground} />
            </Pressable>
          </View>
        );
      })}
      {error ? <Text style={[s.error, { color: colors.destructive }]}>{error}</Text> : null}
      <View style={[s.btnRow, { marginTop: 4 }]}>
        <Btn label={busy ? 'Saving…' : changed.length ? `Save ${changed.length} change${changed.length === 1 ? '' : 's'}` : 'No changes'} icon="checkmark" tone="go"
          disabled={busy || !changed.length} onPress={() => void save(Object.fromEntries(changed.map((sp) => [sp.key, draft[sp.key]!])))} />
        {bot.rules.custom.length ? (
          <Btn label="Reset to defaults" icon="refresh" disabled={busy} onPress={() => void save(Object.fromEntries(bot.rules.custom.map((k) => [k, null])))} />
        ) : null}
      </View>
    </View>
  );
}

/** Plain-language next step for each lock reason. */
function fixText(reason: string | null): string {
  if (!reason) return '';
  if (/record not proven/.test(reason)) return reason;
  if (/no live GenesisFX/.test(reason)) return 'Connect your GenesisFX LIVE login under "Connect account" below (pick Live).';
  if (/AUTOTRADE_ALLOW_LIVE/.test(reason)) return 'Real-money futures is switched off on the server: set AUTOTRADE_ALLOW_LIVE=true in Railway.';
  if (/no bot wallet/.test(reason)) return 'Tap "Create bot wallet" below, then send SOL to its address.';
  if (/CRYPTO_ALLOW_LIVE/.test(reason)) return 'Real-SOL trading is switched off on the server: set CRYPTO_ALLOW_LIVE=true in Railway.';
  if (/no funded Lucid/.test(reason)) return 'Mark an account as funded in Prop firm bot · Lucid once Lucid upgrades it.';
  if (/Robinhood/.test(reason)) return 'Sign in with Robinhood under Connect brokers.';
  return reason;
}

const HORIZON_NAME = { '0dte': '0DTE', day: 'Day', swing: 'Swing' } as const;

/** Per horizon: standards met and lanes on paper / proven; then whether the lab is scanning today. */
function optionsSub(o: Pick<BotStatus, 'horizons' | 'lab'>): string | undefined {
  const parts = (o.horizons ?? []).map(
    (h) => `${HORIZON_NAME[h.horizon]} ${h.ready ? 'ready' : `${h.met}/${h.of}`}${h.lanes ? ` (${h.lanes.paper} on paper, ${h.lanes.proven} proven)` : ''}`,
  );
  const lab = o.lab;
  if (lab) {
    if (!lab.configured) parts.push('Lab off: add the Alpaca paper keys in Railway');
    else if (lab.keyCheck && /refused|unreachable/.test(lab.keyCheck)) parts.push(`Lab keys: ${lab.keyCheck}`);
    else if (lab.lastScanAt) {
      const t = new Date(lab.lastScanAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      parts.push(`Lab: ${lab.scansToday} scans today, last ${t}${lab.lastError ? ` · error: ${lab.lastError}` : ''}`);
    } else parts.push('Lab: no scan yet today (scans run 9:55 AM–4 PM ET on weekdays)');
  }
  return parts.length ? parts.join(' · ') : undefined;
}

/**
 * One side: a row of bubbles that fill as each track-record check is met, then
 * the setup step. Tap the title to minimize it: the bubbles fold away from
 * right to left into the row's summary (remembered on this device).
 */
function Side({ id, title = 'Evaluation', side, sub }: { id: string; title?: string; side: SideStatus; sub?: string }) {
  const colors = useColors();
  const checks = side.checks ?? [];
  const met = checks.filter((c) => c.done).length;
  const [open, setOpen] = useState(true);
  const [shown, setShown] = useState(true);
  const k = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    AsyncStorage.getItem(`unlock.row.${id}`).then((v) => {
      if (v === '0') {
        setOpen(false);
        setShown(false);
        k.setValue(0);
      }
    }).catch(() => undefined);
  }, [id, k]);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    void AsyncStorage.setItem(`unlock.row.${id}`, next ? '1' : '0').catch(() => undefined);
    if (next) setShown(true);
    Animated.timing(k, { toValue: next ? 1 : 0, duration: 260, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start(() => {
      if (!next) setShown(false);
    });
  };
  return (
    <View style={{ marginTop: 8 }}>
      <Pressable onPress={toggle} style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 6 }} accessibilityRole="button" accessibilityState={{ expanded: open }}>
        <Ionicons name={open ? 'chevron-back' : 'chevron-forward'} size={13} color={colors.mutedForeground} />
        <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold', flex: 1 }]} numberOfLines={1}>{title}</Text>
        {!open && checks.length ? (
          <View style={{ flexDirection: 'row', gap: 2 }}>
            {checks.map((c) => <View key={c.key} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.done ? DEMO : colors.border }} />)}
          </View>
        ) : null}
        <Text style={[s.small, { color: side.ready ? DEMO : colors.mutedForeground }]}>{side.ready ? 'READY' : checks.length ? `${met}/${checks.length}` : ''}</Text>
      </Pressable>
      {sub && open ? <Text style={[s.small, { color: colors.mutedForeground }]}>{sub}</Text> : null}
      {checks.length && shown ? (
        // Folds toward the left edge: scale from the left, fading as it goes.
        <Animated.View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 6, opacity: k, transform: [{ scaleX: k }], transformOrigin: 'left' }}>
          {checks.map((c) => (
            <Bubble key={c.key} check={c} />
          ))}
        </Animated.View>
      ) : null}
      {!open || side.recordReady === false || side.ready ? null : (
        <Step done={false} title="Last step" detail={fixText(side.reason)} />
      )}
    </View>
  );
}

function Bubble({ check }: { check: ReadinessCheck }) {
  const colors = useColors();
  const size = 38;
  const fill = Math.round(Math.max(0, Math.min(1, check.progress)) * size);
  return (
    <View style={{ width: 74, alignItems: 'center' }} accessibilityLabel={`${check.label}: ${check.value}${check.done ? ', met' : ''}`}>
      <View style={{ width: size, height: size, borderRadius: size / 2, overflow: 'hidden', borderWidth: 2, borderColor: check.done ? DEMO : colors.border, backgroundColor: 'rgba(148,163,184,0.08)', justifyContent: 'flex-end' }}>
        <View style={{ height: fill, backgroundColor: check.done ? DEMO : 'rgba(52,211,153,0.35)' }} />
        <View style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' }}>
          {check.done ? <Ionicons name="checkmark" size={18} color="#05140E" /> : <Text style={{ color: colors.foreground, fontSize: 9, fontFamily: 'Inter_700Bold' }}>{Math.round(check.progress * 100)}%</Text>}
        </View>
      </View>
      <Text style={{ color: colors.foreground, fontSize: 9, textAlign: 'center', marginTop: 3 }} numberOfLines={2}>{check.label}</Text>
      <Text style={{ color: colors.mutedForeground, fontSize: 9, textAlign: 'center' }} numberOfLines={1}>{check.value}</Text>
    </View>
  );
}

function Step({ done, title, detail }: { done: boolean; title: string; detail: string }) {
  const colors = useColors();
  return (
    <View style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-start', marginTop: 6 }}>
      <Ionicons name={done ? 'checkmark-circle' : 'ellipse-outline'} size={16} color={done ? DEMO : colors.mutedForeground} style={{ marginTop: 1 }} />
      <View style={{ flex: 1 }}>
        <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]}>{title}</Text>
        <Text style={[s.small, { color: colors.mutedForeground }]}>{detail}</Text>
      </View>
    </View>
  );
}
