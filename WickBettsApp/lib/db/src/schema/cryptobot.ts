import { pgTable, text, timestamp, boolean, integer, real, jsonb } from "drizzle-orm/pg-core";

// ── Admin-only crypto bot: pump.fun via PumpPortal (docs/adr/0013-crypto-bot.md)
//
// One bot wallet, owned by the admin. Its secret key is stored only as
// AES-256-GCM ciphertext (api-server/src/lib/secretBox.ts) and never returned
// by the API. Paper mode needs no wallet at all.

/** Single row (id "default"): on/off, mode, risk caps, wallet, day stats. */
export const cryptoBotSettingsTable = pgTable("crypto_bot_settings", {
  id: text("id").primaryKey(),
  enabled: boolean("enabled").notNull().default(false),
  /** "paper" (simulated fills on live prices) | "live" (real SOL). */
  mode: text("mode").notNull().default("paper"),
  newLaunches: boolean("new_launches").notNull().default(true),
  trending: boolean("trending").notNull().default(true),
  /** SOL per new position. */
  tradeSizeSol: real("trade_size_sol").notNull().default(0.25),
  maxOpenPositions: integer("max_open_positions").notNull().default(3),
  maxTradesPerDay: integer("max_trades_per_day").notNull().default(20),
  /** Stops new entries for the UTC day once realized + open losses pass this. */
  maxDailyLossSol: real("max_daily_loss_sol").notNull().default(2),
  /** Majors: risk per trade, % of the bot's equity (pilot starts at 0.25). */
  majorsRiskPct: real("majors_risk_pct").notNull().default(1),
  /** Majors: most positions open at once (pilot starts at 1). */
  majorsMaxOpen: integer("majors_max_open").notNull().default(4),
  slippagePct: real("slippage_pct").notNull().default(15),
  priorityFeeSol: real("priority_fee_sol").notNull().default(0.0005),
  /** Virtual starting balance for paper mode. */
  paperStartSol: real("paper_start_sol").notNull().default(10),
  walletPublicKey: text("wallet_public_key"),
  walletSecretCiphertext: text("wallet_secret_ciphertext"),
  walletLabel: text("wallet_label"),
  paperLabel: text("paper_label"),
  /** Set when the admin proved they saved the key (or imported their own). */
  walletBackedUpAt: timestamp("wallet_backed_up_at"),
  /** A newly created key waiting for the backup check before it goes live. */
  walletPendingPublicKey: text("wallet_pending_public_key"),
  walletPendingCiphertext: text("wallet_pending_ciphertext"),
  /** Authenticator-app (TOTP) codes required for key actions. */
  mfaEnabled: boolean("mfa_enabled").notNull().default(false),
  mfaSecretCiphertext: text("mfa_secret_ciphertext"),
  mfaPendingCiphertext: text("mfa_pending_ciphertext"),
  /** The admin's own wallet (Phantom/MetaMask/Solflare), proven by a signed message. */
  ownerWallet: text("owner_wallet"),
  ownerWalletName: text("owner_wallet_name"),
  ownerWalletVerifiedAt: timestamp("owner_wallet_verified_at"),
  haltedReason: text("halted_reason"),
  lastError: text("last_error"),
  lastTickAt: timestamp("last_tick_at"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/** One position in a token, paper or live. */
export const cryptoPositionsTable = pgTable("crypto_positions", {
  id: text("id").primaryKey(),
  mode: text("mode").notNull(),
  /** "new_launch" | "trending" */
  strategy: text("strategy").notNull(),
  mint: text("mint").notNull(),
  symbol: text("symbol").notNull(),
  name: text("name").notNull(),
  /** "curve" while on the pump.fun bonding curve, "amm" once on PumpSwap/Raydium. */
  venue: text("venue").notNull(),
  /** "open" | "closed" */
  status: text("status").notNull().default("open"),
  /** SOL spent on the buy, fees included. */
  entrySol: real("entry_sol").notNull(),
  tokensBought: real("tokens_bought").notNull(),
  /** Tokens still held. */
  tokens: real("tokens").notNull(),
  entryPriceSol: real("entry_price_sol").notNull(),
  lastPriceSol: real("last_price_sol").notNull(),
  highPriceSol: real("high_price_sol").notNull(),
  /** SOL received from sells so far, after fees. */
  solOut: real("sol_out").notNull().default(0),
  tp1Done: boolean("tp1_done").notNull().default(false),
  solUsdAtEntry: real("sol_usd_at_entry"),
  exitReason: text("exit_reason"),
  buySignature: text("buy_signature"),
  sellSignatures: jsonb("sell_signatures").$type<string[]>(),
  /** Entry snapshot: filters, specialist read, liquidity, etc. */
  meta: jsonb("meta"),
  openedAt: timestamp("opened_at").notNull().defaultNow(),
  closedAt: timestamp("closed_at"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/** Crypto bot activity log. */
export const cryptoEventsTable = pgTable("crypto_events", {
  id: text("id").primaryKey(),
  /** buy | sell | buy_failed | sell_failed | skip | halt | resume | error | wallet | settings */
  kind: text("kind").notNull(),
  mint: text("mint"),
  symbol: text("symbol"),
  message: text("message").notNull(),
  payload: jsonb("payload"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type CryptoBotSettings = typeof cryptoBotSettingsTable.$inferSelect;
export type CryptoPosition = typeof cryptoPositionsTable.$inferSelect;

/**
 * DEMO ↔ LIVE switches, one row per bot (0043): "futures", "prop", "crypto",
 * "options". The old single row id "default" is kept but unused. DEMO: GenesisFX demo accounts trade and the crypto bot
 * paper-trades. LIVE: only GenesisFX live accounts trade and the crypto bot
 * uses real SOL. Server gates (AUTOTRADE_ALLOW_LIVE, CRYPTO_ALLOW_LIVE) still apply.
 */
export const botControlTable = pgTable("bot_control", {
  id: text("id").primaryKey(),
  /** "demo" | "live" */
  mode: text("mode").notNull().default("demo"),
  /** Owner-adjusted evaluation thresholds for this bot (services/liveGates.ts); null = defaults. */
  rules: jsonb("rules"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/** Wallets the crypto bot watches; trusted only once their observed round trips verify (0027). */
export const cryptoTrackedWalletsTable = pgTable("crypto_tracked_wallets", {
  address: text("address").primaryKey(),
  label: text("label"),
  /** Where the address came from (e.g. "GMGN leaderboard", "KOL list"): a claim, not proof. */
  source: text("source"),
  enabled: boolean("enabled").notNull().default(true),
  lastSignature: text("last_signature"),
  /** WalletScore from services/crypto/smartMoney.ts. */
  stats: jsonb("stats"),
  addedAt: timestamp("added_at").notNull().defaultNow(),
  checkedAt: timestamp("checked_at"),
});

export const cryptoWalletSwapsTable = pgTable("crypto_wallet_swaps", {
  signature: text("signature").primaryKey(),
  wallet: text("wallet").notNull(),
  mint: text("mint").notNull(),
  side: text("side").notNull(),
  sol: real("sol").notNull(),
  tokens: real("tokens").notNull(),
  at: timestamp("at").notNull(),
});

/** Research analyst output: "digest" (what the edge is) and "rumor" (token claim checks). */
export const cryptoResearchTable = pgTable("crypto_research", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  subject: text("subject"),
  /** rumor: verified | unverified | false | mixed */
  verdict: text("verdict"),
  summary: text("summary").notNull(),
  findings: jsonb("findings"),
  sources: jsonb("sources"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type CryptoTrackedWallet = typeof cryptoTrackedWalletsTable.$inferSelect;
export type CryptoResearch = typeof cryptoResearchTable.$inferSelect;

/**
 * Shadow trades (v3): every coin that passes a playbook's screen is recorded
 * with what it looked like at that moment (timing, holders, buyers…) and its
 * price is followed for a few hours, whether or not the bot bought it. The
 * playbook's rules are replayed on these real price paths: that's the
 * evidence behind each playbook's stage.
 */
export const cryptoShadowTable = pgTable("crypto_shadow", {
  id: text("id").primaryKey(),
  mint: text("mint").notNull(),
  symbol: text("symbol").notNull(),
  strategy: text("strategy").notNull(),
  /** Did it pass every entry rule (timing, rug checks)? Only these count toward the playbook. */
  passed: boolean("passed").notNull().default(false),
  pairAddress: text("pair_address"),
  entryPriceSol: real("entry_price_sol").notNull(),
  /** [secondsSinceEntry, priceSol] samples. */
  path: jsonb("path").notNull().default([]),
  features: jsonb("features"),
  /** tracking | done */
  status: text("status").notNull().default("tracking"),
  /** Replayed exits: { pnlPct, exitAt, reason, highPct }. */
  result: jsonb("result"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
export type CryptoShadow = typeof cryptoShadowTable.$inferSelect;

/** Each playbook's stage: study (shadow only) → test (paper, half size) → active (full size; required for live). */
export const cryptoPlaybooksTable = pgTable("crypto_playbooks", {
  id: text("id").primaryKey(),
  stage: text("stage").notNull(),
  stats: jsonb("stats"),
  note: text("note"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
export type CryptoPlaybook = typeof cryptoPlaybooksTable.$inferSelect;
