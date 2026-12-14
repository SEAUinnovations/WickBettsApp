import { test } from 'node:test';
import assert from 'node:assert/strict';
import { champagneShapes, isTpExit, popAccount, POP_MS } from './champagne';

test('take-profit exits pop champagne; stops and manual closes do not', () => {
  for (const r of ['target', 'take_profit', 'Take profit hit', 'tp', 'TP_HIT']) assert.equal(isTpExit(r), true, r);
  for (const r of ['stop', 'trailing stop', 'manual', 'flatten', null, '']) assert.equal(isTpExit(r), false, String(r));
  assert.equal(popAccount({ source: 'genesisfx', account: 'WICKBOT' }, false), 'WICKBOT');
  assert.equal(popAccount({ source: 'pumpfun', account: 'x' }, false), '*pumpfun');
  assert.equal(popAccount({ source: 'genesisfx', account: 'x' }, true), '*member');
  const pop = { account: 'WICKBOT', symbol: 'XAUUSD', pnlUsd: 42.5, pnlPct: null, at: 0 };
  const early = champagneShapes([0, 0, 0], 0, [0, 1, 0], 200, pop, 1);
  const late = champagneShapes([0, 0, 0], 0, [0, 1, 0], POP_MS / 2, pop, 1);
  assert.ok(late.length > early.length, 'spray and confetti after the cork pops');
  assert.ok(late.some((s) => s.kind === 'label' && s.text === 'TP XAUUSD +$42.50'));
});
