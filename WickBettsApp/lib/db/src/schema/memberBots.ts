import { pgTable, text, timestamp, boolean, integer, real, jsonb, uniqueIndex, index } from "drizzle-orm/pg-core";
import { usersTable } from "./users";

// ── Member bots (docs/adr/0017-member-strategy-selector.md) ─────────────────
// Customers build or adopt their own strategies. Paper only, and every member
// order waits for the member's own approval. The admin auto-trader is separate
// and unchanged (autotrade.ts).

/** Setup answers. One row per member. */
export const memberProfilesTable = pgTable("member_profiles", {
  userId: text("user_id")
    .primaryKey()
    .references(() => usersTable.id, { onDelete: "cascade" }),
  /** Markets the member wants: "stocks" | "options" | "futures" | "crypto". */
  markets: jsonb("markets").$type<string[]>().notNull().default([]),
  /** "new" | "some" | "experienced" */
  experience: text("experience"),
  /** Sizing only: "low" | "medium" | "high" (0.5% / 1% / 2% of paper balance per trade). */
  riskLevel: text("risk_level"),
  /** Paper account balance in USD. */
  paperBalance: real("paper_balance").notNull().default(10000),
  paperStartBalance: real("paper_start_balance").notNull().default(10000),
  /** Free plain bot look: two colors from a short palette (services/ashheads/plainLook.ts). */
  botHeadColor: text("bot_head_color"),
  botTopColor: text("bot_top_color"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/** Each acceptance of the member risk agreement. Insert-only: never updated or deleted. */
export const memberAgreementsTable = pgTable(
  "member_agreements",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    /** sha256 of the full agreement text the member saw. */
    textHash: text("text_hash").notNull(),
    typedName: text("typed_name").notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
    acceptedAt: timestamp("accepted_at").notNull().defaultNow(),
  },
  (t) => [index("member_agreements_user_idx").on(t.userId)],
);

/**
 * Admin-greenlit lanes offered as editable templates. Members copy one and
 * must review and adopt their copy; changing or withdrawing a template never
 * touches anyone's copy.
 */
export const memberLaneTemplatesTable = pgTable("member_lane_templates", {
  id: text("id").primaryKey(),
  /** The admin pipeline lane it came from (autotrade_strategies.id), for reference only. */
  sourceStrategyId: text("source_strategy_id"),
  playbook: text("playbook").notNull(),
  /** Symbol the admin lane was graded on (the member chooses their own tickers). */
  gradedSymbol: text("graded_symbol").notNull(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  /** MemberRules (services/members/rules.ts). */
  rules: jsonb("rules").notNull(),
  /** LaneStats snapshot when greenlit (simulated results). */
  stats: jsonb("stats"),
  published: boolean("published").notNull().default(true),
  publishedBy: text("published_by"),
  publishedAt: timestamp("published_at").notNull().defaultNow(),
  withdrawnAt: timestamp("withdrawn_at"),
});

/** A member's own strategy: hand-built, copied from a template, or translated by the AI builder. */
export const memberStrategiesTable = pgTable(
  "member_strategies",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** "custom" | "template" | "ai" */
    origin: text("origin").notNull().default("custom"),
    templateId: text("template_id"),
    /** MemberRules. */
    rules: jsonb("rules").notNull(),
    /** "draft" | "adopted" | "archived". Only adopted strategies can be placed on tickers. */
    status: text("status").notNull().default("draft"),
    /** Rule keys the member confirmed when adopting (services/members/rules.ts ruleChecklist). */
    confirmedRules: jsonb("confirmed_rules").$type<string[]>(),
    adoptedAt: timestamp("adopted_at"),
    /** Last backtest summary (simulated). */
    lastBacktest: jsonb("last_backtest"),
    /** The member's own words the AI builder translated, if any. */
    sourceText: text("source_text"),
    /** The bot it's attached under (stocks | options | futures | crypto), dragged on in Build your bot (0059). */
    bot: text("bot"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [index("member_strategies_user_idx").on(t.userId)],
);

/** An adopted strategy on one of the member's tickers. */
export const memberPlacementsTable = pgTable(
  "member_placements",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    strategyId: text("strategy_id")
      .notNull()
      .references(() => memberStrategiesTable.id, { onDelete: "cascade" }),
    symbol: text("symbol").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    /** Open time (ms) of the last bar that produced a proposal, so one signal = one proposal. */
    lastSignalBarTime: real("last_signal_bar_time"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("member_placements_strategy_symbol").on(t.strategyId, t.symbol)],
);

/**
 * An order the member's strategy wants to place. Nothing fills until the
 * member approves it; unanswered proposals expire. After approval it is a
 * paper position managed by the same stop / break-even / trailing rules as
 * every bot.
 */
export const memberOrdersTable = pgTable(
  "member_orders",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    placementId: text("placement_id")
      .notNull()
      .references(() => memberPlacementsTable.id, { onDelete: "cascade" }),
    strategyId: text("strategy_id").notNull(),
    symbol: text("symbol").notNull(),
    side: text("side").notNull(),
    /** Price when proposed, and the stop / target around it. */
    entry: real("entry").notNull(),
    stop: real("stop").notNull(),
    target: real("target"),
    quantity: real("quantity").notNull(),
    riskUsd: real("risk_usd").notNull(),
    /** Order preview rows (entry, stop, break-even trigger, trail, target). */
    preview: jsonb("preview").notNull(),
    reason: text("reason").notNull(),
    /** pending → approved → open → closed, or pending → rejected / expired / stale. */
    status: text("status").notNull().default("pending"),
    expiresAt: timestamp("expires_at").notNull(),
    decidedAt: timestamp("decided_at"),
    fillPrice: real("fill_price"),
    filledAt: timestamp("filled_at"),
    /** Current stop of the open paper position (moves with the trail). */
    currentStop: real("current_stop"),
    bestPrice: real("best_price"),
    exitPrice: real("exit_price"),
    exitReason: text("exit_reason"),
    closedAt: timestamp("closed_at"),
    pnlUsd: real("pnl_usd"),
    maxHoldBars: integer("max_hold_bars"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("member_orders_user_status_idx").on(t.userId, t.status)],
);

/** Lane-builder credits. Append-only ledger; the balance is the sum of delta. */
export const memberCreditLedgerTable = pgTable(
  "member_credit_ledger",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    delta: integer("delta").notNull(),
    /** "purchase" | "ai_create" | "ai_edit" | "refund" | "admin_grant" | "stripe_reversal" */
    reason: text("reason").notNull(),
    /** Job id, pack id, or note. */
    ref: text("ref"),
    /** Set on purchases: one Stripe checkout session credits once. */
    stripeSessionId: text("stripe_session_id"),
    paymentIntentId: text("payment_intent_id"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("member_credit_ledger_user_idx").on(t.userId),
    uniqueIndex("member_credit_ledger_session_reason").on(t.stripeSessionId, t.reason),
  ],
);

/** Each AI lane-builder run: what the member asked, what came back, what it cost. */
export const memberLaneJobsTable = pgTable("member_lane_jobs", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => usersTable.id, { onDelete: "cascade" }),
  /** "create" | "edit" */
  kind: text("kind").notNull(),
  strategyId: text("strategy_id"),
  prompt: text("prompt").notNull(),
  /** "running" | "done" | "needs_info" | "failed" */
  status: text("status").notNull().default("running"),
  credits: integer("credits").notNull(),
  result: jsonb("result"),
  error: text("error"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  finishedAt: timestamp("finished_at"),
});

export type MemberProfile = typeof memberProfilesTable.$inferSelect;
export type MemberLaneTemplate = typeof memberLaneTemplatesTable.$inferSelect;
export type MemberStrategy = typeof memberStrategiesTable.$inferSelect;
export type MemberPlacement = typeof memberPlacementsTable.$inferSelect;
export type MemberOrder = typeof memberOrdersTable.$inferSelect;
export type MemberLaneJob = typeof memberLaneJobsTable.$inferSelect;

/**
 * A member's own market-data subscription (Dec 2026). We can't resell exchange
 * data, so a member who wants live prices buys them from a provider directly and
 * pastes their key; their bots and charts then use it. Keys are encrypted
 * (lib/secretBox.ts). One feed per member.
 */
export const memberDataFeedsTable = pgTable("member_data_feeds", {
  userId: text("user_id")
    .primaryKey()
    .references(() => usersTable.id, { onDelete: "cascade" }),
  /** "twelvedata" | "massive" | "alpaca" | "databento" */
  provider: text("provider").notNull(),
  keyCiphertext: text("key_ciphertext").notNull(),
  /** Second credential where the provider needs one (Alpaca's secret key). */
  secretCiphertext: text("secret_ciphertext"),
  /** Alpaca: "sip" (paid, every US exchange) or "iex" (free). Detected on verify. */
  plan: text("plan"),
  /** "ok" | "error" */
  status: text("status").notNull().default("ok"),
  lastError: text("last_error"),
  verifiedAt: timestamp("verified_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type MemberDataFeed = typeof memberDataFeedsTable.$inferSelect;
