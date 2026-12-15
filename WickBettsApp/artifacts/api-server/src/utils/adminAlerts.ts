// Private alerts to admins (never to members): push to every admin's device
// plus email. Used by the auto-trader for halts, live orders, errors,
// restarts, stale data and the daily brief.
//
// Recipients
//   push:  every user with role "admin" and a registered Expo push token
//   email: every admin's account email, plus ADMIN_ALERT_EMAILS
//          (comma-separated) if set
// Channels per level (all levels push; email below):
//   critical  push + email, repeats allowed after 10 minutes
//   warning   push + email, repeats after 30 minutes
//   info      push only (email only if ADMIN_ALERT_EMAIL_INFO=true), repeats after 5 minutes
//             — except alerts marked `email: true` (trade plans, the daily brief,
//             new options ideas), which always email
//             (turn off with ADMIN_ALERT_EMAIL_PLANS=false)
//
// Email budget (the email provider caps sends per day; the free plan is 100):
//   - Demo and paper trade emails (anything with `digest: true`) are batched
//     into one digest email every ADMIN_ALERT_DIGEST_MINUTES (default 60),
//     sent only when there's something in it. Push still arrives per trade.
//   - Every send counts against ADMIN_ALERT_EMAIL_DAILY_MAX (default 90 a
//     day, New York day). Near the cap only critical alerts and LIVE money
//     emails go out on their own; the rest wait for the next digest. At the
//     cap only critical alerts send; the rest stay push-only.
// Never throws: alerting must not break trading.

import { Expo, type ExpoPushMessage } from "expo-server-sdk";
import { eq } from "drizzle-orm";
import { autotradeAccountsTable, db, usersTable } from "../lib/db.js";
import { isMuted, type MuteInfo } from "./alertMute.js";
import { logger } from "../lib/logger.js";
import { sendExpoPush, type PushResult } from "./pushNotifications.js";
import { sendAdminAlertEmail, type EmailSection } from "./emailNotifications.js";
import { emailRoute } from "./emailBudget.js";
import { nyRegularSession } from "./marketHours.js";
import { sql } from "drizzle-orm";

/** True the first time a key is claimed within `windowMs`, across restarts (admin_alert_log). */
export async function claimOnce(key: string, windowMs: number): Promise<boolean> {
  return claimEmail(`once:${key}`, windowMs);
}

/** True if this key's email may go now (and records it); false if it went within the cooldown. */
async function claimEmail(key: string, cooldownMs: number): Promise<boolean> {
  try {
    const res = (await db.execute(sql`
      insert into admin_alert_log (key, sent_at) values (${key}, now())
      on conflict (key) do update set sent_at = now()
      where admin_alert_log.sent_at < now() - (${cooldownMs} * interval '1 millisecond')
      returning key`)) as unknown as { rows?: unknown[] } | unknown[];
    const rows = Array.isArray(res) ? res : (res.rows ?? []);
    return rows.length > 0;
  } catch {
    return true; // table missing or DB hiccup: fall back to the in-memory cooldown
  }
}

export type AlertLevel = "critical" | "warning" | "info";

export interface AdminAlert {
  level: AlertLevel;
  title: string;
  /** Short body for the push; first line of the email. */
  body: string;
  /** Extra paragraphs for the email only. */
  details?: string[];
  /** Structured email blocks (trade plan, biases, targets), rendered as tables. */
  sections?: EmailSection[];
  /** Email even at info level (trade plans, briefs). */
  email?: boolean;
  /** Batch the email into the periodic digest (demo / paper trades). Push still goes now. */
  digest?: boolean;
  /** Real money: emailed on its own even when the daily budget is nearly used. */
  live?: boolean;
  /** Same key within the cooldown is sent only once. Defaults to title. */
  dedupeKey?: string;
  /** Skip the cooldown (e.g. a deliberate test). */
  force?: boolean;
  /**
   * Only deliver (push and email) during the US regular session, weekdays 9:30–16:00 ET:
   * for alerts about things that can only happen then (options trades).
   */
  nySessionOnly?: boolean;
  /**
   * The bot account this is about. Its notifications switch can mute it
   * (critical LIVE alerts always send; utils/alertMute.ts).
   */
  accountId?: string;
}

export interface AlertDelivery {
  skipped: string | null;
  push: PushResult & { recipients: number };
  email: { recipients: number; sent: number; errors: string[] };
}

const COOLDOWN_MS: Record<AlertLevel, number> = {
  critical: 10 * 60_000,
  warning: 30 * 60_000,
  info: 5 * 60_000,
};

const lastSent = new Map<string, number>();

// ── Daily email budget and digest ─────────────────────────────────────────

const nyDay = (t = Date.now()) => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const budget = { day: nyDay(), sent: 0 };
const dailyMax = () => Math.max(1, Number(process.env.ADMIN_ALERT_EMAIL_DAILY_MAX) || 90);
/** Emails left today (resets at midnight New York). */
export function emailBudgetLeft(): number {
  if (budget.day !== nyDay()) {
    budget.day = nyDay();
    budget.sent = 0;
  }
  return dailyMax() - budget.sent;
}
interface DigestLine { at: number; title: string; body: string }
const digestLines: DigestLine[] = [];
let digestTimer: ReturnType<typeof setInterval> | null = null;

function queueDigest(a: AdminAlert): void {
  digestLines.push({ at: Date.now(), title: a.title, body: a.body });
  if (digestLines.length > 400) digestLines.splice(0, digestLines.length - 400);
  if (!digestTimer) {
    const every = Math.max(15, Number(process.env.ADMIN_ALERT_DIGEST_MINUTES) || 60) * 60_000;
    digestTimer = setInterval(() => void flushDigest(), every);
    digestTimer.unref?.();
  }
}

/** Sends the batched demo / paper alerts as one email (no-op when empty). */
export async function flushDigest(): Promise<number> {
  if (!digestLines.length) return 0;
  const { emails } = await alertRecipients();
  if (!emails.length || emailBudgetLeft() < emails.length) return 0;
  const lines = digestLines.splice(0, digestLines.length);
  const time = (t: number) => new Date(t).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
  const subject = `[Wick Betts Digest] ${lines.length} demo / paper update${lines.length === 1 ? "" : "s"}`;
  const sections = [{ heading: "Since the last digest (New York time)", rows: lines.map((l) => [time(l.at), `${l.title}: ${l.body}`.slice(0, 300)] as [string, string]) }];
  let sent = 0;
  for (const to of emails) {
    const r = await sendAdminAlertEmail(to, subject, [`Demo and paper trades are batched here to stay within the daily email limit. Live-money alerts still email right away.`], "/admin/autotrade", sections);
    if (r.ok) sent++;
  }
  budget.sent += sent;
  return sent;
}

function extraEmails(): string[] {
  return (process.env.ADMIN_ALERT_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
}

export async function alertRecipients(): Promise<{ pushTokens: string[]; emails: string[]; admins: number }> {
  const admins = await db
    .select({ email: usersTable.email, pushToken: usersTable.pushToken })
    .from(usersTable)
    .where(eq(usersTable.role, "admin"));
  const tokens = new Set<string>();
  const emailSet = new Set<string>(extraEmails());
  for (const a of admins as Array<{ email: string; pushToken: string | null }>) {
    if (a.pushToken && Expo.isExpoPushToken(a.pushToken)) tokens.add(a.pushToken);
    emailSet.add(a.email.toLowerCase());
  }
  const pushTokens = [...tokens];
  const emails = [...emailSet];
  return { pushTokens, emails, admins: admins.length };
}

// Each account's notifications switch, cached for 30s (cleared when it changes).
let muteCache: { at: number; byId: Map<string, MuteInfo> } | null = null;
export function forgetMutedAccounts(): void {
  muteCache = null;
}
async function muteInfo(accountId: string): Promise<MuteInfo | null> {
  if (!muteCache || Date.now() - muteCache.at > 30_000) {
    const rows = await db
      .select({ id: autotradeAccountsTable.id, notificationsEnabled: autotradeAccountsTable.notificationsEnabled, environment: autotradeAccountsTable.environment })
      .from(autotradeAccountsTable);
    muteCache = { at: Date.now(), byId: new Map(rows.map((r) => [r.id, { notificationsEnabled: r.notificationsEnabled, environment: r.environment }])) };
  }
  return muteCache.byId.get(accountId) ?? null;
}

export async function sendAdminAlert(alert: AdminAlert): Promise<AlertDelivery> {
  const empty: AlertDelivery = {
    skipped: null,
    push: { sent: 0, failed: {}, invalidTokens: 0, recipients: 0 },
    email: { recipients: 0, sent: 0, errors: [] },
  };
  try {
    if (alert.accountId && !alert.force && isMuted(alert, await muteInfo(alert.accountId).catch(() => null))) {
      return { ...empty, skipped: "notifications off for this account" };
    }
    if (alert.nySessionOnly && !alert.force && !nyRegularSession()) {
      return { ...empty, skipped: "outside the New York session" };
    }
    const key = `${alert.level}:${alert.dedupeKey ?? alert.title}`;
    const now = Date.now();
    const prev = lastSent.get(key);
    if (!alert.force && prev && now - prev < COOLDOWN_MS[alert.level]) {
      return { ...empty, skipped: "duplicate within cooldown" };
    }
    lastSent.set(key, now);

    const { pushTokens, emails } = await alertRecipients();
    const prefix = alert.level === "critical" ? "🚨 " : alert.level === "warning" ? "⚠️ " : "";

    const messages: ExpoPushMessage[] = pushTokens.map((to) => ({
      to,
      sound: "default" as const,
      title: `${prefix}${alert.title}`,
      body: alert.body,
      data: { type: "admin_alert", level: alert.level, path: "/admin/autotrade" },
      priority: "high" as const,
    }));
    const push = { ...(await sendExpoPush(messages, `admin-alert:${alert.level}`)), recipients: pushTokens.length };

    const emailWanted =
      alert.level !== "info" ||
      process.env.ADMIN_ALERT_EMAIL_INFO === "true" ||
      (alert.email === true && process.env.ADMIN_ALERT_EMAIL_PLANS !== "false");
    let route = emailWanted && emails.length ? emailRoute(alert, emailBudgetLeft(), emails.length, dailyMax()) : "skip";
    // The in-memory cooldown resets on every restart: an email with the same key is sent once
    // per cooldown across restarts too (admin_alert_log).
    if (route !== "skip" && !alert.force && !(await claimEmail(key, COOLDOWN_MS[alert.level]))) route = "skip";
    if (route === "digest") queueDigest(alert);
    const email = { recipients: route === "now" ? emails.length : 0, sent: 0, errors: [] as string[] };
    if (route === "now") {
      const subject = `[Wick Betts ${alert.level === "critical" ? "CRITICAL" : alert.level === "warning" ? "Warning" : "Info"}] ${alert.title}`;
      const results = await Promise.all(emails.map((to) => sendAdminAlertEmail(to, subject, [alert.body, ...(alert.details ?? [])], "/admin/autotrade", alert.sections ?? [])));
      for (const r of results) {
        if (r.ok) email.sent++;
        else if (r.error) email.errors.push(r.error);
      }
      budget.sent += email.sent;
    }

    if (push.sent === 0 && email.sent === 0 && route !== "digest") {
      logger.error(
        { title: alert.title, level: alert.level, pushRecipients: pushTokens.length, emailRecipients: email.recipients, emailErrors: email.errors },
        "Admin alert reached nobody: register an admin device for push and/or set RESEND_API_KEY",
      );
    }
    return { skipped: null, push, email };
  } catch (err) {
    logger.error({ err, title: alert.title }, "Admin alert failed");
    return { ...empty, skipped: err instanceof Error ? err.message : String(err) };
  }
}

/** Fire-and-forget variant for hot paths. */
export function notifyAdmins(alert: AdminAlert): void {
  void sendAdminAlert(alert);
}
