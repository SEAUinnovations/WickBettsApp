-- 0056: vision chart agent: annotated daily / 4H chart pictures, and every chart
-- pattern it confirmed tracked to its target or invalidation (the pattern stats).
CREATE TABLE IF NOT EXISTS "vision_charts" (
  "id" text PRIMARY KEY NOT NULL,
  "symbol" text NOT NULL,
  "tf" text NOT NULL,
  "image" text NOT NULL,
  "patterns" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "bias" jsonb,
  "model" text,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vision_charts_symbol_tf_idx" ON "vision_charts" ("symbol", "tf", "created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "chart_pattern_outcomes" (
  "id" text PRIMARY KEY NOT NULL,
  "symbol" text NOT NULL,
  "tf" text NOT NULL,
  "kind" text NOT NULL,
  "side" text NOT NULL,
  "entry" real NOT NULL,
  "stop" real NOT NULL,
  "target" real NOT NULL,
  "breakout_at" timestamp NOT NULL,
  "outcome" text DEFAULT 'open' NOT NULL,
  "baseline" real,
  "resolved_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL
);
