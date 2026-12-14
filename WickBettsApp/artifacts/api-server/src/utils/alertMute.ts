// Pure: whether an alert tied to an account is muted by that account's
// notifications switch (alertMute.test.ts). Critical alerts from a LIVE account
// (real money: daily-loss halt, can't trade, flatten) always send, so turning
// notifications off never hides a problem with real money.

export type MuteInfo = { notificationsEnabled: boolean; environment: string };

export function isMuted(alert: { level: string; accountId?: string }, account: MuteInfo | null | undefined): boolean {
  if (!alert.accountId || !account) return false;
  if (account.notificationsEnabled) return false;
  if (alert.level === "critical" && account.environment === "live") return false;
  return true;
}
