// The one data label every chart shows (owner, Dec 16): "DELAYED" unless the viewer
// has connected their own market-data key (Your market data card), then "LIVE ·
// provider". The platform's own feeds are never advertised as the viewer's live data.
import React, { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { useMemberApi } from '@/components/members/api';

const NAMES: Record<string, string> = { twelvedata: 'Twelve Data', massive: 'Massive', alpaca: 'Alpaca', databento: 'Databento' };

export interface FeedLabel {
  live: boolean;
  label: string;
}

const DELAYED: FeedLabel = { live: false, label: 'DELAYED' };
// Shared across every chart on screen: one request, refreshed every 5 minutes.
let cached: { at: number; value: FeedLabel } | null = null;
let inflight: Promise<FeedLabel> | null = null;

/** Lets the data-key card update every badge right after a key is saved or removed. */
export function resetFeedLabel(): void {
  cached = null;
}

export function useFeedLabel(): FeedLabel {
  const api = useMemberApi();
  const [value, setValue] = useState<FeedLabel>(cached?.value ?? DELAYED);
  useEffect(() => {
    let alive = true;
    if (cached && Date.now() - cached.at < 5 * 60_000) {
      setValue(cached.value);
      return;
    }
    inflight ??= api<{ feed: { provider: string; status: string } | null }>('/members/data-feed')
      .then((j) => (j.feed && j.feed.status === 'ok' ? { live: true, label: `LIVE · ${NAMES[j.feed.provider] ?? j.feed.provider}` } : DELAYED))
      .catch(() => DELAYED)
      .then((v) => {
        cached = { at: Date.now(), value: v };
        inflight = null;
        return v;
      });
    void inflight.then((v) => {
      if (alive) setValue(v);
    });
    return () => {
      alive = false;
    };
  }, [api]);
  return value;
}

/** Small pill for a chart's corner. */
export function DataBadge({ style }: { style?: object }) {
  const f = useFeedLabel();
  return (
    <View
      style={[{ alignSelf: 'flex-start', paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, backgroundColor: f.live ? 'rgba(34,197,94,0.18)' : 'rgba(251,146,60,0.18)' }, style]}
      accessibilityLabel={f.live ? `Live data from ${f.label.replace('LIVE · ', '')}` : 'Delayed data'}>
      <Text style={{ color: f.live ? '#4ADE80' : '#FDBA74', fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 0.8 }}>{f.label}</Text>
    </View>
  );
}
