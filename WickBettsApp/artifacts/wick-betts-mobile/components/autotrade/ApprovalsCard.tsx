// LIVE trades waiting for your approval (server: tradeApprovals.ts). A proven lane
// that wins under 40% of the time asks before a live entry; the order goes in only
// on Approve, after a fresh price check. No answer before the timer runs out =
// skipped. Hidden when nothing is pending or recent.
import React, { useCallback, useEffect, useState } from 'react';
import { Image, Text, View } from 'react-native';
import { Card } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { fmtClock } from '@/lib/displayTime';
import { Btn, GREEN, s, type Api } from './shared';

interface PendingTrade {
  id: string;
  bot: 'genesisfx' | 'tradovate';
  accountLabel: string;
  symbol: string;
  side: 'buy' | 'sell';
  size: number;
  entry: number;
  stop: number;
  target: number;
  riskAmount: number;
  currency: string;
  lane: string;
  laneWinRate: number;
  laneAvgR: number | null;
  edgeP: number | null;
  edgeEv: number | null;
  why: string;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'placed' | 'skipped' | 'expired' | 'failed';
  result?: string;
  hasChart?: boolean;
}

const RED = '#EF4444';
const r2 = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}R`;

export function ApprovalsCard({ api }: { api: Api }) {
  const colors = useColors();
  const [rows, setRows] = useState<PendingTrade[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [now, setNow] = useState(Date.now());
  // Chart snapshots taken when the bot asked, by request id (data URIs).
  const [charts, setCharts] = useState<Record<string, string>>({});

  const load = useCallback(() => {
    api<{ approvals: PendingTrade[] }>('/approvals').then((j) => setRows(j.approvals)).catch((e) => setErr((e as Error).message));
  }, [api]);
  useEffect(() => {
    load();
    const poll = setInterval(load, 10_000);
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [load]);

  const act = async (id: string, what: 'approve' | 'skip') => {
    setBusy(id);
    setErr('');
    try {
      await api(`/approvals/${id}/${what}`, 'POST');
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
      load();
    }
  };

  const pending = rows.filter((r) => r.status === 'pending' && r.expiresAt > now);
  useEffect(() => {
    for (const r of rows) {
      if (r.status !== 'pending' || !r.hasChart || charts[r.id]) continue;
      api<{ uri: string }>(`/approvals/${r.id}/chart`)
        .then((j) => setCharts((m) => ({ ...m, [r.id]: j.uri })))
        .catch(() => {});
    }
  }, [rows, api, charts]);
  const recent = rows.filter((r) => r.status !== 'pending' || r.expiresAt <= now).slice(0, 4);
  if (!pending.length && !recent.length) return null;

  return (
    <Card style={{ marginBottom: 14, borderColor: pending.length ? '#FACC15' : colors.border, borderWidth: pending.length ? 1.5 : 1 }}>
      <Text style={[s.cardTitle, { color: colors.foreground }]}>
        {pending.length ? `${pending.length} LIVE trade${pending.length === 1 ? '' : 's'} waiting for you` : 'Approvals'}
      </Text>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        These lanes are proven and the equation says take it, but they win under 40% of the time, so live asks first. Approve places it after a fresh price check; no answer = skipped.
      </Text>
      {pending.map((r) => {
        const left = Math.max(0, Math.round((r.expiresAt - now) / 1000));
        return (
          <View key={r.id} style={[s.subCard, { borderColor: colors.border }]}>
            <Text style={{ color: r.side === 'buy' ? GREEN : RED, fontFamily: 'Inter_700Bold', fontSize: 14 }}>
              {r.side === 'buy' ? '▲ BUY' : '▼ SELL'} {r.size} {r.symbol} · {r.accountLabel}
            </Text>
            <Text style={[s.small, { color: colors.foreground }]}>
              Entry ~{r.entry} · stop {r.stop} · target {r.target} · risking {r.riskAmount.toFixed(2)} {r.currency}
            </Text>
            <Text style={[s.small, { color: colors.mutedForeground }]}>
              {r.lane}: {Math.round(r.laneWinRate * 100)}% wins{r.laneAvgR !== null ? `, ${r2(r.laneAvgR)} a trade` : ''}
              {r.edgeP !== null ? ` · equation ${Math.round(r.edgeP * 100)}% odds${r.edgeEv !== null ? `, EV ${r2(r.edgeEv)}` : ''}` : ''}
            </Text>
            <Text style={[s.small, { color: colors.mutedForeground }]}>{r.why}</Text>
            {charts[r.id] ? (
              <Image source={{ uri: charts[r.id] }} style={{ width: '100%', aspectRatio: 1100 / 600, marginTop: 8, borderRadius: 6 }} resizeMode="contain" accessibilityLabel={`${r.symbol} chart with the planned entry, stop and target`} />
            ) : null}
            <Text style={[s.small, { color: left < 120 ? '#FDBA74' : colors.mutedForeground, marginTop: 2 }]}>
              {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')} left (asked {fmtClock(r.createdAt)})
            </Text>
            <View style={s.btnRow}>
              <Btn label={busy === r.id ? 'Placing…' : 'Approve'} icon="checkmark-circle-outline" tone="go" disabled={busy !== null} onPress={() => void act(r.id, 'approve')} />
              <Btn label="Skip" icon="close-circle-outline" disabled={busy !== null} onPress={() => void act(r.id, 'skip')} />
            </View>
          </View>
        );
      })}
      {recent.length ? <Text style={[s.section, { color: colors.mutedForeground }]}>RECENT</Text> : null}
      {recent.map((r) => (
        <Text key={r.id} style={[s.small, { color: r.status === 'placed' ? GREEN : r.status === 'failed' ? RED : colors.mutedForeground }]}>
          {fmtClock(r.createdAt)} · {r.side === 'buy' ? '▲' : '▼'} {r.symbol}: {r.status === 'pending' ? 'expired' : r.status}{r.result ? `: ${r.result}` : ''}
        </Text>
      ))}
      {err ? <Text style={[s.small, { color: RED, marginTop: 6 }]}>{err}</Text> : null}
    </Card>
  );
}
