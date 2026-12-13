// ASHHEADS mint flow (docs/adr/0018-ashheads-mint.md).
//
// 1. reserve   random (rolled by rarity, kept hidden) or custom (validated);
//              the combination is held 10 minutes, 30 if the buyer goes to get SOL.
// 2. build     re-quotes dollars → SOL, checks the wallet can pay, then builds ONE
//              transaction: buyer → treasury payment + Metaplex Core create into
//              the buyer's wallet. The asset key and the mint authority sign it
//              here; the buyer's wallet signs last. Paying and minting are atomic.
// 3. submit    the wallet-signed transaction must carry exactly the message we
//              signed; we send it and finish in the background.
// 4. finalize  checks on chain: success, the treasury got at least the quoted
//              lamports, the asset exists and the buyer owns it. Then builds the
//              image, GLB and VRM and links the paying wallet to the account.
// A sweeper expires stale holds and finishes mints whose confirm was missed.

import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { db, ashheadsTable, memberWalletsTable, type Ashhead } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { base58Decode, base58Encode, generateKeypair, keypairFromSecret, verifySolanaSignature } from "../crypto/solana.js";
import {
  confirmTransaction,
  getAccountInfo,
  getLatestBlockhash,
  getMultipleAccounts,
  getSolBalance,
  getTransaction,
  rpcCall,
  sendTransaction,
} from "../crypto/rpc.js";
import { attributes, catalogView, comboHash, layerFile, optionOf, manifest, rollTraits, validateTraits, type SoldOut, type Traits } from "./catalog.js";
import { composeAshhead, opaqueBox } from "./compose.js";
import { config, isSolanaAddress, missingSettings, mintAuthority } from "./config.js";
import { buildModels } from "./model3d.js";
import { solUsd, usdToLamports } from "./price.js";
import {
  MPL_CORE_PROGRAM,
  compileMessage,
  createAssetIx,
  createCollectionIx,
  newTransaction,
  parseCoreAsset,
  partialSign,
  sha256Hex,
  splitTransaction,
  transferIx,
  txSignature,
} from "./solanaTx.js";
import { storeFiles } from "./storage.js";
import { readFileSync } from "node:fs";

export class MintError extends Error {
  constructor(
    message: string,
    public status = 400,
    public code?: string,
  ) {
    super(message);
  }
}

const HOLD_MS = 10 * 60_000;
const GET_SOL_HOLD_MS = 30 * 60_000;
/** A built transaction's blockhash lasts ~60–90 s; give the wallet this long. */
const BUILD_MS = 3 * 60_000;
const MAX_ACTIVE_PER_USER = 3;
/** Network fee + a margin the buyer needs on top of the price (lamports). */
const FEE_MARGIN = 20_000n;

const LIVE = ne(ashheadsTable.status, "expired");
const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === "23505" || (e as { cause?: { code?: string } })?.cause?.code === "23505";

// ── Supply ─────────────────────────────────────────────────────────────────

export async function liveCount(): Promise<{ live: number; minted: number }> {
  const [r] = await db
    .select({ live: sql<number>`count(*)::int`, minted: sql<number>`count(*) filter (where ${ashheadsTable.status} = 'minted')::int` })
    .from(ashheadsTable)
    .where(LIVE);
  return { live: r?.live ?? 0, minted: r?.minted ?? 0 };
}

/** Layers whose season supply (maxSupply) is used up by live rows. */
export async function soldOutLayers(): Promise<SoldOut> {
  const rows = await db.execute<{ slot: string; key: string; n: number }>(
    sql`select t.key as slot, t.value as key, count(*)::int as n from ${ashheadsTable}, jsonb_each_text(${ashheadsTable.traits}) t where ${ashheadsTable.status} <> 'expired' group by 1, 2`,
  );
  const out: SoldOut = new Set();
  for (const r of rows.rows) {
    const o = optionOf(r.slot, r.key);
    if (o?.maxSupply && r.n >= o.maxSupply) out.add(`${r.slot}/${r.key}`);
  }
  return out;
}

export async function shopState() {
  const c = config();
  const [counts, soldOut] = await Promise.all([liveCount(), soldOutLayers()]);
  const missing = missingSettings();
  return {
    open: c.salesOpen && missing.length === 0,
    network: c.network,
    supplyCap: c.supplyCap,
    remaining: Math.max(0, c.supplyCap - counts.live),
    minted: counts.minted,
    prices: { randomUsd: c.priceRandomUsd, customUsd: c.priceCustomUsd },
    royaltyPct: c.royaltyBps / 100,
    catalog: catalogView(soldOut),
  };
}

function assertOpen() {
  const c = config();
  const missing = missingSettings();
  if (!c.salesOpen || missing.length) throw new MintError("ASHHEADS minting isn't open yet", 503, "closed");
}

// ── Views ──────────────────────────────────────────────────────────────────

/** What a buyer sees. A random ASHHEAD's look stays hidden until it's minted. */
export function viewOf(r: Ashhead) {
  const reveal = r.kind === "custom" || r.status === "minted";
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    number: r.number,
    name: r.number ? nameOf(r.number) : null,
    traits: reveal ? r.traits : null,
    attributes: reveal ? attributes(r.traits) : null,
    priceUsd: r.priceUsd,
    priceSol: r.priceLamports ? r.priceLamports / 1e9 : null,
    buyerWallet: r.buyerWallet,
    assetAddress: r.status === "minted" ? r.assetAddress : null,
    txSignature: r.txSignature,
    media: r.status === "minted" ? r.media ?? null : null,
    reservedUntil: r.reservedUntil,
    mintedAt: r.mintedAt,
    error: r.error,
  };
}

export const nameOf = (n: number) => `ASHHEAD #${String(n).padStart(4, "0")}`;

async function own(userId: string, id: string): Promise<Ashhead> {
  const [r] = await db.select().from(ashheadsTable).where(and(eq(ashheadsTable.id, id), eq(ashheadsTable.userId, userId))).limit(1);
  if (!r) throw new MintError("Not found", 404);
  return r;
}

export async function myAshheads(userId: string) {
  const rows = await db.select().from(ashheadsTable).where(and(eq(ashheadsTable.userId, userId), LIVE)).orderBy(sql`${ashheadsTable.createdAt} desc`);
  return rows.map(viewOf);
}

export async function statusOf(userId: string, id: string) {
  return viewOf(await own(userId, id));
}

// ── 1. Reserve ─────────────────────────────────────────────────────────────

export async function reserve(userId: string, kind: "random" | "custom", input?: unknown) {
  assertOpen();
  const c = config();
  const active = await db
    .select({ id: ashheadsTable.id })
    .from(ashheadsTable)
    .where(and(eq(ashheadsTable.userId, userId), inArray(ashheadsTable.status, ["reserved", "building"])));
  if (active.length >= MAX_ACTIVE_PER_USER) throw new MintError("Finish or cancel the ASHHEADS you're already checking out first", 429);
  const { live } = await liveCount();
  if (live >= c.supplyCap) throw new MintError("Season one is sold out", 409, "sold_out");

  const soldOut = await soldOutLayers();
  const priceUsd = kind === "random" ? c.priceRandomUsd : c.priceCustomUsd;
  const reservedUntil = new Date(Date.now() + HOLD_MS);

  if (kind === "custom") {
    const v = validateTraits(input);
    if (!v.ok) throw new MintError(v.error);
    for (const [slot, key] of Object.entries(v.traits)) {
      if (key && soldOut.has(`${slot}/${key}`)) throw new MintError(`${optionOf(slot, key)?.name ?? key} is sold out for season one`, 409, "layer_sold_out");
    }
    try {
      const [row] = await db
        .insert(ashheadsTable)
        .values({ id: randomUUID(), userId, kind, status: "reserved", traits: v.traits, comboHash: comboHash(v.traits), priceUsd, reservedUntil })
        .returning();
      return viewOf(row!);
    } catch (e) {
      if (isUniqueViolation(e)) throw new MintError("That exact ASHHEAD is taken. Change at least one layer.", 409, "taken");
      throw e;
    }
  }

  for (let attempt = 0; attempt < 25; attempt++) {
    const traits = rollTraits(soldOut);
    try {
      const [row] = await db
        .insert(ashheadsTable)
        .values({ id: randomUUID(), userId, kind, status: "reserved", traits, comboHash: comboHash(traits), priceUsd, reservedUntil })
        .returning();
      return viewOf(row!);
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
    }
  }
  throw new MintError("Couldn't roll a free combination; try again", 503);
}

/** "Get SOL": hold the pick for 30 minutes while the buyer buys crypto in their wallet app. */
export async function holdForSol(userId: string, id: string) {
  const r = await own(userId, id);
  if (r.status !== "reserved" && r.status !== "building") throw new MintError("This checkout has ended", 409);
  if (r.txSignature) throw new MintError("The payment was already sent; wait for it to finish", 409);
  const until = new Date(Math.max(r.reservedUntil.getTime(), Date.now() + GET_SOL_HOLD_MS));
  const [row] = await db.update(ashheadsTable).set({ reservedUntil: until, status: "reserved", messageHash: null, updatedAt: new Date() }).where(eq(ashheadsTable.id, id)).returning();
  return viewOf(row!);
}

export async function cancel(userId: string, id: string) {
  const r = await own(userId, id);
  if (r.status === "minted") throw new MintError("Already minted", 409);
  if (r.status === "building" && r.txSignature) throw new MintError("The payment was already sent; wait for it to finish", 409);
  await db.update(ashheadsTable).set({ status: "expired", updatedAt: new Date() }).where(eq(ashheadsTable.id, id));
  return { ok: true };
}

// ── 2. Build ───────────────────────────────────────────────────────────────

async function assignNumber(id: string, cap: number): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const free = await db.execute<{ n: number }>(
      sql`select n from generate_series(1, ${cap}) n where n not in (select ${ashheadsTable.number} from ${ashheadsTable} where ${ashheadsTable.status} <> 'expired' and ${ashheadsTable.number} is not null) order by n limit 1`,
    );
    const n = free.rows[0]?.n;
    if (!n) throw new MintError("Season one is sold out", 409, "sold_out");
    try {
      await db.update(ashheadsTable).set({ number: n }).where(eq(ashheadsTable.id, id));
      return n;
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
    }
  }
  throw new MintError("Busy; try again", 503);
}

export const metadataUri = (asset: string) => `${config().publicApiUrl}/api/ashheads/meta/${asset}.json`;

export type BuildResult =
  | { needSol: true; wallet: string; balanceSol: number; priceSol: number; shortSol: number; ashhead: ReturnType<typeof viewOf> }
  | { needSol: false; transaction: string; priceSol: number; solUsd: number; ashhead: ReturnType<typeof viewOf>; expiresAt: string };

export async function buildTransaction(userId: string, id: string, wallet: string): Promise<BuildResult> {
  assertOpen();
  const c = config();
  const auth = mintAuthority()!;
  if (!isSolanaAddress(wallet)) throw new MintError("That isn't a Solana wallet address");
  if (wallet === c.treasury || wallet === auth.publicKey) throw new MintError("Use your own wallet");
  let r = await own(userId, id);
  if (r.status === "minted") throw new MintError("Already minted", 409);
  if (r.status === "expired" || r.reservedUntil.getTime() < Date.now()) throw new MintError("This hold ran out. Start again.", 410, "expired");
  if (r.txSignature) throw new MintError("The payment was already sent; wait for it to finish", 409);

  const price = await solUsd();
  const lamports = usdToLamports(r.priceUsd, price.usd);
  const balance = BigInt(Math.floor((await getSolBalance(wallet)) * 1e9));
  if (balance < lamports + FEE_MARGIN) {
    const [row] = await db.update(ashheadsTable).set({ buyerWallet: wallet, priceLamports: Number(lamports), solUsd: price.usd, updatedAt: new Date() }).where(eq(ashheadsTable.id, id)).returning();
    return {
      needSol: true,
      wallet,
      balanceSol: Number(balance) / 1e9,
      priceSol: Number(lamports) / 1e9,
      shortSol: Number(lamports + FEE_MARGIN - balance) / 1e9,
      ashhead: viewOf(row!),
    };
  }

  const number = r.number ?? (await assignNumber(id, c.supplyCap));
  const assetKp = keypairFromSecret(generateKeypair().secret);
  const { blockhash } = await getLatestBlockhash();
  const ixs = [
    transferIx(wallet, c.treasury!, lamports),
    createAssetIx({
      asset: assetKp.publicKey,
      collection: c.collection!,
      authority: auth.publicKey,
      payer: auth.publicKey,
      owner: wallet,
      name: nameOf(number),
      uri: metadataUri(assetKp.publicKey),
    }),
  ];
  const { message, signers } = compileMessage(wallet, ixs, blockhash);
  const tx = newTransaction(message, signers.length);
  partialSign(tx, message, signers, [assetKp, auth]);
  const [row] = await db
    .update(ashheadsTable)
    .set({
      status: "building",
      number,
      buyerWallet: wallet,
      assetAddress: assetKp.publicKey,
      messageHash: sha256Hex(message),
      priceLamports: Number(lamports),
      solUsd: price.usd,
      reservedUntil: new Date(Math.max(r.reservedUntil.getTime(), Date.now() + BUILD_MS)),
      error: null,
      updatedAt: new Date(),
    })
    .where(eq(ashheadsTable.id, id))
    .returning();
  r = row!;
  return {
    needSol: false,
    transaction: Buffer.from(tx).toString("base64"),
    priceSol: Number(lamports) / 1e9,
    solUsd: price.usd,
    ashhead: viewOf(r),
    expiresAt: new Date(Date.now() + 75_000).toISOString(),
  };
}

// ── 3. Submit ──────────────────────────────────────────────────────────────

export async function submitSigned(userId: string, id: string, signedBase64: string) {
  const r = await own(userId, id);
  if (r.status !== "building" || !r.messageHash) throw new MintError("Build the transaction first", 409);
  if (r.txSignature) return viewOf(r);
  let tx: Uint8Array;
  try {
    tx = new Uint8Array(Buffer.from(signedBase64, "base64"));
    const { signatures, message } = splitTransaction(tx);
    if (sha256Hex(message) !== r.messageHash) throw new Error("changed");
    if (signatures.some((s) => s.every((b) => b === 0))) throw new MintError("The wallet didn't sign the transaction");
  } catch (e) {
    if (e instanceof MintError) throw e;
    throw new MintError("That isn't the transaction we prepared. Start checkout again.");
  }
  const sig = txSignature(tx);
  // Save the signature first, so a crash between send and save can't lose a paid mint.
  await db.update(ashheadsTable).set({ txSignature: sig, updatedAt: new Date() }).where(eq(ashheadsTable.id, id));
  try {
    await sendTransaction(tx);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const expired = /blockhash/i.test(msg);
    await db.update(ashheadsTable).set({ txSignature: null, status: "reserved", messageHash: null, error: msg.slice(0, 300), updatedAt: new Date() }).where(eq(ashheadsTable.id, id));
    throw new MintError(expired ? "The transaction timed out before it was sent. Try again." : `The network rejected the transaction: ${msg.slice(0, 160)}`, 409);
  }
  void finalize(id).catch((e) => logger.warn({ err: e, id }, "[ashheads] finalize after submit failed; the sweeper will retry"));
  const [row] = await db.select().from(ashheadsTable).where(eq(ashheadsTable.id, id)).limit(1);
  return viewOf(row!);
}

// ── 4. Finalize ────────────────────────────────────────────────────────────

async function onChainAsset(address: string) {
  const acc = await getAccountInfo(address);
  if (!acc || acc.owner !== MPL_CORE_PROGRAM) return null;
  return parseCoreAsset(acc.data);
}

/** Lamports the treasury received in a confirmed transaction. */
async function treasuryReceived(signature: string): Promise<bigint | null> {
  const tx = await getTransaction(signature);
  if (!tx?.meta || tx.meta.err) return null;
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  const i = keys.indexOf(config().treasury!);
  if (i < 0) return 0n;
  return BigInt(tx.meta.postBalances[i]! - tx.meta.preBalances[i]!);
}

const finalizing = new Set<string>();

export async function finalize(id: string): Promise<void> {
  if (finalizing.has(id)) return;
  finalizing.add(id);
  try {
    const [r] = await db.select().from(ashheadsTable).where(eq(ashheadsTable.id, id)).limit(1);
    if (!r || r.status !== "building" || !r.assetAddress) return;
    if (r.txSignature) {
      const conf = await confirmTransaction(r.txSignature);
      if (!conf.ok && conf.error !== "Not confirmed within 60s") {
        await db.update(ashheadsTable).set({ status: "reserved", txSignature: null, messageHash: null, error: `Transaction failed: ${conf.error}`, updatedAt: new Date() }).where(eq(ashheadsTable.id, id));
        return;
      }
      if (conf.ok) {
        const got = await treasuryReceived(r.txSignature);
        if (got === null || got < BigInt(r.priceLamports ?? 0)) {
          logger.error({ id, got: String(got), want: r.priceLamports }, "[ashheads] payment check failed");
          await db.update(ashheadsTable).set({ error: "Payment check failed; support will review", updatedAt: new Date() }).where(eq(ashheadsTable.id, id));
          return;
        }
      }
    }
    const asset = await onChainAsset(r.assetAddress);
    if (!asset) return; // not landed (yet); the sweeper retries or expires it
    if (asset.collection !== config().collection) {
      logger.error({ id, asset: r.assetAddress }, "[ashheads] asset isn't in our collection");
      return;
    }
    await db
      .update(ashheadsTable)
      .set({ status: "minted", ownerWallet: asset.owner, mintedAt: new Date(), error: null, updatedAt: new Date() })
      .where(and(eq(ashheadsTable.id, id), eq(ashheadsTable.status, "building")));
    // The paying wallet signed the mint, which proves the member owns it.
    if (r.buyerWallet) {
      await db
        .insert(memberWalletsTable)
        .values({ address: r.buyerWallet, userId: r.userId, message: `Paid for ${nameOf(r.number ?? 0)}`, signature: r.txSignature ?? "on-chain", displayAsset: r.assetAddress })
        .onConflictDoNothing();
    }
    logger.info({ id, number: r.number, asset: r.assetAddress }, "[ashheads] minted");
    await buildMedia(id).catch((e) => logger.warn({ err: e, id }, "[ashheads] media build failed; the sweeper will retry"));
  } finally {
    finalizing.delete(id);
  }
}

/** Builds and stores the image, transparent image, GLB and VRM for a minted ASHHEAD. */
export async function buildMedia(id: string): Promise<void> {
  const [r] = await db.select().from(ashheadsTable).where(eq(ashheadsTable.id, id)).limit(1);
  if (!r || r.status !== "minted" || r.media?.vrm) return;
  const composed = await composeAshhead(r.traits);
  const box = await opaqueBox(composed.imageNoBg);
  const head = await opaqueBox(readFileSync(layerFile("full", "head", r.traits.head!)));
  const name = nameOf(r.number!);
  const models = await buildModels({ imageNoBg: composed.imageNoBg, box, neckY: head.bottom, name, licenseUrl: licenseUrl() });
  const token = randomBytes(8).toString("hex");
  const base = `ashhead-${String(r.number).padStart(4, "0")}-${token}`;
  const urls = await storeFiles([
    { name: `${base}.jpg`, body: composed.image, contentType: "image/jpeg" },
    { name: `${base}-nobg.png`, body: composed.imageNoBg, contentType: "image/png" },
    { name: `${base}-preview.webp`, body: composed.preview, contentType: "image/webp" },
    { name: `${base}.glb`, body: models.glb, contentType: "model/gltf-binary" },
    { name: `${base}.vrm`, body: models.vrm, contentType: "model/gltf-binary" },
  ]);
  const media = {
    image: urls[`${base}.jpg`]!,
    imageNoBg: urls[`${base}-nobg.png`]!,
    preview: urls[`${base}-preview.webp`]!,
    glb: urls[`${base}.glb`]!,
    vrm: urls[`${base}.vrm`]!,
    license: licenseUrl(),
  };
  await db.update(ashheadsTable).set({ media, metadataUri: metadataUri(r.assetAddress!), updatedAt: new Date() }).where(eq(ashheadsTable.id, id));
}

export const licenseUrl = () => `${config().publicApiUrl ?? ""}/api/ashheads/license`;

// ── Sweeper ────────────────────────────────────────────────────────────────

export async function sweep(): Promise<void> {
  const now = new Date();
  await db
    .update(ashheadsTable)
    .set({ status: "expired", updatedAt: now })
    .where(and(eq(ashheadsTable.status, "reserved"), lt(ashheadsTable.reservedUntil, now)));
  const building = await db.select().from(ashheadsTable).where(eq(ashheadsTable.status, "building"));
  for (const r of building) {
    try {
      await finalize(r.id);
      const [after] = await db.select({ status: ashheadsTable.status }).from(ashheadsTable).where(eq(ashheadsTable.id, r.id)).limit(1);
      const staleBuild = now.getTime() - r.updatedAt.getTime() > BUILD_MS;
      if (after?.status === "building" && staleBuild && r.reservedUntil < now) {
        // The blockhash has long expired, so the transaction can never land now.
        if (!(r.assetAddress && (await onChainAsset(r.assetAddress)))) {
          await db.update(ashheadsTable).set({ status: "expired", updatedAt: now }).where(and(eq(ashheadsTable.id, r.id), eq(ashheadsTable.status, "building")));
        }
      } else if (after?.status === "building" && staleBuild && !r.txSignature) {
        // Wallet never signed; back to a plain hold until it runs out.
        await db.update(ashheadsTable).set({ status: "reserved", messageHash: null, updatedAt: now }).where(and(eq(ashheadsTable.id, r.id), eq(ashheadsTable.status, "building")));
      }
    } catch (e) {
      logger.warn({ err: e, id: r.id }, "[ashheads] sweep");
    }
  }
  const noMedia = await db.select({ id: ashheadsTable.id }).from(ashheadsTable).where(and(eq(ashheadsTable.status, "minted"), sql`${ashheadsTable.media} is null`)).limit(5);
  for (const r of noMedia) await buildMedia(r.id).catch((e) => logger.warn({ err: e, id: r.id }, "[ashheads] media retry"));
}

let sweeper: NodeJS.Timeout | null = null;
export function startSweeper() {
  if (sweeper) return;
  sweeper = setInterval(() => void sweep().catch((e) => logger.warn({ err: e }, "[ashheads] sweep failed")), 60_000);
  sweeper.unref();
}

// ── Metadata ───────────────────────────────────────────────────────────────

/** Token metadata (Metaplex JSON standard) for a minted ASHHEAD; null until minted. */
export async function metadataFor(asset: string) {
  const [r] = await db.select().from(ashheadsTable).where(and(eq(ashheadsTable.assetAddress, asset), eq(ashheadsTable.status, "minted"))).limit(1);
  if (!r || !r.number) return null;
  const c = config();
  const m = r.media;
  return {
    name: nameOf(r.number),
    symbol: "ASHHEAD",
    description:
      "An ASHHEAD from season one of the WickBetts ASHHEADS collection. Original art by WickBetts. The holder may use this character in their own content, merch and products under the ASHHEADS holder license. Looks never change how a WickBetts bot trades.",
    image: m?.image ?? `${c.publicApiUrl}/api/ashheads/preview/${asset}.webp`,
    animation_url: m?.glb,
    external_url: c.shopUrl,
    attributes: attributes(r.traits),
    properties: {
      category: "image",
      files: m
        ? [
            { uri: m.image, type: "image/jpeg" },
            { uri: m.imageNoBg, type: "image/png" },
            { uri: m.glb, type: "model/gltf-binary" },
            { uri: m.vrm, type: "model/gltf-binary", name: "vrm" },
          ]
        : [],
    },
    license: m?.license ?? licenseUrl(),
    season: 1,
  };
}

export function collectionMetadata() {
  const c = config();
  return {
    name: "ASHHEADS",
    symbol: "ASHHEAD",
    description: `Season one of ASHHEADS: up to ${c.supplyCap.toLocaleString("en-US")} one-of-one characters from the owner's original layer art. Sold on wickbetts.com. Holders get commercial rights to their own character; no profit share, yield or trading perks.`,
    image: `${c.publicApiUrl}/api/ashheads/collection.jpg`,
    external_url: c.shopUrl,
  };
}

// ── Wallets and holdings ───────────────────────────────────────────────────

export function linkMessage(userId: string, address: string, issuedAt: string) {
  return `WickBetts: link wallet ${address} to my account ${userId}.\nThis only proves I own the wallet. No funds move.\nIssued: ${issuedAt}`;
}

export async function linkWallet(userId: string, address: string, issuedAt: string, signature: string) {
  if (!isSolanaAddress(address)) throw new MintError("That isn't a Solana wallet address");
  const t = Date.parse(issuedAt);
  if (!Number.isFinite(t) || Math.abs(Date.now() - t) > 10 * 60_000) throw new MintError("That signature request expired; try again");
  const message = linkMessage(userId, address, issuedAt);
  if (!verifySolanaSignature(address, message, signature)) throw new MintError("The signature doesn't match that wallet");
  await db
    .insert(memberWalletsTable)
    .values({ address, userId, message, signature })
    .onConflictDoUpdate({ target: memberWalletsTable.address, set: { userId, message, signature, linkedAt: new Date() } });
  return { ok: true, address };
}

export async function unlinkWallet(userId: string, address: string) {
  await db.delete(memberWalletsTable).where(and(eq(memberWalletsTable.address, address), eq(memberWalletsTable.userId, userId)));
  return { ok: true };
}

/** Core assets in our collection owned by `wallet`, straight from the chain. */
async function assetsOwnedBy(wallet: string): Promise<string[] | null> {
  const collection = config().collection;
  if (!collection) return [];
  try {
    const res = await rpcCall<Array<{ pubkey: string }>>("getProgramAccounts", [
      MPL_CORE_PROGRAM,
      {
        encoding: "base64",
        dataSlice: { offset: 0, length: 0 },
        filters: [
          { memcmp: { offset: 0, bytes: base58Encode(Uint8Array.of(1)) } },
          { memcmp: { offset: 1, bytes: wallet } },
          { memcmp: { offset: 33, bytes: base58Encode(Uint8Array.from([2, ...base58Decode(collection)])) } },
        ],
      },
    ]);
    return res.map((a) => a.pubkey);
  } catch {
    return null; // RPC without getProgramAccounts: fall back to our own records
  }
}

/**
 * The ASHHEADS a member holds right now, across their linked wallets, checked
 * on chain. Includes ones bought on a marketplace. If the NFT leaves the
 * wallet, it drops off and the bot goes back to plain.
 */
export interface HeldAshhead {
  asset: string;
  name: string;
  traits: Traits;
  attributes: Array<{ trait_type: string; value: string }>;
  media: Record<string, string> | null;
  owner: string;
}

export async function holdings(userId: string): Promise<{ wallets: Array<{ address: string; linkedAt: Date }>; ashheads: HeldAshhead[]; display: string | null }> {
  const wallets = await db.select().from(memberWalletsTable).where(eq(memberWalletsTable.userId, userId));
  if (!wallets.length) return { wallets: [], ashheads: [], display: null };
  const addresses = new Set<string>();
  for (const w of wallets) {
    const owned = await assetsOwnedBy(w.address);
    if (owned) owned.forEach((a) => addresses.add(a));
    else {
      const ours = await db
        .select({ a: ashheadsTable.assetAddress })
        .from(ashheadsTable)
        .where(and(eq(ashheadsTable.status, "minted"), eq(ashheadsTable.ownerWallet, w.address)));
      ours.forEach((o) => o.a && addresses.add(o.a));
    }
  }
  const list = [...addresses];
  const accounts = list.length ? await getMultipleAccounts(list) : [];
  const walletSet = new Set(wallets.map((w) => w.address));
  const held: Array<{ asset: string; owner: string }> = [];
  list.forEach((a, i) => {
    const acc = accounts[i];
    const parsed = acc && acc.owner === MPL_CORE_PROGRAM ? parseCoreAsset(acc.data) : null;
    if (parsed && walletSet.has(parsed.owner) && parsed.collection === config().collection) held.push({ asset: a, owner: parsed.owner });
  });
  const rows = held.length
    ? await db.select().from(ashheadsTable).where(and(eq(ashheadsTable.status, "minted"), inArray(ashheadsTable.assetAddress, held.map((h) => h.asset))))
    : [];
  for (const h of held) {
    const row = rows.find((r) => r.assetAddress === h.asset);
    if (row && row.ownerWallet !== h.owner) await db.update(ashheadsTable).set({ ownerWallet: h.owner, updatedAt: new Date() }).where(eq(ashheadsTable.id, row.id));
  }
  const ashheads: HeldAshhead[] = rows.map((r) => ({
    asset: r.assetAddress!,
    name: nameOf(r.number!),
    traits: r.traits,
    attributes: attributes(r.traits),
    media: r.media ?? null,
    owner: held.find((h) => h.asset === r.assetAddress)!.owner,
  }));
  const chosen = wallets.map((w) => w.displayAsset).find((a) => a && ashheads.some((x) => x.asset === a)) ?? null;
  return {
    wallets: wallets.map((w) => ({ address: w.address, linkedAt: w.linkedAt })),
    ashheads,
    display: chosen ?? ashheads[0]?.asset ?? null,
  };
}

export async function setDisplay(userId: string, asset: string | null) {
  const h = await holdings(userId);
  if (asset && !h.ashheads.some((a) => a.asset === asset)) throw new MintError("That ASHHEAD isn't in your linked wallets");
  await db.update(memberWalletsTable).set({ displayAsset: asset }).where(eq(memberWalletsTable.userId, userId));
  return { ok: true, display: asset };
}

// ── Admin ──────────────────────────────────────────────────────────────────

export async function adminStatus() {
  const c = config();
  const auth = mintAuthority();
  const [counts, authBal] = await Promise.all([liveCount(), auth ? getSolBalance(auth.publicKey).catch(() => null) : Promise.resolve(null)]);
  return {
    network: c.network,
    salesOpen: c.salesOpen,
    missing: missingSettings(),
    treasury: c.treasury,
    royaltyWallet: c.royaltyWallet,
    royaltyPct: c.royaltyBps / 100,
    collection: c.collection,
    mintAuthority: auth?.publicKey ?? null,
    mintAuthoritySol: authBal,
    prices: { randomUsd: c.priceRandomUsd, customUsd: c.priceCustomUsd },
    supplyCap: c.supplyCap,
    ...counts,
    layers: manifest().slots.reduce((a, s) => a + s.options.length, 0),
  };
}

/**
 * Creates the ASHHEADS collection once, with the resale royalty. The mint
 * authority pays and becomes its update authority. Set the returned address as
 * ASHHEAD_COLLECTION_ADDRESS.
 */
export async function createCollection(): Promise<{ collection: string; signature: string }> {
  const c = config();
  const auth = mintAuthority();
  if (!auth) throw new MintError("Set ASHHEAD_MINT_AUTHORITY_KEY first", 409);
  if (!c.royaltyWallet) throw new MintError("Set ASHHEAD_TREASURY_WALLET first", 409);
  if (!c.publicApiUrl) throw new MintError("Set ASHHEAD_PUBLIC_API_URL first", 409);
  if (c.collection) throw new MintError("ASHHEAD_COLLECTION_ADDRESS is already set", 409);
  const coll = keypairFromSecret(generateKeypair().secret);
  const { blockhash } = await getLatestBlockhash();
  const ix = createCollectionIx({
    collection: coll.publicKey,
    updateAuthority: auth.publicKey,
    payer: auth.publicKey,
    name: "ASHHEADS",
    uri: `${c.publicApiUrl}/api/ashheads/collection.json`,
    royaltyWallet: c.royaltyWallet,
    bps: c.royaltyBps,
  });
  const { message, signers } = compileMessage(auth.publicKey, [ix], blockhash);
  const tx = newTransaction(message, signers.length);
  partialSign(tx, message, signers, [auth, coll]);
  const signature = await sendTransaction(tx);
  const conf = await confirmTransaction(signature);
  if (!conf.ok) throw new MintError(`Collection transaction failed: ${conf.error}`, 502);
  logger.info({ collection: coll.publicKey }, "[ashheads] collection created");
  return { collection: coll.publicKey, signature };
}
