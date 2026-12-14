import { test } from "node:test";
import assert from "node:assert/strict";
import { botTraitsFor, dominantColor, layerColor } from "./botLook.js";
import { manifest } from "./catalog.js";

const px = (list: Array<[number, number, number, number, number]>) => {
  const out: number[] = [];
  for (const [r, g, b, a, count] of list) for (let i = 0; i < count; i++) out.push(r, g, b, a);
  return Uint8Array.from(out);
};

test("dominantColor: the main fill wins over the black outline and transparent pixels", () => {
  assert.equal(dominantColor(px([[250, 60, 150, 255, 80], [0, 0, 0, 255, 30], [0, 0, 0, 0, 500]])), "#FA3C96");
});

test("dominantColor: a black face stays black; a white body stays white", () => {
  assert.equal(dominantColor(px([[5, 5, 5, 255, 90], [200, 30, 30, 255, 5]])), "#050505");
  assert.equal(dominantColor(px([[252, 252, 252, 255, 90], [0, 0, 0, 255, 10]])), "#FCFCFC");
});

test("dominantColor vivid (eyes): the colored iris, not the white or the pupil", () => {
  assert.equal(dominantColor(px([[255, 255, 255, 255, 60], [10, 10, 10, 255, 20], [30, 60, 250, 255, 25]]), { vivid: true }), "#1E3CFA");
  assert.equal(dominantColor(px([[255, 255, 255, 255, 60]]), { vivid: true }), null);
});

test("every layer the Bot World uses has a color in the real art", async () => {
  const m = manifest();
  for (const slot of ["head", "eyes", "body", "outfit", "bandana", "scarf"]) {
    for (const o of m.slots.find((x) => x.key === slot)!.options) {
      const c = await layerColor(slot, o.key, slot === "eyes");
      assert.match(c ?? "", /^#[0-9A-F]{6}$/, `${slot}/${o.key}`);
    }
  }
});

test("an ASHHEAD's traits become a Bot World character", async () => {
  const t = { background: "bg-1", body: "red-body", outfit: "blue-p-bubble-coat", scarf: "red-pmf-scarf", chain: "ash-head-vv-chain", head: "ash-head-2", eyes: "green-eyes", lids: null, nose: null, lips: "red-lip-golds", bandana: "blue-bandana" };
  const b = await botTraitsFor(t);
  assert.equal(b.face, await layerColor("head", "ash-head-2"));
  assert.equal(b.iris, await layerColor("eyes", "green-eyes", true));
  assert.equal(b.shirt, await layerColor("outfit", "blue-p-bubble-coat"));
  assert.equal(b.beanie, await layerColor("bandana", "blue-bandana"));
  assert.equal(b.bag, await layerColor("scarf", "red-pmf-scarf"));
  assert.equal(b.mouth, "gold");
  assert.equal(b.sparkle, true);
  assert.ok(b.puffer, "bubble coat → puffer");
  // No outfit: the body color is the top; no chain, no sparkle; no bandana, no beanie.
  const plainer = await botTraitsFor({ ...t, outfit: null, chain: null, bandana: null, scarf: null, lips: "tongue-red-lip" });
  assert.equal(plainer.shirt, await layerColor("body", "red-body"));
  assert.equal(plainer.sparkle, false);
  assert.equal(plainer.beanie, null);
  assert.equal(plainer.bag, null);
  assert.equal(plainer.puffer, undefined);
});

test("every possible head + eyes + body combination gives a complete character", async () => {
  const m = manifest();
  const opts = (k: string) => m.slots.find((s) => s.key === k)!.options.map((o) => o.key);
  for (const head of opts("head")) for (const eyes of opts("eyes")) {
    const b = await botTraitsFor({ background: "bg-1", body: opts("body")[0]!, outfit: null, scarf: null, chain: null, head, eyes, lids: null, nose: null, lips: opts("lips")[0]!, bandana: null });
    for (const k of ["face", "iris", "shirt", "pants"] as const) assert.match(b[k], /^#[0-9A-F]{6}$/, `${head}/${eyes} ${k}`);
  }
});
