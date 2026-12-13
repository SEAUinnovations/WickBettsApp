// Stacks an ASHHEAD's layers into finished images with sharp. All layers share
// one square canvas, so compositing is a straight stack in draw order.

import sharp from "sharp";
import { SLOT_ORDER, layerFile, manifest, type Traits } from "./catalog.js";

export interface Composed {
  /** Full size with background (JPEG, the NFT image). */
  image: Buffer;
  /** Full size, transparent background (PNG): the 3D texture and the "no background" download. */
  imageNoBg: Buffer;
  /** 512 px WebP with background, for cards and the bot. */
  preview: Buffer;
  size: number;
}

function layers(traits: Traits, size: "full" | "preview", withBg: boolean): string[] {
  return SLOT_ORDER.filter((s) => traits[s] && (withBg || s !== "background")).map((s) => layerFile(size, s, traits[s]!));
}

async function stack(files: string[], size: number): Promise<sharp.Sharp> {
  const base = sharp({ create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } });
  const inputs = await Promise.all(
    files.map(async (f) => ({ input: await sharp(f).resize(size, size, { fit: "fill" }).ensureAlpha().png().toBuffer() })),
  );
  return base.composite(inputs);
}

export async function composeAshhead(traits: Traits): Promise<Composed> {
  const size = manifest().canvas;
  const [image, imageNoBg, preview] = await Promise.all([
    stack(layers(traits, "full", true), size).then((s) => s.jpeg({ quality: 92, mozjpeg: true }).toBuffer()),
    stack(layers(traits, "full", false), size).then((s) => s.png({ compressionLevel: 9 }).toBuffer()),
    stack(layers(traits, "preview", true), 512).then((s) => s.webp({ quality: 86 }).toBuffer()),
  ]);
  return { image, imageNoBg, preview, size };
}

/** Bounding box of the opaque pixels, as fractions of the canvas (for sizing the 3D cutout). */
export async function opaqueBox(png: Buffer): Promise<{ left: number; top: number; right: number; bottom: number }> {
  const { data, info } = await sharp(png).resize(256, 256, { fit: "fill" }).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  let l = info.width,
    t = info.height,
    r = -1,
    b = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      if (data[y * info.width + x]! > 127) {
        if (x < l) l = x;
        if (x > r) r = x;
        if (y < t) t = y;
        if (y > b) b = y;
      }
    }
  }
  if (r < 0) return { left: 0, top: 0, right: 1, bottom: 1 };
  return { left: l / info.width, top: t / info.height, right: (r + 1) / info.width, bottom: (b + 1) / info.height };
}
