/**
 * fetch() with SEAU PostQ sealed transport to the WickBetts API.
 *
 * The request's Authorization (Clerk session token) and JSON body go inside a
 * post-quantum envelope (see postqTransport.ts); the response comes back
 * sealed with the same request's key. Rules:
 *   - The server's transport key comes from /.well-known/postq-transport and is
 *     checked (algorithm, fingerprint = sha256(key), optional build-time pins
 *     in EXPO_PUBLIC_POSTQ_PINS, comma-separated fingerprints).
 *   - Once this app has sealed to the server, it never falls back to plain
 *     requests in the same session, and a plain success answer to a sealed
 *     request is refused (downgrade).
 *   - "transport_key_unknown" (the server rotated its key) refreshes the key
 *     and retries once.
 *   - Before the server supports sealing (older deploy), requests go plain.
 */
import { getRandomBytes } from 'expo-crypto';
import { API_BASE } from './apiUrl';
import { ENVELOPE_HEADER, SEALED_HEADER, sealRequest, toBase64, verifyKeyInfo, type SealedResponse, type TransportKeyInfo } from './postqTransport';

const PINS: string[] = String(process.env.EXPO_PUBLIC_POSTQ_PINS ?? '').split(',').map((p: string) => p.trim()).filter(Boolean);
// Under the API base, not the site root: wickbetts.com serves the web app at the root and
// forwards only /api to the server, so the root path would return the web page instead.
const keyUrl = () => `${API_BASE.replace(/\/$/, '')}/.well-known/postq-transport`;

let keyPromise: Promise<{ kid: string; publicKey: Uint8Array; fingerprint: string } | null> | null = null;
let sealedOnce = false;
export const postqState = { fingerprint: null as string | null, sealed: 0, lastError: null as string | null };

function loadKey(refresh = false) {
  if (!keyPromise || refresh) {
    keyPromise = (async () => {
      try {
        const res = await fetch(keyUrl(), { headers: { accept: 'application/json' } });
        if (!res.ok) return null;
        const k = verifyKeyInfo((await res.json()) as TransportKeyInfo, PINS);
        postqState.fingerprint = k.fingerprint;
        return k;
      } catch (err) {
        postqState.lastError = err instanceof Error ? err.message : String(err);
        // A key that fails its checks is an attack, not "no support": never send plain then.
        if (err instanceof Error && err.message.startsWith('PostQ:')) throw err;
        return null;
      }
    })();
    keyPromise.catch(() => {
      keyPromise = null;
    });
  }
  return keyPromise;
}

export interface SealedResult<T> {
  ok: boolean;
  status: number;
  json: T;
  sealed: boolean;
}

// ── Client cache ────────────────────────────────────────────────────────────
// Several components poll the same paths (the admin screen and Bot World both
// read trades, capital, goals...). Identical GETs share one request while it's
// in flight, and an answer is reused for GET_TTL_MS (shorter than the fastest
// poll, so nothing gets slower). Any write clears it. A 429 starts a cool-down
// during which GETs are answered from the last good copy instead of the server.
const GET_TTL_MS = 1_500;
const COOL_MS = 15_000;
const cache = new Map<string, { at: number; res: SealedResult<unknown> }>();
const inflight = new Map<string, Promise<SealedResult<unknown>>>();
let coolUntil = 0;

/** Forget every cached answer (sign-out, account switch). */
export function clearApiCache(): void {
  cache.clear();
  inflight.clear();
  coolUntil = 0;
}

/** JSON request to the API, sealed when the server supports PostQ. `url` is absolute. */
export async function postqFetch<T>(url: string, init: { method?: string; token?: string | null; body?: unknown }): Promise<SealedResult<T>> {
  const method = (init.method ?? 'GET').toUpperCase();
  if (method !== 'GET') {
    const r = await sendSealed<T>(url, init);
    if (r.ok) cache.clear();
    return r;
  }
  const now = Date.now();
  const hit = cache.get(url);
  if (hit && (now - hit.at < GET_TTL_MS || now < coolUntil)) return hit.res as SealedResult<T>;
  if (now < coolUntil) return { ok: false, status: 429, json: { error: 'Too many requests. Try again shortly.' } as T, sealed: false };
  const running = inflight.get(url);
  if (running) return running as Promise<SealedResult<T>>;
  const p = sendSealed<T>(url, init)
    .then((r) => {
      if (r.ok) {
        cache.set(url, { at: Date.now(), res: r });
        if (cache.size > 300) for (const [k, v] of cache) if (Date.now() - v.at > 60_000) cache.delete(k);
      } else if (r.status === 429) {
        coolUntil = Date.now() + COOL_MS;
        const last = cache.get(url);
        if (last) return last.res as SealedResult<T>;
      }
      return r;
    })
    .finally(() => inflight.delete(url));
  inflight.set(url, p as Promise<SealedResult<unknown>>);
  return p;
}

async function sendSealed<T>(url: string, init: { method?: string; token?: string | null; body?: unknown }, retried = false): Promise<SealedResult<T>> {
  const method = (init.method ?? 'GET').toUpperCase();
  const key = await loadKey();
  if (!key) {
    if (sealedOnce) throw new Error('PostQ: the server stopped offering sealed transport; refusing to send this request in the clear');
    const res = await fetch(url, {
      method,
      headers: { ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    return { ok: res.ok, status: res.status, json: (await res.json().catch(() => ({}))) as T, sealed: false };
  }

  // Web builds may use a relative API base; the path is what the server authenticates.
  const u = new URL(url, 'https://wickbetts.invalid');
  const sealed = sealRequest(key, { method, path: u.pathname + u.search, authorization: init.token ? `Bearer ${init.token}` : undefined, body: init.body }, getRandomBytes);
  const headers: Record<string, string> = { accept: 'application/json', [SEALED_HEADER]: 'v1' };
  let body: string | undefined;
  if (method === 'GET' || method === 'DELETE' || method === 'HEAD') headers[ENVELOPE_HEADER] = toBase64(new TextEncoder().encode(JSON.stringify(sealed.envelope)), true);
  else {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(sealed.envelope);
  }
  const res = await fetch(url, { method, headers, body });
  const raw = (await res.json().catch(() => ({}))) as unknown;
  if (res.headers.get(SEALED_HEADER)) {
    const json = sealed.openResponse(res.status, raw as SealedResponse) as T;
    sealedOnce = true;
    postqState.sealed++;
    return { ok: res.ok, status: res.status, json, sealed: true };
  }
  if (res.ok) throw new Error('PostQ: the server answered a sealed request without sealing it; refusing the answer');
  if (!retried && (raw as { code?: string })?.code === 'transport_key_unknown') {
    await loadKey(true);
    return sendSealed<T>(url, init, true);
  }
  // Errors before the request was opened (bad envelope, rate limit) come back plain.
  return { ok: false, status: res.status, json: raw as T, sealed: false };
}
