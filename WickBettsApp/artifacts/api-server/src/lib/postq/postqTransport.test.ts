// PostQ sealed transport: the app's React Native client (wick-betts-mobile/lib/postqTransport.ts)
// against PostQ's own server code (transport.ts, vendored verbatim) and the WickBetts middleware.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import express from "express";
import type { AddressInfo } from "node:net";
import { openRequest, sealRequest as nodeSeal } from "./transport.js";
import { _resetKeyRing, kem, keyRing, mustBeSealed, parseTransportKeys, sealedTransport, seenNonce, transportInfoHandler } from "./sealedTransport.js";
// The app's own client, bundled into this test on purpose (cross-implementation check).
// @ts-ignore TS6059: outside rootDir by design
import { fromBase64, sealRequest as appSeal, toBase64, verifyKeyInfo } from "../../../../wick-betts-mobile/lib/postqTransport.js";

const rnd = (n: number) => new Uint8Array(randomBytes(n));
const seed = (b: number) => Buffer.alloc(64, b).toString("base64");

async function ring(spec = `k2:${seed(2)},k1:${seed(1)}`) {
  process.env.POSTQ_TRANSPORT_KEYS = spec;
  _resetKeyRing();
  return keyRing();
}

test("app client seals, PostQ server code opens, and the sealed response opens on the app", async () => {
  const r = await ring();
  const server = verifyKeyInfo(r.active);
  const sealed = appSeal(server, { method: "POST", path: "/api/admin/cryptobot/wallet/create?x=1", authorization: "Bearer clerk-token", body: { pin: "123456" } }, rnd);
  const opened = await openRequest(kem, (kid) => r.secret.get(kid), sealed.envelope, { method: "POST", path: "/api/admin/cryptobot/wallet/create?x=1" }, async () => false);
  assert.equal(opened.authorization, "Bearer clerk-token");
  assert.deepEqual(opened.body, { pin: "123456" });
  const resp = opened.sealResponse(201, JSON.stringify({ address: "So1…" }));
  assert.deepEqual(sealed.openResponse(201, resp), { address: "So1…" });
  // The response is bound to its status code.
  assert.throws(() => sealed.openResponse(200, resp), /failed authentication/);
});

test("tampering, a different path, a replay, a stale time and an unknown key are all refused", async () => {
  const r = await ring();
  const server = verifyKeyInfo(r.active);
  const keys = (kid: string) => r.secret.get(kid);
  const mk = (now = Date.now()) => appSeal(server, { method: "POST", path: "/api/admin/mode", body: { bot: "crypto", mode: "live" } }, rnd, now).envelope;

  const e = mk();
  const bad = { ...e, data: toBase64(fromBase64(e.data).map((b, i) => (i === 0 ? b ^ 1 : b))) };
  await assert.rejects(openRequest(kem, keys, bad, { method: "POST", path: "/api/admin/mode" }, async () => false), /authentication/);
  await assert.rejects(openRequest(kem, keys, mk(), { method: "POST", path: "/api/admin/mode/rules" }, async () => false), /authentication/);
  const once = mk();
  const nonces = new Set<string>();
  const seen = async (n: string) => (nonces.has(n) ? true : (nonces.add(n), false));
  await openRequest(kem, keys, once, { method: "POST", path: "/api/admin/mode" }, seen);
  await assert.rejects(openRequest(kem, keys, once, { method: "POST", path: "/api/admin/mode" }, seen), /replayed/);
  await assert.rejects(openRequest(kem, keys, mk(Date.now() - 10 * 60_000), { method: "POST", path: "/api/admin/mode" }, async () => false), /stale/);
  await assert.rejects(openRequest(kem, keys, { ...mk(), kid: "zz" }, { method: "POST", path: "/api/admin/mode" }, async () => false), /unknown transport key/);
});

test("the old key keeps working after a rotation (listed second)", async () => {
  const before = await ring(`k1:${seed(1)}`);
  const sealed = appSeal(verifyKeyInfo(before.active), { method: "GET", path: "/api/admin/mode" }, rnd);
  const after = await ring(`k2:${seed(2)},k1:${seed(1)}`);
  assert.equal(after.active.kid, "k2");
  const opened = await openRequest(kem, (kid) => after.secret.get(kid), sealed.envelope, { method: "GET", path: "/api/admin/mode" }, async () => false);
  assert.equal(opened.body, undefined);
});

test("PostQ's Node SDK client and the app client produce interchangeable envelopes", async () => {
  const r = await ring();
  const pk = new Uint8Array(Buffer.from(r.active.publicKey, "base64"));
  const s = await nodeSeal(kem, { kid: r.active.kid, publicKey: pk }, { method: "PUT", path: "/api/admin/mode/rules", body: { bot: "crypto" } });
  const o = await openRequest(kem, (kid) => r.secret.get(kid), s.envelope, { method: "PUT", path: "/api/admin/mode/rules" }, async () => false);
  assert.deepEqual(o.body, { bot: "crypto" });
});

test("key checks: fingerprint must match the key, pins must match", async () => {
  const r = await ring();
  assert.throws(() => verifyKeyInfo({ ...r.active, fingerprint: "00".repeat(32) }), /fingerprint mismatch/);
  assert.throws(() => verifyKeyInfo(r.active, ["ab".repeat(32)]), /not pinned/);
  assert.equal(verifyKeyInfo(r.active, [r.active.fingerprint]).kid, "k2");
  assert.throws(() => parseTransportKeys("k1:abc"), /64 bytes/);
});

test("which requests must be sealed", () => {
  assert.equal(mustBeSealed("POST", "/api/admin/mode"), true);
  assert.equal(mustBeSealed("POST", "/api/admin/autotrade/accounts"), true);
  assert.equal(mustBeSealed("POST", "/api/admin/cryptobot/wallet/create"), true);
  assert.equal(mustBeSealed("POST", "/api/admin/robinhood/connect"), true);
  assert.equal(mustBeSealed("GET", "/api/admin/mode"), false, "reads are sealed when possible, never refused");
  assert.equal(mustBeSealed("POST", "/api/admin/robinhood/oauth/callback"), false, "browser OAuth redirect");
  assert.equal(mustBeSealed("POST", "/api/admin/cryptobot/positions/1/close"), false);
});

test("middleware end to end: sealed request in, handler sees token and body, sealed response out; required mode refuses plain writes", async () => {
  const r = await ring();
  const app = express();
  app.use(express.json());
  app.get("/.well-known/postq-transport", (req, res) => void transportInfoHandler(req, res));
  app.use("/api", sealedTransport());
  app.post("/api/admin/mode", (req, res) => res.status(200).json({ auth: req.headers.authorization, got: req.body }));
  app.get("/api/admin/mode", (req, res) => res.json({ auth: req.headers.authorization }));
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    const info = (await (await fetch(`${base}/.well-known/postq-transport`)).json()) as any;
    const key = verifyKeyInfo(info);
    assert.equal(key.fingerprint, r.active.fingerprint);

    const s = appSeal(key, { method: "POST", path: "/api/admin/mode", authorization: "Bearer t0k", body: { bot: "prop", mode: "demo" } }, rnd);
    const res = await fetch(`${base}/api/admin/mode`, { method: "POST", headers: { "content-type": "application/json", "x-postq-sealed": "v1" }, body: JSON.stringify(s.envelope) });
    assert.equal(res.headers.get("x-postq-sealed"), "v1");
    const raw = (await res.json()) as any;
    assert.equal(JSON.stringify(raw).includes("t0k"), false, "nothing readable on the wire");
    assert.deepEqual(s.openResponse(res.status, raw), { auth: "Bearer t0k", got: { bot: "prop", mode: "demo" } });

    // GET: envelope in a header.
    const g = appSeal(key, { method: "GET", path: "/api/admin/mode", authorization: "Bearer g" }, rnd);
    const gres = await fetch(`${base}/api/admin/mode`, { headers: { "x-postq-sealed": "v1", "x-postq-envelope": toBase64(new TextEncoder().encode(JSON.stringify(g.envelope)), true) } });
    assert.deepEqual(g.openResponse(gres.status, (await gres.json()) as any), { auth: "Bearer g" });

    // Replaying the same POST is refused.
    const again = await fetch(`${base}/api/admin/mode`, { method: "POST", headers: { "content-type": "application/json", "x-postq-sealed": "v1" }, body: JSON.stringify(s.envelope) });
    assert.equal(again.status, 400);

    process.env.POSTQ_TRANSPORT_REQUIRED = "true";
    const plain = await fetch(`${base}/api/admin/mode`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(plain.status, 426);
    const plainGet = await fetch(`${base}/api/admin/mode`);
    assert.equal(plainGet.status, 200, "plain reads still pass");
  } finally {
    delete process.env.POSTQ_TRANSPORT_REQUIRED;
    srv.close();
  }
});

test("replay window: a nonce is accepted once", async () => {
  assert.equal(await seenNonce("n-1"), false);
  assert.equal(await seenNonce("n-1"), true);
});
