/**
 * Short-lived cache for authenticated GET responses (mounted after requireAuth,
 * so it only ever serves a caller already checked). Two app screens polling the
 * same path at once share one computation, and a burst of identical requests
 * inside the TTL is answered from memory:
 *   - key = signed-in user + full URL (one user's data is never served to another)
 *   - concurrent identical requests wait for the first one (in-flight dedupe)
 *   - only 200 JSON answers are kept; any non-GET clears the cache, so a change
 *     you make shows on the next read
 */
import type { NextFunction, Request, Response } from "express";

interface Entry { at: number; ttl: number; body: unknown }
const store = new Map<string, Entry>();
const pending = new Map<string, Array<(e: Entry | null) => void>>();
const MAX_ENTRIES = 500;

/** TTLs for paths that are slow to build and change slowly; everything else uses the default. */
const LONGER: Array<[RegExp, number]> = [
  [/\/autotrade\/market-board/, 30_000],
  [/\/journal\/periods/, 30_000],
  [/\/autotrade\/goals$/, 5_000],
  [/\/autotrade\/pipeline/, 10_000],
];

export function ttlFor(url: string, fallback: number): number {
  const path = url.split("?")[0]!;
  for (const [re, ms] of LONGER) if (re.test(path)) return ms;
  return fallback;
}

export function clearResponseCache(): void {
  store.clear();
}

export function responseCache(defaultTtlMs = 2_000) {
  return function responseCacheMiddleware(req: Request, res: Response, next: NextFunction): void {
    if (req.method !== "GET") {
      // A change: drop everything so the next read is fresh.
      res.on("finish", () => { if (res.statusCode < 400) store.clear(); });
      next();
      return;
    }
    const user = (req as Request & { dbUser?: { id?: string } }).dbUser?.id;
    if (!user) {
      next();
      return;
    }
    const key = `${user}|${req.originalUrl}`;
    const now = Date.now();
    const hit = store.get(key);
    if (hit && now - hit.at < hit.ttl) {
      res.setHeader("X-Cache", "hit");
      res.json(hit.body);
      return;
    }
    const waiting = pending.get(key);
    if (waiting) {
      // Same request already being built: answer with its result (or build our own if it failed).
      waiting.push((e) => {
        if (e) {
          res.setHeader("X-Cache", "shared");
          res.json(e.body);
        } else next();
      });
      return;
    }
    pending.set(key, []);
    const settle = (e: Entry | null) => {
      const list = pending.get(key) ?? [];
      pending.delete(key);
      for (const fn of list) fn(e);
    };
    const json = res.json.bind(res);
    res.json = (body: unknown) => {
      if (res.statusCode === 200) {
        const e: Entry = { at: Date.now(), ttl: ttlFor(req.originalUrl, defaultTtlMs), body };
        if (store.size >= MAX_ENTRIES) {
          for (const [k, v] of store) if (Date.now() - v.at >= v.ttl) store.delete(k);
          if (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value!);
        }
        store.set(key, e);
        settle(e);
      } else settle(null);
      return json(body);
    };
    // Never leave waiters hanging (errors, streams, closed connections).
    res.on("close", () => { if (pending.has(key)) settle(null); });
    next();
  };
}
