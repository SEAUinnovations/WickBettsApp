// Weekly goal panel in Bot World. Set a profit target for the week; the bot
// tracks pace inside the risk rules and, when it is behind, asks here for
// permission to trade with more risk. Approve / Deny answer it. Collapses to a pill.
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import type { Api } from '../shared';
import { useActive } from '@/hooks/useActive';

const G = '#22C55E';
const R = '#EF4444';
const A = '#F59E0B';
const MUTED = '#94A3B8';

interface Assessment {
  progressUsd: number;
  targetUsd: number;
  projectedUsd: number;
  daysLeft: number;
  status: 'met' | 'on_track' | 'behind' | 'no_edge';
  note: string;
}
interface GoalAccount {
  accountId: string;
  label: string;
  environment: 'demo' | 'live';
  enabled: boolean;
  baseRiskPct: number;
  maxMultiplier: number;
  /** Most the agents may size up on their own on this account's risk setting. */
  goalAutoMax?: number;
  goal: null | {
    targetUsd: number;
    window?: 'week' | '2weeks' | 'month';
    endsAt?: string | null;
    autoMaxMultiplier?: number;
    startEquity: number | null;
    effectiveMultiplier: number;
    requestStatus: 'pending' | 'approved' | 'denied' | null;
    request: { multiplier: number; riskPct: number; note: string } | null;
    assessment: Assessment | null;
    metAt: string | null;
  };
}

const money = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
const STATUS: Record<Assessment['status'], { label: string; color: string }> = {
  met: { label: 'GOAL MET', color: G },
  on_track: { label: 'ON TRACK', color: G },
  behind: { label: 'BEHIND', color: A },
  no_edge: { label: 'NO EDGE', color: R },
};

/** Default account for the goal card: LIVE when one is connected (or the side Bot World shows), then any on, then the first. */
export function defaultGoalAccount(accounts: Pick<GoalAccount, 'accountId' | 'environment' | 'enabled'>[], prefer: 'demo' | 'live' = 'live'): string | null {
  const side = accounts.filter((a) => a.environment === prefer);
  return (side.find((a) => a.enabled) ?? side[0] ?? accounts.find((a) => a.environment === 'live') ?? accounts.find((a) => a.enabled) ?? accounts[0])?.accountId ?? null;
}

export function GoalOverlay({ api, hidden, maxWidth = 268, prefer = 'live' }: { api: Api; hidden?: boolean; maxWidth?: number; prefer?: 'demo' | 'live' }) {
  const active = useActive();
  const [open, setOpen] = useState(false);
  const [accounts, setAccounts] = useState<GoalAccount[]>([]);
  const [pick, setPickState] = useState<string | null>(null);
  const picked = React.useRef(false);
  const setPick = setPickState;
  const choose = (id: string) => {
    picked.current = true;
    setPickState(id);
  };
  const [draft, setDraft] = useState('');
  const [win, setWin] = useState<'week' | '2weeks' | 'month' | null>(null);
  const [auto, setAuto] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  /** Heads-up from the server (e.g. a goal bigger than the whole account). */
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      const j = await api<{ accounts: GoalAccount[] }>('/autotrade/goals');
      setAccounts(j.accounts);
      // Until you pick one: follow the side shown (LIVE once a live account is connected).
      if (!picked.current) setPick(defaultGoalAccount(j.accounts, prefer));
    } catch {
      /* keep last */
    }
  }, [api, prefer]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    void load();
    const id = setInterval(() => void load(), 30_000);
    return () => clearInterval(id);
  }, [load, active]);

  const acct = accounts.find((a) => a.accountId === pick) ?? null;
  const g = acct?.goal ?? null;
  const a = g?.assessment ?? null;
  const pending = g?.requestStatus === 'pending' && g.request;
  const progress = a ? a.progressUsd : 0;
  const target = g?.targetUsd ?? 0;
  const pct = target > 0 ? Math.max(0, Math.min(100, (progress / target) * 100)) : 0;
  const st = a ? STATUS[a.status] : null;

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  if (hidden || accounts.length === 0) return null;

  if (!open) {
    return (
      <Pressable
        onPress={() => setOpen(true)}
        accessibilityRole="button"
        accessibilityLabel="Show weekly goal"
        hitSlop={8}
        style={{ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 999, backgroundColor: 'rgba(7,11,20,0.88)', borderWidth: 1, borderColor: pending ? A : st?.color ?? '#334155' }}>
        <Ionicons name={pending ? 'alert-circle' : 'flag'} size={12} color={pending ? A : st?.color ?? MUTED} />
        <Text style={{ color: '#F8FAFC', fontFamily: 'Inter_700Bold', fontSize: 12 }}>
          {g ? `Goal ${money(progress)} / ${money(target)}` : 'Set weekly goal'}
          {pending ? ' · needs you' : ''}
        </Text>
        <Ionicons name="chevron-down" size={12} color={MUTED} />
      </Pressable>
    );
  }

  return (
    <View style={{ width: maxWidth, borderRadius: 14, padding: 10, backgroundColor: 'rgba(7,11,20,0.92)', borderWidth: 1, borderColor: pending ? A : '#1E293B' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text style={{ color: '#F8FAFC', fontFamily: 'Inter_700Bold', fontSize: 12 }}>Profit goal</Text>
        {st ? <Text style={{ color: st.color, fontFamily: 'Inter_700Bold', fontSize: 10, letterSpacing: 0.6 }}>{st.label}</Text> : null}
        <Pressable onPress={() => setOpen(false)} hitSlop={14} accessibilityRole="button" accessibilityLabel="Minimize weekly goal" style={{ padding: 4 }}>
          <Ionicons name="chevron-up" size={18} color={MUTED} />
        </Pressable>
      </View>

      {accounts.length > 1 ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginTop: 6 }}>
          {accounts.map((x) => (
            <Pressable key={x.accountId} onPress={() => choose(x.accountId)} style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, borderWidth: 1, borderColor: x.accountId === pick ? '#38BDF8' : '#334155' }}>
              <Text style={{ color: x.accountId === pick ? '#38BDF8' : MUTED, fontSize: 10 }}>
                {x.label} {x.environment === 'live' ? '(LIVE)' : ''}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {g ? (
        <View style={{ marginTop: 8 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
            <Text style={{ color: progress >= 0 ? G : R, fontFamily: 'Inter_700Bold', fontSize: 13 }}>{money(progress)}</Text>
            <Text style={{ color: MUTED, fontSize: 11 }}>of {money(target)}</Text>
          </View>
          <View style={{ height: 6, borderRadius: 3, overflow: 'hidden', marginTop: 4, backgroundColor: '#1E293B' }}>
            <View style={{ width: `${pct}%`, height: 6, backgroundColor: st?.color ?? G }} />
          </View>
          {a ? (
            <>
              <Text style={{ color: MUTED, fontSize: 10, marginTop: 4 }}>
                Projected {money(a.projectedUsd)} by {g.endsAt ? new Date(g.endsAt).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric' }) : 'Friday close'} · {a.daysLeft.toFixed(1)} trading days left · risk {g.effectiveMultiplier}x ({(acct!.baseRiskPct * g.effectiveMultiplier).toFixed(2)}%/trade)
              </Text>
              <Text style={{ color: '#CBD5E1', fontSize: 11, marginTop: 4 }}>{a.note}</Text>
            </>
          ) : (
            <Text style={{ color: MUTED, fontSize: 10, marginTop: 4 }}>The bot checks its pace every 5 minutes while the account is on.</Text>
          )}
        </View>
      ) : (
        <Text style={{ color: MUTED, fontSize: 11, marginTop: 6 }}>No goal this week. The bot trades its normal risk; set a target and it will track pace and ask before using more risk.</Text>
      )}

      {pending && g?.request ? (
        <View style={{ marginTop: 8, padding: 8, borderRadius: 10, borderWidth: 1, borderColor: A, backgroundColor: 'rgba(245,158,11,0.08)' }}>
          <Text style={{ color: A, fontFamily: 'Inter_700Bold', fontSize: 11 }}>
            Bot asks: {g.request.multiplier}x risk ({g.request.riskPct}% per trade)
          </Text>
          <Text style={{ color: '#CBD5E1', fontSize: 10, marginTop: 2 }}>
            For the rest of this week. Session loss limit and position limits don't change.{acct?.environment === 'live' ? ' This is a LIVE account: real money.' : ''}
          </Text>
          <View style={{ flexDirection: 'row', gap: 6, marginTop: 6 }}>
            <Pressable disabled={busy} onPress={() => act(() => api(`/autotrade/goals/${acct!.accountId}/decision`, 'POST', { approve: true }))} style={{ flex: 1, paddingVertical: 6, borderRadius: 8, backgroundColor: A, alignItems: 'center' }}>
              <Text style={{ color: '#0B1220', fontFamily: 'Inter_700Bold', fontSize: 11 }}>Approve</Text>
            </Pressable>
            <Pressable disabled={busy} onPress={() => act(() => api(`/autotrade/goals/${acct!.accountId}/decision`, 'POST', { approve: false }))} style={{ flex: 1, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: '#475569', alignItems: 'center' }}>
              <Text style={{ color: '#E2E8F0', fontFamily: 'Inter_700Bold', fontSize: 11 }}>Deny</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <Text style={{ color: MUTED, fontSize: 9, fontFamily: 'Inter_700Bold', letterSpacing: 0.8, marginTop: 8 }}>TIME WINDOW</Text>
      <View style={{ flexDirection: 'row', gap: 4, marginTop: 3 }}>
        {([['week', 'This week'], ['2weeks', '2 weeks'], ['month', 'Month']] as const).map(([k, label]) => {
          const on = (win ?? g?.window ?? 'week') === k;
          return (
            <Pressable key={k} onPress={() => setWin(k)} style={{ flex: 1, paddingVertical: 4, borderRadius: 999, borderWidth: 1, borderColor: on ? '#38BDF8' : '#334155', alignItems: 'center' }}>
              <Text style={{ color: on ? '#38BDF8' : MUTED, fontSize: 10 }}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text style={{ color: MUTED, fontSize: 9, fontFamily: 'Inter_700Bold', letterSpacing: 0.8, marginTop: 6 }}>AGENTS MAY SIZE UP ON THEIR OWN</Text>
      <View style={{ flexDirection: 'row', gap: 4, marginTop: 3 }}>
        {[1, 1.25, 1.5, 2].filter((m) => m <= (acct?.goalAutoMax ?? 1.5)).map((m) => {
          const on = (auto ?? g?.autoMaxMultiplier ?? 1) === m;
          return (
            <Pressable key={m} onPress={() => setAuto(m)} style={{ flex: 1, paddingVertical: 4, borderRadius: 999, borderWidth: 1, borderColor: on ? A : '#334155', alignItems: 'center' }}>
              <Text style={{ color: on ? A : MUTED, fontSize: 10 }}>{m === 1 ? 'Ask me' : `up to ${m}x`}</Text>
            </Pressable>
          );
        })}
      </View>
      <View style={{ flexDirection: 'row', gap: 6, marginTop: 8, alignItems: 'center' }}>
        <Text style={{ color: MUTED, fontSize: 12 }}>$</Text>
        <TextInput
          value={draft}
          onChangeText={(t) => setDraft(t.replace(/[^0-9.]/g, ''))}
          placeholder={g ? String(g.targetUsd) : 'Profit target'}
          placeholderTextColor="#475569"
          keyboardType="decimal-pad"
          style={{ flex: 1, color: '#F8FAFC', fontSize: 12, paddingVertical: 5, paddingHorizontal: 8, borderRadius: 8, borderWidth: 1, borderColor: '#334155' }}
        />
        <Pressable
          disabled={busy || !(draft || (g && (win || auto !== null)))}
          onPress={() => act(async () => {
            const r = await api<{ note?: string | null }>(`/autotrade/goals/${acct!.accountId}`, 'PUT', { targetUsd: Number(draft || g?.targetUsd), ...(win ? { window: win } : {}), ...(auto !== null ? { autoMax: auto } : {}) });
            setNote(r?.note ?? '');
            setDraft('');
            setWin(null);
            setAuto(null);
          })}
          style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: draft || win || auto !== null ? '#38BDF8' : '#1E293B' }}>
          {busy ? <ActivityIndicator size="small" color="#0B1220" /> : <Text style={{ color: draft || win || auto !== null ? '#0B1220' : MUTED, fontFamily: 'Inter_700Bold', fontSize: 11 }}>{g ? 'Update' : 'Set'}</Text>}
        </Pressable>
      </View>
      {error ? <Text style={{ color: R, fontSize: 10, marginTop: 4 }}>{error}</Text> : null}
      {note && !error ? <Text style={{ color: '#FACC15', fontSize: 10, marginTop: 4 }}>{note}</Text> : null}
      <Text style={{ color: '#64748B', fontSize: 9, marginTop: 6 }}>
        Max boost {acct?.maxMultiplier.toFixed(2)}x (2x, 5% per trade, or a third of the session loss limit, whichever is lower). Risk halves once the goal is met.
      </Text>
    </View>
  );
}
