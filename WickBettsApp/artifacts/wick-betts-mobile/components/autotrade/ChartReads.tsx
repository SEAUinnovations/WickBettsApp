// AI chart reads: Claude's long / short / neutral call on each market's 4H + 1H charts (every hour of
// the sessions), with entry, stop, target and why; and "Read my screenshot" for any chart you send.
import React, { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, Text, TextInput, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { Ionicons } from '@expo/vector-icons';
import { Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { GREEN, ORANGE, fmtPrice, fmtTime, s, type Api } from './shared';

export interface ChartRead {
  id: string;
  symbol: string | null;
  source: 'agent' | 'upload';
  at: number;
  bias: 'long' | 'short' | 'neutral';
  confidence: number;
  entry: number | null;
  stop: number | null;
  target: number | null;
  rr: number | null;
  why: string[];
  invalidation: string | null;
  timeframe: string | null;
  checked: boolean;
  note: string | null;
}

/** One read: bias, confidence bar, levels, reasons. */
export function ReadRow({ r, compact }: { r: ChartRead; compact?: boolean }) {
  const colors = useColors();
  const c = r.bias === 'long' ? GREEN : r.bias === 'short' ? colors.destructive : colors.mutedForeground;
  const stale = Date.now() - r.at > 3 * 3_600_000;
  return (
    <View style={{ marginTop: 6, opacity: stale ? 0.6 : 1 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        {r.symbol ? <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 12, minWidth: 60 }}>{r.symbol}</Text> : null}
        <Text style={{ color: c, fontFamily: 'Inter_700Bold', fontSize: 12 }}>{r.bias.toUpperCase()}</Text>
        <View style={{ flex: 1, height: 5, borderRadius: 3, backgroundColor: colors.border, overflow: 'hidden' }}>
          <View style={{ width: `${Math.round(r.confidence * 100)}%`, height: 5, backgroundColor: c }} />
        </View>
        <Text style={{ color: c, fontSize: 11, fontFamily: 'Inter_700Bold' }}>{Math.round(r.confidence * 100)}%</Text>
        {r.source === 'upload' ? <Tag tone="purple">YOURS</Tag> : null}
      </View>
      {r.entry !== null ? (
        <Text style={[s.small, { color: colors.foreground }]}>
          Entry {fmtPrice(r.entry)} · stop {fmtPrice(r.stop ?? 0)} · target {fmtPrice(r.target ?? 0)} · 1:{r.rr}
          {r.timeframe ? ` · ${r.timeframe}` : ''}
        </Text>
      ) : r.bias !== 'neutral' ? <Text style={[s.small, { color: colors.mutedForeground }]}>No usable levels{r.note ? `: ${r.note}` : ''}</Text> : null}
      {(compact ? r.why.slice(0, 1) : r.why).map((w, i) => (
        <Text key={i} style={[s.small, { color: colors.mutedForeground }]} numberOfLines={compact ? 1 : 3}>• {w}</Text>
      ))}
      {!compact && r.invalidation ? <Text style={[s.small, { color: ORANGE }]}>Wrong if: {r.invalidation}</Text> : null}
      <Text style={{ color: colors.mutedForeground, fontSize: 10 }}>{fmtTime(r.at)}{stale ? ' · older than 3 h, not used' : ''}{!r.checked && r.entry !== null ? ' · levels not checked against a market' : ''}</Text>
    </View>
  );
}

export function ChartReads({ api, reads, onRead }: { api: Api; reads: ChartRead[]; onRead?: (r: ChartRead) => void }) {
  const colors = useColors();
  const [symbol, setSymbol] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [mine, setMine] = useState<ChartRead | null>(null);
  const [err, setErr] = useState('');

  const pick = async () => {
    setErr('');
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Permission needed', 'Allow photo library access to send a chart screenshot.');
      return;
    }
    const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ImagePicker.MediaTypeOptions.Images, quality: 0.8, base64: true });
    if (res.canceled || !res.assets[0]?.base64) return;
    const a = res.assets[0];
    setBusy(true);
    try {
      const r = await api<{ read: ChartRead }>('/vision/read', 'POST', { image: `data:${a.mimeType ?? 'image/jpeg'};base64,${a.base64}`, symbol: symbol.trim() || undefined, note: note.trim() || undefined });
      setMine(r.read);
      onRead?.(r.read);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Chart read failed');
    } finally {
      setBusy(false);
    }
  };

  const sorted = reads.slice().sort((a, b) => (a.bias === 'neutral' ? 1 : 0) - (b.bias === 'neutral' ? 1 : 0) || b.confidence - a.confidence);
  return (
    <View style={{ marginTop: 10 }}>
      <Text style={[s.section, { color: colors.mutedForeground, marginTop: 0 }]}>AI CHART READS · 4H + 1H, EVERY HOUR OF THE SESSIONS</Text>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Claude reads each market's chart (with the month / week volume levels drawn on) and calls long, short or neutral with an entry, stop, target and why. A read under 3 hours old counts in the setup edge; 80%+ against a trade blocks it; 70%+ with levels is sent to you as an idea.
      </Text>
      {sorted.length ? sorted.map((r) => <ReadRow key={r.id} r={r} compact />) : <Text style={[s.small, { color: colors.mutedForeground, marginTop: 6 }]}>No reads yet: the first ones come at the next session hour.</Text>}

      <View style={{ marginTop: 12, borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 10 }}>
        <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13 }}>Read my screenshot</Text>
        <Text style={[s.small, { color: colors.mutedForeground }]}>Send any chart. Name the market (e.g. NAS100) to have the levels checked against its prices and the read used by the bots.</Text>
        <View style={{ flexDirection: 'row', gap: 6, marginTop: 6 }}>
          <TextInput value={symbol} onChangeText={setSymbol} placeholder="Market (optional)" placeholderTextColor={colors.mutedForeground} autoCapitalize="characters"
            style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 6, color: colors.foreground, fontSize: 12 }} />
          <TextInput value={note} onChangeText={setNote} placeholder="Note (optional)" placeholderTextColor={colors.mutedForeground}
            style={{ flex: 2, borderWidth: 1, borderColor: colors.border, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 6, color: colors.foreground, fontSize: 12 }} />
        </View>
        <Pressable onPress={() => void pick()} disabled={busy} accessibilityRole="button"
          style={({ pressed }) => ({ marginTop: 8, flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, borderWidth: 1, borderColor: colors.primary, opacity: pressed || busy ? 0.6 : 1 })}>
          {busy ? <ActivityIndicator size="small" color={colors.primary} /> : <Ionicons name="image-outline" size={15} color={colors.primary} />}
          <Text style={{ color: colors.primary, fontFamily: 'Inter_700Bold', fontSize: 12 }}>{busy ? 'Reading the chart…' : 'Choose a screenshot'}</Text>
        </Pressable>
        {err ? <Text style={[s.small, { color: colors.destructive, marginTop: 6 }]}>{err}</Text> : null}
        {mine ? <ReadRow r={mine} /> : null}
      </View>
    </View>
  );
}
