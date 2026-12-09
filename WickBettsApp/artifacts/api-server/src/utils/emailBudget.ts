// Pure routing for admin alert emails under a daily send cap (see adminAlerts.ts).
// Tested in emailBudget.test.ts.

/**
 * Pure: how an alert's email is handled given what's left today.
 * "now" sends it, "digest" batches it, "skip" leaves it push-only.
 */
export function emailRoute(a: { level: "critical" | "warning" | "info"; digest?: boolean; live?: boolean }, left: number, recipients: number, max = 90): "now" | "digest" | "skip" {
  const reserve = Math.max(recipients * 5, Math.ceil(max * 0.15));
  if (a.level === "critical") return left >= recipients ? "now" : "skip";
  if (left < recipients) return "skip";
  if (a.digest) return "digest";
  if (a.live || a.level === "warning") return "now";
  return left - recipients >= reserve ? "now" : "digest";
}
