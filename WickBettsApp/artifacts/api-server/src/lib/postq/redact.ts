// Vendored verbatim from SEAUinnovations/PostQ packages/sdk/src/redact.ts (commit 88f2291).

/**
 * Secret scrubbing for anything PostQ stores or forwards from clients (logs, error context).
 * Kept dependency-free; packages/sdk/src/redact.ts is an identical copy (a test enforces this)
 * so the SDK and agent scrub before sending and the API scrubs again before storing.
 */

export const REDACTED = '[REDACTED]';

/** Field names whose values are always secrets. */
const SECRET_FIELD =
  /(secret|passw(or)?d|passphrase|token|api[-_]?key|authorization|cookie|private[-_]?key|session[-_]?key|shared[-_]?secret|credential)/i;

/** Patterns for secrets that show up inside free text. */
const SECRET_TEXT: ReadonlyArray<[RegExp, string]> = [
  [/pq_live_[A-Za-z0-9]{8,}/g, `pq_live_${REDACTED}`],
  [/\b(sk|rk)_(live|test)_[A-Za-z0-9]{8,}/g, REDACTED],
  [/\bwhsec_[A-Za-z0-9]{8,}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED], // JWTs
  [/(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, REDACTED],
  // Long base64 blobs (an ML-KEM-768 secret key is 3200 chars): never useful in a log line.
  [/[A-Za-z0-9+/]{400,}={0,2}/g, REDACTED],
];

export function redactText(text: string): string {
  let out = text;
  for (const [re, replacement] of SECRET_TEXT) out = out.replace(re, replacement);
  return out;
}

/** Deep-copies a JSON-like value, replacing secret fields and secret-looking strings. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return REDACTED;
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => redactValue(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 200)) {
      // `fingerprint` and `publicKey` are public by design.
      out[k] =
        SECRET_FIELD.test(k) && !/^(public[-_]?key|fingerprint)$/i.test(k)
          ? REDACTED
          : redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}
