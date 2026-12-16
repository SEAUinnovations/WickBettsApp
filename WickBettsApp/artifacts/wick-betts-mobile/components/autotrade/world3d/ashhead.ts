// Ashheads in 3D: the owner's characters, built from flat-shaded parts and
// posed per frame. Each bot is one ashhead; its mood follows what the bot is
// doing (see moodPose).
//
// Look (from the owner's 2D art): rounded-square head, black knit beanie with
// a folded cuff, big cartoon eyes (wide or heavy-lidded), glossy red lips
// (zipper or teeth), a purple bud for a nose, a sweatshirt, an iced-out
// chain and a crossbody bag. Brand prints from the 2D art are left off.

import {
  box,
  compose,
  decal,
  ellipse2,
  extrude,
  frustum,
  rotX,
  rotY,
  rotZ,
  roundedRect,
  transform,
  type Shape,
  type V3,
} from './engine';

export type ArtKey = 'ashhead-2' | 'ashhead-7' | 'ashhead-p';

export interface Traits {
  face: string;
  eyes: 'wide' | 'pool' | 'bloodshot';
  iris: string;
  mouth: 'zipper' | 'teeth' | 'gold';
  shirt: string;
  /** null: no crossbody bag. */
  bag: string | null;
  /** null: bare head, no beanie. */
  beanie: string | null;
  pants: string;
  /** Head width (default 1.3). */
  headW?: number;
  /** Puffer jacket: quilted bands, a contrast yoke and a chest patch. */
  puffer?: { yoke: string; patch: string };
  /** A little four-point sparkle on the head. */
  sparkle?: boolean;
  /** Original 2D art for the info card, when there is one. */
  image?: ArtKey;
  /**
   * A free member bot: rounder head, simple white eyes with black pupils and a
   * plain smile. No lips, nose, beanie, bag or sparkle (those come with an ASHHEAD).
   */
  plain?: boolean;
  /**
   * An ASHHEAD woman (party guests in the Hills): long hair framing the head,
   * lashes, gold hoop earrings and a flared dress in the shirt color.
   */
  glam?: { hair: string; earrings?: string };
}

/** A free member bot in the two colors picked in the Bot look card (head, top). */
export function plainTraits(head: string, top: string): Traits {
  return { face: head, eyes: 'wide', iris: '#111111', mouth: 'teeth', shirt: top, bag: null, beanie: null, pants: '#1F2937', plain: true };
}

/** The "P" character (red puffer): the options desk's bot. */
export const OPTIONS_TRAITS: Traits = {
  face: '#0A0A0A', eyes: 'bloodshot', iris: '#D61F26', mouth: 'gold', shirt: '#E3262B', bag: null, beanie: null, pants: '#111111',
  headW: 1.6, puffer: { yoke: '#121212', patch: '#C81E24' }, sparkle: true, image: 'ashhead-p',
};

/**
 * The Prop bot: gold face, navy-and-gold puffer, gold teeth, a sparkle.
 * Lives at the Prop firm HQ and trades the Lucid accounts.
 */
export const PROP_TRAITS: Traits = {
  face: '#F2B92E', eyes: 'wide', iris: '#0EA5E9', mouth: 'gold', shirt: '#0F1B33', bag: '#FACC15', beanie: '#0B1220', pants: '#0B1220',
  headW: 1.4, puffer: { yoke: '#C8961E', patch: '#FDE68A' }, sparkle: true,
};

/** ASHHEAD women at the Hills parties: no beanie or bag, long hair, dresses. */
export const GLAM_TRAITS: Traits[] = [
  { face: '#F472B6', eyes: 'wide', iris: '#7C3AED', mouth: 'teeth', shirt: '#111111', bag: null, beanie: null, pants: '#F472B6', sparkle: true, glam: { hair: '#1A1A1A' } },
  { face: '#FACC15', eyes: 'pool', iris: '#F472B6', mouth: 'teeth', shirt: '#DC2626', bag: null, beanie: null, pants: '#FACC15', glam: { hair: '#7C2D12' } },
  { face: '#38BDF8', eyes: 'wide', iris: '#F59E0B', mouth: 'gold', shirt: '#F5D27A', bag: null, beanie: null, pants: '#38BDF8', glam: { hair: '#F8FAFC', earrings: '#F1F5F9' } },
  { face: '#141414', eyes: 'pool', iris: '#E9A6E6', mouth: 'teeth', shirt: '#7C14D8', bag: null, beanie: null, pants: '#141414', sparkle: true, glam: { hair: '#B45309' } },
];

export const TRAITS: Traits[] = [
  // From #2: orange face, pink irises, zipper lips, black sweatshirt, red bag.
  { face: '#FF7A00', eyes: 'wide', iris: '#F472D0', mouth: 'zipper', shirt: '#161616', bag: '#D7262E', beanie: '#141414', pants: '#1F2937', image: 'ashhead-2' },
  // From #7: black face, lidded lilac eyes, teeth lips, purple sweatshirt, green bag.
  { face: '#141414', eyes: 'pool', iris: '#E9A6E6', mouth: 'teeth', shirt: '#7C14D8', bag: '#22C55E', beanie: '#0E0E0E', pants: '#111827', image: 'ashhead-7' },
  // Remixes for extra bots.
  { face: '#22C55E', eyes: 'wide', iris: '#60A5FA', mouth: 'teeth', shirt: '#0F172A', bag: '#F59E0B', beanie: '#141414', pants: '#1F2937' },
  { face: '#8B5CF6', eyes: 'pool', iris: '#FDE68A', mouth: 'zipper', shirt: '#B91C1C', bag: '#111827', beanie: '#141414', pants: '#111827' },
];

export type Mood = 'idle' | 'trading' | 'winning' | 'losing' | 'halted';

export interface Pose {
  /** Arm swing: 0 = hanging, π/2 = pointing forward, π = straight up. */
  armL: number;
  armR: number;
  /** Arms out to the side (radians). */
  spreadL: number;
  spreadR: number;
  /** Leg swing for walking. */
  legL: number;
  legR: number;
  /** Head nod (+ = looking down) and turn (radians). */
  nod: number;
  turn: number;
  /** Whole-body hop and forward lean. */
  hop: number;
  lean: number;
  /** Show the floating chart screen in front of them. */
  screen: boolean;
}

/** The animation for each mood at time t; seed staggers characters. */
export function moodPose(mood: Mood, t: number, seed: number, walking = false): Pose {
  const p = moodPoseStill(mood, t, seed, walking);
  if (!walking || mood === 'idle') return p;
  // Working bots pacing their booth: the mood's arms and head, with walking legs.
  const st = Math.sin(t * 5 + seed * 1.7);
  return { ...p, legL: -0.45 * st, legR: 0.45 * st, hop: Math.max(p.hop * 0.4, Math.abs(st) * 0.05) };
}

function moodPoseStill(mood: Mood, t: number, seed: number, walking: boolean): Pose {
  const s = Math.sin, ph = seed * 1.7;
  const base: Pose = { armL: 0.08, armR: 0.08, spreadL: 0.12, spreadR: 0.12, legL: 0, legR: 0, nod: 0, turn: 0, hop: 0, lean: 0, screen: false };
  switch (mood) {
    case 'trading': {
      // Typing on the floating screen: forearms forward, fingers tapping.
      const tap = s(t * 14 + ph) * 0.07;
      return { ...base, armL: 1.15 + tap, armR: 1.15 - tap, spreadL: 0.05, spreadR: 0.05, nod: 0.18 + 0.05 * s(t * 2 + ph), turn: 0.15 * s(t * 0.7 + ph), screen: true };
    }
    case 'winning': {
      // Cheering: arms up and waving, hopping.
      const wave = s(t * 6 + ph) * 0.35;
      return { ...base, armL: 2.75 + wave, armR: 2.75 - wave, spreadL: 0.35, spreadR: 0.35, nod: -0.22, turn: 0.2 * s(t * 3 + ph), hop: Math.abs(s(t * 5 + ph)) * 0.28, screen: true };
    }
    case 'losing': {
      // Slumped: head hanging, arms limp, slow sway.
      return { ...base, armL: 0.02, armR: 0.02, spreadL: 0.02, spreadR: 0.02, nod: 0.5 + 0.05 * s(t * 0.8 + ph), turn: 0.12 * s(t * 0.5 + ph), lean: 0.12, screen: true };
    }
    case 'halted': {
      // Hands on head.
      return { ...base, armL: 2.55, armR: 2.55, spreadL: -0.45, spreadR: -0.45, nod: 0.3, turn: 0.25 * s(t * 1.2 + ph) };
    }
    default: {
      if (walking) {
        const st = s(t * 5 + ph);
        return { ...base, armL: 0.35 * st, armR: -0.35 * st, legL: -0.45 * st, legR: 0.45 * st, turn: 0.2 * s(t * 0.6 + ph), hop: Math.abs(st) * 0.05 };
      }
      return { ...base, turn: 0.45 * s(t * 0.5 + ph), nod: 0.05 * s(t * 0.9 + ph), armL: 0.08 + 0.04 * s(t * 1.4 + ph), armR: 0.08 - 0.04 * s(t * 1.4 + ph) };
    }
  }
}

/** Yaw that turns a character (who faces −z by default) toward a point. */
export function faceToward(from: V3, to: V3): number {
  return Math.atan2(-(to[0] - from[0]), -(to[2] - from[2]));
}

// Body proportions (character space: feet at y=0, facing −z).
const LEG_H = 0.55;
const TORSO_Y0 = 0.55, TORSO_H = 0.85, TORSO_W = 1.0, TORSO_D = 0.55;
const NECK_Y = TORSO_Y0 + TORSO_H;
const HEAD_W = 1.3, HEAD_H = 0.9, HEAD_D = 0.86;
const HEAD_CY = NECK_Y + 0.05 + HEAD_H / 2;
const FRONT = -HEAD_D / 2 - 0.004;

/** The head (with beanie and face), in character space, before posing. */
function head(tr: Traits, id: string, blink: boolean, o_t = 0): Shape[] {
  const out: Shape[] = [];
  const cy = HEAD_CY;
  const hw = tr.headW ?? HEAD_W;
  out.push(...extrude(roundedRect(0, cy, hw, HEAD_H, tr.plain ? 0.36 : 0.2, 3), -HEAD_D / 2, HEAD_D / 2, tr.face, id));

  // Free bot: two round white eyes, black pupils and a simple smile. Nothing else.
  if (tr.plain) {
    const ey = cy + 0.12;
    for (const ex of [-0.25, 0.25]) {
      out.push(decal(ellipse2(ex, ey, 0.17, blink ? 0.02 : 0.17, 16), FRONT, '#FFFFFF', id, undefined, 0.35));
      if (!blink) out.push(decal(ellipse2(ex + 0.02, ey - 0.01, 0.08, 0.08, 12), FRONT - 0.002, '#111111', id, undefined, 0.37));
    }
    const my = cy - 0.22;
    const smile: Array<[number, number]> = [];
    for (let i = 0; i <= 10; i++) {
      const x = -0.24 + (0.48 * i) / 10;
      smile.push([x, my - 0.09 * (1 - (x / 0.24) ** 2)]);
    }
    for (let i = 10; i >= 0; i--) {
      const x = -0.24 + (0.48 * i) / 10;
      smile.push([x, my - 0.09 * (1 - (x / 0.24) ** 2) + 0.055]);
    }
    out.push(decal(smile, FRONT - 0.002, '#111111', id, undefined, 0.36));
    return out;
  }

  // Glam: long hair behind and down both sides of the head, a crown of hair on top, gold hoops.
  if (tr.glam) {
    const g = tr.glam;
    const top = cy + HEAD_H / 2 + 0.1;
    const low = NECK_Y - 0.42; // past the shoulders
    out.push(...extrude(roundedRect(0, (top + low) / 2, hw + 0.2, top - low, 0.18, 3), HEAD_D / 2 - 0.08, HEAD_D / 2 + 0.14, g.hair, id));
    out.push(...extrude(roundedRect(0, cy + HEAD_H / 2 + 0.02, hw + 0.14, 0.2, 0.1, 2), -HEAD_D / 2 - 0.03, HEAD_D / 2 + 0.1, g.hair, id));
    for (const side of [-1, 1] as const) {
      out.push(...box([side * (hw / 2 + 0.06), low + 0.1, -0.02], 0.14, top - low - 0.18, HEAD_D * 0.8, g.hair, id));
      out.push({ kind: 'sphere', c: [side * (hw / 2 + 0.02), cy - 0.24, -HEAD_D / 4], r: 0.07, color: g.earrings ?? '#E8B931', id, bias: 0.3 });
    }
  }
  // Beanie: folded cuff (slightly bigger than the head) and a rounded crown.
  if (tr.beanie) {
    const cuffY = cy + HEAD_H / 2 - 0.02;
    out.push(...extrude(roundedRect(0, cuffY + 0.13, hw + 0.1, 0.3, 0.08, 2), -HEAD_D / 2 - 0.06, HEAD_D / 2 + 0.06, tr.beanie, id));
    out.push(...extrude(roundedRect(0, cuffY + 0.43, hw - 0.02, 0.36, 0.17, 3), -HEAD_D / 2 + 0.0, HEAD_D / 2 - 0.0, mixDark(tr.beanie), id));
  }
  if (tr.sparkle) {
    // Four-point sparkle, top right, twinkling.
    const sx = hw / 2 - 0.2, sy = cy + HEAD_H / 2 - 0.2, r = 0.09 * (0.8 + 0.2 * Math.sin(o_t * 3));
    out.push(decal([[sx, sy + r], [sx + r * 0.22, sy + r * 0.22], [sx + r, sy], [sx + r * 0.22, sy - r * 0.22], [sx, sy - r], [sx - r * 0.22, sy - r * 0.22], [sx - r, sy], [sx - r * 0.22, sy + r * 0.22]], FRONT - 0.002, '#FFFFFF', id, undefined, 0.5));
  }

  // Eyes: big whites, irises, pupils, highlights (a blink squashes them).
  const ey = cy + 0.13;
  const ry = blink ? 0.02 : 0.2;
  for (const ex of [-0.24, 0.24]) {
    out.push(decal(ellipse2(ex, ey, 0.2, ry, 16), FRONT, tr.eyes === 'bloodshot' ? '#F4B6B8' : '#F8FAFC', id, undefined, 0.35));
    if (!blink) {
      if (tr.eyes === 'wide') {
        out.push(decal(ellipse2(ex + 0.05, ey - 0.01, 0.12, 0.13, 12), FRONT - 0.002, tr.iris, id, undefined, 0.37));
        out.push(decal(ellipse2(ex + 0.06, ey - 0.01, 0.065, 0.07, 10), FRONT - 0.004, '#0A0A0A', id, undefined, 0.39));
        out.push(decal(ellipse2(ex + 0.08, ey + 0.035, 0.03, 0.03, 8), FRONT - 0.006, '#FFFFFF', id, undefined, 0.41));
      } else if (tr.eyes === 'bloodshot') {
        // Red glassy eyes (the "P" character): red tint on top, deep red pooled below, a bright glint.
        const pool: Array<[number, number]> = [[ex - 0.198, ey + 0.02], [ex + 0.198, ey + 0.02], ...ellipse2(ex, ey, 0.198, 0.198, 12, -0.1, -Math.PI + 0.1)];
        out.push(decal(pool, FRONT - 0.002, tr.iris, id, undefined, 0.42));
        out.push(decal(ellipse2(ex - 0.08, ey + 0.09, 0.04, 0.03, 8), FRONT - 0.004, '#FFFFFF', id, undefined, 0.44));
      } else {
        // "Pool" eyes (from #7): white with a lilac pool sloshing in the bottom.
        const slosh = 0.02 * Math.sin(o_t * 2 + ex * 10);
        const pool: Array<[number, number]> = [[ex - 0.19, ey - 0.06 + slosh], [ex - 0.06, ey - 0.03 - slosh], [ex + 0.07, ey - 0.06 + slosh], [ex + 0.19, ey - 0.04 - slosh], ...ellipse2(ex, ey, 0.195, 0.195, 10, -0.2, -Math.PI + 0.2).reverse()];
        out.push(decal(pool, FRONT - 0.002, tr.iris, id, undefined, 0.37));
        out.push(decal(ellipse2(ex - 0.07, ey + 0.08, 0.035, 0.035, 8), FRONT - 0.004, '#FFFFFF', id, undefined, 0.39));
      }
    }
  }

  // Glam: three lashes flicking up off the outer top of each eye.
  if (tr.glam && !blink) {
    for (const ex of [-0.24, 0.24]) {
      const out1 = Math.sign(ex);
      for (let k = 0; k < 3; k++) {
        const ax = ex + out1 * (0.06 + k * 0.06);
        const ay = ey + 0.17 - k * 0.04;
        out.push(decal([[ax - 0.012, ay], [ax + 0.012, ay], [ax + out1 * 0.05 + 0.012, ay + 0.09], [ax + out1 * 0.05 - 0.012, ay + 0.09]], FRONT - 0.003, '#0A0A0A', id, undefined, 0.43));
      }
    }
  }

  // Lips: glossy red, a zipper or teeth across the middle.
  const my = cy - 0.22;
  const lips: Array<[number, number]> = [];
  for (let i = 0; i <= 12; i++) {
    const x = -0.36 + (0.72 * i) / 12;
    const k = 1 - (x / 0.36) ** 2;
    const bow = 0.02 * Math.cos((x / 0.36) * Math.PI * 3);
    lips.push([x, my + 0.1 * Math.sqrt(Math.max(0, k)) + bow * k]);
  }
  for (let i = 12; i >= 0; i--) {
    const x = -0.36 + (0.72 * i) / 12;
    const k = 1 - (x / 0.36) ** 2;
    lips.push([x, my - 0.13 * Math.sqrt(Math.max(0, k))]);
  }
  out.push(decal(lips, FRONT - 0.002, '#E11D2A', id, undefined, 0.35));
  out.push(decal(ellipse2(-0.1, my + 0.05, 0.08, 0.02, 8), FRONT - 0.004, '#FF8A8F', id, 0.8, 0.37));
  if (tr.mouth === 'gold') {
    out.push(decal([[-0.2, my - 0.01], [0.2, my - 0.01], [0.17, my + 0.04], [-0.17, my + 0.04]], FRONT - 0.005, '#F2B33D', id, undefined, 0.38));
  } else if (tr.mouth === 'zipper') {
    out.push(decal([[-0.3, my - 0.02], [0.3, my - 0.02], [0.3, my + 0.02], [-0.3, my + 0.02]], FRONT - 0.005, '#B08A5A', id, undefined, 0.38));
    out.push(decal([[-0.33, my + 0.02], [-0.24, my + 0.02], [-0.22, my - 0.12], [-0.31, my - 0.12]], FRONT - 0.007, '#9C7A4E', id, undefined, 0.4));
  } else {
    out.push(decal([[-0.2, my - 0.03], [0.2, my - 0.03], [0.17, my + 0.03], [-0.17, my + 0.03]], FRONT - 0.005, '#FAFAFA', id, undefined, 0.38));
  }

  // Nose: a purple bud over the bridge.
  const bud: Array<[number, number]> = [];
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * Math.PI * 2;
    const r = (i % 2 ? 0.075 : 0.095) * (1 + 0.25 * Math.sin(a * 3));
    bud.push([0.01 + Math.cos(a) * r * 0.8, cy - 0.02 + Math.sin(a) * r * 1.35]);
  }
  out.push(decal(bud, FRONT - 0.012, '#7E3FB8', id, undefined, 0.45));
  out.push(decal(ellipse2(-0.01, cy + 0.02, 0.035, 0.05, 8), FRONT - 0.014, '#B07CE8', id, 0.9, 0.47));
  return out;
}

function roundedRect2(cx: number, cy: number, w: number, h: number): Array<[number, number]> {
  const c = Math.min(w, h) * 0.2;
  return [[cx - w / 2 + c, cy - h / 2], [cx + w / 2 - c, cy - h / 2], [cx + w / 2, cy - h / 2 + c], [cx + w / 2, cy + h / 2 - c], [cx + w / 2 - c, cy + h / 2], [cx - w / 2 + c, cy + h / 2], [cx - w / 2, cy + h / 2 - c], [cx - w / 2, cy - h / 2 + c]];
}

function mixDark(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const f = (v: number) => Math.round(v * 0.82).toString(16).padStart(2, '0');
  return `#${f((n >> 16) & 255)}${f((n >> 8) & 255)}${f(n & 255)}`;
}

/** Torso with sweatshirt, chain and crossbody bag. */
function torso(tr: Traits, id: string): Shape[] {
  const out: Shape[] = [];
  const pf = tr.puffer;
  // A puffer is a little bigger all round.
  const tw = pf ? TORSO_W + 0.14 : TORSO_W, td = pf ? TORSO_D + 0.14 : TORSO_D;
  out.push(...extrude(roundedRect(0, TORSO_Y0 + TORSO_H / 2, tw, TORSO_H, pf ? 0.2 : 0.14, 2), -td / 2, td / 2, tr.shirt, id));
  const fz = -td / 2 - 0.004;
  if (pf) {
    // Contrast yoke over the shoulders, quilting seams, center zip, chest patch.
    out.push(decal([[-tw / 2 + 0.04, NECK_Y - 0.02], [tw / 2 - 0.04, NECK_Y - 0.02], [tw / 2 - 0.02, NECK_Y - 0.3], [-tw / 2 + 0.02, NECK_Y - 0.3]], fz, pf.yoke, id, undefined, 0.2));
    for (const y of [NECK_Y - 0.5, NECK_Y - 0.68]) {
      out.push(decal([[-tw / 2 + 0.03, y + 0.012], [tw / 2 - 0.03, y + 0.012], [tw / 2 - 0.03, y - 0.012], [-tw / 2 + 0.03, y - 0.012]], fz - 0.001, mixDark(tr.shirt), id, undefined, 0.21));
    }
    out.push(decal([[-0.012, NECK_Y - 0.04], [0.012, NECK_Y - 0.04], [0.012, TORSO_Y0 + 0.02], [-0.012, TORSO_Y0 + 0.02]], fz - 0.002, '#1A1A1A', id, undefined, 0.22));
    const px = 0.26, py = NECK_Y - 0.4;
    out.push(decal(roundedRect2(px, py, 0.13, 0.13), fz - 0.003, pf.patch, id, undefined, 0.23));
    // A white "P": stem and bowl.
    out.push(decal([[px - 0.035, py - 0.045], [px - 0.012, py - 0.045], [px - 0.012, py + 0.045], [px - 0.035, py + 0.045]], fz - 0.005, '#FFFFFF', id, undefined, 0.25));
    out.push(decal(ellipse2(px + 0.005, py + 0.018, 0.035, 0.027, 8), fz - 0.005, '#FFFFFF', id, undefined, 0.25));
    out.push(decal(ellipse2(px + 0.003, py + 0.018, 0.014, 0.011, 6), fz - 0.006, pf.patch, id, undefined, 0.26));
  }
  // Neck shadow.
  out.push(decal(ellipse2(0, NECK_Y - 0.02, 0.2, 0.06, 10), fz, '#0B0B0B', id, 0.6, 0.2));
  // Iced chain: two strands of beads.
  for (const [r, dy] of [[0.24, 0.0], [0.3, -0.07]] as const) {
    for (let i = 0; i <= 8; i++) {
      const a = Math.PI * (1.12 + (0.76 * i) / 8);
      out.push({ kind: 'sphere', c: [Math.cos(a) * r, NECK_Y - 0.05 + dy + Math.sin(a) * r * 0.55, fz - 0.01], r: 0.03, color: '#F1F5F9', id, bias: 0.3 });
    }
  }
  if (!tr.bag) return out;
  // Crossbody strap (right shoulder → left hip) and the bag.
  out.push(decal([[0.34, NECK_Y - 0.02], [0.44, NECK_Y - 0.07], [-0.3, TORSO_Y0 + 0.12], [-0.4, TORSO_Y0 + 0.18]], fz - 0.002, '#2B2B2B', id, undefined, 0.22));
  out.push(decal([[-0.38, TORSO_Y0 + 0.36], [0.08, TORSO_Y0 + 0.6], [0.14, TORSO_Y0 + 0.46], [-0.34, TORSO_Y0 + 0.18]], fz - 0.008, tr.bag, id, undefined, 0.24));
  out.push(decal([[-0.33, TORSO_Y0 + 0.34], [0.06, TORSO_Y0 + 0.55], [0.07, TORSO_Y0 + 0.52], [-0.32, TORSO_Y0 + 0.31]], fz - 0.01, '#C89B55', id, undefined, 0.26));
  out.push(decal(ellipse2(-0.08, TORSO_Y0 + 0.4, 0.035, 0.03, 6), fz - 0.012, '#D4AF37', id, undefined, 0.28));
  return out;
}

export interface AshheadOptions {
  id: string;
  pos: V3;
  /** Facing (radians); 0 faces −z. */
  yaw: number;
  scale?: number;
  traits: Traits;
  pose: Pose;
  t: number;
  seed: number;
  /** Candle colors for the floating screen (green up / red down). */
  candles?: number[];
}

/** One posed ashhead in world space. */
export function ashhead(o: AshheadOptions): Shape[] {
  const tr = o.traits;
  const p = o.pose;
  const id = o.id;
  const shapes: Shape[] = [];
  const blink = (o.t * 0.6 + o.seed * 0.37) % 4 < 0.08;

  // Legs (swing from the hips).
  for (const [x, a] of [[-0.24, p.legL], [0.24, p.legR]] as const) {
    const leg = [...box([x, 0.1, 0], 0.32, LEG_H - 0.1, 0.34, tr.pants, id), ...box([x, 0, -0.06], 0.34, 0.12, 0.46, '#F5F5F5', id)];
    shapes.push(...transform(leg, rotX(a, [x, LEG_H, 0])));
  }

  // Glam: a flared dress from the waist to just above the knees, in the shirt color.
  if (tr.glam) shapes.push(...frustum([0, LEG_H - 0.32, 0], 0.62, 0.5, 0.42, 10, tr.shirt, id));

  // Upper body leans and hops as one piece.
  const upper: Shape[] = [];
  upper.push(...torso(tr, id));
  // Arms: sleeve + hand, swung from the shoulder, spread sideways.
  for (const side of [-1, 1] as const) {
    const sx = side * ((tr.puffer ? TORSO_W + 0.14 : TORSO_W) / 2 + 0.13);
    const shoulder: V3 = [sx, NECK_Y - 0.08, 0];
    const arm: Shape[] = [
      ...box([sx, NECK_Y - 0.08 - 0.7, 0], tr.puffer ? 0.32 : 0.26, 0.7, tr.puffer ? 0.34 : 0.28, tr.shirt, id),
      { kind: 'sphere', c: [sx, NECK_Y - 0.08 - 0.78, 0], r: 0.13, color: tr.face, id },
    ];
    const swing = side < 0 ? p.armL : p.armR;
    const spread = side < 0 ? p.spreadL : p.spreadR;
    upper.push(...transform(arm, compose(rotX(swing, shoulder), rotZ(-side * spread, shoulder))));
  }
  // Head nods and turns at the neck.
  const neck: V3 = [0, NECK_Y, 0];
  upper.push(...transform(head(tr, id, blink, o.t), compose(rotX(p.nod * 0.6, neck), rotY(p.turn, neck))));

  // Floating chart screen while trading.
  if (p.screen) {
    const sy = TORSO_Y0 + 0.55, sz = -0.95;
    const scr: Shape[] = [
      { kind: 'face', pts: [[-0.55, sy - 0.32, sz], [0.55, sy - 0.32, sz], [0.55, sy + 0.32, sz], [-0.55, sy + 0.32, sz]], color: '#0B3B4A', flat: true, opacity: 0.6, id },
    ];
    const candles = o.candles?.length ? o.candles : [1, 1, -1, 1, -1, 1];
    candles.slice(0, 7).forEach((c, i) => {
      const x = -0.45 + i * 0.15;
      const h = 0.1 + 0.18 * Math.abs(Math.sin(o.t * 1.3 + i * 1.1 + o.seed));
      const y0 = sy - 0.2 + i * 0.035;
      scr.push({ kind: 'face', pts: [[x, y0, sz - 0.01], [x + 0.08, y0, sz - 0.01], [x + 0.08, y0 + h, sz - 0.01], [x, y0 + h, sz - 0.01]], color: c >= 0 ? '#34D399' : '#F87171', flat: true, id });
    });
    upper.push(...scr);
  }

  shapes.push(...transform(upper, rotX(p.lean, [0, LEG_H, 0])));

  // Into the world: scale, face, hop, place.
  const k = o.scale ?? 1;
  const place = (q: V3): V3 => [q[0] * k, q[1] * k + p.hop, q[2] * k];
  const world = compose(place, rotY(o.yaw), ([x, y, z]) => [x + o.pos[0], y + o.pos[1], z + o.pos[2]] as V3);
  const out = transform(shapes, world).map((sh) => ({ ...sh, group: id }) as Shape);

  // Soft ground shadow (drawn with the ground layer, under everything).
  const shadow: Shape = {
    kind: 'face',
    pts: Array.from({ length: 12 }, (_, i) => {
      const a = (i / 12) * Math.PI * 2;
      return [o.pos[0] + Math.cos(a) * 0.85 * k, o.pos[1] + 0.01, o.pos[2] + Math.sin(a) * 0.6 * k] as V3;
    }),
    color: '#000000',
    opacity: 0.35 - Math.min(0.2, p.hop),
    flat: true,
    layer: 0.5,
  };
  return [shadow, ...out];
}
