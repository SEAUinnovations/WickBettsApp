// The automated trading and copy trading terms: text, version and fingerprint
// (pure, no database). Acceptances are stored by terms.ts.
//
// This is a plain-English risk acknowledgement written for the app. It is not
// legal advice; have a lawyer review it before relying on it.

import { createHash } from "node:crypto";

export const TERMS_VERSION = "2026-12-10";

export const TERMS_TITLE = "Automated trading and copy trading terms";

export const TERMS_SECTIONS: Array<{ heading: string; body: string }> = [
  {
    heading: "1. What these bots are",
    body:
      "WickBetts' trading bots (Futures on GenesisFX, the Prop bot on Lucid Trading, Crypto on pump.fun, and Options) and the copy trader are software tools that place orders in accounts you connect and control. " +
      "They are not financial advice, a managed account, or a promise of any result. You choose to connect each account, to turn each bot on, and to copy trades between your accounts, and you can turn any of them off at any time.",
  },
  {
    heading: "2. Software, network and broker errors can happen",
    body:
      "Automated orders depend on the internet, the app's servers, market data feeds and each broker's or platform's API (including TradeLocker, Tradovate, Lucid Trading, Solana RPC providers and pump.fun). Any of these can be slow, wrong, rate limited or down. " +
      "This can cause, among other things: orders that are delayed, rejected, filled at a different price (slippage), partly filled, filled twice, or not cancelled; stops or targets that are not placed, moved late, or not honored; positions the bot does not see; wrong prices or balances; and on-chain transactions that fail, land late or cost more fees than expected.",
  },
  {
    heading: "3. Copy trading risks",
    body:
      "Copies are placed after the leader's order is accepted, so each follower can fill at a different price, a different time, or not at all. Followers are sized by their own risk settings and limits, so their results will differ from the leader's. " +
      "A copy can be skipped (for example when price has moved too far or a follower's limits would be broken), can fail, or can fall out of step with the leader. You must only copy between accounts you personally own, and follow every rule of each firm and broker you copy to.",
  },
  {
    heading: "4. Prop firm and broker rules are your responsibility",
    body:
      "The bots try to follow the rules of each account (for example Lucid Trading's loss limits, consistency, hold-time, news and hedging rules), but those rules change and the firm's own records decide. " +
      "A firm may review, fail, close or refuse payouts on an account, including for activity the bot or the copy trader placed. Check your firm's current rules and keep each account's settings in this app correct.",
  },
  {
    heading: "5. You can lose money",
    body:
      "Trading futures, forex, CFDs and crypto tokens is high risk and you can lose all the money in an account, and with leverage more than you put in. Past and simulated results, including backtests, graded lanes and pass odds, do not guarantee future results. Only trade money you can afford to lose.",
  },
  {
    heading: "6. Watch your accounts",
    body:
      "Keep your alerts on, check your accounts at the broker, and close anything that looks wrong there. Turning a bot off stops new entries; open positions keep their broker-side stops and targets until you close them.",
  },
  {
    heading: "7. No liability for these errors",
    body:
      "To the fullest extent the law allows, WickBetts and its owners are not responsible for any loss, missed profit, account failure, rule breach or fee caused by the errors and risks described above, including latency or outages of any API, network, data feed or blockchain, copy trading differences, or software bugs. " +
      "Where liability can't be excluded, it is limited to the amount you paid WickBetts in the 12 months before the claim.",
  },
  {
    heading: "8. How the app reduces these risks",
    body:
      "Every trade gets a stop; stops are checked at the broker and enforced by the bot; profits trail and move to break-even; daily loss limits halt and flatten. The copy trader copies only in the same direction, never hedges a follower, never copies late or after price has moved too far, never sends a duplicate order, checks the account instead of retrying when a broker doesn't answer, and closes followers' copies when the leader's trade closes. These reduce the risks above; they don't remove them.",
  },
];

/** The exact text the fingerprint covers. */
export function termsText(): string {
  return [TERMS_TITLE, `Version ${TERMS_VERSION}`, ...TERMS_SECTIONS.map((s) => `${s.heading}\n${s.body}`)].join("\n\n");
}

export function termsFingerprint(): string {
  return createHash("sha256").update(termsText(), "utf8").digest("hex");
}

/** A typed signature: at least two words or 4 letters, nothing that looks like a placeholder. */
export function validSignature(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const n = name.trim().replace(/\s+/g, " ");
  if (n.length < 4 || n.length > 120) return null;
  if (!/[\p{L}]{2,}/u.test(n)) return null;
  if (/^(test|asdf|name|x+|a+)$/i.test(n)) return null;
  return n;
}

export const TERMS_REQUIRED = "Accept the automated trading terms first (Setup guide, step 1).";
