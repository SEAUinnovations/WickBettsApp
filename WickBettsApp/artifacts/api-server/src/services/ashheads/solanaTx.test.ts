// Checks our hand-built Solana bytes against Metaplex's own builders (dev
// dependencies only), so the server needs no Solana SDK at runtime.
import { test } from "node:test";
import assert from "node:assert/strict";
import { verify, createPublicKey } from "node:crypto";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { createSignerFromKeypair, publicKey, signerIdentity, some, none, type Umi } from "@metaplex-foundation/umi";
import { createV1, createCollectionV1, ruleSet } from "@metaplex-foundation/mpl-core";
import { base58Decode, base58Encode, generateKeypair, keypairFromSecret } from "../crypto/solana.js";
import {
  MPL_CORE_PROGRAM,
  compileMessage,
  createAssetIx,
  createCollectionIx,
  newTransaction,
  partialSign,
  splitTransaction,
  transferIx,
  txSignature,
  type Instruction,
} from "./solanaTx.js";

const kp = () => keypairFromSecret(generateKeypair().secret);

function umiFor(payerSecret: string): Umi {
  const umi = createUmi("http://127.0.0.1:8899");
  const bytes = base58Decode(payerSecret);
  const signer = createSignerFromKeypair(umi, umi.eddsa.createKeypairFromSecretKey(bytes));
  umi.use(signerIdentity(signer));
  return umi;
}

function signerOf(umi: Umi, secret: string) {
  return createSignerFromKeypair(umi, umi.eddsa.createKeypairFromSecretKey(base58Decode(secret)));
}

function sameIx(ours: Instruction, theirs: { programId: string; keys: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>; data: Uint8Array }) {
  assert.equal(ours.programId, theirs.programId.toString());
  assert.deepEqual(
    ours.keys.map((k) => [k.pubkey, k.isSigner, k.isWritable]),
    theirs.keys.map((k) => [k.pubkey.toString(), k.isSigner, k.isWritable]),
  );
  assert.equal(Buffer.from(ours.data).toString("hex"), Buffer.from(theirs.data).toString("hex"));
}

test("CreateV1 for an asset in a collection matches mpl-core", () => {
  const payer = generateKeypair();
  const asset = generateKeypair();
  const owner = kp().publicKey;
  const collection = kp().publicKey;
  const umi = umiFor(payer.secret);
  const theirs = createV1(umi, {
    asset: signerOf(umi, asset.secret),
    collection: publicKey(collection),
    authority: umi.identity,
    payer: umi.identity,
    owner: publicKey(owner),
    name: "ASHHEAD #0001",
    uri: "https://api.example.com/api/ashheads/meta/1.json",
  }).getInstructions()[0]!;
  const ours = createAssetIx({
    asset: asset.publicKey,
    collection,
    authority: payer.publicKey,
    payer: payer.publicKey,
    owner,
    name: "ASHHEAD #0001",
    uri: "https://api.example.com/api/ashheads/meta/1.json",
  });
  sameIx(ours, theirs as never);
});

test("CreateCollectionV1 with a 5% royalty matches mpl-core", () => {
  const payer = generateKeypair();
  const coll = generateKeypair();
  const royalty = kp().publicKey;
  const umi = umiFor(payer.secret);
  const theirs = createCollectionV1(umi, {
    collection: signerOf(umi, coll.secret),
    updateAuthority: umi.identity.publicKey,
    payer: umi.identity,
    name: "ASHHEADS",
    uri: "https://api.example.com/api/ashheads/collection.json",
    plugins: [
      {
        plugin: { __kind: "Royalties", fields: [{ basisPoints: 500, creators: [{ address: publicKey(royalty), percentage: 100 }], ruleSet: ruleSet("None") }] },
        authority: none(),
      },
    ] as never,
  }).getInstructions()[0]!;
  const ours = createCollectionIx({
    collection: coll.publicKey,
    updateAuthority: payer.publicKey,
    payer: payer.publicKey,
    name: "ASHHEADS",
    uri: "https://api.example.com/api/ashheads/collection.json",
    royaltyWallet: royalty,
    bps: 500,
  });
  sameIx(ours, theirs as never);
  void some;
});

test("compiled transfer + mint message round-trips through umi and both server signatures verify", () => {
  const buyer = kp();
  const authority = kp();
  const asset = kp();
  const treasury = kp().publicKey;
  const collection = kp().publicKey;
  const blockhash = base58Encode(new Uint8Array(32).fill(5));
  const ixs = [
    transferIx(buyer.publicKey, treasury, 714_285_714n),
    createAssetIx({ asset: asset.publicKey, collection, authority: authority.publicKey, payer: authority.publicKey, owner: buyer.publicKey, name: "ASHHEAD #0007", uri: "https://x.test/m/7.json" }),
  ];
  const { message, signers } = compileMessage(buyer.publicKey, ixs, blockhash);
  assert.equal(signers[0], buyer.publicKey, "buyer pays the network fee");
  assert.deepEqual(new Set(signers), new Set([buyer.publicKey, asset.publicKey, authority.publicKey]));

  const tx = newTransaction(message, signers.length);
  partialSign(tx, message, signers, [asset, authority]);
  const { signatures, message: msg2 } = splitTransaction(tx);
  assert.equal(Buffer.from(msg2).toString("hex"), Buffer.from(message).toString("hex"));
  assert.ok(signatures[0]!.every((b) => b === 0), "buyer's slot is left empty");
  for (const k of [asset, authority]) {
    const sig = signatures[signers.indexOf(k.publicKey)]!;
    const pub = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(base58Decode(k.publicKey))]), format: "der", type: "spki" });
    assert.ok(verify(null, Buffer.from(message), pub, Buffer.from(sig)));
  }

  // umi (web3.js serializer) reads our bytes back to the same instructions.
  const umi = createUmi("http://127.0.0.1:8899");
  const parsed = umi.transactions.deserialize(tx);
  assert.equal(parsed.message.blockhash, blockhash);
  const keys = parsed.message.accounts.map(String);
  assert.equal(keys[0], buyer.publicKey);
  assert.equal(parsed.message.instructions.length, 2);
  const core = parsed.message.instructions[1]!;
  assert.equal(keys[core.programIndex], MPL_CORE_PROGRAM);
  assert.equal(Buffer.from(core.data).toString("hex"), Buffer.from(ixs[1]!.data).toString("hex"));
  assert.equal(txSignature(tx), base58Encode(signatures[0]!));
});
