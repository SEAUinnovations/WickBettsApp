import { pgTable, text, timestamp, integer, bigint, jsonb, real, uniqueIndex, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { usersTable } from "./users";

// ── ASHHEADS (docs/adr/0018-ashheads-mint.md) ───────────────────────────────
// Season one: up to 3,333 one-of-one characters minted as Metaplex Core NFTs
// on Solana, paid in SOL only, sold on wickbetts.com only. Looks never change
// how a bot trades.

/**
 * One row per purchase attempt. A combination is taken while its row is
 * reserved, building or minted; expired rows free it again.
 *
 * status:
 *   reserved  picked (custom) or rolled (random), held until reserved_until
 *   building  a transaction was built and partly signed; waiting on the buyer
 *   minted    the asset exists on chain in the buyer's wallet
 *   expired   hold ran out, or the transaction never landed
 */
export const ashheadsTable = pgTable(
  "ashheads",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    /** "random" | "custom" */
    kind: text("kind").notNull(),
    status: text("status").notNull().default("reserved"),
    /** slot → layer key (catalog keys from assets/ashheads/manifest.json). */
    traits: jsonb("traits").$type<Record<string, string | null>>().notNull(),
    /** sha256 of the sorted traits; unique among rows that aren't expired. */
    comboHash: text("combo_hash").notNull(),
    /** "ASHHEAD #0412": assigned when the transaction is built, 1..cap. */
    number: integer("number"),
    priceUsd: real("price_usd").notNull(),
    priceLamports: bigint("price_lamports", { mode: "number" }),
    solUsd: real("sol_usd"),
    /** Wallet that pays and receives the NFT. */
    buyerWallet: text("buyer_wallet"),
    /** Core asset address (its keypair is generated per build and never stored). */
    assetAddress: text("asset_address"),
    /** sha256 of the message we partly signed; the submitted transaction must match it. */
    messageHash: text("message_hash"),
    txSignature: text("tx_signature"),
    metadataUri: text("metadata_uri"),
    /** { image, imageNoBg, glb, vrm, license } URLs. */
    media: jsonb("media").$type<Record<string, string>>(),
    /** Last owner seen on chain. */
    ownerWallet: text("owner_wallet"),
    reservedUntil: timestamp("reserved_until").notNull(),
    mintedAt: timestamp("minted_at"),
    error: text("error"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ashheads_combo_live_uq").on(t.comboHash).where(sql`status <> 'expired'`),
    uniqueIndex("ashheads_number_live_uq").on(t.number).where(sql`status <> 'expired' AND number IS NOT NULL`),
    uniqueIndex("ashheads_asset_uq").on(t.assetAddress),
    index("ashheads_user_idx").on(t.userId),
    index("ashheads_status_idx").on(t.status),
  ],
);

/** Wallets a member proved they own by signing a message. No funds move. */
export const memberWalletsTable = pgTable(
  "member_wallets",
  {
    address: text("address").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    /** The exact message that was signed. */
    message: text("message").notNull(),
    signature: text("signature").notNull(),
    /** ASHHEAD shown on the member's bot (asset address), if they picked one. */
    displayAsset: text("display_asset"),
    linkedAt: timestamp("linked_at").notNull().defaultNow(),
  },
  (t) => [index("member_wallets_user_idx").on(t.userId)],
);

export type Ashhead = typeof ashheadsTable.$inferSelect;
export type MemberWallet = typeof memberWalletsTable.$inferSelect;
