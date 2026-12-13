// ASHHEADS layer catalog: the owner's original layers, prepared by
// scripts/ashheads/prepare-layers.py into assets/ashheads/ with a manifest.
// Every layer shares one square canvas, so any valid combination stacks
// without repositioning. This module only reads the manifest; it never
// touches the database.

import { createHash, randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type Rarity = "common" | "uncommon" | "rare" | "legendary";

export interface LayerOption {
  key: string;
  name: string;
  rarity: Rarity;
  weight: number;
  /** Most ASHHEADS that can carry this layer in season one. */
  maxSupply?: number;
  /** body: "body" | "shirt"; outfit: "hoodie" | "bubble-coat" | "suit" | "pea-coat". */
  kind?: string;
  /** Outfit layers that already include a scarf. */
  hasScarf?: boolean;
}

export interface Slot {
  key: string;
  label: string;
  optional: boolean;
  /** Weight of "none" in a random roll, for optional slots. */
  noneWeight?: number;
  options: LayerOption[];
}

export interface Manifest {
  version: number;
  canvas: number;
  slots: Slot[];
}

/** slot → layer key, or null for an empty optional slot. */
export type Traits = Record<string, string | null>;

/** Draw order, bottom to top. Must match the manifest. */
export const SLOT_ORDER = ["background", "body", "outfit", "scarf", "chain", "head", "eyes", "lids", "nose", "lips", "bandana"] as const;

function findAssetsDir(): string {
  const env = process.env.ASHHEAD_ASSETS_DIR?.trim();
  if (env) return env;
  const here = path.dirname(fileURLToPath(import.meta.url));
  // src/services/ashheads (tsx/tests) or dist/ (bundled): walk up to the package root.
  const candidates = [
    path.resolve(here, "../../../assets/ashheads"),
    path.resolve(here, "../assets/ashheads"),
    path.resolve(here, "../../assets/ashheads"),
    path.resolve(process.cwd(), "assets/ashheads"),
    path.resolve(process.cwd(), "artifacts/api-server/assets/ashheads"),
  ];
  return candidates.find((c) => existsSync(path.join(c, "manifest.json"))) ?? candidates[0]!;
}

let cached: { dir: string; manifest: Manifest } | null = null;

export function assetsDir(): string {
  return load().dir;
}

export function manifest(): Manifest {
  return load().manifest;
}

function load() {
  if (cached) return cached;
  const dir = findAssetsDir();
  const m = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8")) as Manifest;
  const keys = m.slots.map((s) => s.key).join(",");
  if (keys !== SLOT_ORDER.join(",")) throw new Error(`ASHHEADS manifest slots out of order: ${keys}`);
  cached = { dir, manifest: m };
  return cached;
}

export function slotOf(key: string): Slot | undefined {
  return manifest().slots.find((s) => s.key === key);
}

export function optionOf(slot: string, key: string | null | undefined): LayerOption | undefined {
  if (!key) return undefined;
  return slotOf(slot)?.options.find((o) => o.key === key);
}

/** File for a layer at a size. Backgrounds are JPEG at full size; everything else PNG / WebP. */
export function layerFile(size: "full" | "preview" | "thumb", slot: string, key: string): string {
  const ext = size === "full" ? (slot === "background" ? "jpg" : "png") : "webp";
  return path.join(assetsDir(), size, slot, `${key}.${ext}`);
}

/**
 * Which slots a combination may fill. A shirt (SleepyBody) is a complete top,
 * so it takes no outfit or scarf; a coat that already has a scarf takes no
 * extra scarf.
 */
export function slotAllowed(slot: string, traits: Traits): boolean {
  const body = optionOf("body", traits.body);
  if ((slot === "outfit" || slot === "scarf") && body?.kind === "shirt") return false;
  if (slot === "scarf" && optionOf("outfit", traits.outfit)?.hasScarf) return false;
  return true;
}

export type ValidateResult = { ok: true; traits: Traits } | { ok: false; error: string };

/** Checks a custom pick: every required slot filled, every key real, the combination rules respected. */
export function validateTraits(input: unknown): ValidateResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "Pick a layer for each slot" };
  const raw = input as Record<string, unknown>;
  for (const k of Object.keys(raw)) {
    if (!(SLOT_ORDER as readonly string[]).includes(k)) return { ok: false, error: `Unknown slot "${k}"` };
  }
  const out: Traits = {};
  for (const slot of manifest().slots) {
    const v = raw[slot.key];
    if (v === undefined || v === null || v === "") {
      if (!slot.optional) return { ok: false, error: `Pick a ${slot.label.toLowerCase()}` };
      out[slot.key] = null;
      continue;
    }
    if (typeof v !== "string" || !slot.options.some((o) => o.key === v)) return { ok: false, error: `That ${slot.label.toLowerCase()} isn't in the collection` };
    out[slot.key] = v;
  }
  for (const slot of SLOT_ORDER) {
    if (out[slot] && !slotAllowed(slot, out)) {
      return {
        ok: false,
        error: slot === "scarf" && optionOf("outfit", out.outfit)?.hasScarf ? "That coat already has a scarf" : "A shirt is a full top: remove the outfit and scarf",
      };
    }
  }
  return { ok: true, traits: out };
}

/** Stable identity of a combination: sha256 over slot=key pairs in draw order. */
export function comboHash(traits: Traits): string {
  const s = SLOT_ORDER.map((k) => `${k}=${traits[k] ?? ""}`).join("|");
  return createHash("sha256").update(s).digest("hex");
}

/** Layer keys whose season supply is used up, as "slot/key". */
export type SoldOut = Set<string>;

function pickWeighted<T>(items: Array<{ item: T; weight: number }>, rnd: (max: number) => number): T {
  const total = items.reduce((a, b) => a + b.weight, 0);
  // Integer draw over weights scaled to 1/100 so fractional none-weights still count.
  let r = rnd(Math.max(1, Math.round(total * 100))) / 100;
  for (const it of items) {
    r -= it.weight;
    if (r < 0) return it.item;
  }
  return items[items.length - 1]!.item;
}

/**
 * Rolls a random ASHHEAD by rarity weight, like the original drop. Layers
 * that are sold out are skipped. `rnd(max)` returns an integer in [0, max);
 * defaults to crypto.randomInt so rolls can't be predicted.
 */
export function rollTraits(soldOut: SoldOut = new Set(), rnd: (max: number) => number = (m) => randomInt(m)): Traits {
  const traits: Traits = {};
  for (const slot of manifest().slots) {
    if (!slotAllowed(slot.key, traits)) {
      traits[slot.key] = null;
      continue;
    }
    const items: Array<{ item: string | null; weight: number }> = slot.options
      .filter((o) => !soldOut.has(`${slot.key}/${o.key}`))
      .map((o) => ({ item: o.key, weight: o.weight }));
    if (slot.optional) items.push({ item: null, weight: slot.noneWeight ?? 0 });
    if (!items.length) throw new Error(`No ${slot.label} layers left`);
    traits[slot.key] = pickWeighted(items, rnd);
  }
  return traits;
}

/** Marketplace attributes: one per filled slot, plus a Rarity tier from the rarest layer. */
export function attributes(traits: Traits): Array<{ trait_type: string; value: string }> {
  const order: Rarity[] = ["common", "uncommon", "rare", "legendary"];
  let top = 0;
  const out: Array<{ trait_type: string; value: string }> = [];
  for (const slot of manifest().slots) {
    const o = optionOf(slot.key, traits[slot.key]);
    if (!o) continue;
    out.push({ trait_type: slot.label, value: o.name });
    top = Math.max(top, order.indexOf(o.rarity));
  }
  const tier = order[top]!;
  out.push({ trait_type: "Rarity", value: tier[0]!.toUpperCase() + tier.slice(1) });
  return out;
}

/** Public catalog for the shop: slots, options, rarity and what's sold out. */
export function catalogView(soldOut: SoldOut) {
  const m = manifest();
  return {
    canvas: m.canvas,
    slots: m.slots.map((s) => ({
      key: s.key,
      label: s.label,
      optional: s.optional,
      options: s.options.map((o) => ({
        key: o.key,
        name: o.name,
        rarity: o.rarity,
        kind: o.kind ?? null,
        hasScarf: !!o.hasScarf,
        maxSupply: o.maxSupply ?? null,
        soldOut: soldOut.has(`${s.key}/${o.key}`),
      })),
    })),
  };
}
