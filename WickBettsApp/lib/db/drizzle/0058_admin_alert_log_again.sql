-- 0058: 0054 was dated before 0053 in the journal, so drizzle-kit (which applies only
-- migrations newer than the last one applied) skipped it and the table never existed:
-- every alert email failed its dedupe insert. Same table, idempotent.
CREATE TABLE IF NOT EXISTS "admin_alert_log" (
  "key" text PRIMARY KEY,
  "sent_at" timestamptz NOT NULL DEFAULT now()
);
