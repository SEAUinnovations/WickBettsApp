// Pure helpers for the SPX fallback (spxFallback.test.ts): when Yahoo rate-limits (HTTP 429, common
// from cloud servers), ^GSPC is rebuilt from SPY bars (×10, SPY tracks SPX/10 closely) and ^VIX from
// SPY's 20-day realized volatility. Close enough for the 0DTE model's Black-Scholes pricing and signals.

export interface OHLC { t: number; o: number; h: number; l: number; c: number }

export const SPY_TO_SPX = 10;

/** Yahoo range ("1d", "60d", "6mo", "1y") as milliseconds back from now. */
export function rangeMs(range: string): number {
  const m = /^(\d+)(d|mo|y)$/.exec(range.trim());
  if (!m) return 5 * 86_400_000;
  const n = Number(m[1]);
  // "1d" means today's session: reach back far enough to cover a weekend or holiday.
  const days = m[2] === "d" ? Math.max(n, 4) : m[2] === "mo" ? n * 31 : n * 366;
  return days * 86_400_000;
}

export function scaleBars(bars: OHLC[], k: number): OHLC[] {
  return bars.map((b) => ({ t: b.t, o: b.o * k, h: b.h * k, l: b.l * k, c: b.c * k }));
}

/** VIX-like daily series: SPY's annualized 20-day realized volatility × 100, one bar per day. */
export function realizedVolBars(daily: OHLC[], window = 20): OHLC[] {
  const out: OHLC[] = [];
  for (let i = window; i < daily.length; i++) {
    const rets: number[] = [];
    for (let j = i - window + 1; j <= i; j++) rets.push(Math.log(daily[j]!.c / daily[j - 1]!.c));
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1));
    const v = Math.round(sd * Math.sqrt(252) * 100 * 100) / 100;
    out.push({ t: daily[i]!.t, o: v, h: v, l: v, c: v });
  }
  return out;
}
