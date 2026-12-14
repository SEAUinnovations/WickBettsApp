// Crypto research: smart-money wallets the bot watches and fact-checks by
// their own observed trades, live copy signals, and the research analyst's
// edge digest and token rumor checks (each with sources).
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Linking, Pressable, Text, View } from 'react-native';

import { Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { Btn, Chips, Field, GREEN, ORANGE, fmtTime, s, type Api } from './shared';
import { useActive } from '@/hooks/useActive';

interface Score { rounds: number; wins: number; winRate: number; avgReturn: number; tStat: number | null; pnlSol: number; medianHoldMin: number | null; status: 'verified' | 'watching' | 'rejected'; why: string }
interface Wallet { address: string; label: string | null; source: string | null; enabled: boolean; stats: Score | null; addedAt: string; checkedAt: string | null }
interface Swap { signature: string; wallet: string; label: string; mint: string; side: 'buy' | 'sell'; sol: number; at: string }
interface Signal { mint: string; wallets: string[]; verified: number; reason: string; firstBuyAt: number }
interface SmartMoney { status: { lastRunAt: number; lastError: string | null; wallets: number; swapsSeen: number }; wallets: Wallet[]; swaps: Swap[]; signals: Signal[]; rules: string }
interface Research {
  enabled: boolean;
  digest: { summary: string; createdAt: string; findings: Array<{ claim: string; support: number; status: string; rule: string; sources: string[] }> | null; sources: Array<{ url: string; title: string }> | null } | null;
  rumors: Array<{ id: string; subject: string; verdict: string; summary: string; createdAt: string; findings: { claims?: Array<{ claim: string; status: string }>; redFlags?: string[] } | null; sources: Array<{ url: string; title: string }> | null }>;
}

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const STATUS_TONE = { verified: 'green', watching: 'muted', rejected: 'orange' } as const;

export function SmartMoneyPanel({ api }: { api: Api }) {
  const active = useActive();
  const colors = useColors();
  const [view, setView] = useState<'wallets' | 'research'>('wallets');
  const [sm, setSm] = useState<SmartMoney | null>(null);
  const [rs, setRs] = useState<Research | null>(null);
  const [address, setAddress] = useState('');
  const [label, setLabel] = useState('');
  const [source, setSource] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [a, b] = await Promise.all([api<SmartMoney>('/cryptobot/smart-money'), api<Research>('/cryptobot/research')]);
      setSm(a);
      setRs(b);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load');
    }
  }, [api]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    void load();
    const id = setInterval(() => void load(), 30_000);
    return () => clearInterval(id);
  }, [load, active]);

  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      if (done) setNote(done);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={[s.subCard, { borderColor: colors.border }]}>
      <Chips options={['wallets', 'research'] as const} value={view} onChange={setView} labels={{ wallets: `Smart money${sm ? ` · ${sm.wallets.length}` : ''}`, research: 'Research & fact-checks' }} />
      {!sm || !rs ? <ActivityIndicator style={{ marginTop: 8 }} color={colors.primary} /> : null}

      {view === 'wallets' && sm ? (
        <>
          <Text style={[s.small, { color: colors.mutedForeground, marginTop: 6 }]}>{sm.rules}</Text>
          <Text style={[s.small, { color: colors.mutedForeground }]}>
            The analyst finds candidate wallets itself every day (every 6 hours while fewer than 5 are tracked) from GMGN, Birdeye, Cielo and Kolscan leaderboards and KOLs' public wallets, and drops ones that fail the fact-check or stop trading. Leaderboard and KOL claims are just leads: the bot only trusts what it sees the wallet do. You can still add a wallet by hand below.
          </Text>
          <View style={{ flexDirection: 'row', marginTop: 6 }}>
            <Btn
              label={busy ? 'Searching…' : 'Find wallets now'}
              icon="search"
              disabled={busy}
              onPress={async () => {
                setBusy(true);
                setError('');
                setNote('');
                try {
                  const r = await api<{ added: number; removed: number }>('/cryptobot/smart-money/discover', 'POST');
                  setNote(`Analyst added ${r.added} wallet${r.added === 1 ? '' : 's'} to watch${r.removed ? ` and dropped ${r.removed}` : ''}.`);
                  await load();
                } catch (e) {
                  setError(e instanceof Error ? e.message : 'Search failed');
                } finally {
                  setBusy(false);
                }
              }}
            />
          </View>

          {sm.signals.length ? (
            <>
              <Text style={[s.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>LIVE COPY SIGNALS (LAST 10 MIN)</Text>
              {sm.signals.map((g) => (
                <Text key={g.mint} style={[s.small, { color: g.verified ? GREEN : colors.foreground }]}>
                  • {short(g.mint)}: {g.reason} · {Math.max(0, Math.round((Date.now() - g.firstBuyAt) / 60_000))} min ago
                </Text>
              ))}
            </>
          ) : null}

          <Text style={[s.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>TRACKED WALLETS</Text>
          {sm.wallets.length === 0 ? <Text style={[s.small, { color: colors.mutedForeground }]}>None yet. The analyst adds wallets automatically (needs ANTHROPIC_API_KEY); tap Find wallets now to start right away.</Text> : null}
          {sm.wallets.map((w) => {
            const st = w.stats;
            return (
              <View key={w.address} style={[s.subCard, { borderColor: st?.status === 'verified' ? GREEN : colors.border, opacity: w.enabled ? 1 : 0.5 }]}>
                <View style={s.rowBetween}>
                  <Pressable onPress={() => void Linking.openURL(`https://solscan.io/account/${w.address}`)} style={{ flex: 1 }}>
                    <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13 }} numberOfLines={1}>{w.label || short(w.address)} <Text style={{ color: colors.mutedForeground, fontFamily: 'Inter_400Regular', fontSize: 11 }}>{short(w.address)}</Text></Text>
                  </Pressable>
                  <Tag tone={STATUS_TONE[st?.status ?? 'watching']}>{(st?.status ?? 'watching').toUpperCase()}</Tag>
                </View>
                <Text style={[s.small, { color: colors.mutedForeground }]}>
                  {st ? `${st.rounds} round trips seen · win ${Math.round(st.winRate * 100)}% · avg ${st.avgReturn >= 0 ? '+' : ''}${(st.avgReturn * 100).toFixed(0)}% · ${st.pnlSol >= 0 ? '+' : '−'}${Math.abs(st.pnlSol).toFixed(2)} SOL${st.medianHoldMin !== null ? ` · holds ~${Math.round(st.medianHoldMin)} min` : ''}` : 'No trades seen yet (history is loading)'}
                </Text>
                {st ? <Text style={[s.small, { color: colors.mutedForeground }]}>{st.why}</Text> : null}
                <Text style={[s.small, { color: colors.mutedForeground }]}>Source: {w.source ?? '—'} · checked {w.checkedAt ? fmtTime(w.checkedAt) : '—'}</Text>
                <View style={s.btnRow}>
                  <Btn label={w.enabled ? 'Pause' : 'Resume'} icon={w.enabled ? 'pause' : 'play'} disabled={busy} onPress={() => void act(() => api(`/cryptobot/smart-money/wallets/${w.address}`, 'PATCH', { enabled: !w.enabled }))} />
                  <Btn label="Remove" icon="trash-outline" tone="danger" disabled={busy} onPress={() => void act(() => api(`/cryptobot/smart-money/wallets/${w.address}`, 'DELETE'))} />
                </View>
              </View>
            );
          })}

          <Text style={[s.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>ADD A WALLET TO FACT-CHECK</Text>
          <Field label="Wallet address" value={address} onChange={setAddress} placeholder="Solana address" />
          <Field label="Name" hint="optional" value={label} onChange={setLabel} placeholder="e.g. KOL name" />
          <Field label="Where you found it" hint="optional" value={source} onChange={setSource} placeholder="GMGN top traders, X post…" />
          <View style={s.btnRow}>
            <Btn label={busy ? 'Adding…' : 'Track wallet'} icon="eye-outline" tone="go" disabled={busy || address.trim().length < 32}
              onPress={() => void act(async () => { await api('/cryptobot/smart-money/wallets', 'POST', { address: address.trim(), label, source }); setAddress(''); setLabel(''); setSource(''); }, 'Tracking it. Its recent history loads now; it can only be verified by its own trades.')} />
          </View>

          {sm.swaps.length ? (
            <>
              <Text style={[s.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>RECENT SWAPS SEEN</Text>
              {sm.swaps.slice(0, 12).map((x) => (
                <Text key={x.signature} style={[s.small, { color: x.side === 'buy' ? GREEN : ORANGE }]}>
                  {fmtTime(x.at)} · {x.label} {x.side === 'buy' ? 'bought' : 'sold'} {short(x.mint)} for {x.sol.toFixed(3)} SOL
                </Text>
              ))}
            </>
          ) : null}
          <Text style={[s.small, { color: colors.mutedForeground, marginTop: 6 }]}>
            Tracker: {sm.status.wallets} wallets · {sm.status.swapsSeen} swaps seen since restart{sm.status.lastError ? ` · last error: ${sm.status.lastError}` : ''}
          </Text>
        </>
      ) : null}

      {view === 'research' && rs ? (
        <>
          {!rs.enabled ? (
            <Text style={[s.small, { color: ORANGE, marginTop: 6 }]}>
              The research analyst needs ANTHROPIC_API_KEY in Railway (it uses Claude with web search). Smart-money tracking works without it.
            </Text>
          ) : null}
          <View style={[s.rowBetween, { marginTop: 6 }]}>
            <Text style={[s.fieldLabel, { color: colors.mutedForeground }]}>EDGE DIGEST (FACT-CHECKED, DAILY)</Text>
            <Btn label="Research now" icon="search" disabled={busy || !rs.enabled} onPress={() => void act(() => api('/cryptobot/research/digest', 'POST'), 'Researching; check back in a minute or two.')} />
          </View>
          {rs.digest ? (
            <>
              <Text style={[s.small, { color: colors.foreground }]}>{rs.digest.summary}</Text>
              <Text style={[s.small, { color: colors.mutedForeground }]}>{fmtTime(rs.digest.createdAt)} · {rs.digest.sources?.length ?? 0} sources read</Text>
              {(rs.digest.findings ?? []).map((f, i) => (
                <View key={i} style={{ marginTop: 6 }}>
                  <Text style={[s.small, { color: f.status === 'supported' ? GREEN : f.status === 'contested' ? ORANGE : colors.mutedForeground, fontFamily: 'Inter_700Bold' }]}>
                    {f.status.toUpperCase()} ({f.support} source{f.support === 1 ? '' : 's'}): <Text style={{ color: colors.foreground, fontFamily: 'Inter_400Regular' }}>{f.claim}</Text>
                  </Text>
                  {f.rule && f.rule !== 'none' ? <Text style={[s.small, { color: colors.mutedForeground }]}>Rule for the bot: {f.rule}</Text> : null}
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                    {f.sources.slice(0, 4).map((u) => (
                      <Pressable key={u} onPress={() => void Linking.openURL(u)}>
                        <Text style={[s.small, { color: colors.primary }]} numberOfLines={1}>{hostOf(u)}</Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              ))}
            </>
          ) : (
            <Text style={[s.small, { color: colors.mutedForeground }]}>No digest yet.</Text>
          )}

          <Text style={[s.fieldLabel, { color: colors.mutedForeground, marginTop: 10 }]}>TOKEN RUMOR CHECKS</Text>
          <Text style={[s.small, { color: colors.mutedForeground }]}>Before buying, the bot fact-checks what's being said about the token. Rumors never trigger a buy; false claims or scam red flags block one.</Text>
          {rs.rumors.length === 0 ? <Text style={[s.small, { color: colors.mutedForeground }]}>None yet.</Text> : null}
          {rs.rumors.map((r) => (
            <View key={r.id} style={{ marginTop: 6 }}>
              <View style={s.rowBetween}>
                <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold', flex: 1 }]} numberOfLines={1}>{r.subject}</Text>
                <Tag tone={r.verdict === 'verified' ? 'green' : r.verdict === 'false' ? 'orange' : 'muted'}>{r.verdict.toUpperCase()}</Tag>
              </View>
              <Text style={[s.small, { color: colors.mutedForeground }]}>{r.summary}</Text>
              {(r.findings?.redFlags ?? []).map((f, i) => <Text key={i} style={[s.small, { color: ORANGE }]}>⚑ {f}</Text>)}
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {(r.sources ?? []).slice(0, 4).map((src) => (
                  <Pressable key={src.url} onPress={() => void Linking.openURL(src.url)}>
                    <Text style={[s.small, { color: colors.primary }]} numberOfLines={1}>{hostOf(src.url)}</Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ))}
        </>
      ) : null}

      {note ? <Text style={[s.small, { color: GREEN, marginTop: 4 }]}>{note}</Text> : null}
      {error ? <Text style={[s.small, { color: colors.destructive, marginTop: 4 }]}>{error}</Text> : null}
    </View>
  );
}

function hostOf(u: string): string {
  try {
    return new URL(u).host.replace(/^www\./, '');
  } catch {
    return u.slice(0, 30);
  }
}

export default SmartMoneyPanel;
