// A member's Bot World. The admin Bot World reads admin endpoints; this module
// gives it member data instead, so a member sees the same town with only their
// own bots:
//   - no ASHHEAD: one plain free bot in the two colors from Bot look
//   - ASHHEAD holders: one character per ASHHEAD they hold, built from that
//     NFT's traits (the displayed one trades; the others are off duty)
// Trades are the member's paper orders. Admin-only endpoints are never called.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Api } from '@/components/autotrade/shared';
import { plainTraits, type Traits } from '@/components/autotrade/world3d/ashhead';
import type { WorldData, WorldMember, WorldTrade } from '@/components/autotrade/world3d/scene';
import { lookBus, type Look } from '@/components/ashheads/api';
import type { MemberMe, MemberOrder } from './api';

/** Open paper positions as Bot World trades, plus today's closed ones (settled bubbles). */
export function ordersToWorld(orders: MemberOrder[], now = Date.now()): { rows: WorldTrade[]; recent: WorldTrade[] } {
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const toTrade = (o: MemberOrder, closed: boolean): WorldTrade => ({
    id: o.id,
    category: 'futures',
    source: 'genesisfx',
    account: 'Paper',
    symbol: o.symbol,
    name: o.symbol,
    side: o.side === 'buy' ? 'long' : 'short',
    size: `${o.quantity}`,
    pnlUsd: closed ? o.pnlUsd : null,
    pnlPct: null,
    closed: closed || undefined,
  });
  return {
    rows: orders.filter((o) => o.status === 'open').map((o) => toTrade(o, false)),
    recent: orders
      .filter((o) => o.status === 'closed' && o.closedAt && Date.parse(o.closedAt) >= startOfDay.getTime())
      .map((o) => toTrade(o, true)),
  };
}

/** The member's bots: one per ASHHEAD held (displayed first), else one plain bot. */
export function memberBots(look: Look | null): WorldMember['bots'] {
  const held = look?.bots ?? [];
  if (held.length) {
    return held.map((b) => ({ id: `mine:${b.asset}`, name: b.name.replace(/^ASHHEAD\s*/i, '') || b.name, traits: b.bot as Traits, kind: b.name }));
  }
  const hex = (k: string | undefined, fallback: string) => look?.palette.find((p) => p.key === k)?.hex ?? fallback;
  return [{ id: 'mine:plain', name: 'Your bot', traits: plainTraits(hex(look?.plain.head, '#FF7A00'), hex(look?.plain.top, '#161616')), kind: 'Free bot · an ASHHEAD changes its look' }];
}

/** WorldData for a member's town. */
export function memberWorldData(me: MemberMe, look: Look | null): Omit<WorldData, 'trades'> {
  return {
    mode: 'demo',
    accounts: [],
    agents: [],
    symbols: {},
    regime: null,
    crypto: null,
    member: {
      bots: memberBots(look),
      paperBalance: me.profile?.paperBalance ?? null,
      paperStart: me.profile?.paperStartBalance ?? null,
      ready: me.ready,
      enabled: me.enabled,
      pendingOrders: me.pendingOrders,
    },
  };
}

/**
 * Bot World asks for admin paths; answer them from member endpoints. Anything
 * a member has no version of fails, and Bot World keeps going without it.
 */
export function memberWorldApi(memberApi: <T>(path: string, method?: string, body?: unknown) => Promise<T>, unlocked: () => boolean = () => true): Api {
  return async <T,>(path: string, method?: string, body?: unknown): Promise<T> => {
    if (path === '/autotrade/market-board') return memberApi<T>('/members/market-board');
    if (path.startsWith('/trades?')) {
      // Locked (no add-on yet): there are no orders, so don't ask.
      if (!unlocked()) return { rows: [], recent: [] } as unknown as T;
      const { orders } = await memberApi<{ orders: MemberOrder[] }>('/members/orders');
      return ordersToWorld(orders) as unknown as T;
    }
    const close = /^\/trades\/([^/]+)\/close$/.exec(path);
    if (close && method === 'POST') return memberApi<T>(`/members/orders/${close[1]}/close`, 'POST', body);
    throw new Error('Not part of your Bot World');
  };
}

/** Loads the member's look (and reloads it when Bot look or the displayed ASHHEAD changes). */
export function useMemberLook(memberApi: <T>(path: string, method?: string, body?: unknown) => Promise<T>) {
  const [look, setLook] = useState<Look | null>(null);
  const load = useCallback(() => memberApi<Look>('/ashheads/look').then(setLook).catch(() => undefined), [memberApi]);
  useEffect(() => {
    void load();
    return lookBus.on(() => void load());
  }, [load]);
  return look;
}

/** Everything the member Bot World needs. */
export function useMemberWorld(memberApi: <T>(path: string, method?: string, body?: unknown) => Promise<T>, me: MemberMe | null) {
  const look = useMemberLook(memberApi);
  const unlocked = useRef(false);
  unlocked.current = !!me?.access.access;
  const api = useMemo(() => memberWorldApi(memberApi, () => unlocked.current), [memberApi]);
  const data = useMemo(() => (me ? memberWorldData(me, look) : null), [me, look]);
  return { api, data, look };
}
