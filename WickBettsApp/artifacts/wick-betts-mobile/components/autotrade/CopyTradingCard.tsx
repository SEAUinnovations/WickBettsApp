// Copy trading between your own accounts: one account the bot trades leads,
// followers mirror its entries on the same side, each sized by its own risk
// (Lucid followers by their own loss limits). GenesisFX with GenesisFX, Lucid
// with Lucid, demo with demo, live with live.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { Btn, Field, GREEN, ORANGE, Stepper, fmtTime, s as ui, type Api, type ConfirmTap, type Run } from './shared';

interface CopyAccount { id: string; label: string; environment: string; enabled: boolean; kind: 'tradelocker' | 'prop' | null; kindLabel: string | null; propPhase: string | null }
interface Follower { accountId: string; groupId: string; multiplier: number; enabled: boolean; label: string; enabledAccount: boolean }
interface Group { id: string; name: string; kind: string; kindLabel: string; leaderAccountId: string; leaderLabel: string; enabled: boolean; mirrorExits: boolean; followers: Follower[] }
interface Link { id: string; leaderLabel: string; followerLabel: string; symbol: string; side: string; status: string; reason: string | null; qty: number | null; leaderEntry: number; followerEntry: number | null; openedAt: string }
export interface CopyState { limits: { maxFollowers: number; maxDriftR: number; maxAgeMs: number; minMultiplier: number; maxMultiplier: number }; accounts: CopyAccount[]; groups: Group[]; links: Link[] }

/** Leader/follower badges for other cards. */
export function copyRoles(c: CopyState | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const g of c?.groups ?? []) {
    out[g.leaderAccountId] = `Leads copy${g.enabled ? '' : ' (off)'}`;
    for (const f of g.followers) out[f.accountId] = `Copies ${g.leaderLabel}${g.enabled ? '' : ' (off)'}`;
  }
  return out;
}

export function CopyTradingCard({ api, run, busy, armed, confirmTap, termsAccepted, onNeedTerms, refreshKey, onState }: {
  api: Api; run: Run; busy: string | null; armed: string | null; confirmTap: ConfirmTap; termsAccepted: boolean; onNeedTerms: () => void; refreshKey: number;
  onState?: (c: CopyState) => void;
}) {
  const colors = useColors();
  const [c, setC] = useState<CopyState | null>(null);
  const [making, setMaking] = useState(false);
  const [leader, setLeader] = useState<string | null>(null);
  const [followers, setFollowers] = useState<Record<string, number>>({});
  const [name, setName] = useState('');
  const [error, setError] = useState('');

  const report = useRef(onState);
  report.current = onState;
  const load = useCallback(() => {
    api<CopyState>('/copy')
      .then((r) => {
        setC(r);
        report.current?.(r);
      })
      .catch(() => undefined);
  }, [api]);
  useEffect(load, [load, refreshKey]);

  if (!c) return null;
  const inGroups = new Set(c.groups.flatMap((g) => [g.leaderAccountId, ...g.followers.map((f) => f.accountId)]));
  const leaders = c.accounts.filter((a) => a.kind && !inGroups.has(a.id));
  const lead = c.accounts.find((a) => a.id === leader) ?? null;
  const candidates = lead ? c.accounts.filter((a) => a.id !== lead.id && a.kind === lead.kind && a.environment === lead.environment && !inGroups.has(a.id)) : [];
  const act = (key: string, fn: () => Promise<unknown>) => void run(key, async () => { await fn(); load(); });

  return (
    <View>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        One account leads; followers copy its trades the moment they're placed, on the same side, each sized by its own risk and limits. Followers stop taking trades of their own while they follow.
        A copy is skipped rather than forced when price has moved more than {c.limits.maxDriftR}R, the trade is over {c.limits.maxAgeMs / 1000}s old, it would hedge the follower, or the follower's limits say no. Copy only between accounts you own.
      </Text>

      {c.groups.map((g) => (
        <Card key={g.id} style={{ marginTop: 10, borderColor: g.enabled ? GREEN : colors.border, borderWidth: 1 }}>
          <View style={ui.rowBetween}>
            <Text style={[ui.cardTitle, { color: colors.foreground }]} numberOfLines={1}>{g.name}</Text>
            <Tag tone="muted">{g.kindLabel}</Tag>
            <Tag tone={g.enabled ? 'green' : 'muted'}>{g.enabled ? 'ON' : 'OFF'}</Tag>
          </View>
          <Text style={[ui.small, { color: colors.foreground }]}>Leader: {g.leaderLabel}</Text>
          {g.followers.map((f) => (
            <View key={f.accountId} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 }}>
              <Ionicons name="return-down-forward" size={14} color={colors.mutedForeground} />
              <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>{f.label} · {f.multiplier}× its own risk</Text>
              {!f.enabledAccount ? <Tag tone="orange">bot off: no copies</Tag> : null}
            </View>
          ))}
          <Pressable onPress={() => act(`copy-mirror-${g.id}`, () => api(`/copy/${g.id}`, 'PATCH', { mirrorExits: !g.mirrorExits }))} accessibilityRole="switch" accessibilityState={{ checked: g.mirrorExits }}
            style={{ flexDirection: 'row', gap: 8, alignItems: 'center', marginTop: 8 }}>
            <Ionicons name={g.mirrorExits ? 'toggle' : 'toggle-outline'} size={24} color={g.mirrorExits ? colors.primary : colors.mutedForeground} />
            <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>Close the copies when the leader's trade closes</Text>
          </Pressable>
          <View style={[ui.btnRow, { marginTop: 8 }]}>
            <Btn label={g.enabled ? 'Turn copying off' : 'Turn copying on'} icon={g.enabled ? 'pause' : 'play'} tone={g.enabled ? 'default' : 'go'} disabled={busy !== null}
              onPress={() => (g.enabled || termsAccepted ? act(`copy-on-${g.id}`, () => api(`/copy/${g.id}`, 'PATCH', { enabled: !g.enabled })) : onNeedTerms())} />
            <Btn label={armed === `copy-del-${g.id}` ? 'Tap again to remove' : 'Remove'} icon="trash-outline" tone="danger" disabled={busy !== null}
              onPress={() => confirmTap(`copy-del-${g.id}`, async () => { await api(`/copy/${g.id}`, 'DELETE'); load(); })} />
          </View>
        </Card>
      ))}

      {!making ? (
        <View style={[ui.btnRow, { marginTop: 10 }]}>
          <Btn label="New copy group" icon="git-branch-outline" disabled={busy !== null || leaders.length < 2} onPress={() => { setMaking(true); setLeader(null); setFollowers({}); setError(''); }} />
          {leaders.length < 2 ? <Text style={[ui.small, { color: colors.mutedForeground, flex: 1 }]}>Needs two free GenesisFX accounts, or two Lucid accounts, in the same mode.</Text> : null}
        </View>
      ) : (
        <Card style={{ marginTop: 10 }}>
          <Text style={[ui.cardTitle, { color: colors.foreground }]}>New copy group</Text>
          <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>1. LEADER (the bot trades it as usual)</Text>
          {leaders.map((a) => (
            <Pressable key={a.id} onPress={() => { setLeader(a.id); setFollowers({}); }} accessibilityRole="radio" accessibilityState={{ selected: leader === a.id }} style={{ flexDirection: 'row', gap: 8, alignItems: 'center', paddingVertical: 5 }}>
              <Ionicons name={leader === a.id ? 'radio-button-on' : 'radio-button-off'} size={18} color={leader === a.id ? colors.primary : colors.mutedForeground} />
              <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>{a.label}</Text>
              <Tag tone="muted">{a.kindLabel ?? ''}</Tag>
              <Tag tone={a.environment === 'live' ? 'orange' : 'green'}>{a.environment.toUpperCase()}</Tag>
            </Pressable>
          ))}
          {lead ? (
            <>
              <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 10 }]}>2. FOLLOWERS (copy {lead.label})</Text>
              {candidates.length === 0 ? <Text style={[ui.small, { color: ORANGE }]}>No other free {lead.kindLabel} {lead.environment} account to follow it.</Text> : null}
              {candidates.map((a) => {
                const on = followers[a.id] !== undefined;
                return (
                  <View key={a.id} style={{ paddingVertical: 4 }}>
                    <Pressable onPress={() => setFollowers((cur) => { const n = { ...cur }; if (on) delete n[a.id]; else n[a.id] = 1; return n; })} accessibilityRole="checkbox" accessibilityState={{ checked: on }}
                      style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                      <Ionicons name={on ? 'checkbox' : 'square-outline'} size={18} color={on ? GREEN : colors.mutedForeground} />
                      <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>{a.label}{a.propPhase ? ` · ${a.propPhase}` : ''}</Text>
                      {!a.enabled ? <Tag tone="orange">bot off</Tag> : null}
                    </Pressable>
                    {on ? (
                      <Stepper label="Size vs. its own risk" value={followers[a.id]!} step={0.1} min={c.limits.minMultiplier} max={c.limits.maxMultiplier} format={(v) => `${v.toFixed(1)}×`}
                        onChange={(v) => setFollowers((cur) => ({ ...cur, [a.id]: Math.round(v * 10) / 10 }))} />
                    ) : null}
                  </View>
                );
              })}
              <Field label="Name" hint="optional" placeholder={`${lead.label} → followers`} value={name} onChange={setName} />
            </>
          ) : null}
          {error ? <Text style={[ui.small, { color: colors.destructive, marginTop: 6 }]}>{error}</Text> : null}
          <View style={[ui.btnRow, { marginTop: 10 }]}>
            <Btn label="Create (off)" icon="checkmark" tone="go" disabled={busy !== null || !lead || !Object.keys(followers).length}
              onPress={() =>
                void run('copy-create', async () => {
                  setError('');
                  try {
                    await api('/copy', 'POST', { leaderAccountId: leader, name: name.trim() || undefined, followers: Object.entries(followers).map(([accountId, multiplier]) => ({ accountId, multiplier })) });
                    setMaking(false);
                    setName('');
                    load();
                  } catch (e) {
                    setError((e as Error).message);
                    throw e;
                  }
                })
              } />
            <Btn label="Cancel" onPress={() => setMaking(false)} />
          </View>
          <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>Groups start off. Turn copying on once you've checked it, and turn the bot on for each follower so it can receive copies.</Text>
        </Card>
      )}

      {c.links.length ? (
        <>
          <Text style={[ui.section, { color: colors.mutedForeground }]}>RECENT COPIES</Text>
          {c.links.slice(0, 25).map((l) => (
            <View key={l.id} style={{ flexDirection: 'row', gap: 8, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: colors.border }}>
              <Tag tone={l.status === 'open' ? 'green' : l.status === 'failed' ? 'orange' : 'muted'}>{l.status}</Tag>
              <View style={{ flex: 1 }}>
                <Text style={[ui.small, { color: colors.foreground }]}>
                  {l.side} {l.symbol} · {l.leaderLabel} → {l.followerLabel}{l.qty !== null && l.status !== 'skipped' ? ` · ${l.qty}` : ''}
                  {l.followerEntry !== null ? ` @ ${l.followerEntry} (leader ${l.leaderEntry})` : ''}
                </Text>
                {l.reason ? <Text style={[ui.small, { color: colors.mutedForeground }]}>{l.reason}</Text> : null}
                <Text style={[ui.small, { color: colors.mutedForeground }]}>{fmtTime(l.openedAt)}</Text>
              </View>
            </View>
          ))}
        </>
      ) : null}
    </View>
  );
}
