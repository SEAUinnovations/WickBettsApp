// Member Bot World: data, adapter, town and characters (node:test, run via an esbuild bundle).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memberBots, memberWorldApi, memberWorldData, ordersToWorld } from './memberWorld';
import { formatAddonPrice, tierForBasePlan, type MemberMe, type MemberOrder } from './api';
import type { Look } from '@/components/ashheads/api';
import { buildNeighborhood } from '@/components/autotrade/world3d/neighborhood';
import { ashhead, moodPose, plainTraits, TRAITS } from '@/components/autotrade/world3d/ashhead';
import { idleBots, type WorldData } from '@/components/autotrade/world3d/scene';

const NOW = new Date('2026-12-13T18:00:00').getTime();
const order = (o: Partial<MemberOrder>): MemberOrder => ({
  id: 'o1', symbol: 'AAPL', side: 'buy', entry: 100, stop: 98, target: 104, quantity: 10, riskUsd: 20, preview: [], reason: '', status: 'open',
  expiresAt: '', fillPrice: 100, currentStop: 98, exitPrice: null, exitReason: null, pnlUsd: null, createdAt: '', closedAt: null, ...o,
});
const me = (o: Partial<MemberMe> = {}): MemberMe => ({
  access: { access: true, via: 'subscription', plan: 'autotrader', status: 'active', renewsAt: null, cancelAtPeriodEnd: false, base: null, addon: null },
  enabled: true, mode: 'paper', approvalRequired: true,
  profile: { markets: ['stocks'], experience: 'some', riskLevel: 'low', paperBalance: 10_500, paperStartBalance: 10_000 },
  agreement: { accepted: true, version: '1' }, ready: true, credits: 0, pricing: { packs: [], costs: { create: 5, edit: 2 } }, aiBuilder: false, pendingOrders: 2, openPositions: 1, ...o,
});
const PALETTE = [{ key: 'orange', hex: '#FF7A00' }, { key: 'black', hex: '#161616' }, { key: 'teal', hex: '#14B8A6' }];
const plainLook: Look = { palette: PALETTE as never, plain: { head: 'teal', top: 'black' }, ashhead: null, bots: [] };
const ashBot = (asset: string, displayed: boolean) => ({
  asset, name: `ASHHEAD #${asset}`, image: null, displayed,
  bot: { face: '#FC3897', eyes: 'wide' as const, iris: '#57C353', mouth: 'gold' as const, shirt: '#0C55FA', bag: null, beanie: '#0234E5', pants: '#1F2937', sparkle: true },
});
const holderLook: Look = { ...plainLook, bots: [ashBot('0042', true), ashBot('0007', false)] };

test('open orders become trades; only today\'s closed ones settle', () => {
  const r = ordersToWorld([
    order({ id: 'a', status: 'open' }),
    order({ id: 'b', status: 'closed', pnlUsd: 25, closedAt: new Date(NOW - 3_600_000).toISOString() }),
    order({ id: 'c', status: 'closed', pnlUsd: -5, closedAt: new Date(NOW - 2 * 86_400_000).toISOString() }),
    order({ id: 'd', status: 'pending' }),
    order({ id: 'e', status: 'rejected' }),
  ], NOW);
  assert.deepEqual(r.rows.map((t) => t.id), ['a']);
  assert.equal(r.rows[0]!.side, 'long');
  assert.deepEqual(r.recent.map((t) => [t.id, t.pnlUsd, t.closed]), [['b', 25, true]]);
});

test('no ASHHEAD: one plain bot in the colors picked in Bot look', () => {
  const bots = memberBots(plainLook);
  assert.equal(bots.length, 1);
  assert.equal(bots[0]!.id, 'mine:plain');
  assert.equal(bots[0]!.traits.plain, true);
  assert.equal(bots[0]!.traits.face, '#14B8A6');
  assert.equal(bots[0]!.traits.shirt, '#161616');
  assert.equal(bots[0]!.traits.beanie, null);
  assert.equal(bots[0]!.traits.bag, null);
  // Look not loaded yet: still a plain bot (default colors), never an ASHHEAD.
  assert.equal(memberBots(null)[0]!.traits.plain, true);
});

test('ASHHEAD holder: one character per ASHHEAD, displayed first, built from its traits (not plain)', () => {
  const bots = memberBots(holderLook);
  assert.deepEqual(bots.map((b) => b.id), ['mine:0042', 'mine:0007']);
  assert.equal(bots[0]!.name, '#0042');
  assert.equal(bots[0]!.traits.plain, undefined);
  assert.equal(bots[0]!.traits.face, '#FC3897');
  assert.equal(bots[0]!.kind, 'ASHHEAD #0042');
});

test('member WorldData: no admin accounts, crypto or options; member block filled from /members/me', () => {
  const d = memberWorldData(me(), holderLook);
  assert.deepEqual(d.accounts, []);
  assert.equal(d.crypto, null);
  assert.equal(d.options, undefined);
  assert.equal(d.member!.paperBalance, 10_500);
  assert.equal(d.member!.pendingOrders, 2);
  assert.equal(d.member!.bots.length, 2);
});

test('adapter: Bot World\'s admin paths go to member endpoints; nothing admin is ever requested', async () => {
  const calls: Array<[string, string | undefined]> = [];
  const memberApi = async <T,>(path: string, method?: string): Promise<T> => {
    calls.push([path, method]);
    if (path === '/members/orders') return { orders: [order({ id: 'x' })] } as T;
    return { ok: true } as T;
  };
  const api = memberWorldApi(memberApi);
  await api('/autotrade/market-board');
  const trades = await api<{ rows: Array<{ id: string }> }>('/trades?filter=all');
  assert.equal(trades.rows[0]!.id, 'x');
  await api('/trades/abc/close', 'POST');
  for (const p of ['/robinhood', '/autotrade/prop', '/options-lab/watchlist', '/autotrade/capital', '/autotrade/goals', '/journal?from=1', '/trades/abc/close']) {
    await assert.rejects(api(p), /Not part of your Bot World/, p);
  }
  assert.deepEqual(calls, [['/members/market-board', undefined], ['/members/orders', undefined], ['/members/orders/abc/close', 'POST']]);
  // Locked (no add-on): orders aren't requested at all.
  calls.length = 0;
  const locked = memberWorldApi(memberApi, () => false);
  assert.deepEqual(await locked('/trades?filter=all'), { rows: [], recent: [] });
  assert.deepEqual(calls, []);
});

const world = (look: Look, m = me(), trades = ordersToWorld([order({ id: 'a' })], NOW)): WorldData => ({ ...memberWorldData(m, look), trades: trades.rows, recent: trades.recent });

test('the member town has only the member\'s bots, never the admin bots', () => {
  for (const look of [plainLook, holderLook]) {
    const { info } = buildNeighborhood(world(look), 10, null, 0);
    const ids = Object.keys(info);
    for (const admin of ['prop', 'pumpfun', 'options']) assert.ok(!ids.includes(admin), `${admin} leaked`);
    assert.ok(!ids.some((i) => i.startsWith('acct:')), 'admin futures account leaked');
    for (const b of memberBots(look)) assert.ok(ids.includes(b.id), `${b.id} missing`);
  }
});

test('the trading bot\'s card tells the member what\'s going on', () => {
  const { info } = buildNeighborhood(world(holderLook), 10, null, 0);
  const card = info['mine:0042']!;
  assert.match(card.lines.join(' '), /1 open paper position/);
  assert.match(card.lines.join(' '), /2 orders waiting for your approval/);
  assert.match(card.lines.join(' '), /ASHHEAD #0042/);
  const off = info['mine:0007']!;
  assert.match(off.title, /off duty/);
  // Not set up yet: the card says so.
  const { info: i2 } = buildNeighborhood(world(plainLook, me({ ready: false })), 10, null, 0);
  assert.match(i2['mine:plain']!.lines[0]!, /Finish setup/);
});

test('tapping the member\'s bot shows its open trades above it', () => {
  const { info } = buildNeighborhood(world(plainLook), 10, 'mine:plain', 0);
  assert.ok(info['trade:a'], 'open trade orb when selected');
});

test('plain bots are drawn plain: no lips, nose, beanie or bag; ASHHEADs keep theirs', () => {
  const pose = moodPose('idle', 0, 0);
  const colorsOf = (shapes: ReturnType<typeof ashhead>) => new Set(shapes.map((s) => ('color' in s ? s.color : '')));
  const plain = colorsOf(ashhead({ id: 'p', pos: [0, 0, 0], yaw: 0, scale: 1, traits: plainTraits('#14B8A6', '#161616'), pose, t: 0, seed: 0, candles: [] }));
  assert.ok(plain.has('#14B8A6') && plain.has('#161616'));
  for (const c of ['#E11D2A', '#7E3FB8']) assert.ok(!plain.has(c), `plain bot has ${c}`);
  const fancy = colorsOf(ashhead({ id: 'a', pos: [0, 0, 0], yaw: 0, scale: 1, traits: TRAITS[0]!, pose, t: 0, seed: 0, candles: [] }));
  for (const c of ['#E11D2A', '#7E3FB8', TRAITS[0]!.beanie!, TRAITS[0]!.bag!]) assert.ok(fancy.has(c), `ASHHEAD missing ${c}`);
});

test('idle member bots can walk over to read the paper; admin ids never show up', () => {
  assert.deepEqual(idleBots({ mode: 'demo', accounts: [], crypto: null, options: null, member: memberWorldData(me(), holderLook).member }), ['mine:0042', 'mine:0007']);
});

test('add-on price label from Stripe', () => {
  assert.equal(formatAddonPrice({ unitAmount: 2900, currency: 'usd', interval: 'month' }), '$29/mo');
  assert.equal(formatAddonPrice({ unitAmount: 4999, currency: 'usd', interval: 'month' }), '$49.99/mo');
  assert.equal(formatAddonPrice({ unitAmount: 29000, currency: 'usd', interval: 'year' }), '$290/yr');
  assert.equal(formatAddonPrice(null), null);
});

test('Auto Trader price tier follows the base plan; Mentorship pays the Signals price', () => {
  assert.equal(tierForBasePlan(null), 'standalone');
  assert.equal(tierForBasePlan('membership'), 'membership');
  assert.equal(tierForBasePlan('signals'), 'signals');
  assert.equal(tierForBasePlan('mentorship'), 'signals');
});
