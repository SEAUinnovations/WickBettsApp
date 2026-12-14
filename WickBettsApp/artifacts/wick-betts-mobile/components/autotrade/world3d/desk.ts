// Bots working together (the server's desk bus): each signal, order or close a
// bot reports flies to the other bots as a glowing message, colored by kind.
// Pure (desk.test.ts covers routing).

import type { Shape, V3 } from './engine';

export interface DeskNote {
  bot: 'genesisfx' | 'tradovate' | 'prop' | 'zerodte' | 'options' | string;
  accountId: string;
  kind: 'signal' | 'order' | 'close';
  symbol: string;
  dir: 'long' | 'short' | null;
  at: number;
}

export const DESK_COLOR: Record<DeskNote['kind'], string> = { signal: '#22D3EE', order: '#F59E0B', close: '#A78BFA' };
/** Seconds a message takes to fly. */
export const FLY_SECONDS = 3.2;

/** Which town bot a desk note comes from. */
export function deskSource(n: Pick<DeskNote, 'bot' | 'accountId'>): string {
  if (n.bot === 'prop') return 'prop';
  if (n.bot === 'options' || n.bot === 'zerodte') return 'options';
  return `acct:${n.accountId}`;
}

/** Messages flying right now: from the reporting bot to each other bot on the map. */
export function flights(notes: DeskNote[], positions: Map<string, V3>, nowMs: number): Array<{ from: V3; to: V3; f: number; note: DeskNote }> {
  const out: Array<{ from: V3; to: V3; f: number; note: DeskNote }> = [];
  for (const n of notes) {
    const age = (nowMs - n.at) / 1000;
    if (age < 0 || age > FLY_SECONDS) continue;
    const from = positions.get(deskSource(n));
    if (!from) continue;
    for (const [id, to] of positions) if (id !== deskSource(n)) out.push({ from, to, f: age / FLY_SECONDS, note: n });
  }
  return out;
}

/** The orb (and, near the start, a label) for one message in flight; arcs up between the two bots. */
export function flightShapes(x: { from: V3; to: V3; f: number; note: DeskNote }): Shape[] {
  const { from, to, f, note } = x;
  const lift = 2.6 + 2.2 * Math.sin(Math.PI * f);
  const p: V3 = [from[0] + (to[0] - from[0]) * f, from[1] + (to[1] - from[1]) * f + lift, from[2] + (to[2] - from[2]) * f];
  const color = DESK_COLOR[note.kind] ?? '#22D3EE';
  const shapes: Shape[] = [{ kind: 'sphere', c: p, r: 0.18, color, glow: 1 } as Shape];
  if (f < 0.5) shapes.push({ kind: 'label', p: [p[0], p[1] + 0.45, p[2]], text: `${note.symbol} ${note.kind}${note.dir ? ` ${note.dir}` : ''}`, color, size: 20, maxPx: 11, minScale: 14 } as Shape);
  return shapes;
}
