// Chart mode payload (GET /api/admin/chart/...). Admin-only.

export type ChartTf = '1m' | '5m' | '15m' | '1H' | '4H' | '1D';

export interface ChartBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
}

export interface ChartMarker {
  t: number;
  price: number;
  kind: 'entry' | 'exit' | 'partial' | 'signal';
  side: 'long' | 'short';
  label: string;
}

export interface ChartLevel {
  price: number;
  kind: 'entry' | 'stop' | 'target' | 'trail';
  label: string;
}

export interface ChartData {
  title: string;
  subtitle: string;
  symbol: string;
  tf: ChartTf;
  tfs: ChartTf[];
  units: string;
  source: string;
  bars: ChartBar[];
  sma: Record<'20' | '50' | '100', Array<number | null>>;
  markers: ChartMarker[];
  levels: ChartLevel[];
  live: boolean;
  lastPrice: number | null;
  pnlText: string | null;
  pollMs: number;
  notes: string[];
  updatedAt: string;
}

/** TradingView-style palette. */
export const CHART_COLORS = {
  bg: '#0B0F17',
  grid: '#1C2433',
  axis: '#7B8496',
  up: '#26A69A',
  down: '#EF5350',
  sma20: '#FACC15',
  sma50: '#38BDF8',
  sma100: '#E879F9',
  entry: '#94A3B8',
  stop: '#EF5350',
  target: '#26A69A',
  trail: '#FB923C',
} as const;

export const LEVEL_COLOR: Record<ChartLevel['kind'], string> = {
  entry: CHART_COLORS.entry,
  stop: CHART_COLORS.stop,
  target: CHART_COLORS.target,
  trail: CHART_COLORS.trail,
};

/** Route to the chart for a dashboard / bot-world trade row. */
export function chartHref(t: { id: string; source: 'genesisfx' | 'pumpfun'; symbol: string }): string {
  if (t.source === 'pumpfun') return `/admin/chart?kind=crypto&id=${encodeURIComponent(t.id)}`;
  const account = t.id.includes(':') ? t.id.split(':')[0]! : '';
  return `/admin/chart?kind=futures&symbol=${encodeURIComponent(t.symbol)}${account ? `&account=${encodeURIComponent(account)}` : ''}`;
}

/** Price text that keeps memecoin decimals readable. */
export function fmtChartPrice(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a === 0) return '0';
  if (a >= 1000) return n.toFixed(2);
  if (a >= 1) return n.toFixed(a >= 100 ? 2 : 4);
  if (a < 1e-4) return n.toExponential(3);
  return n.toFixed(Math.min(8, -Math.floor(Math.log10(a)) + 3));
}

export function fmtBarTime(t: number, tf: ChartTf): string {
  const d = new Date(t);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (tf === '1D') return `${d.getMonth() + 1}/${d.getDate()}`;
  if (tf === '4H' || tf === '1H') return `${d.getMonth() + 1}/${d.getDate()} ${hh}:00`;
  return `${hh}:${mm}`;
}

/** Index of the bar containing t, or -1 if t is outside the bars. */
export function barIndexAt(bars: ChartBar[], t: number): number {
  if (!bars.length || t < bars[0]!.t) return -1;
  const step = bars.length > 1 ? bars[1]!.t - bars[0]!.t : 60_000;
  if (t >= bars[bars.length - 1]!.t + step * 2) return -1;
  let lo = 0;
  let hi = bars.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (bars[mid]!.t <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
