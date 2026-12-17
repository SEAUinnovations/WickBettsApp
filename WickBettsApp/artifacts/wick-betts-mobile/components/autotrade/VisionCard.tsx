// Vision chart agent: Claude reads each market's daily and 4H charts, the server
// checks every pattern against the candles, and draws the confirmed ones back over
// the chart. Ideas are suggestions; the bots only use the bias (and won't trade
// against a confirmed daily / 4H pattern).
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Image, Pressable, Text, View } from 'react-native';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { Btn, GREEN, fmtTime, s, type Api, type Run } from './shared';
import { ChartReads, type ChartRead } from './ChartReads';

interface Check { label: string; ok: boolean }
interface Pattern {
  id: string; tf: '1D' | '4H'; name: string; side: 'buy' | 'sell'; status: 'confirmed' | 'watch' | 'rejected';
  entry: number; stop: number; target: number; rr: number; prob: { p: number; priorSource: string }; checks: Check[]; why: string;
}
interface Chart { id: string; symbol: string; tf: '1D' | '4H'; createdAt: string; patterns: Pattern[]; bias: { side: 'buy' | 'sell' | null; score: number } }
interface BookRow {
  name: string; bias: string; confirm: string; target: string; invalidation: string;
  stats: Record<'1D' | '4H', { p: number; priorSource: string; history: { n: number }; live: { n: number; wins: number }; edge: number | null }>;
}
interface VisionData {
  status: { enabled: boolean; running: boolean; lastRunAt: number; lastMode: string | null; confirmed: number; lastError: string | null; model: string };
  charts: Chart[];
  book: BookRow[];
  reads?: ChartRead[];
}

const RED = '#EF4444';
const pct = (p: number) => `${Math.round(p * 100)}%`;
const px = (x: number) => (Math.abs(x) >= 1000 ? x.toFixed(1) : Math.abs(x) >= 10 ? x.toFixed(2) : x.toPrecision(5));

export function VisionCard({ api, busy, run }: { api: Api; busy: string | null; run: Run }) {
  const colors = useColors();
  const [data, setData] = useState<VisionData | null>(null);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [images, setImages] = useState<Record<string, string>>({});
  const [showBook, setShowBook] = useState(false);
  const load = useCallback(() => {
    api<VisionData>('/vision').then(setData).catch((e) => setErr((e as Error).message));
  }, [api]);
  useEffect(load, [load]);

  const toggle = async (id: string) => {
    if (open === id) return setOpen(null);
    setOpen(id);
    if (!images[id]) {
      try {
        const j = await api<{ uri: string }>(`/vision/image/${id}/base64`);
        setImages((m) => ({ ...m, [id]: j.uri }));
      } catch (e) {
        setErr((e as Error).message);
      }
    }
  };

  // Markets with something to show first: confirmed, then watched.
  const rank = (c: Chart) => (c.patterns.some((p) => p.status === 'confirmed') ? 0 : c.patterns.some((p) => p.status === 'watch') ? 1 : 2);
  const charts = (data?.charts ?? []).slice().sort((a, b) => rank(a) - rank(b) || a.symbol.localeCompare(b.symbol) || a.tf.localeCompare(b.tf));
  const st = data?.status;

  return (
    <Card style={{ marginBottom: 14 }}>
      <View style={s.rowBetween}>
        <Text style={[s.cardTitle, { color: colors.foreground }]}>Vision agent · chart reads & patterns</Text>
        {st?.lastRunAt ? <Tag tone="muted">{fmtTime(st.lastRunAt)}</Tag> : <Tag tone="muted">NOT RUN</Tag>}
      </View>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Claude reads each market's chart after every 4H close (daily + 4H after the daily close). Every pattern is checked against the real candles: anchors must sit on candles, the breakout must be a real close, the bot's own detector or the price-action/order-flow/volume edge must agree, the other timeframe must not disagree, and the pattern's measured odds must be 50%+. Confirmed patterns feed the edge equation, and the bots won't trade against them.
      </Text>
      {st && !st.enabled ? <Text style={[s.small, { color: '#FDBA74', marginTop: 6 }]}>Off: ANTHROPIC_API_KEY not set or VISION_ENABLED=false.</Text> : null}
      {st?.lastError ? <Text style={[s.small, { color: '#FDBA74', marginTop: 6 }]}>Last run: {st.lastError}</Text> : null}
      {!data && !err ? <ActivityIndicator style={{ marginTop: 10 }} /> : null}
      {data ? <ChartReads api={api} reads={data.reads ?? []} onRead={() => load()} /> : null}

      {charts.map((c) => {
        const shown = c.patterns.filter((p) => p.status !== 'rejected');
        const key = c.id;
        return (
          <Pressable key={key} onPress={() => void toggle(key)} style={[s.subCard, { borderColor: colors.border }]}>
            <View style={s.rowBetween}>
              <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13 }}>{c.symbol} · {c.tf === '1D' ? 'Daily' : '4H'}</Text>
              <Tag tone={c.bias.side === 'buy' ? 'green' : c.bias.side === 'sell' ? 'orange' : 'muted'}>{c.bias.side === 'buy' ? 'LONG BIAS' : c.bias.side === 'sell' ? 'SHORT BIAS' : 'NO BIAS'}</Tag>
            </View>
            {shown.length === 0 ? (
              <Text style={[s.small, { color: colors.mutedForeground }]}>No pattern that held up.</Text>
            ) : shown.map((p) => (
              <View key={p.id} style={{ marginTop: 4 }}>
                <Text style={{ color: p.status === 'confirmed' ? (p.side === 'buy' ? GREEN : RED) : colors.foreground, fontSize: 12, fontFamily: 'Inter_700Bold' }}>
                  {p.name} {p.side === 'buy' ? '▲' : '▼'} {p.status.toUpperCase()} · {pct(p.prob.p)} odds · 1:{p.rr.toFixed(1)}
                </Text>
                <Text style={[s.small, { color: colors.mutedForeground }]}>
                  {p.status === 'confirmed' ? 'Entry' : 'Breakout'} {px(p.entry)} · stop {px(p.stop)} · target {px(p.target)}
                </Text>
                {open === key ? (
                  <>
                    {p.why ? <Text style={[s.small, { color: colors.foreground, marginTop: 2 }]}>{p.why}</Text> : null}
                    {p.checks.map((k) => (
                      <Text key={k.label} style={[s.small, { color: k.ok ? GREEN : colors.mutedForeground }]}>{k.ok ? '✓' : '✗'} {k.label}</Text>
                    ))}
                  </>
                ) : null}
              </View>
            ))}
            {open === key ? (
              images[key]
                ? <Image source={{ uri: images[key] }} style={{ width: '100%', aspectRatio: 1100 / 600, marginTop: 8, borderRadius: 6 }} resizeMode="contain" />
                : <ActivityIndicator style={{ marginTop: 8 }} />
            ) : (
              <Text style={[s.small, { color: colors.primary, marginTop: 4 }]}>Tap to see the drawn chart</Text>
            )}
          </Pressable>
        );
      })}

      {data ? (
        <Pressable onPress={() => setShowBook((v) => !v)}>
          <Text style={[s.section, { color: colors.mutedForeground }]}>PATTERN BOOK · ODDS OF TARGET BEFORE STOP {showBook ? '▾' : '▸'}</Text>
        </Pressable>
      ) : null}
      {showBook && data ? data.book.map((b) => (
        <View key={b.name} style={{ marginBottom: 8 }}>
          <Text style={{ color: colors.foreground, fontSize: 12, fontFamily: 'Inter_700Bold' }}>{b.name} · {b.bias}</Text>
          <Text style={[s.small, { color: colors.mutedForeground }]}>
            Daily {pct(b.stats['1D'].p)} ({b.stats['1D'].history.n} replayed, {b.stats['1D'].live.wins}/{b.stats['1D'].live.n} live) · 4H {pct(b.stats['4H'].p)} ({b.stats['4H'].history.n} replayed, {b.stats['4H'].live.wins}/{b.stats['4H'].live.n} live)
            {b.stats['1D'].edge !== null ? ` · edge vs plain candles ${b.stats['1D'].edge >= 0 ? '+' : ''}${Math.round(b.stats['1D'].edge * 100)} pts` : ''}
          </Text>
          <Text style={[s.small, { color: colors.mutedForeground }]}>Confirm: {b.confirm} Target: {b.target} Invalid: {b.invalidation}</Text>
          <Text style={[s.small, { color: colors.mutedForeground, fontStyle: 'italic' }]}>Starting odds: {b.stats['1D'].priorSource}</Text>
        </View>
      )) : null}

      {err ? <Text style={[s.small, { color: RED, marginTop: 6 }]}>{err}</Text> : null}
      <View style={s.btnRow}>
        <Btn label={busy === 'vision' || st?.running ? 'Reading charts… (a few minutes)' : 'Read all charts now'} icon="eye-outline" disabled={busy !== null || !!st?.running}
          onPress={() => void run('vision', async () => { await api('/vision/run', 'POST'); setTimeout(load, 4000); })} />
        <Btn label="Refresh" icon="refresh" disabled={busy !== null} onPress={load} />
      </View>
    </Card>
  );
}
