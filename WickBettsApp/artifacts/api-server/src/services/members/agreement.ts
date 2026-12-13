// The member risk agreement. Members accept it by typing their name; each
// acceptance is stored with the version, a hash of the exact text, IP and
// device (member_agreements, insert-only). Changing the text means a new
// version and everyone accepts again.
//
// Counsel review is still open before real money (see the project's
// member-bots regulatory check). The wording below states the member's full
// responsibility; it does not, and cannot, change what laws apply.

import { createHash } from "node:crypto";

export const AGREEMENT_VERSION = "2026-12-13";

export const AGREEMENT_TEXT = `WICKBETTS MEMBER BOT AGREEMENT (version ${AGREEMENT_VERSION})

1. You are responsible for your results. Trading stocks, options, futures and crypto can lose money, including more than you expect, quickly. You accept full responsibility for every gain and every loss from any strategy you build, copy, edit, adopt or run on WickBetts, and for every order you approve. WickBetts, its owners and staff are not responsible for your losses or your trading decisions.

2. You design your own strategies. WickBetts provides software: building blocks, a backtester, an optional AI builder that turns the rules you describe into building blocks, and templates you may copy. Templates are examples you must review, change if you wish, and adopt as your own. Nothing on WickBetts is a recommendation to buy or sell anything, investment advice, or advice tailored to your finances. The AI builder does not suggest strategies, what to trade, or how much.

3. You approve every order. Your bot proposes orders; nothing is placed until you approve it. An unanswered proposal expires. You decide whether each order is right for you.

4. Paper trading. Member bots currently trade a simulated (paper) account only. Paper fills use delayed or last-traded prices and can differ from what a real broker would give you.

5. Simulated results. Backtests and template statistics are hypothetical. HYPOTHETICAL OR SIMULATED PERFORMANCE RESULTS HAVE CERTAIN LIMITATIONS. UNLIKE AN ACTUAL PERFORMANCE RECORD, SIMULATED RESULTS DO NOT REPRESENT ACTUAL TRADING. ALSO, SINCE THE TRADES HAVE NOT BEEN EXECUTED, THE RESULTS MAY HAVE UNDER-OR-OVER COMPENSATED FOR THE IMPACT, IF ANY, OF CERTAIN MARKET FACTORS, SUCH AS LACK OF LIQUIDITY. SIMULATED TRADING PROGRAMS IN GENERAL ARE ALSO SUBJECT TO THE FACT THAT THEY ARE DESIGNED WITH THE BENEFIT OF HINDSIGHT. NO REPRESENTATION IS BEING MADE THAT ANY ACCOUNT WILL OR IS LIKELY TO ACHIEVE PROFIT OR LOSSES SIMILAR TO THOSE SHOWN.

6. Software can fail. Data feeds, prices, notifications, servers and the AI builder can be late, wrong or unavailable. WickBetts is provided as is, without warranties. To the fullest extent the law allows, WickBetts is not liable for lost profits or for indirect, incidental or consequential damages, and its total liability to you is capped at the fees you paid WickBetts in the 3 months before the claim.

7. Credits. AI builder credits are prepaid, non-refundable once used, and have no cash value. A run that fails on our side is refunded in credits automatically.

8. Indemnity. You agree to cover WickBetts for claims arising from your strategies, your approvals, or your breach of this agreement.

9. Disputes. Disputes are resolved by individual binding arbitration, not in court, and not as part of a class action, except where the law does not allow this.

By typing your full name you confirm you have read this agreement, you understand you can lose money, and you accept full responsibility for any losses or gains.`;

export function agreementHash(text = AGREEMENT_TEXT): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** A typed name that plausibly is a name: 2+ letters, at most 100 characters. */
export function validTypedName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().replace(/\s+/g, " ");
  if (s.length < 2 || s.length > 100 || !/\p{L}.*\p{L}/u.test(s)) return null;
  return s;
}
