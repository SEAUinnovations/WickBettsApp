import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropCard, hitBot, initialBuild, lossStreak, marketOfLane, missing, riskUsd, STAT_CARDS, starterFor, toggleBot } from './botBuilder';

const risk = (v: string) => STAT_CARDS.find((c) => c.kind === 'risk' && c.value === v)!;
const exp = (v: string) => STAT_CARDS.find((c) => c.kind === 'experience' && c.value === v)!;

test('starts from the saved profile and drops bad values', () => {
  assert.deepEqual(initialBuild({ markets: ['crypto', 'forex'], experience: 'some', riskLevel: 'extreme' }), { markets: ['crypto'], risk: null, experience: 'some' });
  assert.deepEqual(initialBuild(null), { markets: [], risk: null, experience: null });
});

test('a drop turns the bot on and sets one level for every bot', () => {
  let s = initialBuild(null);
  s = dropCard(s, risk('medium'), 'futures');
  s = dropCard(s, risk('low'), 'crypto');
  s = dropCard(s, exp('new'), 'futures');
  assert.deepEqual(s, { markets: ['futures', 'crypto'], risk: 'low', experience: 'new' });
  assert.deepEqual(missing(s), []);
  assert.deepEqual(toggleBot(s, 'futures').markets, ['crypto']);
});

test('lists what is missing in order', () => {
  assert.deepEqual(missing(initialBuild(null)), ['Drop a card on at least one bot', 'Give your bots a risk card', 'Give your bots an experience card']);
});

test('risk cards match the sizing: 2% / 5% / 10%', () => {
  assert.deepEqual(STAT_CARDS.filter((c) => c.kind === 'risk').map((c) => c.detail), ['2% a trade', '5% a trade', '10% a trade']);
});

test('risk in dollars and the losing streak for each level', () => {
  assert.equal(riskUsd(10000, 'medium'), 500);
  assert.equal(riskUsd(10000, 'low'), 200);
  assert.equal(riskUsd(10000, null), null);
  assert.deepEqual(lossStreak('low'), { losses: 10, drawdownPct: 18 });
  assert.deepEqual(lossStreak('medium'), { losses: 5, drawdownPct: 23 });
  assert.deepEqual(lossStreak('high'), { losses: 3, drawdownPct: 27 });
  assert.equal(lossStreak(null), null);
});

test('maps graded symbols to bots', () => {
  assert.equal(marketOfLane('BTCUSD'), 'crypto');
  assert.equal(marketOfLane('ETH-USD'), 'crypto');
  assert.equal(marketOfLane('NAS100'), 'futures');
  assert.equal(marketOfLane('XAUUSD'), 'futures');
  assert.equal(marketOfLane('EURUSD'), 'futures');
  assert.equal(marketOfLane('ES=F'), 'futures');
  assert.equal(marketOfLane('AAPL'), 'stocks');
});

test('picks the best proven template for a bot', () => {
  const ts = [
    { id: 'a', gradedSymbol: 'NAS100', stats: { trades: 20, profitFactor: 1.4, avgR: 0.3, winRate: 0.5 } },
    { id: 'b', gradedSymbol: 'SPX500', stats: { trades: 30, profitFactor: 1.9, avgR: 0.5, winRate: 0.55 } },
    { id: 'c', gradedSymbol: 'US30', stats: { trades: 2, profitFactor: 5, avgR: 2, winRate: 1 } },
    { id: 'd', gradedSymbol: 'BTCUSD', stats: null },
  ];
  assert.equal(starterFor(ts, 'futures')?.id, 'b');
  assert.equal(starterFor(ts, 'crypto'), null);
  assert.equal(starterFor(ts, 'options'), null);
});

test('finds the bot under a drop point', () => {
  const boxes = { stocks: { x: 0, y: 0, width: 100, height: 100 }, crypto: { x: 120, y: 0, width: 100, height: 100 } };
  assert.equal(hitBot(150, 50, boxes), 'crypto');
  assert.equal(hitBot(50, 50, boxes), 'stocks');
  assert.equal(hitBot(110, 50, boxes), null);
});
