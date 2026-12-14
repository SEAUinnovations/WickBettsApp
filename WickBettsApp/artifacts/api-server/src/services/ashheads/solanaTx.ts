// Minimal Solana transaction building for ASHHEADS, with no SDK: legacy
// messages, System transfers and the two Metaplex Core instructions we use
// (CreateV1 for each ASHHEAD, CreateCollectionV1 once). The byte layouts are
// checked against Metaplex's own builders in solanaTx.test.ts.

import { createHash, sign as edSign } from "node:crypto";
import { base58Decode, base58Encode, type SolanaKeypair } from "../crypto/solana.js";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const MPL_CORE_PROGRAM = "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d";

export interface AccountMeta {
  pubkey: string;
  isSigner: boolean;
  isWritable: boolean;
}

export interface Instruction {
  programId: string;
  keys: AccountMeta[];
  data: Uint8Array;
}

// ── Borsh-ish writers ──────────────────────────────────────────────────────

class Writer {
  private parts: number[] = [];
  u8(n: number) {
    this.parts.push(n & 0xff);
    return this;
  }
  u16(n: number) {
    this.parts.push(n & 0xff, (n >> 8) & 0xff);
    return this;
  }
  u32(n: number) {
    for (let i = 0; i < 4; i++) this.parts.push((n >>> (8 * i)) & 0xff);
    return this;
  }
  u64(n: bigint) {
    for (let i = 0n; i < 8n; i++) this.parts.push(Number((n >> (8n * i)) & 0xffn));
    return this;
  }
  bytes(b: Uint8Array) {
    for (const x of b) this.parts.push(x);
    return this;
  }
  str(s: string) {
    const b = Buffer.from(s, "utf8");
    return this.u32(b.length).bytes(b);
  }
  pubkey(k: string) {
    const b = base58Decode(k);
    if (b.length !== 32) throw new Error(`Bad public key ${k}`);
    return this.bytes(b);
  }
  done(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

function compactU16(n: number): number[] {
  const out: number[] = [];
  let v = n;
  for (;;) {
    const b = v & 0x7f;
    v >>= 7;
    if (v === 0) {
      out.push(b);
      return out;
    }
    out.push(b | 0x80);
  }
}

// ── Instructions ───────────────────────────────────────────────────────────

/** System Program transfer (instruction 2). */
export function transferIx(from: string, to: string, lamports: bigint): Instruction {
  return {
    programId: SYSTEM_PROGRAM,
    keys: [
      { pubkey: from, isSigner: true, isWritable: true },
      { pubkey: to, isSigner: false, isWritable: true },
    ],
    data: new Writer().u32(2).u64(lamports).done(),
  };
}

const omitted = (): AccountMeta => ({ pubkey: MPL_CORE_PROGRAM, isSigner: false, isWritable: false });

/**
 * Core CreateV1: a new asset inside our collection, owned by `owner`.
 * The asset keypair and the collection's update authority both sign; `payer`
 * pays the rent. No plugins on the asset: royalties come from the collection.
 */
export function createAssetIx(p: { asset: string; collection: string; authority: string; payer: string; owner: string; name: string; uri: string }): Instruction {
  return {
    programId: MPL_CORE_PROGRAM,
    keys: [
      { pubkey: p.asset, isSigner: true, isWritable: true },
      { pubkey: p.collection, isSigner: false, isWritable: true },
      { pubkey: p.authority, isSigner: true, isWritable: false },
      { pubkey: p.payer, isSigner: true, isWritable: true },
      { pubkey: p.owner, isSigner: false, isWritable: false },
      omitted(), // update authority: set by the collection
      { pubkey: SYSTEM_PROGRAM, isSigner: false, isWritable: false },
      omitted(), // log wrapper
    ],
    data: new Writer().u8(0).u8(0).str(p.name).str(p.uri).u8(1).u32(0).done(), // plugins: Some([])
  };
}

/**
 * Core CreateCollectionV1 with the Royalties plugin: `bps` to `royaltyWallet`
 * on every resale, enforced by Core for every asset in the collection.
 */
export function createCollectionIx(p: { collection: string; updateAuthority: string; payer: string; name: string; uri: string; royaltyWallet: string; bps: number }): Instruction {
  const w = new Writer().u8(1).str(p.name).str(p.uri);
  w.u8(1).u32(1); // Some(vec![ one plugin ])
  w.u8(0); // Plugin::Royalties
  w.u16(p.bps);
  w.u32(1).pubkey(p.royaltyWallet).u8(100); // creators: 100% to the royalty wallet
  w.u8(0); // RuleSet::None
  w.u8(0); // authority: default (update authority)
  return {
    programId: MPL_CORE_PROGRAM,
    keys: [
      { pubkey: p.collection, isSigner: true, isWritable: true },
      { pubkey: p.updateAuthority, isSigner: false, isWritable: false },
      { pubkey: p.payer, isSigner: true, isWritable: true },
      { pubkey: SYSTEM_PROGRAM, isSigner: false, isWritable: false },
    ],
    data: w.done(),
  };
}

// ── Messages and transactions ──────────────────────────────────────────────

/** Compiles a legacy message: fee payer first, then writable signers, readonly signers, writable, readonly. */
export function compileMessage(feePayer: string, ixs: Instruction[], recentBlockhash: string): { message: Uint8Array; signers: string[] } {
  const metas = new Map<string, { s: boolean; w: boolean }>();
  const touch = (k: string, s: boolean, w: boolean) => {
    const m = metas.get(k);
    if (m) {
      m.s ||= s;
      m.w ||= w;
    } else metas.set(k, { s, w });
  };
  touch(feePayer, true, true);
  for (const ix of ixs) {
    for (const k of ix.keys) touch(k.pubkey, k.isSigner, k.isWritable);
    touch(ix.programId, false, false);
  }
  const rank = (k: string) => {
    const m = metas.get(k)!;
    if (k === feePayer) return -1;
    return m.s ? (m.w ? 0 : 1) : m.w ? 2 : 3;
  };
  // Stable within each group: insertion order.
  const keys = [...metas.keys()].map((k, i) => ({ k, i })).sort((a, b) => rank(a.k) - rank(b.k) || a.i - b.i).map((x) => x.k);
  const numSigners = keys.filter((k) => metas.get(k)!.s).length;
  const roSigned = keys.filter((k) => metas.get(k)!.s && !metas.get(k)!.w).length;
  const roUnsigned = keys.filter((k) => !metas.get(k)!.s && !metas.get(k)!.w).length;
  const idx = new Map(keys.map((k, i) => [k, i]));

  const out: number[] = [numSigners, roSigned, roUnsigned, ...compactU16(keys.length)];
  for (const k of keys) out.push(...base58Decode(k));
  const bh = base58Decode(recentBlockhash);
  if (bh.length !== 32) throw new Error("Bad blockhash");
  out.push(...bh, ...compactU16(ixs.length));
  for (const ix of ixs) {
    out.push(idx.get(ix.programId)!, ...compactU16(ix.keys.length), ...ix.keys.map((k) => idx.get(k.pubkey)!));
    out.push(...compactU16(ix.data.length), ...ix.data);
  }
  return { message: Uint8Array.from(out), signers: keys.slice(0, numSigners) };
}

/** A transaction with empty signature slots, filled in by partialSign. */
export function newTransaction(message: Uint8Array, numSigners: number): Uint8Array {
  const head = compactU16(numSigners);
  const tx = new Uint8Array(head.length + numSigners * 64 + message.length);
  tx.set(head, 0);
  tx.set(message, head.length + numSigners * 64);
  return tx;
}

/** Signs `tx` in place for each keypair, at the slot its public key holds in `signers`. */
export function partialSign(tx: Uint8Array, message: Uint8Array, signers: string[], keypairs: SolanaKeypair[]): void {
  const off = compactU16(signers.length).length;
  for (const kp of keypairs) {
    const i = signers.indexOf(kp.publicKey);
    if (i < 0) throw new Error(`${kp.publicKey} isn't a signer of this transaction`);
    tx.set(edSign(null, message, kp.privateKey), off + i * 64);
  }
}

/** Splits a serialized transaction into its signatures and message bytes. */
export function splitTransaction(tx: Uint8Array): { signatures: Uint8Array[]; message: Uint8Array } {
  let n = 0;
  let shift = 0;
  let p = 0;
  for (;;) {
    const b = tx[p++];
    if (b === undefined) throw new Error("Truncated transaction");
    n |= (b & 0x7f) << shift;
    if (!(b & 0x80)) break;
    shift += 7;
  }
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < n; i++) signatures.push(tx.subarray(p + i * 64, p + (i + 1) * 64));
  return { signatures, message: tx.subarray(p + n * 64) };
}

export const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** The transaction's id: its first (fee payer's) signature in base58. */
export const txSignature = (tx: Uint8Array) => base58Encode(splitTransaction(tx).signatures[0]!);

/** Core AssetV1 account: key (1) at 0, owner at 1..33, update authority tag at 33 and key at 34..66. */
export function parseCoreAsset(data: Buffer): { owner: string; collection: string | null } | null {
  if (data.length < 66 || data[0] !== 1) return null;
  const owner = base58Encode(data.subarray(1, 33));
  const collection = data[33] === 2 ? base58Encode(data.subarray(34, 66)) : null;
  return { owner, collection };
}
