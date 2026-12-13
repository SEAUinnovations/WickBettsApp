import { test } from "node:test";
import assert from "node:assert/strict";
import { COPY_LIMITS, clampMultiplier, copyCheck, kindOf, near, propCopyRiskUsd, validateGroup, withTimeout, type CopyAccount } from "./plan.js";
import { buildGuides, type GuideInput } from "../setupGuide.js";
import { TERMS_VERSION, termsFingerprint, termsText, validSignature } from "../termsText.js";

const tl = (id: string, env = "demo"): CopyAccount => ({ id, label: id, provider: "tradelocker", environment: env, propFirm: null, propPhase: null });
const lucid = (id: string, phase = "eval"): CopyAccount => ({ id, label: id, provider: "tradovate", environment: "demo", propFirm: "lucid", propPhase: phase });
const tv = (id: string): CopyAccount => ({ id, label: id, provider: "tradovate", environment: "demo", propFirm: null, propPhase: null });

test("copy groups: like with like only, same environment, one group per account", () => {
  assert.equal(kindOf(tl("a")), "tradelocker");
  assert.equal(kindOf(lucid("p")), "prop");
  assert.equal(kindOf(tv("t")), null);
  assert.deepEqual(validateGroup(tl("a"), [tl("b"), tl("c")], []), { ok: true, kind: "tradelocker" });
  assert.equal(validateGroup(tl("a"), [lucid("p")], []).ok, false); // GenesisFX can't feed Lucid
  assert.equal(validateGroup(tv("t"), [tv("u")], []).ok, false); // plain Tradovate isn't a copy kind
  assert.equal(validateGroup(tl("a"), [tl("b", "live")], []).ok, false); // demo never copies to live
  assert.equal(validateGroup(tl("a"), [tl("a")], []).ok, false);
  assert.equal(validateGroup(tl("a"), [tl("b"), tl("b")], []).ok, false);
  assert.equal(validateGroup(tl("a"), [], []).ok, false);
  const other = [{ id: "g", leaderAccountId: "x", followerIds: ["b"] }];
  assert.equal(validateGroup(tl("a"), [tl("b")], other).ok, false); // b already follows
  assert.equal(validateGroup(tl("b"), [tl("c")], other).ok, false); // a follower can't lead
  assert.equal(validateGroup(tl("c"), [tl("x")], other).ok, false); // a leader can't follow
  assert.equal(validateGroup(tl("a"), Array.from({ length: COPY_LIMITS.maxFollowers + 1 }, (_, i) => tl(`f${i}`)), []).ok, false);
});

test("copy groups: Lucid household limits (5 funded, 10 evaluations)", () => {
  const funded = Array.from({ length: 5 }, (_, i) => lucid(`f${i}`, "funded"));
  assert.equal(validateGroup(funded[0]!, funded.slice(1), [], funded).ok, true);
  const six = [...funded, lucid("f5", "funded")];
  const v = validateGroup(six[0]!, six.slice(1), [], six);
  assert.equal(v.ok, false);
  if (!v.ok) assert.match(v.reason, /5 funded/);
  const evals = Array.from({ length: 11 }, (_, i) => lucid(`e${i}`));
  assert.equal(validateGroup(evals[0]!, evals.slice(1, 10), [], evals).ok, false); // the 11th counts even outside the group
});

test("copy check: same side only, no duplicates, no late or chased copies", () => {
  const t = { symbol: "XAUUSD", side: "buy" as const, entry: 2000, stop: 1990, target: 2030, at: 1_000_000 };
  const base = { trade: t, followerPrice: 2000.5, nowMs: 1_002_000, followerSides: [] as Array<"buy" | "sell">, alreadyCopied: false };
  const ok = copyCheck(base);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.stopDistance, 10.5);
  assert.equal(copyCheck({ ...base, alreadyCopied: true }).ok, false);
  assert.equal(copyCheck({ ...base, followerSides: ["sell"] }).ok, false); // would hedge
  assert.equal(copyCheck({ ...base, followerSides: ["buy"] }).ok, false); // already in it
  assert.equal(copyCheck({ ...base, nowMs: t.at + COPY_LIMITS.maxAgeMs + 1 }).ok, false); // too late
  assert.equal(copyCheck({ ...base, followerPrice: 2002.6 }).ok, false); // 0.26R worse: not chased
  assert.equal(copyCheck({ ...base, followerPrice: 2002.4 }).ok, true); // 0.24R: fine
  assert.equal(copyCheck({ ...base, followerPrice: 1999 }).ok, true); // better price is fine
  assert.equal(copyCheck({ ...base, followerPrice: 1989 }).ok, false); // through the stop
  assert.equal(copyCheck({ ...base, followerPrice: 2031 }).ok, false); // past the target
  // Shorts mirror it.
  const s = { ...t, side: "sell" as const, stop: 2010, target: 1970 };
  assert.equal(copyCheck({ ...base, trade: s, followerPrice: 1999.5 }).ok, true);
  assert.equal(copyCheck({ ...base, trade: s, followerPrice: 1997 }).ok, false); // 0.3R chased
});

test("prop copy risk scales by account size inside the follower's budgets", () => {
  assert.equal(propCopyRiskUsd({ leaderRiskUsd: 200, leaderSize: 50_000, followerSize: 100_000, multiplier: 1, lossBudget: 2_000, maxRiskUsd: null }), 400);
  assert.equal(propCopyRiskUsd({ leaderRiskUsd: 200, leaderSize: 50_000, followerSize: 100_000, multiplier: 1, lossBudget: 500, maxRiskUsd: null }), 250);
  assert.equal(propCopyRiskUsd({ leaderRiskUsd: 200, leaderSize: 50_000, followerSize: 25_000, multiplier: 0.5, lossBudget: 2_000, maxRiskUsd: 40 }), 40);
  assert.equal(propCopyRiskUsd({ leaderRiskUsd: 200, leaderSize: 50_000, followerSize: 50_000, multiplier: 1, lossBudget: -10, maxRiskUsd: null }), 0);
  assert.equal(clampMultiplier(9), COPY_LIMITS.maxMultiplier);
  assert.equal(clampMultiplier(-1), 1);
  assert.equal(clampMultiplier("0.05"), COPY_LIMITS.minMultiplier);
  assert.equal(near(100.4, 100), true);
  assert.equal(near(101, 100), false);
});

test("a slow broker call times out instead of hanging", async () => {
  await assert.rejects(withTimeout(new Promise(() => undefined), 20), /No answer from the broker/);
  assert.equal(await withTimeout(Promise.resolve(7), 20), 7);
});

test("terms: stable fingerprint over the exact text, real signatures only", () => {
  assert.equal(termsFingerprint(), termsFingerprint());
  assert.match(termsFingerprint(), /^[0-9a-f]{64}$/);
  assert.ok(termsText().includes(TERMS_VERSION));
  assert.match(termsText(), /latency|slow/i);
  assert.equal(validSignature("Jordan Betts"), "Jordan Betts");
  assert.equal(validSignature("  Jordan   Betts "), "Jordan Betts");
  assert.equal(validSignature("x"), null);
  assert.equal(validSignature("test"), null);
  assert.equal(validSignature("1234"), null);
  assert.equal(validSignature(undefined), null);
});

const emptyInput = (): GuideInput => ({
  termsAccepted: false,
  mode: "demo",
  server: { encryptionKey: true, autotradeEnabled: true, allowLive: false, tradovateOauth: true, tradovateRedirectUri: "https://x/cb", databento: true, tradelockerDeveloperKey: false, cryptoEnabled: true, cryptoLive: false, solanaRpc: false },
  accounts: [],
  gradedAccounts: [],
  propLanesTradable: 0,
  propLanesTotal: 0,
  pendingSignIns: 0,
  copyGroups: [],
  crypto: { enabled: false, wallet: false, backedUp: false, mfa: false, owner: false },
});

test("setup guides start at the terms and walk forward with the real state", () => {
  const g0 = buildGuides(emptyInput());
  assert.deepEqual(g0.guides.map((g) => g.name), ["Prop bot", "Futures", "Crypto"]);
  for (const g of g0.guides) assert.equal(g.steps[g.next!]!.key, "terms");

  const i = emptyInput();
  i.termsAccepted = true;
  const prop = () => buildGuides(i).guides[0]!;
  assert.equal(prop().steps[prop().next!]!.key, "lucid");
  i.accounts.push({ id: "a", label: "Lucid 50K", provider: "tradovate", environment: "demo", enabled: false, oauth: true, signedIn: true, propFirm: null, propPhase: null });
  assert.equal(prop().steps[prop().next!]!.key, "pick");
  i.pendingSignIns = 1;
  assert.equal(prop().steps[prop().next!]!.action, "pick");
  i.pendingSignIns = 0;
  i.accounts[0]!.propFirm = "lucid";
  assert.equal(prop().steps[prop().next!]!.key, "on");
  i.accounts[0]!.enabled = true;
  assert.equal(prop().ready, true); // lanes and copy trading are optional

  // Missing server setup blocks the sign-in and names what's missing.
  const j = emptyInput();
  j.termsAccepted = true;
  j.server.tradovateOauth = false;
  const p2 = buildGuides(j).guides[0]!;
  const server = p2.steps.find((s) => s.key === "server")!;
  assert.equal(server.status, "blocked");
  assert.match(server.state!, /TRADOVATE_OAUTH_CLIENT_ID/);

  // Futures: connect, then choose which accounts trade.
  const k = emptyInput();
  k.termsAccepted = true;
  const fut = () => buildGuides(k).guides[1]!;
  assert.equal(fut().steps[fut().next!]!.key, "account");
  k.accounts.push({ id: "g1", label: "GenesisFX demo", provider: "tradelocker", environment: "demo", enabled: false, oauth: false, signedIn: true, propFirm: null, propPhase: null });
  assert.equal(fut().steps[fut().next!]!.key, "choose");
  k.accounts[0]!.enabled = true;
  assert.equal(fut().ready, true);

  // Crypto: paper needs no wallet; live does.
  const c = emptyInput();
  c.termsAccepted = true;
  const cg = () => buildGuides(c).guides[2]!;
  // First the pump.fun connection test, then turning it on.
  assert.equal(cg().steps[cg().next!]!.key, "pumpfun");
  c.crypto = { ...c.crypto!, lastTest: { at: Date.now(), ok: true } };
  assert.equal(cg().steps[cg().next!]!.key, "on");
  c.mode = "live";
  assert.equal(cg().steps[cg().next!]!.key, "wallet");
});
