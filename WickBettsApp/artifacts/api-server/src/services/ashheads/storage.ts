// Where an ASHHEAD's files live (image, transparent image, GLB, VRM).
//
//   ASHHEAD_STORAGE=local    (default) files on disk under ASHHEAD_STORAGE_DIR,
//                            served by this API at /api/ashheads/files/<name>.
//                            On Railway, mount a volume at that directory.
//   ASHHEAD_STORAGE=arweave  permanent storage on Arweave through Irys, paid in
//                            SOL from the mint authority wallet (it tops up its
//                            Irys balance as needed; ~$0.10–0.50 per ASHHEAD).
//
// The NFT's metadata JSON is always served by this API, so a random ASHHEAD's
// traits stay hidden until it's minted (no peeking and re-rolling).

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { logger } from "../../lib/logger.js";
import { rpcUrl } from "../crypto/rpc.js";
import { config } from "./config.js";

export type StorageKind = "local" | "arweave";

export const storageKind = (): StorageKind => (process.env.ASHHEAD_STORAGE?.trim().toLowerCase() === "arweave" ? "arweave" : "local");

export function storageDir(): string {
  const env = process.env.ASHHEAD_STORAGE_DIR?.trim();
  if (env) return env;
  return existsSync("/data") ? "/data/ashheads" : path.resolve(process.cwd(), "data/ashheads");
}

const SAFE_NAME = /^[a-z0-9][a-z0-9._-]{0,120}$/;

export interface StoredFile {
  name: string;
  body: Buffer;
  contentType: string;
}

/** Local file for a stored name, or null for anything that isn't a plain file name. */
export function localPath(name: string): string | null {
  if (!SAFE_NAME.test(name) || name.includes("..")) return null;
  return path.join(storageDir(), name);
}

export async function readLocal(name: string): Promise<Buffer | null> {
  const p = localPath(name);
  if (!p || !existsSync(p)) return null;
  return readFile(p);
}

async function putLocal(files: StoredFile[]): Promise<Record<string, string>> {
  const base = config().publicApiUrl;
  if (!base) throw new Error("ASHHEAD_PUBLIC_API_URL isn't set");
  await mkdir(storageDir(), { recursive: true });
  const out: Record<string, string> = {};
  for (const f of files) {
    const p = localPath(f.name);
    if (!p) throw new Error(`Bad file name ${f.name}`);
    await writeFile(p, f.body);
    out[f.name] = `${base}/api/ashheads/files/${f.name}`;
  }
  return out;
}

// Irys is loaded only when Arweave storage is on, so local setups never load it.
type IrysClient = {
  getPrice(bytes: number): Promise<{ toString(): string; gt(x: unknown): boolean; minus(x: unknown): unknown; multipliedBy(n: number): { integerValue(): unknown } }>;
  getBalance(): Promise<unknown>;
  fund(amount: unknown): Promise<unknown>;
  upload(data: Buffer, opts: { tags: Array<{ name: string; value: string }> }): Promise<{ id: string }>;
};
let irys: Promise<IrysClient> | null = null;

async function irysClient(): Promise<IrysClient> {
  irys ??= (async () => {
    const key = process.env.ASHHEAD_MINT_AUTHORITY_KEY?.trim();
    if (!key) throw new Error("ASHHEAD_MINT_AUTHORITY_KEY isn't set (it pays for Arweave storage)");
    const { Uploader } = await import("@irys/upload");
    const { Solana } = await import("@irys/upload-solana");
    let b = Uploader(Solana).withWallet(key).withRpc(rpcUrl());
    if (config().network !== "mainnet") b = b.devnet();
    return (await b) as unknown as IrysClient;
  })();
  irys.catch(() => {
    irys = null;
  });
  return irys;
}

async function putArweave(files: StoredFile[]): Promise<Record<string, string>> {
  const client = await irysClient();
  const total = files.reduce((a, f) => a + f.body.length, 0);
  const price = await client.getPrice(total);
  const balance = await client.getBalance();
  if (price.gt(balance)) {
    const need = (price.minus(balance) as { multipliedBy(n: number): { integerValue(): unknown } }).multipliedBy(1.2).integerValue();
    logger.info({ need: String(need) }, "[ashheads] topping up Irys balance");
    await client.fund(need);
  }
  const gateway = config().network === "mainnet" ? "https://gateway.irys.xyz" : "https://devnet.irys.xyz";
  const out: Record<string, string> = {};
  for (const f of files) {
    const r = await client.upload(f.body, {
      tags: [
        { name: "Content-Type", value: f.contentType },
        { name: "App-Name", value: "ASHHEADS" },
        { name: "File-Name", value: f.name },
      ],
    });
    out[f.name] = `${gateway}/${r.id}`;
  }
  return out;
}

/** Stores the files and returns name → public URL. */
export async function storeFiles(files: StoredFile[]): Promise<Record<string, string>> {
  return storageKind() === "arweave" ? putArweave(files) : putLocal(files);
}
