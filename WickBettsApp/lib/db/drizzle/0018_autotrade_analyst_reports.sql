-- 0018: AI financial analyst reports for the admin auto-trader (docs/adr/0012-admin-autotrade.md).
CREATE TABLE IF NOT EXISTS "autotrade_analyst_reports" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "autotrade_analyst_reports_created_idx" ON "autotrade_analyst_reports" ("created_at");
