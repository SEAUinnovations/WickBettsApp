// Ticker logos for the bot watchlist (picker, Bot World). Company logos come
// from a public logo CDN by ticker; when one is missing the tile shows the
// ticker's letters on a color picked from the ticker, so every tile still reads.
import React, { useState } from 'react';
import { Image, Text, View } from 'react-native';

/** Logo image for a ticker (index symbols use the ETF that tracks them). */
export function tickerLogoUrl(ticker: string): string {
  const t = ticker === 'SPX' ? 'SPY' : ticker === 'NDX' ? 'QQQ' : ticker;
  return `https://financialmodelingprep.com/image-stock/${encodeURIComponent(t)}.png`;
}

const PALETTE = ['#2563EB', '#7C3AED', '#DB2777', '#EA580C', '#16A34A', '#0891B2', '#CA8A04', '#DC2626', '#4F46E5', '#0D9488'];
/** Stable color for a ticker's fallback badge. */
export function tickerColor(ticker: string): string {
  let h = 0;
  for (const ch of ticker) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length]!;
}

export function TickerLogo({ ticker, size = 36, dim = false }: { ticker: string; size?: number; dim?: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        overflow: 'hidden',
        backgroundColor: failed ? tickerColor(ticker) : '#FFFFFF',
        alignItems: 'center',
        justifyContent: 'center',
        opacity: dim ? 0.45 : 1,
      }}
    >
      {failed ? (
        <Text style={{ color: '#fff', fontFamily: 'Inter_700Bold', fontSize: Math.max(9, size * (ticker.length > 3 ? 0.26 : 0.34)) }} numberOfLines={1}>
          {ticker.slice(0, 4)}
        </Text>
      ) : (
        <Image source={{ uri: tickerLogoUrl(ticker) }} onError={() => setFailed(true)} style={{ width: size * 0.78, height: size * 0.78 }} resizeMode="contain" />
      )}
    </View>
  );
}

// Tiny bus: the picker tells Bot World when the list changed, so it redraws at once.
type Listener = () => void;
const listeners = new Set<Listener>();
export const watchlistBus = {
  emit: () => listeners.forEach((l) => l()),
  on: (l: Listener) => {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
};
