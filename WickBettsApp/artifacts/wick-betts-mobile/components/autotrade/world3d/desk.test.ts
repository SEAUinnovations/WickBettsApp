import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deskSource, flights, type DeskNote } from './desk';

test('desk messages fly from the reporting bot to the others for a few seconds', () => {
  const pos = new Map([['acct:a1', [0, 0, 0] as [number, number, number]], ['options', [10, 0, 0] as [number, number, number]], ['prop', [0, 0, 10] as [number, number, number]]]);
  const n: DeskNote = { bot: 'genesisfx', accountId: 'a1', kind: 'signal', symbol: 'XAUUSD', dir: 'short', at: 1_000_000 };
  assert.equal(deskSource(n), 'acct:a1');
  assert.equal(deskSource({ bot: 'zerodte', accountId: '' }), 'options');
  const now = flights([n], pos, 1_000_000 + 1_600);
  assert.equal(now.length, 2);
  assert.ok(Math.abs(now[0]!.f - 0.5) < 0.01);
  assert.equal(flights([n], pos, 1_000_000 + 10_000).length, 0, 'landed');
});
