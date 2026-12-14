// After "Sign in with Tradovate": the accounts that sign-in found, waiting for
// you to choose. For each one: add it or leave it out, mark it as a Lucid
// account (plan, phase, size), and whether the bot may trade it. Nothing is
// added until you confirm; the sign-in expires after 15 minutes.
import React, { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { Btn, Chips, GREEN, ORANGE, s as ui, type Api, type Run } from './shared';
import { useActive } from '@/hooks/useActive';

type Plan = 'flex' | 'pro' | 'direct' | 'daily';
type Phase = 'eval' | 'funded';
interface Pending {
  id: string;
  environment: 'demo' | 'live';
  label: string | null;
  at: number;
  expiresAt: number;
  accounts: Array<{ id: string; name: string; existingId: string | null; existingLabel: string | null }>;
}
interface Catalog {
  firms: Array<{ plans: Array<{ plan: Plan; label: string; phases: Phase[]; sizes: number[]; blurb: string }> }>;
}
interface Pick {
  add: boolean;
  trade: boolean;
  lucid: boolean;
  plan: Plan;
  phase: Phase;
  size: number;
}

export function SignInPicker({ api, run, busy, termsAccepted, onNeedTerms, refreshKey }: {
  api: Api; run: Run; busy: string | null; termsAccepted: boolean; onNeedTerms: () => void; refreshKey: number;
}) {
  const active = useActive();
  const colors = useColors();
  const [pending, setPending] = useState<Pending[]>([]);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [picks, setPicks] = useState<Record<string, Pick>>({});
  const [result, setResult] = useState<string>('');

  useEffect(() => {
    if (!active) return; // paused while not visible
    let alive = true;
    const load = () =>
      api<{ pending: Pending[] }>('/connect/pending')
        .then((r) => {
          if (!alive) return;
          setPending(r.pending);
          setPicks((cur) => {
            const next = { ...cur };
            for (const p of r.pending)
              for (const a of p.accounts) {
                const k = `${p.id}:${a.id}`;
                // New accounts default to added, marked Lucid (prop accounts live in demo), bot off.
                next[k] ??= { add: !a.existingId, trade: false, lucid: p.environment === 'demo', plan: 'flex', phase: 'eval', size: 50000 };
              }
            return next;
          });
        })
        .catch(() => undefined);
    void load();
    // Coming back from Tradovate's page: check every few seconds for a minute.
    const t = setInterval(load, 4000);
    const stop = setTimeout(() => clearInterval(t), 60_000);
    return () => {
      alive = false;
      clearInterval(t);
      clearTimeout(stop);
    };
  }, [api, refreshKey, active]);

  useEffect(() => {
    if (pending.length && !catalog) api<Catalog>('/prop/catalog').then(setCatalog).catch(() => undefined);
  }, [pending.length, catalog, api]);

  if (!pending.length) return result ? <Text style={[ui.small, { color: GREEN, marginBottom: 10 }]}>{result}</Text> : null;
  const plans = catalog?.firms[0]?.plans ?? [];

  const set = (k: string, p: Partial<Pick>) => setPicks((cur) => ({ ...cur, [k]: { ...cur[k]!, ...p } }));

  return (
    <>
      {pending.map((p) => {
        const chosen = p.accounts.filter((a) => picks[`${p.id}:${a.id}`]?.add);
        const mins = Math.max(0, Math.round((p.expiresAt - Date.now()) / 60_000));
        return (
          <Card key={p.id} style={{ marginBottom: 14, borderColor: colors.primary, borderWidth: 1 }}>
            <View style={ui.rowBetween}>
              <Text style={[ui.cardTitle, { color: colors.foreground, flex: 1 }]}>Choose your Tradovate accounts</Text>
              <Tag tone="purple">{p.environment === 'demo' ? 'DEMO' : 'LIVE'}</Tag>
            </View>
            <Text style={[ui.small, { color: colors.mutedForeground }]}>
              Signed in. Pick the accounts to add, mark your Lucid ones, and choose which the bot may trade. Nothing is added until you confirm (expires in {mins} min).
            </Text>
            {p.accounts.map((a) => {
              const k = `${p.id}:${a.id}`;
              const pk = picks[k];
              if (!pk) return null;
              const meta = plans.find((x) => x.plan === pk.plan);
              return (
                <View key={k} style={[ui.subCard, { borderColor: pk.add ? colors.primary : colors.border, marginTop: 10 }]}>
                  <Pressable onPress={() => set(k, { add: !pk.add })} accessibilityRole="checkbox" accessibilityState={{ checked: pk.add }} style={{ flexDirection: 'row', gap: 10, alignItems: 'center' }}>
                    <Ionicons name={pk.add ? 'checkbox' : 'square-outline'} size={20} color={pk.add ? GREEN : colors.mutedForeground} />
                    <Text style={{ color: colors.foreground, fontSize: 14, fontFamily: 'Inter_700Bold', flex: 1 }}>{a.name}</Text>
                    {a.existingId ? <Tag tone="muted">already connected</Tag> : null}
                  </Pressable>
                  {pk.add ? (
                    <>
                      <Pressable onPress={() => set(k, { lucid: !pk.lucid })} accessibilityRole="switch" accessibilityState={{ checked: pk.lucid }} style={{ flexDirection: 'row', gap: 10, alignItems: 'center', marginTop: 10 }}>
                        <Ionicons name={pk.lucid ? 'toggle' : 'toggle-outline'} size={26} color={pk.lucid ? colors.primary : colors.mutedForeground} />
                        <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>This is a Lucid Trading account</Text>
                      </Pressable>
                      {pk.lucid && plans.length ? (
                        <View style={{ marginTop: 4 }}>
                          <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>PLAN (as bought at Lucid)</Text>
                          <Chips options={plans.map((x) => x.plan)} value={pk.plan} onChange={(v) => set(k, { plan: v, phase: v === 'direct' ? 'funded' : pk.phase })} labels={Object.fromEntries(plans.map((x) => [x.plan, x.label])) as Record<Plan, string>} />
                          {meta ? <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 4 }]}>{meta.blurb}</Text> : null}
                          {meta && meta.phases.length > 1 ? (
                            <>
                              <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>PHASE</Text>
                              <Chips options={meta.phases} value={pk.phase} onChange={(v) => set(k, { phase: v })} labels={{ eval: 'Evaluation', funded: 'Funded' }} />
                            </>
                          ) : null}
                          <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>SIZE</Text>
                          <Chips options={(meta?.sizes ?? [25000, 50000, 100000, 150000]).map(String)} value={String(pk.size)} onChange={(v) => set(k, { size: Number(v) })} labels={Object.fromEntries((meta?.sizes ?? []).map((n) => [String(n), `$${n / 1000}K`]))} />
                        </View>
                      ) : null}
                      <Pressable
                        onPress={() => (termsAccepted ? set(k, { trade: !pk.trade }) : onNeedTerms())}
                        accessibilityRole="switch"
                        accessibilityState={{ checked: pk.trade }}
                        style={{ flexDirection: 'row', gap: 10, alignItems: 'center', marginTop: 10 }}>
                        <Ionicons name={pk.trade ? 'toggle' : 'toggle-outline'} size={26} color={pk.trade ? GREEN : colors.mutedForeground} />
                        <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>
                          {pk.lucid ? 'Prop bot may trade it now' : 'Bot may trade it now'}
                          {termsAccepted ? '' : ' (accept the terms first)'}
                        </Text>
                      </Pressable>
                    </>
                  ) : null}
                </View>
              );
            })}
            <View style={[ui.btnRow, { marginTop: 12 }]}>
              <Btn
                label={busy === `pick-${p.id}` ? 'Adding…' : `Add ${chosen.length} account${chosen.length === 1 ? '' : 's'}`}
                icon="add-circle-outline"
                tone="go"
                disabled={busy !== null || !chosen.length}
                onPress={() =>
                  void run(`pick-${p.id}`, async () => {
                    const r = await api<{ added: string[]; problems: string[] }>(`/connect/pending/${p.id}`, 'POST', {
                      picks: chosen.map((a) => {
                        const pk = picks[`${p.id}:${a.id}`]!;
                        return {
                          brokerAccountId: a.id,
                          trade: pk.trade,
                          prop: pk.lucid ? { firm: 'lucid', plan: pk.plan, phase: pk.plan === 'direct' ? 'funded' : pk.phase, size: pk.size } : undefined,
                        };
                      }),
                    });
                    setPending((cur) => cur.filter((x) => x.id !== p.id));
                    setResult(`Added ${r.added.join(', ')}.${r.problems.length ? ` ${r.problems.join(' ')}` : ''}`);
                  })
                }
              />
              <Btn label="Cancel" onPress={() => void run(`pick-cancel-${p.id}`, async () => { await api(`/connect/pending/${p.id}`, 'DELETE'); setPending((cur) => cur.filter((x) => x.id !== p.id)); })} />
            </View>
            {p.environment === 'live' ? <Text style={[ui.small, { color: ORANGE, marginTop: 6 }]}>Lucid accounts are in Tradovate's DEMO environment. A LIVE sign-in is for your personal brokerage account.</Text> : null}
          </Card>
        );
      })}
    </>
  );
}
