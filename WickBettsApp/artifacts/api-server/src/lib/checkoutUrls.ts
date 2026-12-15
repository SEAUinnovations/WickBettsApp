// Where Stripe sends a member back after checkout or the billing portal.
//
// The Auto Trader returns to its own page so the member lands where they paid
// and sees the "you're in" banner. From the phone app, `app=1` tells that web
// page to hand the member back to the app (the app's checkout window closes
// when the browser reaches the app's link).

export type CheckoutPlan = "signals" | "mentorship" | "membership" | "autotrader";

export function checkoutReturnUrls(appOrigin: string, plan: CheckoutPlan, fromApp = false): { success: string; cancel: string } {
  const origin = appOrigin.replace(/\/+$/, "");
  if (plan !== "autotrader") return { success: `${origin}/?checkout=success`, cancel: `${origin}/?checkout=cancelled` };
  const app = fromApp ? "&app=1" : "";
  return {
    success: `${origin}/autotrader?checkout=success${app}`,
    cancel: `${origin}/autotrader?checkout=cancelled${app}`,
  };
}

/** Pages the billing portal may return to; anything else falls back to the profile page. */
const PORTAL_RETURN_PATHS = new Set(["/app/profile", "/autotrader"]);

export function portalReturnUrl(appOrigin: string, returnPath: unknown, fromApp = false): string {
  const origin = appOrigin.replace(/\/+$/, "");
  const path = typeof returnPath === "string" && PORTAL_RETURN_PATHS.has(returnPath) ? returnPath : "/app/profile";
  return `${origin}${path}${fromApp && path === "/autotrader" ? "?app=1" : ""}`;
}
