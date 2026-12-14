// The mail truck: the news drives around Bot World. Tapping the truck (or the
// mailbox) opens the mail: the top brief, then every top story. A floating
// envelope means unread mail; a red BREAKING sign means a breaking story.

import { box, rotY, transform, type Shape, type V3 } from './engine';

/** id the truck and mailbox share: tapping either opens the mail. */
export const MAIL_ID = 'news';

/** A boxy delivery truck facing +z at the origin, then placed at c, turned by yaw. */
export function mailTruck(c: V3, yaw: number, t: number, opts: { unread: boolean; breaking: boolean }): Shape[] {
  const id = MAIL_ID;
  const parts: Shape[] = [
    // Cargo box (white), cab (blue) up front, red and blue stripes.
    ...box([0, 0.32, -0.35], 1.15, 1.25, 1.9, '#F8FAFC', id),
    ...box([0, 0.32, 0.95], 1.1, 0.95, 0.75, '#1D4ED8', id),
    ...box([0, 0.85, -0.35], 1.17, 0.12, 1.92, '#DC2626', id),
    ...box([0, 0.7, -0.35], 1.17, 0.08, 1.92, '#1D4ED8', id),
    // Windshield and the driver (the mail carrier) behind it.
    { kind: 'face', pts: [[-0.48, 0.85, 1.33], [0.48, 0.85, 1.33], [0.45, 1.22, 1.3], [-0.45, 1.22, 1.3]], color: '#93C5FD', id, bias: 0.3 } as Shape,
    { kind: 'sphere', c: [0.22, 1.02, 0.98], r: 0.17, color: '#C08457', id },
    ...box([0.22, 1.13, 0.98], 0.34, 0.08, 0.34, '#1E3A8A', id),
  ];
  for (const [x, z] of [[-0.6, -0.95], [0.6, -0.95], [-0.6, 0.9], [0.6, 0.9]] as const) parts.push({ kind: 'sphere', c: [x, 0.28, z], r: 0.28, color: '#111111', id });
  const placed = transform(parts, (p: V3): V3 => {
    const r = rotY(yaw)(p);
    return [r[0] + c[0], r[1] + c[1], r[2] + c[2]];
  });
  const top: V3 = [c[0], c[1] + 2.0, c[2]];
  if (opts.unread) {
    // A bobbing envelope over the truck.
    const bob = 0.15 * Math.sin(t * 2.6);
    placed.push(...box([top[0], top[1] + bob, top[2]], 0.7, 0.45, 0.06, '#FEF3C7', id));
    placed.push({ kind: 'face', pts: [[top[0] - 0.35, top[1] + 0.45 + bob, top[2] - 0.04], [top[0] + 0.35, top[1] + 0.45 + bob, top[2] - 0.04], [top[0], top[1] + 0.18 + bob, top[2] - 0.04]], color: '#F59E0B', id, bias: 0.4 } as Shape);
    placed.push({ kind: 'label', p: [top[0], top[1] + 0.9 + bob, top[2]], text: 'NEW MAIL', color: '#FACC15', size: 26, id, minScale: 12 } as Shape);
  }
  if (opts.breaking) {
    placed.push({ kind: 'sphere', c: [c[0], c[1] + 1.75, c[2]], r: 0.16, color: '#EF4444', glow: 0.6 + 0.4 * Math.sin(t * 6), id });
    placed.push({ kind: 'label', p: [top[0], top[1] + (opts.unread ? 1.4 : 0.6), top[2]], text: 'BREAKING', color: '#F87171', size: 28, id, minScale: 10 } as Shape);
  }
  return placed;
}

/** Position on a back-and-forth drive along a route of the given length (seconds per leg). */
export function shuttle(t: number, legSeconds: number): { f: number; back: boolean } {
  const k = (t % (legSeconds * 2)) / legSeconds;
  return k < 1 ? { f: k, back: false } : { f: 2 - k, back: true };
}
