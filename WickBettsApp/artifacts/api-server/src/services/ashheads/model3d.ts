// 3D exports for an ASHHEAD, written by hand (no 3D SDK):
//   GLB  a standing cutout of the character, textured with the original
//        layer art on the front and mirrored on the back, for 3D viewers,
//        marketplaces and games that load glTF.
//   VRM  the same model with a basic humanoid skeleton (VRM 1.0) so avatar
//        apps can load it: the body and head follow the hips, spine, chest,
//        neck and head bones; arm and leg bones exist so apps accept it.
// The art itself is flat, so the model is a cutout rather than a sculpted
// head; it keeps the drawing exactly as the owner made it.

import sharp from "sharp";

export interface ModelInput {
  /** Transparent-background composite (PNG). */
  imageNoBg: Buffer;
  /** Opaque box of the whole character, fractions of the canvas. */
  box: { left: number; top: number; right: number; bottom: number };
  /** Bottom of the head layer, fraction of the canvas from the top (the neck). */
  neckY: number;
  name: string;
  /** VRM meta: license page URL. */
  licenseUrl: string;
}

const HEIGHT = 1.6; // metres
const COLS = 6;
const ROWS = 24;
const TEX_MAX = 1024;

type V3 = [number, number, number];

interface Bone {
  name: string;
  parent: string | null;
  pos: V3;
}

/** Bone layout from the character's proportions: big head on top, body below. */
function bones(width: number, neckH: number): Bone[] {
  const halfW = width / 2;
  const chestH = neckH * 0.82;
  const spineH = neckH * 0.62;
  const hipsH = neckH * 0.42;
  const headH = neckH + (HEIGHT - neckH) * 0.35;
  const sh = Math.min(halfW * 0.7, 0.35);
  return [
    { name: "hips", parent: null, pos: [0, hipsH, 0] },
    { name: "spine", parent: "hips", pos: [0, spineH, 0] },
    { name: "chest", parent: "spine", pos: [0, chestH, 0] },
    { name: "neck", parent: "chest", pos: [0, neckH, 0] },
    { name: "head", parent: "neck", pos: [0, headH, 0] },
    { name: "leftUpperArm", parent: "chest", pos: [sh, chestH, 0] },
    { name: "leftLowerArm", parent: "leftUpperArm", pos: [sh * 1.5, chestH * 0.8, 0] },
    { name: "leftHand", parent: "leftLowerArm", pos: [sh * 1.8, chestH * 0.6, 0] },
    { name: "rightUpperArm", parent: "chest", pos: [-sh, chestH, 0] },
    { name: "rightLowerArm", parent: "rightUpperArm", pos: [-sh * 1.5, chestH * 0.8, 0] },
    { name: "rightHand", parent: "rightLowerArm", pos: [-sh * 1.8, chestH * 0.6, 0] },
    { name: "leftUpperLeg", parent: "hips", pos: [0.1, hipsH * 0.9, 0] },
    { name: "leftLowerLeg", parent: "leftUpperLeg", pos: [0.1, hipsH * 0.45, 0] },
    { name: "leftFoot", parent: "leftLowerLeg", pos: [0.1, 0.04, 0] },
    { name: "rightUpperLeg", parent: "hips", pos: [-0.1, hipsH * 0.9, 0] },
    { name: "rightLowerLeg", parent: "rightUpperLeg", pos: [-0.1, hipsH * 0.45, 0] },
    { name: "rightFoot", parent: "rightLowerLeg", pos: [-0.1, 0.04, 0] },
  ];
}

/** Skin weights by height along the trunk chain (hips, spine, chest, neck, head = joints 0..4). */
function weightsAt(y: number, b: Bone[]): { j: [number, number, number, number]; w: [number, number, number, number] } {
  const chain = [0, 1, 2, 3, 4].map((i) => ({ i, y: b[i]!.pos[1] }));
  if (y <= chain[0]!.y) return { j: [0, 0, 0, 0], w: [1, 0, 0, 0] };
  for (let k = 0; k < chain.length - 1; k++) {
    const a = chain[k]!;
    const c = chain[k + 1]!;
    if (y <= c.y) {
      const t = (y - a.y) / (c.y - a.y);
      return { j: [a.i, c.i, 0, 0], w: [1 - t, t, 0, 0] };
    }
  }
  return { j: [4, 0, 0, 0], w: [1, 0, 0, 0] };
}

class Bin {
  chunks: Buffer[] = [];
  length = 0;
  views: Array<{ buffer: 0; byteOffset: number; byteLength: number; target?: number }> = [];
  add(buf: Buffer, target?: number): number {
    const pad = (4 - (this.length % 4)) % 4;
    if (pad) {
      this.chunks.push(Buffer.alloc(pad));
      this.length += pad;
    }
    this.views.push({ buffer: 0, byteOffset: this.length, byteLength: buf.length, ...(target ? { target } : {}) });
    this.chunks.push(buf);
    this.length += buf.length;
    return this.views.length - 1;
  }
  done(): Buffer {
    const pad = (4 - (this.length % 4)) % 4;
    return Buffer.concat([...this.chunks, Buffer.alloc(pad)]);
  }
}

function f32(a: number[]): Buffer {
  return Buffer.from(new Float32Array(a).buffer);
}

function glb(json: object, bin: Buffer): Buffer {
  let js = Buffer.from(JSON.stringify(json), "utf8");
  const jpad = (4 - (js.length % 4)) % 4;
  js = Buffer.concat([js, Buffer.alloc(jpad, 0x20)]);
  const total = 12 + 8 + js.length + 8 + bin.length;
  const head = Buffer.alloc(12);
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(total, 8);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(js.length, 0);
  jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(bin.length, 0);
  bh.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([head, jh, js, bh, bin]);
}

export async function buildModels(input: ModelInput): Promise<{ glb: Buffer; vrm: Buffer }> {
  const meta = await sharp(input.imageNoBg).metadata();
  const size = meta.width ?? 2048;
  const bx = input.box;
  const cropL = Math.floor(bx.left * size);
  const cropT = Math.floor(bx.top * size);
  const cropW = Math.max(1, Math.ceil((bx.right - bx.left) * size));
  const cropH = Math.max(1, Math.ceil((bx.bottom - bx.top) * size));
  const scale = Math.min(1, TEX_MAX / Math.max(cropW, cropH));
  const texture = await sharp(input.imageNoBg)
    .extract({ left: cropL, top: cropT, width: Math.min(cropW, size - cropL), height: Math.min(cropH, size - cropT) })
    .resize(Math.round(cropW * scale), Math.round(cropH * scale))
    .png({ compressionLevel: 9, palette: false })
    .toBuffer();

  const width = (HEIGHT * cropW) / cropH;
  const neckFrac = Math.min(0.95, Math.max(0.2, (bx.bottom - input.neckY) / (bx.bottom - bx.top)));
  const skeleton = bones(width, HEIGHT * neckFrac);

  // Front grid (+Z, facing the viewer as VRM expects) and a mirrored back.
  const pos: number[] = [];
  const nrm: number[] = [];
  const uv: number[] = [];
  const joints: number[] = [];
  const wts: number[] = [];
  const idx: number[] = [];
  for (const side of [1, -1]) {
    const base = pos.length / 3;
    for (let r = 0; r <= ROWS; r++) {
      for (let c = 0; c <= COLS; c++) {
        const u = c / COLS;
        const v = r / ROWS; // 0 at the top
        const x = (u - 0.5) * width * side;
        const y = HEIGHT * (1 - v);
        pos.push(x, y, 0.004 * side);
        nrm.push(0, 0, side);
        uv.push(u, v); // the back shows the drawing the same way round, not mirrored
        const sw = weightsAt(y, skeleton);
        joints.push(...sw.j);
        wts.push(...sw.w);
      }
    }
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const a = base + r * (COLS + 1) + c;
        const b = a + 1;
        const d = a + COLS + 1;
        const e = d + 1;
        // Counter-clockwise seen from the side the face points to.
        if (side === 1) idx.push(a, d, b, b, d, e);
        else idx.push(a, b, d, b, e, d);
      }
    }
  }
  const nVerts = pos.length / 3;
  const xs = pos.filter((_, i) => i % 3 === 0);
  const ys = pos.filter((_, i) => i % 3 === 1);
  const zs = pos.filter((_, i) => i % 3 === 2);

  const make = (vrm: boolean): Buffer => {
    const bin = new Bin();
    const accessors: object[] = [];
    const acc = (view: number, componentType: number, count: number, type: string, extra: object = {}) => {
      accessors.push({ bufferView: view, componentType, count, type, ...extra });
      return accessors.length - 1;
    };
    const aPos = acc(bin.add(f32(pos), 34962), 5126, nVerts, "VEC3", { min: [Math.min(...xs), Math.min(...ys), Math.min(...zs)], max: [Math.max(...xs), Math.max(...ys), Math.max(...zs)] });
    const aNrm = acc(bin.add(f32(nrm), 34962), 5126, nVerts, "VEC3");
    const aUv = acc(bin.add(f32(uv), 34962), 5126, nVerts, "VEC2");
    const aIdx = acc(bin.add(Buffer.from(new Uint16Array(idx).buffer), 34963), 5123, idx.length, "SCALAR");
    const imgView = bin.add(texture);

    const attributes: Record<string, number> = { POSITION: aPos, NORMAL: aNrm, TEXCOORD_0: aUv };
    const nodes: object[] = [{ name: input.name, mesh: 0 }];
    const scene: number[] = [0];
    const extensionsUsed = ["KHR_materials_unlit"];
    const extensions: Record<string, object> = {};
    let skins: object[] | undefined;

    if (vrm) {
      attributes.JOINTS_0 = acc(bin.add(Buffer.from(new Uint8Array(joints).buffer), 34962), 5121, nVerts, "VEC4");
      attributes.WEIGHTS_0 = acc(bin.add(f32(wts), 34962), 5126, nVerts, "VEC4");
      const first = nodes.length;
      const nodeOf = new Map(skeleton.map((b, i) => [b.name, first + i]));
      for (const b of skeleton) {
        const parent = b.parent ? skeleton.find((p) => p.name === b.parent)! : null;
        const local: V3 = parent ? [b.pos[0] - parent.pos[0], b.pos[1] - parent.pos[1], b.pos[2] - parent.pos[2]] : b.pos;
        const children = skeleton.filter((c) => c.parent === b.name).map((c) => nodeOf.get(c.name)!);
        nodes.push({ name: b.name, translation: local, ...(children.length ? { children } : {}) });
      }
      scene.push(first); // hips
      const ibm: number[] = [];
      for (const b of skeleton) ibm.push(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -b.pos[0], -b.pos[1], -b.pos[2], 1);
      const aIbm = acc(bin.add(f32(ibm)), 5126, skeleton.length, "MAT4");
      skins = [{ joints: skeleton.map((b) => nodeOf.get(b.name)!), inverseBindMatrices: aIbm, skeleton: first }];
      (nodes[0] as Record<string, unknown>).skin = 0;
      extensionsUsed.push("VRMC_vrm");
      extensions.VRMC_vrm = {
        specVersion: "1.0",
        meta: {
          name: input.name,
          version: "1",
          authors: ["WickBetts"],
          copyrightInformation: "ASHHEADS art © WickBetts. The holder of this ASHHEAD's NFT may use it under the ASHHEADS holder license.",
          licenseUrl: input.licenseUrl,
          thumbnailImage: 0,
          avatarPermission: "onlySeparatelyLicensedPerson",
          allowExcessivelyViolentUsage: false,
          allowExcessivelySexualUsage: false,
          commercialUsage: "personalProfit",
          allowPoliticalOrReligiousUsage: false,
          allowAntisocialOrHateUsage: false,
          creditNotation: "unnecessary",
          allowRedistribution: false,
          modification: "prohibited",
          otherLicenseUrl: input.licenseUrl,
        },
        humanoid: { humanBones: Object.fromEntries(skeleton.map((b) => [b.name, { node: nodeOf.get(b.name)! }])) },
      };
    }

    const json = {
      asset: { version: "2.0", generator: "WickBetts ASHHEADS", copyright: "WickBetts" },
      extensionsUsed,
      ...(Object.keys(extensions).length ? { extensions } : {}),
      scene: 0,
      scenes: [{ name: input.name, nodes: scene }],
      nodes,
      meshes: [{ name: input.name, primitives: [{ attributes, indices: aIdx, material: 0, mode: 4 }] }],
      ...(skins ? { skins } : {}),
      materials: [
        {
          name: "ashhead",
          pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 1 },
          alphaMode: "MASK",
          alphaCutoff: 0.5,
          doubleSided: false,
          extensions: { KHR_materials_unlit: {} },
        },
      ],
      textures: [{ source: 0, sampler: 0 }],
      samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }],
      images: [{ name: "ashhead", bufferView: imgView, mimeType: "image/png" }],
      accessors,
      bufferViews: bin.views,
      buffers: [{ byteLength: 0 }],
    };
    const data = bin.done();
    json.buffers[0]!.byteLength = data.length;
    return glb(json, data);
  };

  return { glb: make(false), vrm: make(true) };
}
