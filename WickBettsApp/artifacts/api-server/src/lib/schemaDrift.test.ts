// Every column in lib/db/src/schema must be created by a migration in
// lib/db/drizzle. A column added to the schema without one makes every query
// on that table fail in production (Dec 2026: news_overrides.hidden).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

function findDbDir(): string | null {
  for (let dir = process.cwd(); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const p = path.join(dir, "lib", "db");
    if (fs.existsSync(path.join(p, "drizzle")) && fs.existsSync(path.join(p, "src", "schema"))) return p;
  }
  return null;
}

/** Created outside migrations long ago (early drizzle push / production_schema_fix.sql); present in production. */
const KNOWN = new Set([
  "users.referral_code", "users.referred_by_user_id", "users.rewarded_referral_count",
  "mentorshipBookings.session_date", "mentorshipBookings.reminder_sent_at",
  "signals.sector", "tickets.user_email", "tickets.email_sent_at",
  "referrals.referrer_id", "referrals.referred_user_id", "referrals.referred_subscription_id", "referrals.reward_amount_cents",
  "referrals.converted_at", "referrals.reward_eligible_at", "referrals.rewarded_at", "referrals.clawed_back_at", "referrals.fraud_flag",
]);

test("every schema column has a migration", (t) => {
  const dir = findDbDir();
  if (!dir) return t.skip("lib/db not found from the test's working directory");
  const sql = fs.readdirSync(path.join(dir, "drizzle")).filter((f) => f.endsWith(".sql")).map((f) => fs.readFileSync(path.join(dir, "drizzle", f), "utf8")).join("\n");
  const missing: string[] = [];
  for (const f of fs.readdirSync(path.join(dir, "src", "schema")).filter((x) => x.endsWith(".ts"))) {
    const src = fs.readFileSync(path.join(dir, "src", "schema", f), "utf8");
    for (const m of src.matchAll(/\b(?:text|integer|boolean|timestamp|jsonb|doublePrecision|real|numeric|bigint|serial|varchar|date|uuid)\(\s*"([a-z_0-9]+)"/g)) {
      const col = m[1]!;
      const key = `${f.replace(/\.ts$/, "")}.${col}`;
      if (KNOWN.has(key)) continue;
      if (!sql.includes(`"${col}"`) && !new RegExp(`\\b${col}\\b`).test(sql)) missing.push(key);
    }
  }
  assert.deepEqual(missing, [], `columns with no migration: ${missing.join(", ")}. Add a migration in lib/db/drizzle (ALTER TABLE … ADD COLUMN IF NOT EXISTS …).`);
});
