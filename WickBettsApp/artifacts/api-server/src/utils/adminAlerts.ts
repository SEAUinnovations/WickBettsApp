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
// Never throws: alerting must not break trading.

import { Expo, type ExpoPushMessage } from "expo-server-sdk";
import { eq } from "drizzle-orm";
import { db, usersTable } from "../lib/db.js";
import { logger } from "../lib/logger.js";
import { sendExpoPush, type PushResult } from "./pushNotifications.js";
import { sendAdminAlertEmail, type EmailSection } from "./emailNotifications.js";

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
  /** Same key within the cooldown is sent only once. Defaults to title. */
  dedupeKey?: string;
  /** Skip the cooldown (e.g. a deliberate test). */
  force?: boolean;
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

export async function sendAdminAlert(alert: AdminAlert): Promise<AlertDelivery> {
  const empty: AlertDelivery = {
    skipped: null,
    push: { sent: 0, failed: {}, invalidTokens: 0, recipients: 0 },
    email: { recipients: 0, sent: 0, errors: [] },
  };
  try {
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
    const email = { recipients: emailWanted ? emails.length : 0, sent: 0, errors: [] as string[] };
    if (emailWanted) {
      const subject = `[Wick Betts ${alert.level === "critical" ? "CRITICAL" : alert.level === "warning" ? "Warning" : "Info"}] ${alert.title}`;
      const results = await Promise.all(emails.map((to) => sendAdminAlertEmail(to, subject, [alert.body, ...(alert.details ?? [])], "/admin/autotrade", alert.sections ?? [])));
      for (const r of results) {
        if (r.ok) email.sent++;
        else if (r.error) email.errors.push(r.error);
      }
    }

    if (push.sent === 0 && email.sent === 0) {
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
