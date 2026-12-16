// Take profit hit: the bot pops a bottle of champagne (cork flies, spray, gold
// confetti, the P&L rising). Pure; champagne.test.ts covers detection and keys.

import { frustum, prism, rotY, type Shape, type V3 } from './engine';

/** How long the celebration runs (ms). */
export const POP_MS = 4500;

export interface Pop {
  /** Whose bot: an account label, or '*pumpfun' / '*member'. */
  account: string;
  symbol: string;
  pnlUsd: number | null;
  pnlPct: number | null;
  /** When it started (ms). */
  at: number;
}

/** Exit reasons that mean the take profit was hit ("target" for futures). */
export const isTpExit = (reason: string | null | undefined) => !!reason && /target|take.?profit|\btp\b|tp[_ -]?hit/i.test(reason);

/** The bot a closed trade belongs to, matching Bot.accounts in the town. */
export const popAccount = (tr: { source: string; account: string }, member: boolean) => (member ? '*member' : tr.source === 'pumpfun' ? '*pumpfun' : tr.account);

/** Bottle in both raised hands, cork arcing up, foam fountain, confetti, P&L label. elapsed in ms. */
export function champagneShapes(pos: V3, yaw: number, hand: V3, elapsed: number, pop: Pop, seed: number): Shape[] {
  const f = Math.min(1, elapsed / POP_MS);
  const out: Shape[] = [];
  const up = rotY(yaw)([0, 0.35, -0.25]);
  const tip: V3 = [hand[0] + up[0], hand[1] + 0.35, hand[2] + up[2]];
  // Bottle: dark green body, gold foil neck.
  out.push(...frustum([hand[0], hand[1] - 0.15, hand[2]], 0.09, 0.09, 0.3, 8, '#14532D'));
  out.push(...frustum([hand[0], hand[1] + 0.15, hand[2]], 0.09, 0.035, 0.2, 8, '#CA8A04'));
  const s = elapsed / 1000;
  if (s < 0.6) {
    // Shaking before the pop.
    out.push({ kind: 'sphere', c: [tip[0], tip[1] - 0.02 + 0.02 * Math.sin(s * 60), tip[2]], r: 0.04, color: '#D6B98C' });
  } else {
    // Cork: up and away on an arc.
    const c = s - 0.6;
    out.push({ kind: 'sphere', c: [tip[0] + up[0] * c * 1.6, tip[1] + c * 4 - 4.9 * c * c * 0.6, tip[2] + up[2] * c * 1.6], r: 0.045, color: '#D6B98C' });
    // Foam fountain from the neck.
    for (let k = 0; k < 14; k++) {
      const a = (k / 14) * Math.PI * 2 + seed;
      const life = ((c * 1.4 + k / 14) % 1);
      if (c < life * 0.7) continue;
      const v = 0.6 + (k % 3) * 0.2;
      out.push({ kind: 'sphere', c: [tip[0] + Math.cos(a) * life * 0.5 * v + up[0] * life, tip[1] + life * 2.0 - life * life * 1.6, tip[2] + Math.sin(a) * life * 0.5 * v + up[2] * life], r: 0.1 * (1 - life * 0.5), color: k % 2 ? '#FFFBEB' : '#FDE68A', glow: 0.4, opacity: 1 - life * 0.7 });
    }
    // Gold confetti drifting down around the bot.
    for (let k = 0; k < 18; k++) {
      const a = (k / 18) * Math.PI * 2 + seed * 0.7;
      const r = 0.5 + (k % 4) * 0.35;
      const fall = Math.min(1, c / 3.2);
      const y = pos[1] + 3.2 - fall * (2.2 + (k % 5) * 0.3) + 0.1 * Math.sin(c * 6 + k);
      out.push(...prism([pos[0] + Math.cos(a + c * 0.8) * r, y, pos[2] + Math.sin(a + c * 0.8) * r], 0.09, 0.03, 4, ['#FACC15', '#F59E0B', '#FFFFFF', '#22C55E'][k % 4]!));
    }
  }
  const txt = `TP ${pop.symbol} ${pop.pnlUsd !== null ? `+$${Math.abs(pop.pnlUsd).toFixed(2)}` : pop.pnlPct !== null ? `+${Math.abs(pop.pnlPct).toFixed(1)}%` : ''}`.trim();
  // A party pop (account '*party') is just for fun: no take-profit label.
  if (pop.account !== '*party') out.push({ kind: 'label', p: [pos[0], pos[1] + 2.6 + f * 0.8, pos[2]], text: txt, color: '#FACC15', size: 30, maxPx: 16, outline: '#0B1220' });
  return out;
}
