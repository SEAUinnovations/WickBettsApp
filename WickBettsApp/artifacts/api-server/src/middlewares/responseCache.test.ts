import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { clearResponseCache, responseCache, ttlFor } from "./responseCache.js";

function fakeRes() {
  const r = new EventEmitter() as EventEmitter & { statusCode: number; headers: Record<string, string>; sent: unknown[]; json: (b: unknown) => unknown; setHeader: (k: string, v: string) => void };
  r.statusCode = 200; r.headers = {}; r.sent = [];
  r.json = (b: unknown) => { r.sent.push(b); return r; };
  r.setHeader = (k, v) => { r.headers[k] = v; };
  return r;
}
const req = (url: string, method = "GET", id = "u1") => ({ method, originalUrl: url, dbUser: { id } }) as any;

test("identical GETs share one build; another user or a write never gets a cached answer", async () => {
  clearResponseCache();
  const mw = responseCache(2000);
  let builds = 0;
  const handler = (res: any) => { builds++; setTimeout(() => res.json({ n: builds }), 5); };
  const a = fakeRes(), b = fakeRes();
  mw(req("/api/admin/trades"), a as any, () => handler(a));
  mw(req("/api/admin/trades"), b as any, () => handler(b));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(builds, 1, "second request waited for the first");
  assert.deepEqual(b.sent[0], { n: 1 });
  const c = fakeRes();
  mw(req("/api/admin/trades"), c as any, () => handler(c));
  assert.equal(c.headers["X-Cache"], "hit");
  const other = fakeRes();
  mw(req("/api/admin/trades", "GET", "u2"), other as any, () => handler(other));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(builds, 2, "a different user builds their own");
  const w = fakeRes();
  mw(req("/api/admin/autotrade/accounts/x", "PATCH"), w as any, () => undefined);
  w.emit("finish");
  const d = fakeRes();
  mw(req("/api/admin/trades"), d as any, () => handler(d));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(builds, 3, "a write clears the cache");
  assert.equal(ttlFor("/api/admin/autotrade/market-board?x=1", 2000), 30_000);
});
