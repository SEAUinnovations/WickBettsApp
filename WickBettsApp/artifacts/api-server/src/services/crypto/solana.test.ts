import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { base58Decode, base58Encode, keypairFromSecret, parseTransaction, signTransaction } from "./solana.js";
import { CURVE, bondingPct, reservesFromPrice, simulateBuy, simulateSell } from "./curve.js";

function newSecret(): { secret: string; pub: Uint8Array } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { secret: base58Encode(Uint8Array.from([...seed, ...pub])), pub: Uint8Array.from(pub) };
}

/** Minimal v0 transaction: 1 signature slot, header, 2 keys, blockhash, no instructions. */
function fakeTx(payer: Uint8Array, signers = 1): Uint8Array {
  const sigs = [signers, ...new Array(64 * signers).fill(0)];
  const msg = [0x80, signers, 0, 1, 2, ...payer, ...new Array(32).fill(7), ...new Array(32).fill(9), 0, 0];
  return Uint8Array.from([...sigs, ...msg]);
}

test("base58 round-trips and keeps leading zeros", () => {
  assert.equal(base58Encode(new Uint8Array(32)), "11111111111111111111111111111111");
  const bytes = Uint8Array.from([0, 0, 1, 2, 3, 250, 255]);
  assert.deepEqual(base58Decode(base58Encode(bytes)), bytes);
  assert.throws(() => base58Decode("0OIl"));
});

test("keypair from a Phantom-style secret, and mismatched keys are rejected", () => {
  const { secret, pub } = newSecret();
  const kp = keypairFromSecret(secret);
  assert.equal(kp.publicKey, base58Encode(pub));
  assert.equal(keypairFromSecret(JSON.stringify([...base58Decode(secret)])).publicKey, kp.publicKey);
  const bad = base58Decode(secret);
  bad[40] ^= 1;
  assert.throws(() => keypairFromSecret(base58Encode(bad)), /doesn't match/);
});

test("signs only transactions where the bot wallet is the sole signer and fee payer", () => {
  const { secret, pub } = newSecret();
  const kp = keypairFromSecret(secret);
  const tx = fakeTx(pub);
  const parsed = parseTransaction(tx);
  assert.equal(parsed.signers[0], kp.publicKey);
  const { signed, signature } = signTransaction(tx, kp);
  const sig = signed.subarray(1, 65);
  assert.equal(base58Encode(sig), signature);
  const pubKey = createPublicKey(kp.privateKey);
  assert.ok(verify(null, signed.subarray(parsed.messageOffset), pubKey, sig));
  // Someone else as fee payer → refused.
  assert.throws(() => signTransaction(fakeTx(new Uint8Array(32).fill(5)), kp), /fee payer/);
  // Extra signer required → refused.
  assert.throws(() => signTransaction(fakeTx(pub, 2), kp), /signers/);
});

test("bonding curve: progress, implied reserves, paper fills", () => {
  assert.equal(bondingPct(CURVE.initialVirtualTokens), 0);
  assert.equal(bondingPct(CURVE.initialVirtualTokens - CURVE.initialRealTokens), 100);
  const p0 = CURVE.initialVirtualSol / CURVE.initialVirtualTokens;
  const r = reservesFromPrice(p0);
  assert.ok(Math.abs(r.vSol - 30) < 1e-6);
  const buy = simulateBuy(1, p0, { kind: "curve" }, 0.0005);
  assert.ok(buy.tokens > 30_000_000 && buy.tokens < 35_000_000, String(buy.tokens));
  assert.ok(buy.impactPct > 3 && buy.impactPct < 6, String(buy.impactPct)); // ~3.3% impact + fees on a 30-SOL curve
  // Selling straight back loses fees + impact both ways.
  const sell = simulateSell(buy.tokens, p0 * 1.0, { kind: "curve" }, 0.0005);
  assert.ok(sell.sol < 1 && sell.sol > 0.9, String(sell.sol));
  // AMM with deep liquidity: small impact.
  const amm = simulateBuy(1, 0.00001, { kind: "amm", solLiquidity: 500 }, 0);
  assert.ok(amm.impactPct < 1.2, String(amm.impactPct));
});

test("generated wallets round-trip through import and can sign", async () => {
  const { generateKeypair } = await import("./solana.js");
  const w = generateKeypair();
  const kp = keypairFromSecret(w.secret);
  assert.equal(kp.publicKey, w.publicKey);
  assert.equal(base58Decode(w.secret).length, 64);
  const { signature } = signTransaction(fakeTx(base58Decode(w.publicKey)), kp);
  assert.ok(signature.length > 80);
  assert.notEqual(generateKeypair().publicKey, w.publicKey);
});

test("verifySolanaSignature accepts a real signature and rejects a forged one", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { verifySolanaSignature, base58Encode } = await import("./solana.js");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const address = base58Encode(new Uint8Array(pub));
  const msg = "Wick Betts: link this wallet (nonce 123)";
  const sig = sign(null, Buffer.from(msg), privateKey);
  assert.ok(verifySolanaSignature(address, msg, base58Encode(new Uint8Array(sig))));
  assert.ok(verifySolanaSignature(address, msg, Buffer.from(sig).toString("base64")));
  assert.ok(!verifySolanaSignature(address, msg + "x", base58Encode(new Uint8Array(sig))));
});
