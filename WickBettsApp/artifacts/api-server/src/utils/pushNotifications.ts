import { randomUUID } from "crypto";
import { Expo, type ExpoPushMessage } from "expo-server-sdk";
import { db, usersTable, subscriptionsTable, notificationsTable } from "../lib/db.js";
import { eq, and, isNotNull, or } from "drizzle-orm";
import { logger } from "../lib/logger.js";

// EXPO_ACCESS_TOKEN is required if the Expo project has "enhanced push
// security" turned on; without it every send is rejected. Harmless if unset
// on projects without that setting.
const expo = new Expo({ accessToken: process.env.EXPO_ACCESS_TOKEN || undefined });

export interface PushResult {
  /** Tickets Expo accepted. */
  sent: number;
  /** Tickets Expo rejected, by error code. */
  failed: Record<string, number>;
  /** Tokens dropped because the device is no longer registered. */
  invalidTokens: number;
}

function clearTokens(tokens: string[]) {
  for (const token of tokens) {
    void db
      .update(usersTable)
      .set({ pushToken: null, updatedAt: new Date() })
      .where(eq(usersTable.pushToken, token))
      .catch((err) => logger.warn({ err, token }, "Failed to clear invalid push token"));
  }
}

/**
 * Expo only confirms *acceptance* at send time; actual delivery problems
 * (expired credentials, unregistered devices, message too big…) show up in
 * receipts a few minutes later. Check them once after 15 minutes, log every
 * error, and drop tokens for devices that are gone.
 */
function scheduleReceiptCheck(ticketTokens: Map<string, string>, label: string) {
  if (ticketTokens.size === 0) return;
  const timer = setTimeout(async () => {
    const stale: string[] = [];
    const errors: Record<string, number> = {};
    for (const chunk of expo.chunkPushNotificationReceiptIds([...ticketTokens.keys()])) {
      try {
        const receipts = await expo.getPushNotificationReceiptsAsync(chunk);
        for (const [id, receipt] of Object.entries(receipts)) {
          if (receipt.status !== "error") continue;
          const code = (receipt as { details?: { error?: string } }).details?.error ?? "Unknown";
          errors[code] = (errors[code] ?? 0) + 1;
          if (code === "DeviceNotRegistered") {
            const token = ticketTokens.get(id);
            if (token) stale.push(token);
          }
        }
      } catch (err) {
        logger.warn({ err, label }, "Expo receipt check failed");
      }
    }
    if (Object.keys(errors).length) logger.error({ label, errors }, "Expo push receipts reported delivery errors");
    clearTokens(stale);
  }, 15 * 60_000);
  timer.unref?.();
}

/** Sends push messages in Expo-sized chunks with full error accounting. Never throws. */
export async function sendExpoPush(messages: ExpoPushMessage[], label: string): Promise<PushResult> {
  const result: PushResult = { sent: 0, failed: {}, invalidTokens: 0 };
  if (messages.length === 0) return result;
  const invalid: string[] = [];
  const ticketTokens = new Map<string, string>();
  for (const chunk of expo.chunkPushNotifications(messages)) {
    let tickets;
    try {
      tickets = await expo.sendPushNotificationsAsync(chunk);
    } catch (err) {
      logger.error({ err, label }, "Expo chunk send failed");
      result.failed.SendFailed = (result.failed.SendFailed ?? 0) + chunk.length;
      continue;
    }
    tickets.forEach((ticket, i) => {
      const to = chunk[i]?.to;
      const token = Array.isArray(to) ? to[0] : to;
      if (ticket.status === "ok") {
        result.sent++;
        if (typeof token === "string") ticketTokens.set(ticket.id, token);
        return;
      }
      const code = (ticket as { details?: { error?: string } }).details?.error ?? "Unknown";
      result.failed[code] = (result.failed[code] ?? 0) + 1;
      if (code === "DeviceNotRegistered" && typeof token === "string") invalid.push(token);
    });
  }
  if (Object.keys(result.failed).length) logger.error({ label, failed: result.failed }, "Some push notifications were rejected");
  logger.info({ label, sent: result.sent }, "Push notifications sent");
  result.invalidTokens = invalid.length;
  clearTokens(invalid);
  scheduleReceiptCheck(ticketTokens, label);
  return result;
}

export interface SignalSummary {
  asset: string;
  direction: string;
  market: string;
  isOption: boolean;
  optionType?: string | null;
}

/**
 * Fan out an Expo push notification to every subscribed member who has:
 *   - a registered Expo push token
 *   - notifySignals = true
 *   - an active or trialing subscription
 *
 * This is designed to be called as fire-and-forget after a signal is published.
 * It never throws — errors are logged and suppressed so the signal publish
 * response is never delayed or blocked.
 */
export async function fanOutSignalNotification(signal: SignalSummary): Promise<void> {
  const typeLabel = signal.isOption
    ? ` ${signal.optionType ?? "Option"}`
    : "";
  const title = `New ${signal.direction}${typeLabel}: ${signal.asset}`;
  const body = `${signal.market} · Tap to see the full setup`;

  // Persist to the in-app notification feed (the bell in
  // components/WickUI.tsx's Header) regardless of whether anyone has a
  // registered push token — this is what makes the bell show every alert
  // even for members without OS push permissions enabled, or on web, not
  // just whoever happens to get the device push below.
  try {
    await db.insert(notificationsTable).values({
      id: randomUUID(),
      type: "signal",
      title,
      body,
      data: JSON.stringify({
        asset: signal.asset,
        direction: signal.direction,
        market: signal.market,
        isOption: signal.isOption,
        optionType: signal.optionType ?? null,
      }),
    });
  } catch (err) {
    logger.error({ err }, "Failed to record in-app notification for signal");
  }

  try {
    // Fetch eligible recipients in a single query
    const rows = await db
      .select({ pushToken: usersTable.pushToken, userId: usersTable.id })
      .from(usersTable)
      .innerJoin(
        subscriptionsTable,
        eq(subscriptionsTable.userId, usersTable.id),
      )
      .where(
        and(
          or(
            eq(subscriptionsTable.status, "active"),
            eq(subscriptionsTable.status, "trialing"),
          ),
          isNotNull(usersTable.pushToken),
          eq(usersTable.notifySignals, true),
        ),
      );

    const validTokens = rows
      .map((r) => r.pushToken)
      .filter((t): t is string => !!t && Expo.isExpoPushToken(t));

    if (validTokens.length === 0) {
      logger.debug("fanOutSignal: no registered push tokens to notify");
      return;
    }

    const messages: ExpoPushMessage[] = validTokens.map((token) => ({
      to: token,
      sound: "default" as const,
      title,
      body,
      data: { type: "signal", asset: signal.asset },
      priority: "high" as const,
    }));

    await sendExpoPush(messages, "signal");
  } catch (err) {
    // Non-critical path — log but never propagate so signal publish always succeeds
    logger.error({ err }, "Signal push notification fan-out failed");
  }
}

export interface NewsSummary {
  headline: string;
  summary: string;
  category: string;
  url: string;
  source: string;
}

/**
 * News counterpart to fanOutSignalNotification above — same shape, same
 * fire-and-forget contract, but gated on notifyNews instead of
 * notifySignals. Called from routes/news.ts's cache-refresh cycle, once per
 * newly-seen article that isMarketImpacting() flags (see that file) — never
 * for the full 40-article feed, only the handful per day that actually
 * clear the bar, matching the "ONLY market impacting" ask.
 *
 * Expo push content (title/body) is the only part of a push notification
 * this app controls end to end — there's no custom notification-channel
 * color configured on the client (see AuthContext.tsx's push registration),
 * so unlike the email version below, a push can't carry the purple/black
 * brand treatment itself; the OS renders it with the app's own icon. The
 * in-app alert row (bell → notifications.tsx) and the email are where the
 * purple/black branding actually shows.
 */
export async function fanOutNewsNotification(article: NewsSummary): Promise<void> {
  const title = `${article.category} · ${article.headline}`;
  const body = article.summary || `via ${article.source} · Tap to read more`;

  // Same as fanOutSignalNotification: always persist to the in-app feed,
  // independent of whether anyone has a live push token.
  try {
    await db.insert(notificationsTable).values({
      id: randomUUID(),
      type: "news",
      title,
      body,
      data: JSON.stringify({
        url: article.url,
        category: article.category,
        source: article.source,
      }),
    });
  } catch (err) {
    logger.error({ err }, "Failed to record in-app notification for news");
  }

  try {
    const rows = await db
      .select({ pushToken: usersTable.pushToken, userId: usersTable.id })
      .from(usersTable)
      .innerJoin(
        subscriptionsTable,
        eq(subscriptionsTable.userId, usersTable.id),
      )
      .where(
        and(
          or(
            eq(subscriptionsTable.status, "active"),
            eq(subscriptionsTable.status, "trialing"),
          ),
          isNotNull(usersTable.pushToken),
          eq(usersTable.notifyNews, true),
        ),
      );

    const validTokens = rows
      .map((r) => r.pushToken)
      .filter((t): t is string => !!t && Expo.isExpoPushToken(t));

    if (validTokens.length === 0) {
      logger.debug("fanOutNewsNotification: no registered push tokens to notify");
      return;
    }

    const messages: ExpoPushMessage[] = validTokens.map((token) => ({
      to: token,
      sound: "default" as const,
      title,
      body,
      data: { type: "news", url: article.url },
      priority: "high" as const,
    }));

    await sendExpoPush(messages, "news");
  } catch (err) {
    logger.error({ err }, "News push notification fan-out failed");
  }
}
