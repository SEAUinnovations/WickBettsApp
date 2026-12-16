// The 3D chart's scene, kept apart from React so it can be tested and rendered
// anywhere. Rule of the layout: nothing is drawn over the candles. Trade marks
// sit just above or below their bar, the plan's levels and the live price run
// behind the candles on the board, and prices are tags on the axis.
import { box, buildDrawList, type Camera, type DrawItem, type Shape, type V3 } from '../world3d/engine';
import { TRAITS, ashhead, faceToward, moodPose, type Mood } from '../world3d/ashhead';
import { CHART_COLORS as C, LEVEL_COLOR, barIndexAt, fmtChartPrice, type ChartData, type ChartMarker } from './types';

export const BOARD_W = 16;
export const BOARD_H = 8.5;
export const BASE_Y = 0.6;
export const MAX_BARS = 50;

/** Depths: +z is behind the board's face (the glass panel), −z toward the viewer. */
const Z_PANEL = 0.7;
const Z_BEHIND = 0.42; // levels, live-price line: on the board, behind the candles
const Z_CANDLE = 0;
const Z_MARK = -0.3; // trade pins: just in front of their bar, off its body
const Z_SMA = -0.25;
/** Dark outline under every label so it reads over candles, lines or the floor. */
const OUTLINE = '#05070C';

export interface ChartCam {
  yaw: number;
  pitch: number;
  dist: number;
}
export const DEFAULT_CAM: ChartCam = { yaw: -0.14, pitch: 0.12, dist: 23.5 };
export const CAM_LIMITS = { yaw: [-1.2, 1.2], pitch: [-0.05, 0.9], dist: [10, 34] } as const;

export interface SceneOptions {
  /** Show entry / exit pins and their labels. */
  marks: boolean;
  /** Show the plan's entry / stop / target lines. */
  levels: boolean;
}

interface Board {
  shapes: Shape[];
  /** Where the live-price beacon sits: just right of the last candle. */
  beacon: V3 | null;
}

/** Last N markers keep their text label; older ones are pins only, so the chart never fills with words. */
const LABELLED_MARKS = 3;

export function buildBoard(data: ChartData, opts: SceneOptions): Board {
  const shapes: Shape[] = [];
  const start = Math.max(0, data.bars.length - MAX_BARS);
  const bars = data.bars.slice(start);
  if (!bars.length) return { shapes, beacon: null };

  let lo = Infinity;
  let hi = -Infinity;
  for (const b of bars) {
    lo = Math.min(lo, b.l);
    hi = Math.max(hi, b.h);
  }
  // Levels widen the range only when shown, and only up to half a range again, so a far target
  // never squashes the candles into a sliver (it's pinned to the edge with its price instead).
  const span0 = hi - lo || Math.abs(hi) * 0.001 || 1;
  if (opts.levels) {
    for (const l of data.levels) {
      lo = Math.min(lo, Math.max(l.price, lo - span0 * 0.5));
      hi = Math.max(hi, Math.min(l.price, hi + span0 * 0.5));
    }
  }
  // Room above and below for the pins.
  const pad = (hi - lo) * 0.1 || 1;
  lo -= pad;
  hi += pad;
  const n = bars.length;
  const step = BOARD_W / (n + 3); // one spare slot on the right for the live beacon
  const X = (i: number) => -BOARD_W / 2 + (i + 0.5) * step;
  const Y = (p: number) => BASE_Y + ((Math.min(hi, Math.max(lo, p)) - lo) / (hi - lo)) * BOARD_H;
  const xL = -BOARD_W / 2;
  const xR = BOARD_W / 2;

  // Floor, base rail and the glass back panel, on their own layers so they always paint first:
  // depth-sorting a big panel against small candles can put it in front of them when orbiting.
  shapes.push({ kind: 'face', layer: -1, pts: [[xL - 4, 0, -3], [xR + 6, 0, -3], [xR + 6, 0, 3], [xL - 4, 0, 3]], color: '#0F172A' });
  shapes.push(...box([0, 0, Z_PANEL + 0.2], BOARD_W + 0.6, 0.35, 0.5, '#1E293B').map((f) => ({ ...f, layer: 0 }) as Shape));
  shapes.push({ kind: 'face', layer: 0, pts: [[xL - 0.3, BASE_Y - 0.2, Z_PANEL], [xR + 0.3, BASE_Y - 0.2, Z_PANEL], [xR + 0.3, BASE_Y + BOARD_H + 0.3, Z_PANEL], [xL - 0.3, BASE_Y + BOARD_H + 0.3, Z_PANEL]], color: '#111A2C', flat: true, opacity: 0.95 });

  // Price axis on the right: the live price and the plan's levels are coloured tags there
  // (like TradingView), with their lines running across the board behind the candles.
  // Plain grid prices give way to any tag they'd collide with.
  const lastPx = data.lastPrice ?? bars[n - 1]!.c;
  const liveCol = data.live ? '#FDE047' : '#64748B';
  const tags: Array<{ price: number; text: string; color: string; size: number }> = [{ price: lastPx, text: fmtChartPrice(lastPx), color: liveCol, size: 24 }];
  if (opts.levels) {
    for (const l of data.levels) {
      const off = l.price < lo || l.price > hi; // pinned to the edge: say which way it really is
      const name = l.kind === 'target' ? 'TP' : l.kind === 'entry' ? 'IN' : 'SL';
      tags.push({ price: l.price, text: `${name} ${fmtChartPrice(l.price)}${off ? (l.price > hi ? ' ↑' : ' ↓') : ''}`, color: LEVEL_COLOR[l.kind], size: 20 });
    }
  }
  const unitsPerTag = 0.75; // world units between two tags' baselines
  const tagY: number[] = [];
  for (const tg of tags) {
    // Nudge a tag away from any already placed, on the side its price really is, so the order stays true.
    let y = Y(tg.price);
    for (let guard = 0; guard < 8; guard++) {
      const k = tagY.findIndex((u) => Math.abs(u - y) < unitsPerTag);
      if (k < 0) break;
      y = tagY[k]! + (tg.price >= tags[k]!.price ? unitsPerTag : -unitsPerTag);
    }
    tagY.push(y);
  }
  for (let k = 0; k <= 4; k++) {
    const p = lo + ((hi - lo) * k) / 4;
    shapes.push({ kind: 'beam', a: [xL, Y(p), Z_PANEL - 0.05], b: [xR, Y(p), Z_PANEL - 0.05], color: C.grid, width: 1.2, opacity: 0.9 });
    if (!tagY.some((u) => Math.abs(u - Y(p)) < unitsPerTag)) shapes.push({ kind: 'label', anchor: 'start', p: [xR + 0.7, Y(p) - 0.12, Z_PANEL - 0.1], text: fmtChartPrice(p), color: C.axis, size: 20, maxPx: 10 });
  }
  tags.forEach((tg, k) => {
    const yy = Y(tg.price);
    const live = k === 0;
    shapes.push({ kind: 'beam', a: [xL, yy, Z_BEHIND], b: [xR, yy, Z_BEHIND], color: tg.color, width: live ? 1 : 1.6, opacity: live ? 0.45 : 0.75 });
    // A small tab joining the line to its tag on the axis.
    if (!live) shapes.push({ kind: 'face', pts: [[xR, yy, Z_BEHIND], [xR + 0.4, yy, Z_BEHIND], [xR + 0.4, yy, -0.3], [xR, yy, -0.3]], color: tg.color, flat: true, opacity: 0.6 });
    shapes.push({ kind: 'label', anchor: 'start', outline: OUTLINE, p: [xR + 0.7, tagY[k]! - 0.12, Z_BEHIND], text: tg.text, color: tg.color, size: tg.size, maxPx: live ? 12 : 11 });
  });

  // Candles: wick beams and body blocks.
  bars.forEach((b, i) => {
    const up = b.c >= b.o;
    const col = up ? C.up : C.down;
    shapes.push({ kind: 'beam', a: [X(i), Y(b.l), Z_CANDLE], b: [X(i), Y(b.h), Z_CANDLE], color: col, width: 2, opacity: 0.95 });
    const y0 = Y(Math.min(b.o, b.c));
    const h = Math.max(0.04, Math.abs(Y(b.c) - Y(b.o)));
    shapes.push(...box([X(i), y0, Z_CANDLE], step * 0.7, h, 0.3, col));
  });

  // SMAs: thin, just in front of the candles.
  const smaCols: Array<['20' | '50' | '100', string]> = [['100', C.sma100], ['50', C.sma50], ['20', C.sma20]];
  for (const [k, col] of smaCols) {
    const vals = data.sma[k].slice(start);
    for (let i = 1; i < vals.length; i++) {
      const a = vals[i - 1];
      const b = vals[i];
      if (a === null || a === undefined || b === null || b === undefined) continue;
      shapes.push({ kind: 'beam', a: [X(i - 1), Y(a), Z_SMA], b: [X(i), Y(b), Z_SMA], color: col, width: 1.6, opacity: 0.85 });
    }
  }

  // Trade marks: a small pin just past the bar's wick (below for buys, above for sells and
  // exits of longs), joined to the exact fill price by a hairline, and a tick on the bar at
  // that price. The candle itself stays fully visible.
  if (opts.marks) {
    const placed = new Map<number, number>(); // bar index → pins already stacked there
    const marks = data.markers.map((m) => ({ m, bi: barIndexAt(bars, m.t) })).filter((x) => x.bi >= 0);
    marks.forEach(({ m, bi }, k) => {
      const b = bars[bi]!;
      const below = pinBelow(m);
      const stack = placed.get(bi * 2 + (below ? 0 : 1)) ?? 0;
      placed.set(bi * 2 + (below ? 0 : 1), stack + 1);
      const gap = 0.32 + stack * 0.34;
      const py = below ? Y(b.l) - gap : Y(b.h) + gap;
      const col = markColor(m);
      const p: V3 = [X(bi), py, Z_MARK];
      // Tick at the fill price, the width of the bar, in front of it.
      shapes.push({ kind: 'beam', a: [X(bi) - step * 0.55, Y(m.price), Z_MARK], b: [X(bi) + step * 0.55, Y(m.price), Z_MARK], color: col, width: 1.4, opacity: 0.95 });
      shapes.push({ kind: 'beam', a: [X(bi), Y(m.price), Z_MARK], b: p, color: col, width: 0.6, opacity: 0.5 });
      shapes.push({ kind: 'sphere', c: p, r: 0.13, color: col, glow: 0.35 });
      const prev = marks[k - 1];
      const repeat = prev && markText(prev.m) === markText(m) && bi - prev.bi <= 3; // "BUY" twice in a row reads as one
      if (k >= marks.length - LABELLED_MARKS && !repeat) {
        shapes.push({ kind: 'label', outline: OUTLINE, p: [p[0], below ? py - 0.42 : py + 0.3, Z_MARK], text: markText(m), color: col, size: 18, maxPx: 10 });
      }
    });
  }

  shapes.push({ kind: 'label', outline: OUTLINE, p: [0, BASE_Y + BOARD_H + 0.75, Z_PANEL], text: `${data.symbol} · ${data.tf}`, color: '#E2E8F0', size: 28 });
  return { shapes, beacon: [X(n - 1) + step * 1.3, Y(lastPx), Z_CANDLE] };
}

/** Buys sit under the bar; sells above. Exits sit on the opposite side of their trade's entry. */
function pinBelow(m: ChartMarker): boolean {
  if (m.kind === 'entry' || m.kind === 'signal') return m.side === 'long';
  return m.side !== 'long';
}

function markColor(m: ChartMarker): string {
  if (m.kind === 'entry') return m.side === 'long' ? C.up : C.down;
  if (m.kind === 'exit') return '#F8FAFC';
  if (m.kind === 'partial') return C.trail;
  return C.entry;
}

function markText(m: ChartMarker): string {
  if (m.kind === 'entry') return m.side === 'long' ? 'BUY' : 'SELL';
  if (m.kind === 'exit') return 'EXIT';
  if (m.kind === 'partial') return 'PART';
  return 'SIG';
}

/** Everything to draw this frame: the board, the bot beside it and the live beacon. */
export function chartScene(
  data: ChartData,
  o: { width: number; height: number; cam: ChartCam; t: number; mood: Mood; crypto: boolean; board?: Board; opts?: SceneOptions },
): DrawItem[] {
  const board = o.board ?? buildBoard(data, o.opts ?? { marks: true, levels: true });
  const shapes: Shape[] = [...board.shapes];
  // The bot stands off to the right, past the price axis, turned toward the board.
  const botPos: V3 = [-BOARD_W / 2 - 1.1, 0, 1.1];
  const traits = o.crypto ? TRAITS[1]! : TRAITS[0]!;
  shapes.push(
    ...ashhead({
      id: 'bot',
      pos: botPos,
      yaw: faceToward(botPos, [0, BASE_Y + BOARD_H / 2, 0]) + 0.15 * Math.sin(o.t * 0.4),
      scale: 1.05,
      traits,
      pose: moodPose(o.mood, o.t, o.crypto ? 7 : 1, false),
      t: o.t,
      seed: o.crypto ? 7 : 1,
      candles: data.bars.slice(-6).map((b) => b.c - b.o),
    }),
  );
  // Live beacon: a small pulsing dot in the spare slot right of the last candle (never on it).
  if (board.beacon) {
    shapes.push({ kind: 'sphere', c: board.beacon, r: 0.1 + 0.03 * Math.sin(o.t * 4), color: data.live ? '#FDE047' : '#64748B', glow: data.live ? 0.6 : 0, opacity: 1 });
  }
  const camera: Camera = { ...o.cam, cx: o.width / 2, cy: o.height * 0.5, f: Math.min(o.width, 640) * 1.05, target: [2.3, BASE_Y + BOARD_H / 2 + 0.2, 0] };
  // Light fog only: the far end of the board must stay as readable as the near end.
  return buildDrawList(shapes, camera, { color: C.bg, near: o.cam.dist + 2, far: o.cam.dist + 40 });
}
