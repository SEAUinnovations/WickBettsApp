import { pgTable, text, timestamp, boolean, real, jsonb, index } from "drizzle-orm/pg-core";

// Stock bot on Robinhood Agentic Trading (api-server services/stocks/).
// DEMO = paper trades on Robinhood prices; LIVE = real orders in the Agentic account.

/** One row ("main"): the bot's settings and last run. */
export const stockBotTable = pgTable("stock_bot", {
  id: text("id").primaryKey(),
  settings: jsonb("settings"),
  lastGradedAt: timestamp("last_graded_at"),
  lastRunAt: timestamp("last_run_at"),
  lastRun: jsonb("last_run"),
  lastError: text("last_error"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
export type StockBotRow = typeof stockBotTable.$inferSelect;

/** Playbook × ticker lanes, graded on Robinhood price history. */
export const stockLanesTable = pgTable("stock_lanes", {
  /** `${playbook}|${symbol}` */
  id: text("id").primaryKey(),
  symbol: text("symbol").notNull(),
  playbook: text("playbook").notNull(),
  stage: text("stage").notNull().default("learning"),
  stageReason: text("stage_reason"),
  stats: jsonb("stats"),
  enabled: boolean("enabled").notNull().default(false),
  gradedAt: timestamp("graded_at"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
export type StockLane = typeof stockLanesTable.$inferSelect;

/** Positions the bot opened: paper (demo) or live. */
export const stockPositionsTable = pgTable(
  "stock_positions",
  {
    id: text("id").primaryKey(),
    /** "paper" | "live" */
    mode: text("mode").notNull(),
    symbol: text("symbol").notNull(),
    laneId: text("lane_id"),
    qty: real("qty").notNull(),
    entryPrice: real("entry_price").notNull(),
    stopPrice: real("stop_price").notNull(),
    /** "open" | "closed" */
    status: text("status").notNull().default("open"),
    exitPrice: real("exit_price"),
    exitReason: text("exit_reason"),
    pnl: real("pnl"),
    brokerOrderId: text("broker_order_id"),
    /** The lane's stat card when the bot bought (api-server services/tradeBasis.ts) (0055). */
    basis: jsonb("basis"),
    openedAt: timestamp("opened_at").notNull().defaultNow(),
    closedAt: timestamp("closed_at"),
  },
  (t) => [index("stock_positions_status_idx").on(t.status, t.mode)],
);
export type StockPosition = typeof stockPositionsTable.$inferSelect;

/** LIVE orders: proposed (waiting for approval), placed, declined, failed. */
export const stockOrdersTable = pgTable("stock_orders", {
  id: text("id").primaryKey(),
  /** "buy" | "sell" */
  action: text("action").notNull(),
  symbol: text("symbol").notNull(),
  qty: real("qty").notNull(),
  limitPrice: real("limit_price"),
  stopPrice: real("stop_price"),
  laneId: text("lane_id"),
  positionId: text("position_id"),
  reason: text("reason"),
  /** pending | placed | declined | expired | failed */
  status: text("status").notNull().default("pending"),
  result: jsonb("result"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  decidedAt: timestamp("decided_at"),
});
export type StockOrder = typeof stockOrdersTable.$inferSelect;
