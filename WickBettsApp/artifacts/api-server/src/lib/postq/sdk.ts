// Vendored from SEAUinnovations/PostQ packages/sdk/src/index.ts (commit 88f2291), the PostQ client.
// Only change: ESM import paths ('./x' -> './x.js'). Do NOT install "@postq/sdk" from npm: that name
// belongs to a different vendor (PostQDev), not SEAU PostQ.

import { createHash, createHmac } from 'node:crypto';
import { redactText, redactValue } from './redact.js';
import {
  ENVELOPE_HEADER,
  SEALED_HEADER,
  sealRequest,
  type SealedResponse,
  type TransportKeyInfo,
} from './transport.js';
import os from 'node:os';

/**
 * PostQ SDK — post-quantum (ML-KEM-768, FIPS 203) session keys for your servers.
 *
 *   const postq = new PostQ({ apiKey: process.env.POSTQ_API_KEY });
 *   const node = await PostQ.generateNodeKeys();      // once per server; keep secretKey private
 *   await postq.registerNode(node, { label: 'web-1' }); // once
 *   const session = await postq.handshake(node);        // per connection / rotation
 *   session.sessionKey                                   // 32-byte key shared with PostQ
 *   const stop = postq.startMonitoring(node);            // live health in the dashboard
 *   postq.log('error', 'payment worker failed', { jobId }, node); // shows in the Logs tab
 */

export const DEFAULT_BASE_URL = 'https://api.seaupostq.com';
export const SDK_VERSION = '0.3.0';
export const ALGORITHM = 'ML-KEM-768' as const;
const PUBLIC_KEY_BYTES = 1184;
const SECRET_KEY_BYTES = 2400;
const SESSION_LABEL = Buffer.from('postq/v1/session');

export interface PostQOptions {
  /** Organization API key (`pq_live_…`) from the PostQ dashboard. Not needed for `handshake`. */
  apiKey?: string;
  /** Defaults to https://api.seaupostq.com */
  baseUrl?: string;
  /** Custom fetch (tests, proxies). Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Per-request timeout in ms. Default 10 000. */
  timeoutMs?: number;
  /** Report SDK errors (e.g. failed handshakes) to your dashboard's Logs tab. Default true when apiKey is set. */
  reportErrors?: boolean;
  /**
   * `sealed` (default): every request's API key and body are encrypted to PostQ's ML-KEM-768 transport
   * key inside TLS, so a recorded or intercepted connection reveals nothing. `tls`: TLS only.
   */
  transport?: 'sealed' | 'tls';
  /** Optional pin: the SHA-256 fingerprint (hex) of PostQ's transport key. Requests fail if it differs. */
  transportKeyFingerprint?: string;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface HeartbeatMetrics {
  cpuLoad: number;
  cpuCount: number;
  memUsedPct: number;
  memTotalBytes: number;
  uptimeSec: number;
  processUptimeSec: number;
  hostname: string;
  platform: string;
  runtime: string;
  sdkVersion: string;
  handshakeMs?: number;
}

/** Host metrics for a heartbeat: load average, memory, uptime, runtime. */
export function collectMetrics(extra: Partial<HeartbeatMetrics> = {}): HeartbeatMetrics {
  const total = os.totalmem();
  return {
    cpuLoad: Math.round((os.loadavg()[0] ?? 0) * 100) / 100,
    cpuCount: os.cpus().length || 1,
    memUsedPct: Math.round(((total - os.freemem()) / total) * 1000) / 10,
    memTotalBytes: total,
    uptimeSec: Math.round(os.uptime()),
    processUptimeSec: Math.round(process.uptime()),
    hostname: os.hostname().slice(0, 255),
    platform: `${os.platform()}-${os.arch()}`,
    runtime: `node ${process.version}`,
    sdkVersion: SDK_VERSION,
    ...extra,
  };
}

/** A node's ML-KEM-768 key pair, base64-encoded. Store `secretKey` like a private key. */
export interface NodeKeys {
  algorithm: typeof ALGORITHM;
  publicKey: string;
  secretKey: string;
  /** SHA-256 of the public key (hex): the node's identity in PostQ. */
  fingerprint: string;
}

export interface RegisteredNode {
  id: string;
  fingerprint: string;
  label: string | null;
  algorithm: string;
  registeredAt: string;
  lastHandshake?: string | null;
}

export interface Session {
  /** 32-byte session key, identical to the one PostQ derived. */
  sessionKey: Uint8Array;
  sessionId: string;
  fingerprint: string;
  algorithm: typeof ALGORITHM;
  expiresAt: Date;
}

export interface Usage {
  tier: string;
  registeredNodes: number;
  includedNodes: number;
  usageLevel: 'OK' | 'WARN_80' | 'AT_LIMIT' | 'OVERAGE';
  bill: { totalCents: number; overageNodes: number; baseCents: number; overageCents: number };
}

export { redactText, redactValue } from './redact.js';

export class PostQError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'PostQError';
  }
}

type MlKem = (typeof import('@noble/post-quantum/ml-kem.js'))['ml_kem768']; // eslint-disable-line @typescript-eslint/consistent-type-imports
let kem: Promise<MlKem> | undefined;
// ESM-only dependency loaded lazily so the SDK works from CommonJS and ESM callers.
const loadKem = () => (kem ??= import('@noble/post-quantum/ml-kem.js').then((m) => m.ml_kem768));

const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));

export function fingerprintOf(publicKey: string | Uint8Array): string {
  const bytes = typeof publicKey === 'string' ? unb64(publicKey) : publicKey;
  return createHash('sha256').update(bytes).digest('hex');
}

/** HMAC-SHA256(sharedSecret, "postq/v1/session" || nonce) — must match the server. */
export function deriveSessionKey(sharedSecret: Uint8Array, nonce: Uint8Array): Uint8Array {
  return new Uint8Array(createHmac('sha256', sharedSecret).update(SESSION_LABEL).update(nonce).digest());
}

export class PostQ {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly reportErrors: boolean;
  private logBuffer: Array<{
    level: string;
    message: string;
    context?: Record<string, unknown>;
    fingerprint?: string;
    occurredAt: string;
  }> = [];
  private flushTimer?: ReturnType<typeof setTimeout>;
  private lastHandshakeMs?: number;
  private readonly transport: 'sealed' | 'tls';
  private readonly transportPin?: string;
  private transportKey?: Promise<{ kid: string; publicKey: Uint8Array }>;

  constructor(opts: PostQOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.reportErrors = opts.reportErrors ?? Boolean(opts.apiKey);
    this.transport = opts.transport ?? 'sealed';
    this.transportPin = opts.transportKeyFingerprint?.toLowerCase();
    if (!this.fetchImpl) throw new Error('No fetch available — use Node 20+ or pass options.fetch');
  }

  /** Generate a fresh ML-KEM-768 key pair for a node. Run once per server and persist it. */
  static async generateNodeKeys(): Promise<NodeKeys> {
    const { publicKey, secretKey } = (await loadKem()).keygen();
    return {
      algorithm: ALGORITHM,
      publicKey: b64(publicKey),
      secretKey: b64(secretKey),
      fingerprint: fingerprintOf(publicKey),
    };
  }

  /** PostQ's published transport key (cached; refreshed after a server key rotation). */
  private loadTransportKey(refresh = false) {
    if (!this.transportKey || refresh) {
      const p = (async () => {
        const res = await this.fetchImpl(`${this.baseUrl}/.well-known/postq-transport`, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) {
          throw new PostQError(
            res.status,
            'PostQ transport key unavailable. Use transport: "tls" only for servers without sealed transport.',
          );
        }
        const info = (await res.json()) as TransportKeyInfo;
        const publicKey = unb64(info.publicKey);
        const fp = fingerprintOf(publicKey);
        if (info.algorithm !== 'ML-KEM-768+HKDF-SHA256+AES-256-GCM' || fp !== info.fingerprint) {
          throw new PostQError(502, 'PostQ transport key is malformed');
        }
        if (this.transportPin && fp !== this.transportPin) {
          throw new PostQError(
            502,
            `PostQ transport key ${fp.slice(0, 12)}… does not match the pinned fingerprint`,
          );
        }
        return { kid: info.kid, publicKey };
      })();
      p.catch(() => {
        if (this.transportKey === p) this.transportKey = undefined;
      });
      this.transportKey = p;
    }
    return this.transportKey;
  }

  private async request<T>(
    path: string,
    init: { method?: string; body?: unknown; auth?: boolean } = {},
    retried = false,
  ): Promise<T> {
    const method = init.method ?? 'GET';
    const headers: Record<string, string> = { accept: 'application/json' };
    let authorization: string | undefined;
    if (init.auth !== false) {
      if (!this.apiKey) throw new PostQError(401, 'This call needs an API key: new PostQ({ apiKey })');
      authorization = `Bearer ${this.apiKey}`;
    }

    let body: string | undefined;
    let sealed: Awaited<ReturnType<typeof sealRequest>> | undefined;
    if (this.transport === 'sealed') {
      const server = await this.loadTransportKey();
      const kem = await loadKem();
      sealed = await sealRequest(
        {
          encapsulate: async (pk) => kem.encapsulate(pk),
          decapsulate: async (ct, sk) => kem.decapsulate(ct, sk),
        },
        server,
        { method, path, authorization, body: init.body },
      );
      headers[SEALED_HEADER] = 'v1';
      if (method === 'GET' || method === 'DELETE' || method === 'HEAD') {
        headers[ENVELOPE_HEADER] = Buffer.from(JSON.stringify(sealed.envelope)).toString('base64url');
      } else {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(sealed.envelope);
      }
    } else {
      if (authorization) headers.authorization = authorization;
      if (init.body !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(init.body);
      }
    }

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let data: unknown = undefined;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = text;
    }
    if (sealed) {
      if (res.headers.get(SEALED_HEADER)) {
        data = sealed.openResponse(res.status, data as SealedResponse);
      } else if (res.ok) {
        // Never accept a plaintext success to a sealed request (downgrade).
        throw new PostQError(502, 'PostQ answered a sealed request without sealing the response');
      } else if (!retried && (data as { code?: string } | undefined)?.code === 'transport_key_unknown') {
        await this.loadTransportKey(true); // the server rotated its key
        return this.request<T>(path, init, true);
      }
    }
    if (!res.ok) {
      const msg =
        data &&
        typeof data === 'object' &&
        'message' in data &&
        typeof (data as { message: unknown }).message === 'string'
          ? (data as { message: string }).message
          : `PostQ API error ${res.status}`;
      throw new PostQError(res.status, msg, data);
    }
    return data as T;
  }

  /** Register a node's public key with your organization. */
  registerNode(node: Pick<NodeKeys, 'publicKey'>, opts: { label?: string } = {}): Promise<RegisteredNode> {
    return this.request('/nodes', { method: 'POST', body: { publicKey: node.publicKey, label: opts.label } });
  }

  listNodes(): Promise<RegisteredNode[]> {
    return this.request('/nodes');
  }

  deregisterNode(id: string): Promise<{ ok: true }> {
    return this.request(`/nodes/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  usage(): Promise<Usage> {
    return this.request('/usage');
  }

  /**
   * Run a post-quantum handshake for a registered node: PostQ encapsulates to the node's
   * public key; the node decapsulates locally. The secret key never leaves this process.
   */
  async handshake(node: Pick<NodeKeys, 'secretKey' | 'publicKey'>): Promise<Session> {
    const secretKey = unb64(node.secretKey);
    if (secretKey.length !== SECRET_KEY_BYTES) throw new Error('secretKey is not an ML-KEM-768 secret key');
    const fingerprint = fingerprintOf(node.publicKey);
    const started = performance.now();
    let res: { cipherText: string; nonce: string; sessionId: string; expiresAt: string; algorithm: string };
    try {
      res = await this.request('/handshake', { method: 'POST', body: { fingerprint }, auth: false });
    } catch (err) {
      if (this.reportErrors) {
        this.log(
          'error',
          `Handshake failed: ${err instanceof Error ? err.message : String(err)}`,
          {
            status: err instanceof PostQError ? err.status : undefined,
            op: 'handshake',
          },
          { publicKey: node.publicKey },
        );
      }
      throw err;
    }
    this.lastHandshakeMs = Math.round(performance.now() - started);
    const shared = (await loadKem()).decapsulate(unb64(res.cipherText), secretKey);
    const sessionKey = deriveSessionKey(shared, unb64(res.nonce));
    shared.fill(0);
    return {
      sessionKey,
      sessionId: res.sessionId,
      fingerprint,
      algorithm: ALGORITHM,
      expiresAt: new Date(res.expiresAt),
    };
  }

  /** Send one heartbeat with host metrics. Shows as live health in the dashboard. */
  heartbeat(
    node: Pick<NodeKeys, 'publicKey'>,
    extra: Partial<HeartbeatMetrics> = {},
  ): Promise<{ ok: true; nodeId: string }> {
    const metrics = collectMetrics({
      ...(this.lastHandshakeMs !== undefined ? { handshakeMs: this.lastHandshakeMs } : {}),
      ...extra,
    });
    return this.request('/telemetry/heartbeat', {
      method: 'POST',
      body: { fingerprint: fingerprintOf(node.publicKey), metrics },
    });
  }

  /**
   * Heartbeat every `intervalMs` (default 30 s) until the returned function is called.
   * The timer is unref'd, so it never keeps your process alive on its own.
   */
  startMonitoring(
    node: Pick<NodeKeys, 'publicKey'>,
    opts: { intervalMs?: number; onError?: (err: unknown) => void } = {},
  ): () => void {
    const intervalMs = Math.max(5_000, opts.intervalMs ?? 30_000);
    let stopped = false;
    const beat = () => {
      if (stopped) return;
      this.heartbeat(node).catch((err) => opts.onError?.(err));
    };
    beat();
    const timer = setInterval(beat, intervalMs);
    timer.unref?.();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  /**
   * Record a log line in your dashboard's Logs tab. Batched: sent every 5 s or 20 entries,
   * and on flush(). Never throws; delivery failures are dropped.
   */
  log(
    level: LogLevel,
    message: string,
    context?: Record<string, unknown>,
    node?: Pick<NodeKeys, 'publicKey'>,
  ): void {
    if (!this.apiKey) return;
    this.logBuffer.push({
      level: level.toUpperCase(),
      // Scrubbed here (and again by the API) so secrets never leave the server in a log line.
      message: redactText(message).slice(0, 2000),
      context: context ? (redactValue(context) as Record<string, unknown>) : undefined,
      fingerprint: node ? fingerprintOf(node.publicKey) : undefined,
      occurredAt: new Date().toISOString(),
    });
    if (this.logBuffer.length >= 20) void this.flush();
    else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => void this.flush(), 5_000);
      this.flushTimer.unref?.();
    }
  }

  /** Send any buffered log lines now. Call before your process exits. */
  async flush(): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    while (this.logBuffer.length) {
      const batch = this.logBuffer.splice(0, 100);
      try {
        await this.request('/telemetry/logs', { method: 'POST', body: { entries: batch } });
      } catch {
        // Logging must never take your service down; drop this batch.
      }
    }
  }

  /** Liveness of the PostQ handshake path (no API key needed). */
  health(): Promise<{ ok: boolean; algorithm: string }> {
    return this.request('/healthz/handshake', { auth: false });
  }
}

export const PUBLIC_KEY_LENGTH = PUBLIC_KEY_BYTES;
