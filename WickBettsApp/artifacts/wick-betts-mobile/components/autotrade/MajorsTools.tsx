// Majors: pilot settings and the testing tools from the test plan.
//   - Pilot settings: risk % per trade and most majors open at once
//   - Test trade (paper only): open a small position to test stops, break-even,
//     the 4h trail, alerts and the close buttons; never counts in the record
//   - Live smoke test: swap a few dollars of USDC to SOL and back, report cost
//   - Live vs paper twins: each live majors trade next to its paper copy
import React, { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { Btn, Field, GREEN, ORANGE, s, type Api, type Run } from './shared';

const COINS = ['BTC', 'ETH', 'SOL', 'BONK', 'WIF', 'JTO', 'RAY', 'PYTH', 'RENDER'] as const;

interface SmokeReport { ok: boolean; usdcIn: number; usdcBack: number; costUsdc: number; costPct: number; buySlippagePct: number | null; sellSlippagePct: number | null; signatures: string[]; verdict: string }
interface Twins { pairs: Array<{ coin: string; liveR: number | null; paperR: number | null; entryGapPct: number | null; liveExit: string | null; paperExit: string | null; openedAt: string }>; avgGapR: number | null }

export function MajorsTools({ settings, live, liveAllowed, mfaEnabled, api, run, busy }: {
  settings: { majorsRiskPct?: number; majorsMaxOpen?: number };
  live: boolean;
  liveAllowed: boolean;
  mfaEnabled: boolean;
  api: Api;
  run: Run;
  busy: string | null;
}) {
  const colors = useColors();
  const [risk, setRisk] = useState(String(settings.majorsRiskPct ?? 1));
  const [maxOpen, setMaxOpen] = useState(String(settings.majorsMaxOpen ?? 4));
  const [coin, setCoin] = useState<(typeof COINS)[number]>('BTC');
  const [stopPct, setStopPct] = useState('');
  const [note, setNote] = useState('');
  const [usd, setUsd] = useState('5');
  const [confirm, setConfirm] = useState('');
  const [mfa, setMfa] = useState('');
  const [smoke, setSmoke] = useState<SmokeReport | null>(null);
  const [twins, setTwins] = useState<Twins | null>(null);

  useEffect(() => {
    if (live) void api<Twins>('/cryptobot/majors/twins').then(setTwins).catch(() => setTwins(null));
  }, [live, api]);

  return (
    <View style={{ gap: 10 }}>
      <Text style={[s.fieldLabel, { color: colors.mutedForeground }]}>PILOT SETTINGS</Text>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Backtested at 1% risk and 4 open. Start a live pilot at 0.25% and 1 open, then step up every 20 clean trades.
      </Text>
      <View style={s.btnRow}>
        <View style={{ flex: 1 }}><Field label="Risk per trade (%)" value={risk} onChange={setRisk} numeric help="0.1–2" /></View>
        <View style={{ flex: 1 }}><Field label="Majors open at once" value={maxOpen} onChange={setMaxOpen} numeric help="1–4" /></View>
      </View>
      <Btn label="Save pilot settings" icon="checkmark" disabled={busy !== null}
        onPress={() => void run('majors-pilot', () => api('/cryptobot/settings', 'PATCH', { majorsRiskPct: Number(risk), majorsMaxOpen: Number(maxOpen) }))} />

      <Text style={[s.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>TEST TRADE (PAPER)</Text>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Opens 0.05 SOL of a coin at the live price so you can watch the stop, break-even, the 4h trail, alerts and Close work. Never counts toward the record. Leave the stop empty for the normal 3 × ATR stop, or set a tight one (e.g. 0.5%) to see a stop fire.
      </Text>
      <View style={[s.btnRow, { flexWrap: 'wrap' }]}>
        {COINS.map((c) => (
          <Btn key={c} label={c} tone={coin === c ? 'go' : 'default'} onPress={() => setCoin(c)} />
        ))}
      </View>
      <Field label="Test stop % (optional)" value={stopPct} onChange={setStopPct} numeric placeholder="normal stop" />
      <Btn label={live ? 'Paper only: switch Crypto to DEMO' : `Open test trade: ${coin}`} icon="flask-outline" disabled={busy !== null || live}
        onPress={() =>
          void run('majors-test', async () => {
            const r = await api<{ position: { symbol: string; entryUsd: number; stopUsd: number | null } }>('/cryptobot/majors/test-trade', 'POST', { coin, stopPct: stopPct.trim() ? Number(stopPct) : null });
            setNote(`Opened ${r.position.symbol} at $${r.position.entryUsd.toPrecision(6)}, stop $${r.position.stopUsd?.toPrecision(6) ?? '?'}. Watch it under open positions.`);
          })
        } />
      {note ? <Text style={[s.small, { color: GREEN }]}>{note}</Text> : null}

      <Text style={[s.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>LIVE SMOKE TEST (REAL MONEY)</Text>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Swaps ${usd || '5'} of USDC to SOL and straight back from the bot wallet through Jupiter, then reports both fills, the cost and the slippage against Coinbase. Needs USDC in the wallet and CRYPTO_ALLOW_LIVE=true; it doesn't need Crypto switched to LIVE.
      </Text>
      {!liveAllowed ? <Text style={[s.small, { color: ORANGE }]}>CRYPTO_ALLOW_LIVE is off on the server, so this is locked.</Text> : null}
      <View style={s.btnRow}>
        <View style={{ flex: 1 }}><Field label="Amount ($)" value={usd} onChange={setUsd} numeric help="2–10" /></View>
        <View style={{ flex: 1 }}><Field label='Type "SMOKE"' value={confirm} onChange={setConfirm} placeholder="SMOKE" /></View>
      </View>
      {mfaEnabled ? <Field label="Authenticator code" value={mfa} onChange={setMfa} numeric placeholder="123456" /> : null}
      <Btn label="Run smoke test" icon="swap-horizontal" tone="danger" disabled={busy !== null || !liveAllowed || confirm !== 'SMOKE'}
        onPress={() =>
          void run('majors-smoke', async () => {
            setSmoke(null);
            setSmoke(await api<SmokeReport>('/cryptobot/smoke-test', 'POST', { usd: Number(usd), confirm, mfaCode: mfa }));
            setConfirm('');
            setMfa('');
          })
        } />
      {smoke ? (
        <View style={[s.subCard, { borderColor: smoke.ok ? GREEN : ORANGE }]}>
          <Text style={[s.small, { color: smoke.ok ? GREEN : ORANGE, fontFamily: 'Inter_700Bold' }]}>{smoke.verdict}</Text>
          <Text style={[s.small, { color: colors.mutedForeground }]}>
            ${smoke.usdcIn.toFixed(2)} in → ${smoke.usdcBack.toFixed(2)} back · buy slippage {smoke.buySlippagePct ?? '?'}% · sell slippage {smoke.sellSlippagePct ?? '?'}%
          </Text>
          {smoke.signatures.map((sig) => (
            <Text key={sig} style={[s.small, { color: colors.mutedForeground }]} selectable>solscan.io/tx/{sig}</Text>
          ))}
        </View>
      ) : null}

      {live ? (
        <>
          <Text style={[s.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>LIVE VS PAPER TWINS</Text>
          {twins && twins.pairs.length ? (
            <>
              <Text style={[s.small, { color: colors.mutedForeground }]}>
                {twins.pairs.length} live trade(s) mirrored on paper{twins.avgGapR !== null ? ` · live minus paper: ${twins.avgGapR >= 0 ? '+' : ''}${twins.avgGapR.toFixed(2)}R per trade (abort past −0.05R each after 10)` : ''}
              </Text>
              {twins.pairs.slice(0, 10).map((p) => (
                <Text key={p.openedAt + p.coin} style={[s.small, { color: colors.foreground }]}>
                  {p.coin}: live {p.liveR === null ? 'open' : `${p.liveR.toFixed(2)}R`} · paper {p.paperR === null ? 'open' : `${p.paperR.toFixed(2)}R`}{p.entryGapPct !== null ? ` · entry gap ${p.entryGapPct}%` : ''}
                </Text>
              ))}
            </>
          ) : (
            <Text style={[s.small, { color: colors.mutedForeground }]}>No live majors trades yet: each one gets a paper twin on the same signal.</Text>
          )}
        </>
      ) : null}
    </View>
  );
}
