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

// ── Where bots live and roam (P&L in dollars since the starting capital) ──
import { HILLS_USD, OUTING, buildNeighborhood, outingAt, outingsFor, routeBetween, tierFor } from './neighborhood';
import type { WorldData } from './scene';

test('$500+ lives in the Hills, $0–$500 in the suburbs, below $0 on the Block', () => {
  assert.equal(HILLS_USD, 500);
  assert.equal(tierFor(500), 'hills');
  assert.equal(tierFor(2_000), 'hills');
  assert.equal(tierFor(499.99), 'suburbs');
  assert.equal(tierFor(0), 'suburbs');
  assert.equal(tierFor(-0.01), 'block');
  assert.equal(tierFor(null), 'suburbs');
});

test('only suburbs bots that are up go party; everyone but Hills residents hits the gym', () => {
  assert.deepEqual(outingsFor('suburbs', 120), ['party', 'gym']);
  assert.deepEqual(outingsFor('suburbs', 0), ['gym']);
  assert.deepEqual(outingsFor('suburbs', null), ['gym']);
  assert.deepEqual(outingsFor('block', -50), ['gym']);
  assert.deepEqual(outingsFor('hills', 900), []);
});

test('an outing walks out, stays, walks back, and the bot is home the rest of the cycle', () => {
  const legs = { party: 12, gym: 10 };
  const at = (t: number) => outingAt(['party', 'gym'], 0, t, legs);
  assert.deepEqual(at(5), { kind: 'party', leg: 'out', f: 5 / 12 });
  assert.equal(at(12 + 10)!.leg, 'there');
  assert.equal(at(12 + OUTING.partyStaySec + 6)!.leg, 'back');
  assert.equal(at(12 * 2 + OUTING.partyStaySec + 1), null); // home again
  assert.equal(at(OUTING.gymAt + 3)!.kind, 'gym');
  assert.equal(at(OUTING.cycleSec - 1), null);
  // No outings: always home.
  assert.equal(outingAt([], 0, 7, legs), null);
});

test('street routes never double back past where they joined the street', () => {
  // From a Block stoop (z −24) to the cross street (z −12): straight up the street, not down to its end first.
  const r = routeBetween([-6.55, 0.54, -24], [-4, 0, -12]);
  for (let k = 1; k < r.length; k++) assert.ok(r[k]![2] >= r[k - 1]![2] - 1e-9, `step ${k} goes backwards`);
});

function world(pnl: Record<string, number | null>, env: 'demo' | 'live' = 'demo', balance = 100): WorldData {
  const accounts = Object.keys(pnl).map((id) => ({ id, label: id, environment: env, enabled: true, haltedReason: null, lastEquity: balance, dayStartEquity: balance, currency: 'USD' }));
  return {
    mode: env, accounts, agents: [], symbols: {}, regime: null, trades: [], crypto: null,
    capital: Object.entries(pnl).map(([id, usd]) => ({ key: `account:${id}`, pnlPct: null, pnlUsd: usd })),
  };
}

test('the scene puts each bot where its dollars say, and reports where it stands', () => {
  // t = 1000s: a moment when no bot's outing has it away (checked below), so homes show.
  const d = world({ rich: 800, mid: 50, broke: -20 });
  const { poses, info } = buildNeighborhood(d, 0, null);
  assert.ok(info['acct:rich']!.title.includes('The Hills'));
  assert.ok(info['acct:mid']!.title.includes('The Suburbs'));
  assert.ok(info['acct:broke']!.title.includes('The Block'));
  for (const id of ['acct:rich', 'acct:mid', 'acct:broke']) assert.ok(poses[id], `${id} has a pose`);
  // The Hills are up on the terrace.
  assert.ok(poses['acct:rich']!.at[1] > 1);
});

test('a live $500+ balance is the Hills; a demo balance never counts', () => {
  assert.equal(tierFor(-30, 650), 'hills');
  assert.equal(tierFor(20, 300), 'suburbs');
  assert.ok(buildNeighborhood(world({ big: 10 }, 'live', 900), 0, null).info['acct:big']!.title.includes('The Hills'));
  assert.ok(buildNeighborhood(world({ big: 10 }, 'demo', 100_000), 0, null).info['acct:big']!.title.includes('The Suburbs'));
});

test('demo bots stay home: no parties, no gym', () => {
  const d = world({ mid: 50, broke: -20 }, 'demo');
  for (let t = 1; t < OUTING.cycleSec; t += 3) {
    const { info } = buildNeighborhood(d, t, null);
    for (const id of ['acct:mid', 'acct:broke']) assert.ok(!info[id]!.lines.some((l) => /Partying|gym|Heading/.test(l)), `${id} at ${t}s: ${info[id]!.lines.at(-1)}`);
  }
});

test('a live suburbs bot that is up turns up at the Hills party, with guests', () => {
  const d = world({ mid: 50 }, 'live');
  // Find a moment in the cycle when it's at the party.
  let found = false;
  for (let t = 1; t < OUTING.cycleSec * 2 && !found; t += 2) {
    const { poses, info } = buildNeighborhood(d, t, null);
    if (info['acct:mid']!.lines.includes('Partying in the Hills')) {
      found = true;
      assert.ok(poses['acct:mid']!.at[1] > 1, 'it is up on the terrace');
      assert.ok(info.party, 'the party is on');
    }
  }
  assert.ok(found, 'it went to the party within two cycles');
});
