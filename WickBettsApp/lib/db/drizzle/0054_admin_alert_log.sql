-- 0054: emails sent per alert key, so restarts don't resend the same email (utils/adminAlerts.ts).
CREATE TABLE IF NOT EXISTS "admin_alert_log" (
  "key" text PRIMARY KEY,
  "sent_at" timestamptz NOT NULL DEFAULT now()
);
