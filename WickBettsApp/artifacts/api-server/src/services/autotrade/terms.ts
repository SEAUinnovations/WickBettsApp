// The automated trading and copy trading terms the owner accepts before any
// bot or the copy trader can trade. Versioned: the text's SHA-256 fingerprint
// is stored with each acceptance (typed name, IP, device), and acceptances are
// only ever added, never edited. A new version needs a new acceptance.
//
// This is a plain-English risk acknowledgement written for the app. It is not
// legal advice; have a lawyer review it before relying on it.

import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { db, autotradeAgreementsTable } from "../../lib/db.js";
import { TERMS_VERSION, termsFingerprint } from "./termsText.js";

export { TERMS_REQUIRED, TERMS_SECTIONS, TERMS_TITLE, TERMS_VERSION, termsFingerprint, termsText, validSignature } from "./termsText.js";

let cache: { at: number; userId: string; ok: boolean } | null = null;

/** Has this user accepted the current version? (Cached 30 s.) */
export async function termsAccepted(userId: string | number): Promise<boolean> {
  const id = String(userId);
  if (cache && cache.userId === id && Date.now() - cache.at < 30_000) return cache.ok;
  const [row] = await db
    .select({ id: autotradeAgreementsTable.id })
    .from(autotradeAgreementsTable)
    .where(and(eq(autotradeAgreementsTable.userId, id), eq(autotradeAgreementsTable.version, TERMS_VERSION), eq(autotradeAgreementsTable.fingerprint, termsFingerprint())))
    .limit(1);
  cache = { at: Date.now(), userId: id, ok: Boolean(row) };
  return cache.ok;
}

/** Has any admin accepted the current version? The runner and copier check this before trading. */
let anyCache: { at: number; ok: boolean } | null = null;
export async function termsAcceptedByOwner(): Promise<boolean> {
  if (anyCache && Date.now() - anyCache.at < 30_000) return anyCache.ok;
  const [row] = await db
    .select({ id: autotradeAgreementsTable.id })
    .from(autotradeAgreementsTable)
    .where(and(eq(autotradeAgreementsTable.version, TERMS_VERSION), eq(autotradeAgreementsTable.fingerprint, termsFingerprint())))
    .limit(1);
  anyCache = { at: Date.now(), ok: Boolean(row) };
  return anyCache.ok;
}

export async function recordAcceptance(x: { userId: string | number; typedName: string; ip: string | null; userAgent: string | null }) {
  const row = {
    id: randomUUID(),
    userId: String(x.userId),
    version: TERMS_VERSION,
    fingerprint: termsFingerprint(),
    typedName: x.typedName,
    ip: x.ip?.slice(0, 80) ?? null,
    userAgent: x.userAgent?.slice(0, 300) ?? null,
  };
  await db.insert(autotradeAgreementsTable).values(row);
  cache = null;
  anyCache = null;
  return row;
}

export async function latestAcceptance(userId: string | number) {
  const [row] = await db.select().from(autotradeAgreementsTable).where(eq(autotradeAgreementsTable.userId, String(userId))).orderBy(desc(autotradeAgreementsTable.acceptedAt)).limit(1);
  return row ?? null;
}

