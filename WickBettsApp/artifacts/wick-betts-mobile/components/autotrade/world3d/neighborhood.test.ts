import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOT_GAP, separate, tileGround } from './neighborhood';

test('bots on the same spot, or brushing past, are pushed at least BOT_GAP apart', () => {
  const pts = separate([[0, 0, 0], [0, 0, 0], [0.4, 0, 0.2], [10, 0, 10], [0.2, 2.6, 0]]);
  for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) {
    const d = Math.hypot(pts[i]![0] - pts[j]![0], pts[i]![2] - pts[j]![2]);
    if (i < 3 && j < 3) assert.ok(d >= BOT_GAP - 1e-6, `${i}-${j} ${d}`);
  }
  assert.deepEqual(pts[3], [10, 0, 10], 'a bot far away is left alone');
  assert.deepEqual(pts[4], [0.2, 2.6, 0], 'a bot on another level is left alone');
});

test('a big ground face is cut into tiles so it does not vanish up close', () => {
  const big = { kind: 'face' as const, pts: [[0, 0, 0], [20, 0, 0], [20, 0, 10], [0, 0, 10]] as [number, number, number][], color: '#000', layer: 0.02 };
  assert.equal(tileGround(big).length, 8);
  assert.equal(tileGround({ ...big, layer: undefined }).length, 1, 'only ground faces');
});
