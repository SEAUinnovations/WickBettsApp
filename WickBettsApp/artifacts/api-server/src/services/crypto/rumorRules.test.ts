import { test } from "node:test";
import assert from "node:assert/strict";
import { isSevereFlag, rumorBlockReason } from "./rumorRules.js";

test("missing info and name collisions don't block; real scam evidence does", () => {
  assert.equal(isSevereFlag("The token exists only as a pump.fun launch. I found no website, official X account, Telegram, news coverage, DexScreener page or Solscan page for it."), false);
  assert.equal(isSevereFlag("Name collision: several unrelated tokens use the SOLCAT name or ticker."), false);
  assert.equal(isSevereFlag("A search returned no page, so I could not check freeze or mint authority, honeypot status, bundled supply or the dev's history."), false);
  assert.equal(isSevereFlag("The creator wallet rugged 4 previous pump.fun launches."), true);
  assert.equal(isSevereFlag("Top wallets are bundled: 38% of supply bought in the launch block by 12 fresh wallets funded from one source."), true);
  assert.equal(isSevereFlag("Impersonating the official Solana Foundation account."), true);
  assert.equal(rumorBlockReason({ verdict: "unverified", redFlags: ["I found no website or socials."] }), null);
  assert.match(rumorBlockReason({ verdict: "unverified", redFlags: ["Dev dumped 20% of supply in the first minute."] })!, /red flags/);
  assert.match(rumorBlockReason({ verdict: "false", redFlags: [] })!, /false/);
});
