import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOARD_W, DEFAULT_CAM, buildBoard, chartScene } from './scene3d';
import type { ChartData } from './types';

function sample(): ChartData {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const bars = [];
  let p = 2640;
  const t0 = Date.UTC(2026, 11, 15, 13, 0);
  for (let i = 0; i < 80; i++) {
    const o = p;
    const c = o + (rnd() - 0.47) * 4;
    bars.push({ t: t0 + i * 300_000, o, h: Math.max(o, c) + rnd() * 1.6, l: Math.min(o, c) - rnd() * 1.6, c });
    p = c;
  }
  const at = (i: number) => bars[i]!;
  const sma = bars.map(() => null);
  const e = at(75).c;
  return {
    title: '', subtitle: '', symbol: 'XAUUSD', tf: '5m', tfs: ['5m'], units: '', source: '', bars, sma: { '20': sma, '50': sma, '100': sma },
    markers: [
      { t: at(40).t, price: at(40).c, kind: 'entry', side: 'long', label: '' },
      { t: at(45).t, price: at(45).c, kind: 'exit', side: 'long', label: '' },
      { t: at(55).t, price: at(55).c, kind: 'entry', side: 'short', label: '' },
      { t: at(60).t, price: at(60).c, kind: 'exit', side: 'short', label: '' },
      { t: at(75).t, price: e, kind: 'entry', side: 'long', label: '' },
    ],
    levels: [{ price: e, kind: 'entry', label: '' }, { price: e - 6, kind: 'stop', label: '' }, { price: e + 12, kind: 'target', label: '' }],
    live: true, lastPrice: at(79).c, pnlText: null, pollMs: 3000, notes: [], updatedAt: '',
  };
}

const on = { marks: true, levels: true };

/** Each candle's wick: a vertical beam on the candle plane. */
function wicks(shapes: ReturnType<typeof buildBoard>['shapes']) {
  return shapes.flatMap((s) => (s.kind === 'beam' && s.a[2] === 0 && s.b[2] === 0 && s.a[0] === s.b[0] ? [{ x: s.a[0], lo: Math.min(s.a[1], s.b[1]), hi: Math.max(s.a[1], s.b[1]) }] : []));
}

test('trade pins sit just off their candle, never on it', () => {
  const { shapes } = buildBoard(sample(), on);
  const ws = wicks(shapes);
  const pins = shapes.filter((s) => s.kind === 'sphere');
  assert.equal(pins.length, 5);
  for (const p of pins) {
    if (p.kind !== 'sphere') continue;
    const w = ws.find((x) => Math.abs(x.x - p.c[0]) < 1e-9);
    assert.ok(w, 'pin is on a bar');
    assert.ok(p.c[1] < w!.lo - p.r || p.c[1] > w!.hi + p.r, `pin at y ${p.c[1]} overlaps its bar ${w!.lo}–${w!.hi}`);
  }
});

test('levels and the live price run behind the candles', () => {
  const { shapes } = buildBoard(sample(), on);
  const across = shapes.filter((s) => s.kind === 'beam' && s.a[1] === s.b[1] && Math.abs(s.b[0] - s.a[0]) >= BOARD_W - 1e-9);
  // 5 grid lines + live price + 3 levels
  assert.equal(across.length, 9);
  for (const s of across) if (s.kind === 'beam') assert.ok(s.a[2] > 0.3, 'board-wide lines are behind the candle plane');
});

test('prices are tags on the axis, in true price order', () => {
  const { shapes } = buildBoard(sample(), on);
  const tags = shapes.filter((s) => s.kind === 'label' && s.anchor === 'start');
  for (const t of tags) if (t.kind === 'label') assert.ok(t.p[0] > BOARD_W / 2, `${t.text} is in the axis margin`);
  const named = (prefix: string) => tags.find((t) => t.kind === 'label' && t.text.startsWith(prefix));
  const y = (prefix: string) => { const t = named(prefix); return t && t.kind === 'label' ? t.p[1] : NaN; };
  assert.ok(y('TP') > y('IN') && y('IN') > y('SL'), 'TP above entry above stop');
});

test('only the latest marks carry text, and the toggles hide pins and levels', () => {
  const words = buildBoard(sample(), on).shapes.filter((s) => s.kind === 'label' && /^(BUY|SELL|EXIT)$/.test(s.text));
  assert.equal(words.length, 3);
  const bare = buildBoard(sample(), { marks: false, levels: false }).shapes;
  assert.equal(bare.filter((s) => s.kind === 'sphere').length, 0);
  assert.equal(bare.filter((s) => s.kind === 'label' && /^(TP|SL|IN) /.test(s.text)).length, 0);
});

test('the scene renders from every allowed camera angle', () => {
  for (const yaw of [-1.2, DEFAULT_CAM.yaw, 1.2]) {
    const items = chartScene(sample(), { width: 400, height: 380, cam: { ...DEFAULT_CAM, yaw }, t: 1, mood: 'trading', crypto: false });
    assert.ok(items.length > 200);
    // Floor and board panel always paint before the candles.
    assert.ok(items.findIndex((it) => it.layer >= 1) > 0);
  }
});
