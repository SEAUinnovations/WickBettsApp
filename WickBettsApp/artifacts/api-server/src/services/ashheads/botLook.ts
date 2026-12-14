// An ASHHEAD as a Bot World character. Bot World draws characters in 3D from
// a handful of traits (face color, eyes, mouth, top, beanie, bag, sparkle), so
// each minted ASHHEAD is turned into those: the colors are sampled from that
// NFT's own layer art (head, eyes, outfit or body, bandana, scarf), and the
// mouth, sparkle and coat style follow its lips, chain and outfit traits.
// Every holder's ASHHEADs walk in their Bot World this way.

import sharp from "sharp";
import { existsSync } from "node:fs";
import { layerFile, optionOf, type Traits } from "./catalog.js";

/** The same shape as the app's Bot World Traits (components/autotrade/world3d/ashhead.ts). */
export interface BotTraits {
  face: string;
  eyes: "wide" | "pool" | "bloodshot";
  iris: string;
  mouth: "zipper" | "teeth" | "gold";
  shirt: string;
  bag: string | null;
  beanie: string | null;
  pants: string;
  headW?: number;
  puffer?: { yoke: string; patch: string };
  sparkle?: boolean;
}

const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`.toUpperCase();
const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function darken(h: string, k = 0.55): string {
  const n = parseInt(h.slice(1), 16);
  return hex(((n >> 16) & 255) * k, ((n >> 8) & 255) * k, (n & 255) * k);
}

/**
 * The main color of a layer: the most common color among its opaque pixels,
 * skipping the black outline and white highlights unless they are most of it
 * (a black face stays black). Pure, on raw RGBA pixels.
 */
export function dominantColor(rgba: Uint8Array | Buffer, opts: { vivid?: boolean } = {}): string | null {
  const counts = new Map<number, { n: number; r: number; g: number; b: number }>();
  const dark = { n: 0, r: 0, g: 0, b: 0 };
  const light = { n: 0, r: 0, g: 0, b: 0 };
  let opaque = 0;
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const a = rgba[i + 3]!;
    if (a < 200) continue;
    const r = rgba[i]!, g = rgba[i + 1]!, b = rgba[i + 2]!;
    opaque++;
    const L = lum(r, g, b);
    if (L < 40) {
      dark.n++; dark.r += r; dark.g += g; dark.b += b;
      continue;
    }
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    // Eyes: only colored pixels count (the whites and pupils don't say "blue eyes").
    if (opts.vivid && (max - min < 40 || L > 235)) continue;
    if (!opts.vivid && L > 245) {
      light.n++; light.r += r; light.g += g; light.b += b;
      continue;
    }
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const c = counts.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
    c.n++; c.r += r; c.g += g; c.b += b;
    counts.set(key, c);
  }
  if (!opaque) return null;
  let best: { n: number; r: number; g: number; b: number } | null = null;
  for (const c of counts.values()) if (!best || c.n > best.n) best = c;
  const colored = [...counts.values()].reduce((s, c) => s + c.n, 0);
  // Mostly black (a black face) or mostly white (a white body): whichever there is more of.
  if ((!best || colored < opaque * 0.2) && !opts.vivid && (dark.n || light.n)) {
    const g = light.n > dark.n ? light : dark;
    return hex(g.r / g.n, g.g / g.n, g.b / g.n);
  }
  if (!best) return null;
  return hex(best.r / best.n, best.g / best.n, best.b / best.n);
}

const colorCache = new Map<string, string | null>();

/** A layer's main color from its thumbnail (cached; null if the art is missing). */
export async function layerColor(slot: string, key: string | null | undefined, vivid = false): Promise<string | null> {
  if (!key) return null;
  const id = `${slot}/${key}/${vivid ? "v" : "d"}`;
  if (colorCache.has(id)) return colorCache.get(id)!;
  let out: string | null = null;
  try {
    const file = layerFile("thumb", slot, key);
    if (existsSync(file)) {
      const { data } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      // Pale eyes (grey, light blue) have no strongly colored pixels: fall back to the main color.
      out = dominantColor(data, { vivid }) ?? (vivid ? dominantColor(data) : null);
    }
  } catch {
    out = null;
  }
  colorCache.set(id, out);
  return out;
}

/** Bot World traits for one ASHHEAD. */
export async function botTraitsFor(t: Traits): Promise<BotTraits> {
  const body = optionOf("body", t.body);
  const outfit = optionOf("outfit", t.outfit);
  const [face, iris, outfitColor, bodyColor, bandana, scarf] = await Promise.all([
    layerColor("head", t.head),
    layerColor("eyes", t.eyes, true),
    layerColor("outfit", t.outfit),
    layerColor("body", t.body),
    layerColor("bandana", t.bandana),
    layerColor("scarf", t.scarf),
  ]);
  const shirt = (outfit ? outfitColor : null) ?? bodyColor ?? "#1F2937";
  const lips = t.lips ?? "";
  const traits: BotTraits = {
    face: face ?? "#FF7A00",
    eyes: /stoned|watery/.test(t.eyes ?? "") ? "pool" : t.eyes === "red-eyes" || t.eyes === "watery-red-eyes" ? "bloodshot" : "wide",
    iris: t.eyes === "clear-eyes" ? "#CBD5E1" : iris ?? "#60A5FA",
    mouth: /grill|gold/.test(lips) ? "gold" : /outline|plane|blunt|paper/.test(lips) ? "zipper" : "teeth",
    shirt,
    bag: scarf,
    beanie: bandana,
    pants: body?.kind === "shirt" ? darken(shirt, 0.45) : "#1F2937",
    sparkle: !!t.chain,
  };
  if (outfit?.kind === "bubble-coat") traits.puffer = { yoke: darken(shirt), patch: t.chain ? "#F2B33D" : darken(shirt, 0.75) };
  if (t.eyes === "watery-red-eyes" || t.eyes === "red-eyes") traits.iris = iris ?? "#D61F26";
  return traits;
}
