// Pure presets for connecting GenesisFX (TradeLocker): the server name the app
// fills in, the WickBetts affiliate signup link for people without an account,
// and the owner's admin LIVE account. Tests: brokerPresets.test.ts.
//
// No passwords live here. The WICKBOT preset only fills the form and picks the
// right account; the admin types the TradeLocker email and password, which the
// server encrypts (lib/secretBox.ts). Live accounts still connect with the bot
// OFF and only trade after the bot passes its evaluation gate and the admin
// turns it on with { confirm: "LIVE" }.

export const GENESISFX_AFFILIATE_CODE = "GFX11D25B98";
const DEFAULT_SIGNUP_URL = `https://dashboard.genesisfxmarkets.com/auth/register?ref=${GENESISFX_AFFILIATE_CODE}`;

/** GenesisFX signup with the WickBetts affiliate code (GENESISFX_SIGNUP_URL overrides it). */
export function genesisSignupUrl(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.GENESISFX_SIGNUP_URL?.trim();
  return v && /^https:\/\//.test(v) ? v : DEFAULT_SIGNUP_URL;
}

export const GENESISFX_SERVER = "GenFX";

/** The owner's admin LIVE account on GenesisFX. */
export const ADMIN_LIVE_ACCOUNT = {
  label: "WICKBOT",
  accountNumber: "L#931145",
  server: GENESISFX_SERVER,
  environment: "live" as const,
};

/** Server to use: what was typed, or GenFX when left blank (GenesisFX is the only TradeLocker broker we connect). */
export function serverOrDefault(raw: unknown): string {
  return typeof raw === "string" && raw.trim() ? raw.trim() : GENESISFX_SERVER;
}

/**
 * Reads an account number as TradeLocker shows it: "L#931145" (live),
 * "D#2682389" (demo), "#931145" or "931145". null when there are no digits.
 */
export function parseAccountNumber(raw: unknown): { environment: "demo" | "live" | null; digits: string } | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toUpperCase();
  const digits = s.replace(/\D/g, "");
  if (!digits) return null;
  const environment = s.startsWith("L") ? "live" : s.startsWith("D") ? "demo" : null;
  return { environment, digits };
}

/** The TradeLocker account matching an account number (by id, or by the digits in its name). */
export function findAccountByNumber<A extends { id: string; name: string }>(accounts: A[], raw: unknown): A | null {
  const n = parseAccountNumber(raw);
  if (!n) return null;
  return accounts.find((a) => a.id === n.digits) ?? accounts.find((a) => a.name.replace(/\D/g, "") === n.digits) ?? null;
}

/** "WICKBOT" when this is the owner's admin live account, otherwise null (use the normal label). */
export function presetLabelFor(environment: string, server: string, account: { id: string; name: string }): string | null {
  if (environment !== ADMIN_LIVE_ACCOUNT.environment || server.toLowerCase() !== ADMIN_LIVE_ACCOUNT.server.toLowerCase()) return null;
  return findAccountByNumber([account], ADMIN_LIVE_ACCOUNT.accountNumber) ? ADMIN_LIVE_ACCOUNT.label : null;
}

/** What the admin connect form and member screens show. */
export function brokerPresets(env: NodeJS.ProcessEnv = process.env) {
  return {
    genesisfx: {
      name: "GenesisFX Markets",
      platform: "TradeLocker",
      server: GENESISFX_SERVER,
      signupUrl: genesisSignupUrl(env),
      affiliateDisclosure: "WickBetts may earn a referral fee if you open a GenesisFX account with this link.",
    },
    adminLive: ADMIN_LIVE_ACCOUNT,
  };
}
