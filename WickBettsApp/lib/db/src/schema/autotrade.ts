import {
  pgTable,
  text,
  timestamp,
  boolean,
  integer,
  real,
  bigint,
  jsonb,
  index,
  uniqueIndex,
  doublePrecision,
} from "drizzle-orm/pg-core";

// ── Admin-only automated trading (docs/adr/0012-admin-autotrade.md) ─────────
//
// Only the owner's own broker accounts are connected here. Nothing in these
// tables is ever exposed to members, and the runner refuses to touch an
// account unless AUTOTRADE_ENABLED=true (and AUTOTRADE_ALLOW_LIVE=true for a
// live account). Broker passwords are stored only as AES-256-GCM ciphertext
// (see api-server/src/lib/secretBox.ts) and are never returned by the API.

/** A connected broker login + the one trading account the bot uses on it. */
export const autotradeAccountsTable = pgTable("autotrade_accounts", {
  id: text("id").primaryKey(),
  /** Only "tradelocker" today (GenesisFX Markets runs on TradeLocker). */
  provider: text("provider").notNull().default("tradelocker"),
  label: text("label").notNull(),
  /** "demo" | "live" — picks demo.tradelocker.com vs live.tradelocker.com. */
  environment: text("environment").notNull().default("demo"),
  /** The broker's TradeLocker server name shown on its login screen. */
  server: text("server").notNull(),
  email: text("email").notNull(),
  passwordCiphertext: text("password_ciphertext").notNull(),
  /** Encrypted TradeLocker tokens, reused across restarts (0026). */
  sessionCiphertext: text("session_ciphertext"),
  /** Tradovate only: API key ID (cid) and the encrypted API secret (sec). */
  apiKeyId: text("api_key_id"),
  apiSecretCiphertext: text("api_secret_ciphertext"),
  /** TradeLocker account id (path param) and accNum (header). */
  brokerAccountId: text("broker_account_id").notNull(),
  brokerAccNum: text("broker_acc_num").notNull(),
  currency: text("currency"),

  // ── Risk rules ────────────────────────────────────────────────────────
  /** Bot only trades this account when true. Off by default. */
  enabled: boolean("enabled").notNull().default(false),
  /** % of current equity risked between entry and stop on each trade. */
  riskPerTradePct: real("risk_per_trade_pct").notNull().default(1),
  /**
   * Fixed money risked per trade (account currency). When set, it replaces
   * riskPerTradePct for the account default, still capped at the 5% hard limit.
   */
  riskPerTradeAmount: real("risk_per_trade_amount"),
  /** Halts and flattens once equity is this % below the day's starting equity. */
  maxDailyLossPct: real("max_daily_loss_pct").notNull().default(3),
  maxOpenPositions: integer("max_open_positions").notNull().default(6),
  /** low | moderate | high: sets sizing and how selective the bot is (riskProfile.ts). */
  riskProfile: text("risk_profile").notNull().default("moderate"),
  maxTradesPerDay: integer("max_trades_per_day").notNull().default(3),
  /** Hard cap on lots per order, whatever the sizing math says. */
  maxLotsPerOrder: real("max_lots_per_order").notNull().default(0.1),
  /** UTC "HH:MM" window the bot may open trades in. */
  sessionStartUtc: text("session_start_utc").notNull().default("07:00"),
  sessionEndUtc: text("session_end_utc").notNull().default("20:00"),

  // ── Runtime state ─────────────────────────────────────────────────────
  /** UTC date (YYYY-MM-DD) dayStartEquity belongs to. */
  dayStartDate: text("day_start_date"),
  dayStartEquity: real("day_start_equity"),
  lastEquity: real("last_equity"),
  /** Set when a risk rule stops the bot; it stays stopped until resumed. */
  haltedReason: text("halted_reason"),
  haltedAt: timestamp("halted_at"),
  lastTickAt: timestamp("last_tick_at"),
  lastError: text("last_error"),

  // ── Prop firm (0039, services/autotrade/propfirm) ─────────────────────
  /** "lucid" when this Tradovate account is a prop firm account; null = normal account. */
  propFirm: text("prop_firm"),
  /** Lucid: flex | pro | direct | daily. */
  propPlan: text("prop_plan"),
  /** eval | funded */
  propPhase: text("prop_phase"),
  /** 25000 | 50000 | 100000 | 150000 */
  propSize: integer("prop_size"),
  /** Checkout choices: { dll?, consistency50?, drawdown? } (propfirm/lucid.ts PropOptions). */
  propOptions: jsonb("prop_options").notNull().default({}),
  /** Bot settings: { minHoldSec?, stopMode?, maxEntriesPerDay?, rrs? }. */
  propSettings: jsonb("prop_settings").notNull().default({}),
  /** Rule bookkeeping (propfirm/guard.ts PropState). */
  propState: jsonb("prop_state"),

  // ── Sign-ins (0040) ───────────────────────────────────────────────────
  /**
   * Accounts connected from the same broker login (one TradeLocker email or one
   * Sign in with Tradovate) share this id: one session, renewed once, and a new
   * sign-in refreshes all of them together.
   */
  loginGroup: text("login_group"),
  /**
   * LIVE accounts only (0049): the most of the broker balance the bot may trade
   * with. null = the whole broker balance. Kept on the account, apart from the
   * demo / paper capital (paper_capital), so a demo reset never touches it.
   * Equity = min(broker equity, this + P&L of trades opened since liveCapitalSetAt + open P&L).
   */
  liveCapitalUsd: real("live_capital_usd"),
  liveCapitalSetAt: timestamp("live_capital_set_at"),
  /**
   * Broker trade credit / bonus (0049): adds buying power, never risked as cash.
   * null = read it from the broker when it reports one. The bot's risk works
   * from cash = balance − credit; free margin (credit included) only caps size.
   */
  tradeCreditUsd: real("trade_credit_usd"),
  /** Account leverage, e.g. 500 for 1:500 (GenesisFX default). Used when the broker doesn't report free margin. */
  leverage: integer("leverage").notNull().default(500),
  /** Latest cash (balance without credit), credit and free margin, for the app (0049). */
  lastCashBalance: real("last_cash_balance"),
  lastCredit: real("last_credit"),
  lastMarginAvailable: real("last_margin_available"),
  /**
   * LIVE accounts (0049): the demo account whose strategy lanes this account
   * copies exactly (stages, backtests, retired lanes). null = picked
   * automatically (a demo on the same broker server, same email first).
   */
  laneSourceAccountId: text("lane_source_account_id"),
  /** When this LIVE account last copied its demo's lanes. Live lanes stay as copied until the next sync. */
  lanesSyncedAt: timestamp("lanes_synced_at"),
  /**
   * Deposits and withdrawals (0051), found from cash-balance changes that the
   * bot's closed trades don't explain (services/autotrade/cashFlows.ts). The
   * first cash seen counts as the first deposit. Editable in the app.
   */
  depositsUsd: real("deposits_usd"),
  withdrawalsUsd: real("withdrawals_usd"),
  cashBaselineUsd: real("cash_baseline_usd"),
  cashBaselineAt: timestamp("cash_baseline_at"),
  /** Deposits − withdrawals when the baseline was taken (first read, or your last edit). */
  flowsAtBaselineUsd: real("flows_at_baseline_usd"),
  /** An unexplained cash change seen once, waiting for a second read before it's recorded. */
  pendingCashFlow: jsonb("pending_cash_flow"),
  /**
   * Auto risk engine (0053, services/autotrade/autoRisk.ts): { auto?, peakCash?,
   * peakAt?, last? }. auto defaults on; peakCash is the high-water mark of the
   * cash the bot trades from; last is the latest plan, for the app.
   */
  riskState: jsonb("risk_state"),
  /** Push / email alerts for this account (0049). Critical LIVE alerts still send when off. */
  notificationsEnabled: boolean("notifications_enabled").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/**
 * Prop bot lanes: one GenesisFX playbook on one CME micro at a fixed reward:risk
 * (1:2, 1:3, 1:4), replayed on futures bars under the prop rules (hold ≥ 2 min,
 * trail from the first profit). Shared by every prop account.
 */
export const propLanesTable = pgTable("prop_lanes", {
  /** `${playbook}|${symbol}|${rr}` */
  id: text("id").primaryKey(),
  playbook: text("playbook").notNull(),
  symbol: text("symbol").notNull(),
  rr: real("rr").notNull(),
  /** learning | probation | active | benched (pipeline.ts stageFor). */
  stage: text("stage").notNull().default("learning"),
  stageReason: text("stage_reason"),
  stats: jsonb("stats"),
  /** Recent replayed R multiples (for the pass-odds Monte Carlo). */
  rs: jsonb("rs").notNull().default([]),
  tradesPerDay: real("trades_per_day").notNull().default(0),
  historyDays: integer("history_days").notNull().default(0),
  gradedAt: timestamp("graded_at"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/** One rule set trading one symbol on one account. */
export const autotradeStrategiesTable = pgTable("autotrade_strategies", {
  id: text("id").primaryKey(),
  accountId: text("account_id")
    .notNull()
    .references(() => autotradeAccountsTable.id, { onDelete: "cascade" }),
  /** Symbol as TradeLocker names it, e.g. "EURUSD" or "XAUUSD". */
  symbol: text("symbol").notNull(),
  enabled: boolean("enabled").notNull().default(false),
  /** "ema_cross" | "smc_confluence" (support/resistance + fair value gap + RSI). */
  type: text("type").notNull().default("ema_cross"),
  /** TradeLocker resolution: 1m, 5m, 15m, 30m, 1H, 4H, 1D. */
  timeframe: text("timeframe").notNull().default("15m"),
  fastPeriod: integer("fast_period").notNull().default(9),
  slowPeriod: integer("slow_period").notNull().default(21),
  /** Optional trend filter: only trade in the direction of this EMA. 0 = off. */
  trendPeriod: integer("trend_period").notNull().default(200),
  atrPeriod: integer("atr_period").notNull().default(14),
  stopAtrMultiple: real("stop_atr_multiple").notNull().default(1.5),
  /** Take profit at this multiple of the stop distance. */
  rewardRiskRatio: real("reward_risk_ratio").notNull().default(2),
  /** "both" | "long" | "short" */
  direction: text("direction").notNull().default("both"),
  /**
   * Units of the base asset in 1.00 lot (100000 for most FX pairs, 100 for
   * XAUUSD on many brokers). Check the broker's contract spec. Sizing assumes
   * the quote currency matches the account currency (e.g. *USD on a USD
   * account); other pairs are blocked unless you override this knowingly.
   */
  contractSize: real("contract_size").notNull().default(100000),
  /**
   * Strategy-specific settings for types other than ema_cross, e.g. the
   * smc_confluence params (see services/autotrade/strategy.ts SmcParams).
   * Missing keys fall back to the defaults.
   */
  params: jsonb("params").notNull().default({}),
  /** Let the market-context agents veto or downsize this strategy's trades. */
  useMarketContext: boolean("use_market_context").notNull().default(true),
  /** Per-symbol override of the account's risk per trade (% equity). Null = use the account's. */
  riskPerTradePct: real("risk_per_trade_pct"),
  /** Round-turn commission per 1.00 lot in account currency, used by the backtester. */
  commissionPerLot: real("commission_per_lot").notNull().default(0),
  /** Open time (ms) of the last bar acted on, so one cross = one trade. */
  lastSignalBarTime: bigint("last_signal_bar_time", { mode: "number" }),
  /** Built-in pipeline lane (services/autotrade/pipeline.ts) rather than hand-made. */
  managed: boolean("managed").notNull().default(false),
  /** Pipeline playbook key, e.g. "smc_15m". */
  playbook: text("playbook"),
  /** learning | probation | active | benched (pipeline) or manual. */
  stage: text("stage").notNull().default("manual"),
  stageReason: text("stage_reason"),
  /** LaneStats from the last grading. */
  stats: jsonb("stats"),
  gradedAt: timestamp("graded_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/** Append-only audit log of everything the bot decided or sent. */
export const autotradeEventsTable = pgTable("autotrade_events", {
  id: text("id").primaryKey(),
  accountId: text("account_id")
    .notNull()
    .references(() => autotradeAccountsTable.id, { onDelete: "cascade" }),
  strategyId: text("strategy_id"),
  /**
   * order_placed | order_failed | risk_block | signal | halt | flatten |
   * resume | error | connect
   */
  kind: text("kind").notNull(),
  symbol: text("symbol"),
  side: text("side"),
  lots: real("lots"),
  entryPrice: real("entry_price"),
  stopLoss: real("stop_loss"),
  takeProfit: real("take_profit"),
  brokerOrderId: text("broker_order_id"),
  message: text("message").notNull(),
  payload: jsonb("payload"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/** One coordinator run of the market-context agents. */
export const autotradeContextSnapshotsTable = pgTable("autotrade_context_snapshots", {
  id: text("id").primaryKey(),
  data: jsonb("data").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/** AI financial analyst reports: daily pre-market briefs and intraday updates. */
export const autotradeAnalystReportsTable = pgTable("autotrade_analyst_reports", {
  id: text("id").primaryKey(),
  /** "daily" | "intraday" */
  kind: text("kind").notNull(),
  data: jsonb("data").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/** Stored backtest results, newest shown first in the admin screen. */
export const autotradeBacktestsTable = pgTable("autotrade_backtests", {
  id: text("id").primaryKey(),
  strategyId: text("strategy_id")
    .notNull()
    .references(() => autotradeStrategiesTable.id, { onDelete: "cascade" }),
  /** Strategy settings and costs the run used, for reproducibility. */
  config: jsonb("config").notNull(),
  result: jsonb("result").notNull(),
  pass: boolean("pass").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type AutotradeAccount = typeof autotradeAccountsTable.$inferSelect;
export type AutotradeStrategy = typeof autotradeStrategiesTable.$inferSelect;
export type PropLane = typeof propLanesTable.$inferSelect;
export type AutotradeEvent = typeof autotradeEventsTable.$inferSelect;
export type AutotradeBacktest = typeof autotradeBacktestsTable.$inferSelect;

/** Closed GenesisFX trades the bot opened, for the trade journal (0024). */
export const autotradeTradesTable = pgTable("autotrade_trades", {
  id: text("id").primaryKey(),
  accountId: text("account_id")
    .notNull()
    .references(() => autotradeAccountsTable.id, { onDelete: "cascade" }),
  strategyId: text("strategy_id"),
  positionId: text("position_id").notNull(),
  symbol: text("symbol"),
  side: text("side").notNull(),
  lots: real("lots"),
  entryPrice: real("entry_price").notNull(),
  stopLoss: real("stop_loss"),
  takeProfit: real("take_profit"),
  exitPrice: real("exit_price"),
  /** Initial risk in price units (entry to original stop). */
  risk: real("risk"),
  pnl: real("pnl"),
  currency: text("currency"),
  /** target | stop | trail | closed */
  exitReason: text("exit_reason"),
  /** True when exit/P&L were inferred from the last quote rather than the broker's fill. */
  estimated: boolean("estimated").notNull().default(true),
  why: text("why"),
  meta: jsonb("meta"),
  openedAt: timestamp("opened_at").notNull(),
  closedAt: timestamp("closed_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type AutotradeTrade = typeof autotradeTradesTable.$inferSelect;

/**
 * Weekly profit goal per account (0028). The bot works toward it inside the
 * risk rules; if it falls behind it asks (request*) before trading with more
 * risk, and only an approval sets risk_multiplier above 1.
 */
export const autotradeGoalsTable = pgTable("autotrade_goals", {
  id: text("id").primaryKey(),
  accountId: text("account_id")
    .notNull()
    .references(() => autotradeAccountsTable.id, { onDelete: "cascade" }),
  /** Monday of the goal week, New York date (YYYY-MM-DD). */
  weekStart: text("week_start").notNull(),
  targetUsd: real("target_usd").notNull(),
  /** week | 2weeks | month */
  window: text("window").notNull().default("week"),
  /** Deadline (Friday 17:00 NY, or the month's last weekday). */
  endsAt: timestamp("ends_at"),
  /** How far the agents may raise size on their own to keep pace (1 = ask first). */
  autoMaxMultiplier: real("auto_max_multiplier").notNull().default(1),
  startEquity: real("start_equity"),
  /** Applied to every lane's risk this week. 1 = normal; >1 only after approval. */
  riskMultiplier: real("risk_multiplier").notNull().default(1),
  /** pending | approved | denied, or null when nothing has been asked. */
  requestStatus: text("request_status"),
  request: jsonb("request"),
  requestedAt: timestamp("requested_at"),
  decidedAt: timestamp("decided_at"),
  /** Latest assessment, for the UI and alerts. */
  assessment: jsonb("assessment"),
  metAt: timestamp("met_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type AutotradeGoal = typeof autotradeGoalsTable.$inferSelect;

/**
 * Robinhood Agentic Trading connection (0031): one row ("robinhood"). OAuth
 * tokens for Robinhood's MCP server are stored encrypted; settings hold the
 * options agent's mode and limits.
 */
export const brokerConnectionsTable = pgTable("broker_connections", {
  id: text("id").primaryKey(),
  /** Dynamically registered OAuth client id (public client, PKCE). */
  clientId: text("client_id"),
  /** {accessToken, refreshToken, expiresAt} encrypted. */
  tokenCiphertext: text("token_ciphertext"),
  connectedAt: timestamp("connected_at"),
  lastError: text("last_error"),
  settings: jsonb("settings"),
  /** Read vs order tools found on the MCP server. */
  tools: jsonb("tools"),
  lastRunAt: timestamp("last_run_at"),
  lastRun: jsonb("last_run"),
  /** Latest 0DTE backtest study. */
  zeroDteStudy: jsonb("zero_dte_study"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type BrokerConnection = typeof brokerConnectionsTable.$inferSelect;

/** Options trades the agent proposed (and what became of them). */
export const optionProposalsTable = pgTable("option_proposals", {
  id: text("id").primaryKey(),
  /** open (buy to open) | close (sell to close) */
  action: text("action").notNull(),
  symbol: text("symbol").notNull(),
  /** pending | placed | declined | expired | failed */
  status: text("status").notNull().default("pending"),
  data: jsonb("data").notNull(),
  result: jsonb("result"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  decidedAt: timestamp("decided_at"),
});

export type OptionProposal = typeof optionProposalsTable.$inferSelect;

// ── Options lab (Alpaca paper): 0DTE strategy lanes and their paper trades ──

/** One 0DTE strategy variant: backtested on real option prices, then paper traded. */
export const optionLanesTable = pgTable("option_lanes", {
  id: text("id").primaryKey(),
  /** SPY | QQQ */
  underlying: text("underlying").notNull(),
  /** LaneParams (services/alpaca/lanes.ts). */
  params: jsonb("params").notNull(),
  /** study | paper | proven | retired */
  stage: text("stage").notNull().default("study"),
  generation: integer("generation").notNull().default(0),
  parentId: text("parent_id"),
  /** Backtest on real 0DTE option bars. */
  backtest: jsonb("backtest"),
  /** Stats from this lane's actual paper trades. */
  paper: jsonb("paper"),
  score: real("score"),
  note: text("note"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
export type OptionLane = typeof optionLanesTable.$inferSelect;

export const optionPaperTradesTable = pgTable("option_paper_trades", {
  id: text("id").primaryKey(),
  laneId: text("lane_id").notNull(),
  /** NY trading date YYYY-MM-DD. */
  day: text("day").notNull(),
  underlying: text("underlying").notNull(),
  /** OCC contract symbol, e.g. SPY261208C00600000. */
  contract: text("contract").notNull(),
  side: text("side").notNull(),
  qty: integer("qty").notNull().default(1),
  /** open | closed | failed */
  status: text("status").notNull().default("open"),
  entryOrderId: text("entry_order_id"),
  exitOrderId: text("exit_order_id"),
  entryPrice: real("entry_price"),
  exitPrice: real("exit_price"),
  exitReason: text("exit_reason"),
  pnlUsd: real("pnl_usd"),
  /** Best bid seen and the trailing stop (same rules as GenesisFX, trailing.ts). */
  bestPrice: real("best_price"),
  trailStop: real("trail_stop"),
  /** Features at entry (time, range size, distance, IV, delta, spread…) for learning. */
  features: jsonb("features"),
  openedAt: timestamp("opened_at").notNull().defaultNow(),
  closedAt: timestamp("closed_at"),
});
export type OptionPaperTrade = typeof optionPaperTradesTable.$inferSelect;

/**
 * Daily at-the-money implied volatility per ticker (about 30 days out), for IV rank and
 * percentile (options guide rule 7). One row per ticker per New York trading day.
 */
export const optionIvDailyTable = pgTable(
  "option_iv_daily",
  {
    ticker: text("ticker").notNull(),
    /** NY trading date YYYY-MM-DD. */
    day: text("day").notNull(),
    iv: doublePrecision("iv").notNull(),
    spot: doublePrecision("spot"),
    expiry: text("expiry"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("option_iv_daily_key").on(t.ticker, t.day)],
);
export type OptionIvDaily = typeof optionIvDailyTable.$inferSelect;

/**
 * Starting capital for demo / paper trading: each demo bot sizes, tracks P&L
 * and paces its goal against its own capital from resetAt (e.g. $500), not the
 * broker's demo balance. Keys: "account:<autotrade account id>", "pumpfun",
 * "optionslab". Live accounts never use this.
 */
export const paperCapitalTable = pgTable("paper_capital", {
  id: text("id").primaryKey(),
  startUsd: real("start_usd").notNull(),
  resetAt: timestamp("reset_at").notNull().defaultNow(),
  /** Latest capital-based equity and the broker's own figure, for the balances panel. */
  lastEquity: real("last_equity"),
  brokerEquity: real("broker_equity"),
  /** e.g. SOL price at reset for the crypto paper wallet. */
  meta: jsonb("meta"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
export type PaperCapital = typeof paperCapitalTable.$inferSelect;

/**
 * The tickers each bot trades, chosen in the app's "Bot watchlist" step. Key
 * "options" = the options lab and desks. Empty / missing = the built-in list.
 */
export const botWatchlistsTable = pgTable("bot_watchlists", {
  id: text("id").primaryKey(),
  tickers: jsonb("tickers").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
export type BotWatchlist = typeof botWatchlistsTable.$inferSelect;

// ── Copy trading (0040, services/autotrade/copy) ─────────────────────────────
//
// One account the bot trades leads; follower accounts mirror its entries on
// the same side, each sized by its own risk rules (prop followers by their own
// Lucid limits) and protected by its own stops and trailing. Followers stop
// taking their own entries while they follow. Only between the owner's own
// accounts, and only like with like: GenesisFX (TradeLocker) with GenesisFX,
// Lucid with Lucid.

export const autotradeCopyGroupsTable = pgTable("autotrade_copy_groups", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** "tradelocker" (GenesisFX) | "prop" (Lucid on Tradovate). */
  kind: text("kind").notNull(),
  leaderAccountId: text("leader_account_id")
    .notNull()
    .references(() => autotradeAccountsTable.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  /** Also close the followers' copies when the leader's trade closes early (on by default). */
  mirrorExits: boolean("mirror_exits").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
export type CopyGroup = typeof autotradeCopyGroupsTable.$inferSelect;

/** An account follows at most one group. */
export const autotradeCopyFollowersTable = pgTable("autotrade_copy_followers", {
  accountId: text("account_id")
    .primaryKey()
    .references(() => autotradeAccountsTable.id, { onDelete: "cascade" }),
  groupId: text("group_id")
    .notNull()
    .references(() => autotradeCopyGroupsTable.id, { onDelete: "cascade" }),
  /** Scales the follower's own risk-based size (0.1 to 3). */
  multiplier: real("multiplier").notNull().default(1),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type CopyFollower = typeof autotradeCopyFollowersTable.$inferSelect;

/** One leader trade copied (or skipped) on one follower. */
export const autotradeCopyLinksTable = pgTable("autotrade_copy_links", {
  id: text("id").primaryKey(),
  groupId: text("group_id")
    .notNull()
    .references(() => autotradeCopyGroupsTable.id, { onDelete: "cascade" }),
  leaderAccountId: text("leader_account_id").notNull(),
  followerAccountId: text("follower_account_id").notNull(),
  symbol: text("symbol").notNull(),
  side: text("side").notNull(),
  leaderEntry: real("leader_entry").notNull(),
  followerEntry: real("follower_entry"),
  stopLoss: real("stop_loss"),
  takeProfit: real("take_profit"),
  qty: real("qty"),
  /** open | closed | skipped | failed */
  status: text("status").notNull(),
  reason: text("reason"),
  /** Prop: the leader's contract id; TradeLocker: null (matched by symbol, side and entry). */
  leaderKey: text("leader_key"),
  openedAt: timestamp("opened_at").notNull().defaultNow(),
  closedAt: timestamp("closed_at"),
});
export type CopyLink = typeof autotradeCopyLinksTable.$inferSelect;

/**
 * Acceptances of the automated trading and copy trading terms
 * (api-server services/autotrade/terms.ts). Insert-only: never edited.
 */
export const autotradeAgreementsTable = pgTable("autotrade_agreements", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  version: text("version").notNull(),
  /** SHA-256 of the exact text accepted. */
  fingerprint: text("fingerprint").notNull(),
  typedName: text("typed_name").notNull(),
  ip: text("ip"),
  userAgent: text("user_agent"),
  acceptedAt: timestamp("accepted_at").notNull().defaultNow(),
});
export type AutotradeAgreement = typeof autotradeAgreementsTable.$inferSelect;

// ── Vision chart agent (0056, api-server services/autotrade/vision) ──────────

/** One annotated chart picture per run: a market on the daily or 4H, with the patterns found. */
export const visionChartsTable = pgTable("vision_charts", {
  id: text("id").primaryKey(),
  symbol: text("symbol").notNull(),
  /** "1D" | "4H" */
  tf: text("tf").notNull(),
  /** PNG, base64 (the chart with the confirmed patterns drawn over it). */
  image: text("image").notNull(),
  /** Patterns as checked: points, lines, levels, confirmations, probability. */
  patterns: jsonb("patterns").notNull().default([]),
  /** The market's bias from both timeframes' patterns at that moment. */
  bias: jsonb("bias"),
  model: text("model"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("vision_charts_symbol_tf_idx").on(t.symbol, t.tf, t.createdAt)]);
export type VisionChart = typeof visionChartsTable.$inferSelect;

/** Every pattern the vision agent confirmed or is watching, tracked to its target or invalidation. */
export const chartPatternOutcomesTable = pgTable("chart_pattern_outcomes", {
  /** `${symbol}|${tf}|${kind}|${breakout bar time}` so the same pattern is tracked once. */
  id: text("id").primaryKey(),
  symbol: text("symbol").notNull(),
  tf: text("tf").notNull(),
  kind: text("kind").notNull(),
  side: text("side").notNull(),
  entry: real("entry").notNull(),
  stop: real("stop").notNull(),
  target: real("target").notNull(),
  /** Open time of the bar whose close confirmed the breakout. */
  breakoutAt: timestamp("breakout_at").notNull(),
  /** open | target | stop | expired */
  outcome: text("outcome").notNull().default("open"),
  baseline: real("baseline"),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type ChartPatternOutcome = typeof chartPatternOutcomesTable.$inferSelect;

/**
 * Each market's session levels (0059): the open, high, low and close of every Asia / London /
 * New York session on a chart, kept for break & retest entries (autotrade/sessionLevels.ts).
 */
export const marketSessionLevelsTable = pgTable(
  "market_session_levels",
  {
    id: text("id").primaryKey(),
    symbol: text("symbol").notNull(),
    timeframe: text("timeframe").notNull(),
    /** ny | london | asia */
    session: text("session").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
    open: doublePrecision("open").notNull(),
    high: doublePrecision("high").notNull(),
    low: doublePrecision("low").notNull(),
    close: doublePrecision("close").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("market_session_levels_key").on(t.symbol, t.timeframe, t.session, t.startedAt), index("market_session_levels_symbol_time").on(t.symbol, t.startedAt)],
);
