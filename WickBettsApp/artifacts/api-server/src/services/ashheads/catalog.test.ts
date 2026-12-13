import { test } from "node:test";
import assert from "node:assert/strict";
import { attributes, comboHash, manifest, optionOf, rollTraits, slotAllowed, validateTraits, SLOT_ORDER } from "./catalog.js";
import { readConfig } from "./config.js";
import { usdToLamports } from "./price.js";
import { parseCoreAsset } from "./solanaTx.js";
import { base58Decode, base58Encode, generateKeypair } from "../crypto/solana.js";

/** Deterministic rnd for repeatable rolls. */
function seeded(seed: number) {
  let s = seed >>> 0;
  return (max: number) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s % max;
  };
}

test("manifest has every slot in draw order and real layers", () => {
  const m = manifest();
  assert.deepEqual(m.slots.map((s) => s.key), [...SLOT_ORDER]);
  assert.ok(m.slots.every((s) => s.options.length > 0));
  assert.equal(m.slots.find((s) => s.key === "head")!.options.length, 20);
});

test("random rolls always respect the combination rules", () => {
  const rnd = seeded(7);
  for (let i = 0; i < 2000; i++) {
    const t = rollTraits(new Set(), rnd);
    for (const slot of ["background", "body", "head", "eyes", "lips"]) assert.ok(t[slot], `${slot} filled`);
    if (optionOf("body", t.body)?.kind === "shirt") {
      assert.equal(t.outfit, null);
      assert.equal(t.scarf, null);
    }
    if (optionOf("outfit", t.outfit)?.hasScarf) assert.equal(t.scarf, null);
    assert.ok(validateTraits(t).ok, JSON.stringify(t));
  }
});

test("rarity weights show up in rolls: legendary suits are rare", () => {
  const rnd = seeded(42);
  let suits = 0;
  const N = 5000;
  for (let i = 0; i < N; i++) if (optionOf("outfit", rollTraits(new Set(), rnd).outfit)?.kind === "suit") suits++;
  assert.ok(suits / N < 0.03, `suits ${suits}/${N}`);
});

test("sold-out layers are never rolled", () => {
  const rnd = seeded(3);
  const sold = new Set(["chain/ash-head-chain", "chain/ash-head-vv-chain"]);
  for (let i = 0; i < 500; i++) assert.equal(rollTraits(sold, rnd).chain, null);
});

test("custom picks: required slots, unknown keys and conflicting layers are refused", () => {
  const ok = { background: "bg-1", body: "black-body", head: "ash-head-1", eyes: manifest().slots.find((s) => s.key === "eyes")!.options[0]!.key, lips: manifest().slots.find((s) => s.key === "lips")!.options[0]!.key };
  assert.ok(validateTraits(ok).ok);
  assert.equal(validateTraits({ ...ok, head: undefined }).ok, false);
  assert.equal(validateTraits({ ...ok, head: "not-a-head" }).ok, false);
  assert.equal(validateTraits({ ...ok, hat: "x" }).ok, false);
  const shirt = manifest().slots.find((s) => s.key === "body")!.options.find((o) => o.kind === "shirt")!.key;
  assert.equal(validateTraits({ ...ok, body: shirt, outfit: "black-p-coat" }).ok, false);
  assert.equal(validateTraits({ ...ok, outfit: "red-pmf-scarf-black-p-coat", scarf: manifest().slots.find((s) => s.key === "scarf")!.options[0]!.key }).ok, false);
  assert.equal(slotAllowed("scarf", { body: "black-body", outfit: "black-p-coat" }), true);
});

test("combo hash is order-independent and treats missing as empty", () => {
  const a = comboHash({ background: "bg-1", body: "black-body", head: "ash-head-1", eyes: "e", lips: "l" });
  const b = comboHash({ lips: "l", eyes: "e", head: "ash-head-1", body: "black-body", background: "bg-1", chain: null });
  assert.equal(a, b);
  assert.notEqual(a, comboHash({ background: "bg-2", body: "black-body", head: "ash-head-1", eyes: "e", lips: "l" }));
});

test("attributes name each layer and the top rarity tier", () => {
  const t = { background: "bg-1", body: "black-body", outfit: "grey-white-suit", head: "ash-head-1", eyes: "stoned-eyes", lips: "diamond-grill-red-lip", chain: null };
  const attrs = attributes(t);
  assert.deepEqual(attrs.find((a) => a.trait_type === "Outfit"), { trait_type: "Outfit", value: "Grey and White Suit" });
  assert.deepEqual(attrs.at(-1), { trait_type: "Rarity", value: "Legendary" });
  assert.ok(!attrs.some((a) => a.trait_type === "Chain"));
});

test("config: defaults match the plan and bad wallet addresses stop startup", () => {
  const c = readConfig({});
  assert.equal(c.priceRandomUsd, 50);
  assert.equal(c.priceCustomUsd, 250);
  assert.equal(c.supplyCap, 3333);
  assert.equal(c.royaltyBps, 500);
  assert.equal(c.salesOpen, false);
  const t = generateKeypair().publicKey;
  assert.equal(readConfig({ ASHHEAD_TREASURY_WALLET: t }).royaltyWallet, t, "royalty defaults to the treasury");
  assert.throws(() => readConfig({ ASHHEAD_TREASURY_WALLET: "not-a-wallet" }), /TREASURY/);
  assert.throws(() => readConfig({ ASHHEAD_TREASURY_WALLET: t, ASHHEAD_ROYALTY_WALLET: "0x1234" }), /ROYALTY/);
});

test("dollar prices convert to lamports, rounded up to 0.0001 SOL", () => {
  assert.equal(usdToLamports(50, 70), 714_300_000n);
  assert.equal(usdToLamports(250, 70), 3_571_500_000n);
  assert.equal(usdToLamports(50, 100), 500_000_000n);
});

test("parses a Core AssetV1 account's owner and collection", () => {
  const owner = generateKeypair().publicKey;
  const coll = generateKeypair().publicKey;
  const data = Buffer.concat([Buffer.from([1]), Buffer.from(base58Decode(owner)), Buffer.from([2]), Buffer.from(base58Decode(coll)), Buffer.alloc(40)]);
  assert.deepEqual(parseCoreAsset(data), { owner, collection: coll });
  assert.equal(parseCoreAsset(Buffer.concat([Buffer.from([5]), data.subarray(1)])), null);
  void base58Encode;
});
