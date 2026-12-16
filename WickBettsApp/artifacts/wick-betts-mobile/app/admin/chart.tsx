// Admin chart mode: watch a bot trade in real time. Candles (broker for
// GenesisFX, GeckoTerminal for pump.fun), 20/50/100 SMA, and the entry, stop,
// targets and exits the bot documented. Flat TradingView-style view or a 3D
// panel with the bot's ashhead beside it. Polls every few seconds.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { API_BASE } from '@/lib/apiUrl';
import { Chips, ORANGE, LIVE_RED, s as ui } from '@/components/autotrade/shared';
import { CandleChart } from '@/components/autotrade/chart/CandleChart';
import { Chart3D } from '@/components/autotrade/chart/Chart3D';
import { CHART_COLORS, LEVEL_COLOR, fmtChartPrice, type ChartData, type ChartTf } from '@/components/autotrade/chart/types';
import type { Mood } from '@/components/autotrade/world3d/ashhead';
import { useAppActive } from '@/hooks/useActive';
import { fmtClock } from '@/lib/displayTime';

const SYMBOLS = ['XAUUSD', 'XAGUSD', 'NAS100', 'US30', 'SPX500', 'GBPJPY', 'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD', 'BTCUSD', 'ETHUSD', 'SOLUSD'] as const;
const ZOOMS = [40, 80, 140, 220] as const;

export default function AdminChartScreen() {
  const router = useRouter();
  const colors = useColors();
  const { getToken, user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const params = useLocalSearchParams<{ kind?: string; symbol?: string; account?: string; id?: string; tf?: string }>();
  const crypto = params.kind === 'crypto';

  const [symbol, setSymbol] = useState(String(params.symbol ?? 'XAUUSD'));
  const [tf, setTf] = useState<ChartTf>((params.tf as ChartTf) ?? (crypto ? '1m' : '15m'));
  const [view, setView] = useState<'2d' | '3d'>('2d');
  const [zoom, setZoom] = useState<number>(80);
  const [paused, setPaused] = useState(false);
  const appActive = useAppActive();
  const [data, setData] = useState<ChartData | null>(null);
  const [error, setError] = useState('');
  const [width, setWidth] = useState(360);
  const inFlight = useRef(false);

  const path = crypto
    ? `/admin/chart/crypto/${encodeURIComponent(String(params.id ?? ''))}?tf=${tf}`
    : `/admin/chart/futures?symbol=${encodeURIComponent(symbol)}&tf=${tf}${params.account ? `&account=${encodeURIComponent(String(params.account))}` : ''}`;

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const token = await getToken();
      const res = await fetch(`${API_BASE}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      const json = (await res.json().catch(() => ({}))) as ChartData & { error?: string };
      if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
      setData(json);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Chart unavailable');
    } finally {
      inFlight.current = false;
    }
  }, [getToken, path]);

  // Reload on symbol/timeframe change; poll while this screen is focused.
  useEffect(() => {
    setData(null);
    if (isAdmin) void load();
  }, [isAdmin, load]);
  useFocusEffect(
    useCallback(() => {
      if (!isAdmin || paused || !appActive) return undefined;
      const id = setInterval(() => void load(), data?.pollMs ?? 5000);
      return () => clearInterval(id);
    }, [isAdmin, paused, appActive, load, data?.pollMs]),
  );

  if (!isAdmin) {
    return (
      <View style={[styles.root, { backgroundColor: colors.background, alignItems: 'center', justifyContent: 'center' }]}>
        <Text style={{ color: colors.foreground }}>Admin only</Text>
      </View>
    );
  }

  const chartH = view === '3d' ? 380 : 340;
  const pnlUp = data?.pnlText ? !data.pnlText.startsWith('-') && !data.pnlText.startsWith('Closed') : true;
  const mood: Mood = !data?.live ? 'idle' : data.pnlText?.startsWith('-') ? 'losing' : data.pnlText?.startsWith('+') ? 'winning' : 'trading';
  const markers = data ? [...data.markers].sort((a, b) => b.t - a.t) : [];

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.topBar}>
          <Pressable onPress={() => (router.canGoBack() ? router.back() : router.replace('/admin/autotrade'))} style={styles.backButton} accessibilityRole="button" accessibilityLabel="Back">
            <Ionicons name="arrow-back" size={21} color={colors.foreground} />
          </Pressable>
          <View style={{ flex: 1 }}>
            <Text style={[styles.eyebrow, { color: colors.primary }]}>CHART MODE</Text>
            <Text style={[styles.title, { color: colors.foreground }]} numberOfLines={1}>{data?.title ?? (crypto ? 'Crypto trade' : symbol)}</Text>
            {data ? <Text style={[ui.small, { color: colors.mutedForeground }]} numberOfLines={1}>{data.subtitle}</Text> : null}
          </View>
          {data?.live ? <LiveDot /> : <Tag tone="muted">{data ? 'NO OPEN TRADE' : '…'}</Tag>}
        </View>

        {!crypto ? (
          <Chips options={[...SYMBOLS]} value={symbol} onChange={(v) => setSymbol(v)} />
        ) : null}

        <View style={[ui.rowBetween, { marginTop: 8, gap: 8 }]}>
          <View style={{ flex: 1 }}>
            <Chips options={(data?.tfs ?? (crypto ? ['1m', '5m', '15m', '1H', '4H'] : ['1m', '5m', '15m', '1H', '4H', '1D'])) as ChartTf[]} value={tf} onChange={(v) => setTf(v)} />
          </View>
        </View>

        <View style={[ui.rowBetween, { marginTop: 8 }]}>
          <View style={{ flexDirection: 'row', gap: 6 }}>
            <Seg label="Chart" icon="stats-chart" active={view === '2d'} onPress={() => setView('2d')} />
            <Seg label="3D panel" icon="cube-outline" active={view === '3d'} onPress={() => setView('3d')} />
          </View>
          <View style={{ flexDirection: 'row', gap: 6 }}>
            {view === '2d' ? (
              <>
                <Seg icon="remove" active={false} onPress={() => setZoom(ZOOMS[Math.min(ZOOMS.length - 1, ZOOMS.indexOf(zoom as (typeof ZOOMS)[number]) + 1)]!)} />
                <Seg icon="add" active={false} onPress={() => setZoom(ZOOMS[Math.max(0, ZOOMS.indexOf(zoom as (typeof ZOOMS)[number]) - 1)]!)} />
              </>
            ) : null}
            <Seg icon={paused ? 'play' : 'pause'} label={paused ? 'Paused' : 'Live'} active={!paused} onPress={() => setPaused((p) => !p)} />
          </View>
        </View>

        <Card style={{ padding: 0, overflow: 'hidden', marginTop: 10, borderColor: data?.live ? LIVE_RED : colors.border, borderWidth: 1 }}>
          <View onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)} style={{ height: chartH, backgroundColor: CHART_COLORS.bg, justifyContent: 'center' }}>
            {data && data.bars.length ? (
              view === '2d' ? (
                <CandleChart data={data} width={width} height={chartH} count={zoom} />
              ) : (
                <Chart3D data={data} width={width} height={chartH} mood={mood} crypto={crypto} />
              )
            ) : error ? (
              <Text style={{ color: ORANGE, textAlign: 'center', padding: 20 }}>{error}</Text>
            ) : (
              <ActivityIndicator color={colors.primary} />
            )}
          </View>
          {data ? (
            <View style={{ padding: 10, gap: 4 }}>
              <View style={ui.rowBetween}>
                <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 16 }}>
                  {fmtChartPrice(data.lastPrice)} <Text style={{ color: colors.mutedForeground, fontSize: 11, fontFamily: 'Inter_400Regular' }}>{data.units}</Text>
                </Text>
                {data.pnlText ? <Text style={{ color: pnlUp ? CHART_COLORS.up : CHART_COLORS.down, fontFamily: 'Inter_700Bold' }}>{data.pnlText}</Text> : null}
              </View>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
                <Legend color={CHART_COLORS.sma20} text="SMA 20" />
                <Legend color={CHART_COLORS.sma50} text="SMA 50" />
                <Legend color={CHART_COLORS.sma100} text="SMA 100" />
                <Legend color={LEVEL_COLOR.stop} text="stop" />
                <Legend color={LEVEL_COLOR.target} text="target" />
                <Legend color={LEVEL_COLOR.entry} text="entry" />
              </View>
              <Text style={[ui.small, { color: colors.mutedForeground }]}>
                {data.source} · updated {fmtClock(data.updatedAt)}{error ? ` · last refresh failed: ${error}` : ''}
              </Text>
              {data.notes.map((n, i) => (
                <Text key={i} style={[ui.small, { color: ORANGE }]}>{n}</Text>
              ))}
            </View>
          ) : null}
        </Card>

        {data && data.levels.length ? (
          <Card style={{ marginTop: 12 }}>
            <Text style={[ui.cardTitle, { color: colors.foreground }]}>Trade plan</Text>
            {data.levels.map((l, i) => (
              <View key={i} style={[ui.rowBetween, { marginTop: 4 }]}>
                <Text style={[ui.small, { color: LEVEL_COLOR[l.kind], flex: 1 }]}>{l.label}</Text>
                <Text style={[ui.small, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>{fmtChartPrice(l.price)}</Text>
              </View>
            ))}
          </Card>
        ) : null}

        {markers.length ? (
          <Card style={{ marginTop: 12 }}>
            <Text style={[ui.cardTitle, { color: colors.foreground }]}>What the bot did</Text>
            {markers.slice(0, 20).map((m, i) => (
              <View key={i} style={{ flexDirection: 'row', gap: 8, marginTop: 6, alignItems: 'flex-start' }}>
                <Ionicons
                  name={m.kind === 'entry' ? (m.side === 'long' ? 'arrow-up-circle' : 'arrow-down-circle') : m.kind === 'exit' ? 'close-circle' : 'remove-circle'}
                  size={16}
                  color={m.kind === 'entry' ? (m.side === 'long' ? CHART_COLORS.up : CHART_COLORS.down) : m.kind === 'exit' ? colors.foreground : CHART_COLORS.trail}
                />
                <View style={{ flex: 1 }}>
                  <Text style={[ui.small, { color: colors.foreground }]}>{m.label}</Text>
                  <Text style={[ui.small, { color: colors.mutedForeground }]}>{new Date(m.t).toLocaleString()} · {fmtChartPrice(m.price)}</Text>
                </View>
              </View>
            ))}
          </Card>
        ) : null}
      </ScrollView>
    </View>
  );
}

function Seg({ label, icon, active, onPress }: { label?: string; icon: React.ComponentProps<typeof Ionicons>['name']; active: boolean; onPress: () => void }) {
  const colors = useColors();
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10, borderWidth: 1, borderColor: active ? colors.primary : colors.border, backgroundColor: active ? `${colors.primary}22` : 'transparent' }}>
      <Ionicons name={icon} size={14} color={active ? colors.primary : colors.mutedForeground} />
      {label ? <Text style={{ color: active ? colors.primary : colors.mutedForeground, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>{label}</Text> : null}
    </Pressable>
  );
}

function LiveDot() {
  const [on, setOn] = useState(true);
  useEffect(() => {
    const id = setInterval(() => setOn((v) => !v), 700);
    return () => clearInterval(id);
  }, []);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 10, borderWidth: 1, borderColor: CHART_COLORS.down }}>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: CHART_COLORS.down, opacity: on ? 1 : 0.25 }} />
      <Text style={{ color: CHART_COLORS.down, fontSize: 11, fontFamily: 'Inter_700Bold' }}>LIVE TRADE</Text>
    </View>
  );
}

function Legend({ color, text }: { color: string; text: string }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
      <View style={{ width: 10, height: 3, borderRadius: 2, backgroundColor: color }} />
      <Text style={{ color: '#94A3B8', fontSize: 10 }}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: 16, paddingTop: 56, paddingBottom: 60 },
  topBar: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 },
  backButton: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  eyebrow: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1 },
  title: { fontSize: 20, fontFamily: 'Inter_700Bold' },
});
