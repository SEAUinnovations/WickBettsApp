// Pure helpers for connecting a TradeLocker login: which variations of the
// typed details to try, and a plain-English reason when it fails.

export interface LoginAttempt {
  environment: "demo" | "live";
  server: string;
  password: string;
  /** Shown to the admin when this variant is the one that worked. */
  note: string | null;
}

/**
 * Attempts in order, max 5 so TradeLocker never sees a burst of bad logins:
 * as typed; server in the case the broker usually uses; password without
 * stray spaces from a paste; finally the other environment, only to tell
 * the admin they picked the wrong one.
 */
export function loginAttempts(environment: "demo" | "live", serverRaw: string, password: string): LoginAttempt[] {
  const server = serverRaw.trim();
  const out: LoginAttempt[] = [];
  const add = (a: LoginAttempt) => {
    if (out.length >= 5) return;
    if (out.some((o) => o.environment === a.environment && o.server === a.server && o.password === a.password)) return;
    out.push(a);
  };
  add({ environment, server, password, note: null });
  for (const v of [server.toUpperCase(), server.toLowerCase()]) {
    if (v !== server) add({ environment, server: v, password, note: `Server name is "${v}"` });
  }
  if (password.trim() !== password) add({ environment, server, password: password.trim(), note: "Removed spaces around the password" });
  add({ environment: environment === "demo" ? "live" : "demo", server, password, note: `This login is a ${environment === "demo" ? "LIVE" : "DEMO"} account` });
  return out;
}

export type LoginFailure = "credentials" | "server" | "blocked" | "rate_limited" | "network" | "other";

/** Classifies a TradeLocker login error (status from TradeLockerError, message text). */
export function classifyLoginError(err: unknown): LoginFailure {
  const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : null;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (status === 429 || msg.includes("too many")) return "rate_limited";
  if (/server/.test(msg) && /(not found|unknown|invalid|does not exist|no such)/.test(msg)) return "server";
  if (status === 401 || /(invalid|wrong|incorrect|bad) (credentials|password|email|login)|unauthori[sz]ed/.test(msg)) return "credentials";
  if (status === 403 || msg.includes("cloudflare") || msg.includes("forbidden")) return "blocked";
  if (status === null && /(fetch failed|timeout|timed out|aborted|enotfound|econn)/.test(msg)) return "network";
  if (status === 400 && /(credential|password|email)/.test(msg)) return "credentials";
  return "other";
}

/** Message for the connect form. Never echoes the password. */
export function explainLoginError(kind: LoginFailure, server: string, environment: "demo" | "live", raw: string): string {
  switch (kind) {
    case "credentials":
      return `TradeLocker didn't accept that email and password on server "${server}" (${environment}). Retype the password exactly as in the GenesisFX email, including any punctuation at the end. If it still fails, log in once at the TradeLocker link in the email to check it works there.`;
    case "server":
      return `TradeLocker doesn't recognise the server "${server}". Use the Server value from the GenesisFX email exactly (for example GenFX).`;
    case "blocked":
      return `TradeLocker refused the request from our server (blocked, not a wrong password). Try again in a minute. If it keeps happening, the server needs a TradeLocker developer API key (TRADELOCKER_DEVELOPER_API_KEY). Details: ${raw}`;
    case "rate_limited":
      return "TradeLocker is limiting login attempts. Wait a minute and try again.";
    case "network":
      return `Couldn't reach TradeLocker (${raw}). Try again shortly.`;
    default:
      return `Couldn't log in to TradeLocker: ${raw}`;
  }
}
