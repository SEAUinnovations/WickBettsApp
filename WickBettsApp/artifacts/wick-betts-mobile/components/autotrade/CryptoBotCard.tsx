// The pump.fun crypto bot: on/off, paper/live, playbooks, risk caps, the
// bot wallet, open positions with Close, results, and what the scanner and
// specialist are doing. Server side: docs/adr/0013-crypto-bot.md.
import React, { useState } from 'react';
import { Linking, Pressable, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { Btn, Field, GREEN, ORANGE, fmtTime, s, type Api, type ConfirmTap, type Run } from './shared';

export interface CryptoPositionView {
  id: string;
  mode: string;
  strategy: 'new_launch' | 'trending';
  mint: string;
  symbol: string;
  name: string;
  venue: string;
  status: string;
  entrySol: number;
  tokens: number;
  entryPriceSol: number;
  lastPriceSol: number;
  solOut: number;
  tp1Done: boolean;
  pnlSol: number;
  pnlPct: number;
  pnlUsd: number | null;
  exitReason: string | null;
  openedAt: string;
  closedAt: string | null;
  links: { pumpfun: string; dexscreener: string; tx?: string };
}

export interface CryptoOverview {
  settings: {
    enabled: boolean;
    mode: 'paper' | 'live';
    newLaunches: boolean;
    trending: boolean;
    tradeSizeSol: number;
    maxOpenPositions: number;
    maxTradesPerDay: number;
    maxDailyLossSol: number;
    slippagePct: number;
    priorityFeeSol: number;
    paperStartSol: number;
    walletPublicKey: string | null;
    walletConnected: boolean;
    haltedReason: string | null;
    lastError: string | null;
    lastTickAt: string | null;
  };
  server: { enabled: boolean; liveAllowed: boolean; encryptionKeySet: boolean; customRpc: boolean; rpcHost: string; anthropicKeySet: boolean };
  limits: { maxSolPerTrade: number };
  feed: { connected: boolean; lastMessageAt: number | null; lastError: string | null };
  scanner: {
    launchesSeen: number;
    migrationsSeen: number;
    screened: number;
    passedRules: number;
    specialistVetoes: number;
    lastCandidates: Array<{ at: number; mint: string; symbol: string; strategy: string; ok: boolean; note: string }>;
  };
  context: { label: string; notes: string[]; size: Record<'new_launch' | 'trending', number> } | null;
  solUsd: number | null;
  balances: { paperSol: number; liveSol: number | null };
  today: { trades: number; realizedSol: number; unrealizedSol: number; pnlSol: number };
  allTime: { closedTrades: number; winRatePct: number | null; realizedSol: number };
  open: CryptoPositionView[];
  closed: CryptoPositionView[];
  events: Array<{ id: string; kind: string; symbol: string | null; message: string; createdAt: string }>;
}

const FIELDS: Array<{ key: keyof CryptoOverview['settings']; label: string; hint: string }> = [
  { key: 'tradeSizeSol', label: 'SOL per trade', hint: 'max 1' },
  { key: 'maxOpenPositions', label: 'Max open positions', hint: '1–10' },
  { key: 'maxTradesPerDay', label: 'Max trades / day', hint: '1–100' },
  { key: 'maxDailyLossSol', label: 'Daily loss limit (SOL)', hint: 'stops new entries' },
  { key: 'slippagePct', label: 'Slippage %', hint: 'launches need 10–20' },
  { key: 'priorityFeeSol', label: 'Priority fee (SOL)', hint: 'faster landing' },
  { key: 'paperStartSol', label: 'Paper balance (SOL)', hint: 'paper mode only' },
];

const sol = (n: number, d = 3) => `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(d)} SOL`;
const px = (n: number) => (n < 0.001 ? n.toExponential(3) : n.toFixed(6));

export function CryptoBotCard({ data, api, run, busy, armed, confirmTap }: {
  data: CryptoOverview | null; api: Api; run: Run; busy: string | null; armed: string | null; confirmTap: ConfirmTap;
}) {
  const colors = useColors();
  const [showSettings, setShowSettings] = useState(false);
  const [form, setForm] = useState<Record<string, string>>({});
  const [secret, setSecret] = useState('');
  const [liveConfirm, setLiveConfirm] = useState<string | null>(null);
  const [showClosed, setShowClosed] = useState(false);

  if (!data) {
    return (
      <Card style={{ marginBottom: 14 }}>
        <Text style={[s.cardTitle, { color: colors.foreground }]}>Crypto bot · pump.fun</Text>
        <Text style={[s.small, { color: colors.mutedForeground }]}>Loading…</Text>
      </Card>
    );
  }
  const st = data.settings;
  const live = st.mode === 'live';
  const tone = (n: number) => (n > 0 ? GREEN : n < 0 ? colors.destructive : colors.mutedForeground);
  const balance = live ? data.balances.liveSol : data.balances.paperSol;
  const save = (body: Record<string, unknown>) => run('crypto-save', () => api('/cryptobot/settings', 'PATCH', body));

  return (
    <Card style={[{ marginBottom: 14 }, live ? { borderColor: ORANGE, borderWidth: 1 } : null]}>
      <View style={s.rowBetween}>
        <Text style={[s.cardTitle, { color: colors.foreground }]}>Crypto bot · pump.fun</Text>
        <View style={{ flexDirection: 'row', gap: 6 }}>
          <Tag tone={live ? 'orange' : 'green'}>{live ? 'LIVE · REAL SOL' : 'PAPER'}</Tag>
          <Tag tone={st.haltedReason ? 'orange' : st.enabled ? 'green' : 'muted'}>{st.haltedReason ? 'HALTED' : st.enabled ? 'ON' : 'OFF'}</Tag>
        </View>
      </View>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Watches every new pump.fun launch and graduation as it happens, screens them with the specialist's rules, asks the AI specialist about the best ones, and trades within your caps. Most pump.fun tokens go to zero: every position has a hard stop and a time stop.
      </Text>

      <View style={[s.btnRow, { marginTop: 10 }]}>
        <Metric label={live ? 'Wallet' : 'Paper balance'} value={balance === null ? '—' : `${balance.toFixed(3)} SOL`} />
        <Metric label="Today" value={sol(data.today.pnlSol)} color={tone(data.today.pnlSol)} />
        <Metric label="All closed" value={`${sol(data.allTime.realizedSol)}${data.allTime.winRatePct !== null ? ` · ${data.allTime.winRatePct.toFixed(0)}% wins` : ''}`} color={tone(data.allTime.realizedSol)} />
      </View>

      <View style={[s.subCard, { borderColor: colors.border }]}>
        <Row icon={data.feed.connected ? 'radio' : 'radio-outline'} ok={data.feed.connected}
          text={data.feed.connected ? `Live feed connected · ${data.scanner.launchesSeen} launches, ${data.scanner.migrationsSeen} graduations seen` : st.enabled ? `Feed reconnecting${data.feed.lastError ? `: ${data.feed.lastError}` : ''}` : 'Feed starts when the bot is on'} />
        <Row icon="funnel-outline" ok text={`${data.scanner.screened} screened · ${data.scanner.passedRules} passed the rules · ${data.scanner.specialistVetoes} vetoed by the specialist`} />
        <Row icon="pulse-outline" ok={data.context?.label !== 'risk-off'}
          text={data.context ? `Market: ${data.context.label} (${data.context.notes.join(', ')}). Size: launches ×${data.context.size.new_launch}, trending ×${data.context.size.trending}` : 'Market context loading'} />
        <Row icon="sparkles-outline" ok={data.server.anthropicKeySet} text={data.server.anthropicKeySet ? 'AI specialist reviews every entry' : 'AI specialist off (add ANTHROPIC_API_KEY); rules only'} />
        {st.lastTickAt ? <Text style={[s.small, { color: colors.mutedForeground, marginTop: 4 }]}>Last check {fmtTime(st.lastTickAt)}</Text> : null}
      </View>

      {st.haltedReason ? <Text style={s.warn}>Halted: {st.haltedReason}</Text> : null}
      {st.lastError ? <Text style={[s.error, { color: colors.destructive }]}>Last error: {st.lastError}</Text> : null}

      {liveConfirm !== null ? (
        <View style={[s.subCard, { borderColor: ORANGE }]}>
          <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]}>Switch to live trading with real SOL?</Text>
          <Text style={[s.small, { color: colors.mutedForeground, marginTop: 4 }]}>
            The bot will buy pump.fun tokens with the bot wallet's SOL, up to {st.tradeSizeSol} SOL each. Type LIVE to confirm.
          </Text>
          <TextInput value={liveConfirm} onChangeText={setLiveConfirm} autoCapitalize="characters" autoCorrect={false} placeholder="LIVE"
            placeholderTextColor={colors.mutedForeground} style={[s.input, { color: colors.foreground, borderColor: colors.border, marginTop: 8 }]} />
          <View style={s.btnRow}>
            <Btn label="Go live" icon="flash" tone="danger" disabled={busy !== null || liveConfirm.trim() !== 'LIVE'}
              onPress={() => void run('crypto-live', async () => { await api('/cryptobot/settings', 'PATCH', { mode: 'live', confirm: 'LIVE' }); setLiveConfirm(null); })} />
            <Btn label="Cancel" onPress={() => setLiveConfirm(null)} />
          </View>
        </View>
      ) : (
        <View style={s.btnRow}>
          <Btn label={st.enabled ? 'Turn bot off' : 'Turn bot on'} icon={st.enabled ? 'pause' : 'play'} tone={st.enabled ? 'default' : 'go'}
            disabled={busy !== null || (!st.enabled && live && !data.server.liveAllowed)} onPress={() => void save({ enabled: !st.enabled })} />
          {live ? (
            <Btn label="Back to paper" icon="document-text-outline" disabled={busy !== null} onPress={() => void save({ mode: 'paper' })} />
          ) : (
            <Btn label="Go live…" icon="flash-outline" tone="danger" disabled={busy !== null || !st.walletConnected || !data.server.liveAllowed} onPress={() => setLiveConfirm('')} />
          )}
          {data.open.length ? (
            <Btn label={armed === 'crypto-closeall' ? 'Tap again: sell all' : 'Stop & sell all'} icon="hand-left-outline" tone="danger" disabled={busy !== null}
              onPress={() => confirmTap('crypto-closeall', () => api('/cryptobot/close-all', 'POST'))} />
          ) : null}
          {st.haltedReason ? <Btn label="Clear halt" icon="refresh" disabled={busy !== null} onPress={() => void run('crypto-halt', () => api('/cryptobot/clear-halt', 'POST'))} /> : null}
        </View>
      )}
      {!live && (!st.walletConnected || !data.server.liveAllowed) ? (
        <Text style={[s.small, { color: colors.mutedForeground }]}>
          Live needs {[!st.walletConnected ? 'a bot wallet (below)' : null, !data.server.liveAllowed ? 'CRYPTO_ALLOW_LIVE=true in Railway' : null].filter(Boolean).join(' and ')}. Paper trades use live prices and real pool math.
        </Text>
      ) : null}

      <View style={[s.btnRow, { marginTop: 6 }]}>
        <Toggle label="New launches" on={st.newLaunches} onPress={() => void save({ newLaunches: !st.newLaunches })} />
        <Toggle label="Graduated / trending" on={st.trending} onPress={() => void save({ trending: !st.trending })} />
      </View>

      <Text style={[s.section, { color: colors.mutedForeground }]}>OPEN POSITIONS ({data.open.length})</Text>
      {data.open.length === 0 ? <Text style={[s.small, { color: colors.mutedForeground }]}>None.</Text> : null}
      {data.open.map((p) => (
        <View key={p.id} style={[s.subCard, { borderColor: p.mode === 'live' ? ORANGE : colors.border }]}>
          <View style={s.rowBetween}>
            <Pressable onPress={() => void Linking.openURL(p.links.dexscreener)} style={{ flex: 1 }}>
              <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13 }]} numberOfLines={1}>
                {p.symbol} <Text style={{ color: colors.mutedForeground, fontFamily: 'Inter_400Regular' }}>{p.name}</Text>
              </Text>
            </Pressable>
            <Text style={{ color: tone(p.pnlSol), fontFamily: 'Inter_700Bold' }}>{sol(p.pnlSol, 4)} ({p.pnlPct >= 0 ? '+' : ''}{p.pnlPct.toFixed(1)}%)</Text>
          </View>
          <Text style={[s.small, { color: colors.mutedForeground, marginTop: 2 }]}>
            {p.strategy === 'new_launch' ? 'New launch' : 'Trending'} · {p.venue === 'curve' ? 'bonding curve' : 'PumpSwap/AMM'} · in {p.entrySol.toFixed(3)} SOL at {px(p.entryPriceSol)} → {px(p.lastPriceSol)}
            {p.tp1Done ? ' · half sold' : ''}{p.pnlUsd !== null ? ` · ${p.pnlUsd >= 0 ? '+' : '−'}$${Math.abs(p.pnlUsd).toFixed(2)}` : ''} · opened {fmtTime(p.openedAt)}
          </Text>
          <View style={s.btnRow}>
            <Btn label={armed === `cclose-${p.id}` ? 'Tap again to sell' : 'Sell now'} icon="exit-outline" tone="danger" disabled={busy !== null}
              onPress={() => confirmTap(`cclose-${p.id}`, () => api(`/cryptobot/positions/${p.id}/close`, 'POST'))} />
            <Btn label="pump.fun" icon="open-outline" onPress={() => void Linking.openURL(p.links.pumpfun)} />
          </View>
        </View>
      ))}

      <Pressable onPress={() => setShowClosed((v) => !v)} style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 14 }}>
        <Text style={[s.section, { color: colors.mutedForeground, marginTop: 0 }]}>CLOSED ({data.closed.length} recent)</Text>
        <Ionicons name={showClosed ? 'chevron-up' : 'chevron-down'} size={14} color={colors.mutedForeground} />
      </Pressable>
      {showClosed
        ? data.closed.map((p) => (
            <View key={p.id} style={[s.rowBetween, { paddingVertical: 5, borderBottomWidth: 1, borderBottomColor: colors.border }]}>
              <Text style={[s.small, { color: colors.foreground, flex: 1 }]} numberOfLines={1}>
                {p.symbol} · {p.strategy === 'new_launch' ? 'launch' : 'trending'} · {p.exitReason ?? ''}
              </Text>
              <Text style={[s.small, { color: tone(p.pnlSol), fontFamily: 'Inter_700Bold' }]}>{sol(p.pnlSol, 4)} ({p.pnlPct.toFixed(0)}%)</Text>
            </View>
          ))
        : null}

      <Text style={[s.section, { color: colors.mutedForeground }]}>WHAT THE SPECIALIST DID LATELY</Text>
      {data.scanner.lastCandidates.length === 0 ? (
        <Text style={[s.small, { color: colors.mutedForeground }]}>No candidate has passed the rules yet. Most tokens don't.</Text>
      ) : (
        data.scanner.lastCandidates.slice(0, 8).map((c) => (
          <Text key={`${c.mint}-${c.at}`} style={[s.small, { color: c.ok ? GREEN : colors.mutedForeground }]} numberOfLines={2}>
            {c.ok ? '✓' : '✕'} {c.symbol} ({c.strategy === 'new_launch' ? 'launch' : 'trending'}): {c.note}
          </Text>
        ))
      )}

      <Pressable onPress={() => {
        if (!showSettings) setForm(Object.fromEntries(FIELDS.map((f) => [f.key, String(st[f.key] ?? '')])));
        setShowSettings((v) => !v);
      }} style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 14 }}>
        <Text style={[s.section, { color: colors.mutedForeground, marginTop: 0 }]}>RISK SETTINGS & WALLET</Text>
        <Ionicons name={showSettings ? 'chevron-up' : 'chevron-down'} size={14} color={colors.mutedForeground} />
      </Pressable>
      {showSettings ? (
        <>
          {FIELDS.map((f) => (
            <Field key={f.key} label={f.label} hint={f.hint} value={form[f.key] ?? ''} numeric onChange={(v) => setForm((p) => ({ ...p, [f.key]: v }))} />
          ))}
          {data.solUsd ? (
            <Text style={[s.small, { color: colors.mutedForeground }]}>
              At ${data.solUsd.toFixed(0)}/SOL: {form.tradeSizeSol || st.tradeSizeSol} SOL per trade ≈ ${(Number(form.tradeSizeSol || st.tradeSizeSol) * data.solUsd).toFixed(0)}; a launch stop (−25%) loses ≈ ${(Number(form.tradeSizeSol || st.tradeSizeSol) * data.solUsd * 0.25).toFixed(0)}; the daily limit stops after ≈ ${(Number(form.maxDailyLossSol || st.maxDailyLossSol) * data.solUsd).toFixed(0)}.
            </Text>
          ) : null}
          <View style={s.btnRow}>
            <Btn label={busy === 'crypto-save' ? 'Saving…' : 'Save settings'} icon="save-outline" disabled={busy !== null}
              onPress={() => void save(Object.fromEntries(Object.entries(form).map(([k, v]) => [k, Number(v)])))} />
            {!live ? (
              <Btn label={armed === 'crypto-reset' ? 'Tap again: wipe paper trades' : 'Reset paper account'} icon="refresh-outline" disabled={busy !== null}
                onPress={() => confirmTap('crypto-reset', () => api('/cryptobot/paper/reset', 'POST'))} />
            ) : null}
          </View>

          <Text style={[s.section, { color: colors.mutedForeground }]}>BOT WALLET</Text>
          {st.walletConnected ? (
            <>
              <Text style={[s.small, { color: colors.foreground }]} selectable>{st.walletPublicKey}</Text>
              <Text style={[s.small, { color: colors.mutedForeground }]}>
                Balance {data.balances.liveSol === null ? '—' : `${data.balances.liveSol.toFixed(4)} SOL`} · send SOL to this address to fund the bot. RPC: {data.server.rpcHost}{data.server.customRpc ? '' : ' (public; set SOLANA_RPC_URL to a paid endpoint before going live)'}
              </Text>
              <View style={s.btnRow}>
                <Btn label={armed === 'crypto-wallet-del' ? 'Tap again to remove' : 'Remove wallet'} icon="trash-outline" tone="danger" disabled={busy !== null}
                  onPress={() => confirmTap('crypto-wallet-del', () => api('/cryptobot/wallet', 'DELETE'))} />
              </View>
            </>
          ) : (
            <>
              <Text style={[s.small, { color: colors.mutedForeground }]}>
                Create a NEW Solana wallet just for the bot (in Phantom or Solflare), export its private key, and paste it here. Only fund it with what the bot may trade. The key is encrypted on the server and never shown again.
              </Text>
              <Field label="Bot wallet private key" hint="base58 or [..] array" value={secret} secure onChange={setSecret} />
              <View style={s.btnRow}>
                <Btn label={busy === 'crypto-wallet' ? 'Checking…' : 'Connect wallet'} icon="wallet-outline" disabled={busy !== null || secret.trim().length < 40}
                  onPress={() => void run('crypto-wallet', async () => { await api('/cryptobot/wallet', 'POST', { secret }); setSecret(''); })} />
              </View>
            </>
          )}
        </>
      ) : null}

      <Text style={[s.section, { color: colors.mutedForeground }]}>ACTIVITY</Text>
      {data.events.slice(0, 10).map((e) => (
        <Text key={e.id} style={[s.small, { color: e.kind === 'buy' || e.kind === 'sell' ? colors.foreground : colors.mutedForeground, marginBottom: 3 }]} numberOfLines={3}>
          {fmtTime(e.createdAt)} · {e.message}
        </Text>
      ))}
    </Card>
  );
}

function Metric({ label, value, color }: { label: string; value: string; color?: string }) {
  const colors = useColors();
  return (
    <View style={{ flex: 1, minWidth: 95 }}>
      <Text style={[s.small, { color: colors.mutedForeground }]}>{label}</Text>
      <Text style={{ color: color ?? colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 14 }}>{value}</Text>
    </View>
  );
}

function Row({ icon, ok, text }: { icon: React.ComponentProps<typeof Ionicons>['name']; ok: boolean; text: string }) {
  const colors = useColors();
  return (
    <View style={{ flexDirection: 'row', gap: 6, alignItems: 'flex-start', marginTop: 3 }}>
      <Ionicons name={icon} size={14} color={ok ? GREEN : ORANGE} style={{ marginTop: 1 }} />
      <Text style={[s.small, { color: colors.foreground, flex: 1 }]}>{text}</Text>
    </View>
  );
}

function Toggle({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) {
  const colors = useColors();
  return (
    <Pressable onPress={onPress} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }} accessibilityRole="switch" accessibilityState={{ checked: on }}>
      <Ionicons name={on ? 'checkbox' : 'square-outline'} size={16} color={colors.primary} />
      <Text style={[s.small, { color: colors.foreground }]}>{label}</Text>
    </Pressable>
  );
}
