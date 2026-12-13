# 0017: SEAU PostQ post-quantum handshakes

Date: 2026-12-13 · Status: accepted

## Context

WickBetts handles broker passwords, a Solana wallet key, two-factor secrets, Clerk session tokens and real-money switches. TLS protects them today. But a recorded TLS session could be decrypted later by a quantum computer ("harvest now, decrypt later"). The owner's own product, SEAU PostQ (`SEAUinnovations/PostQ`, seaupostq.com), provides ML-KEM-768 (FIPS 203) handshakes and a sealed transport for exactly this.

## Decision

**1. App ↔ API: PostQ sealed transport v1** (`lib/postq/sealedTransport.ts`; app: `lib/postqTransport.ts`, `lib/postqFetch.ts`)

- **Key:** the API publishes its ML-KEM-768 transport key at `/.well-known/postq-transport`.
- **What the app seals:** every admin auto-trader request goes through `postqFetch`. That includes broker logins, wallet create/import/delete, two-factor, DEMO/LIVE switches and the smoke test.
- **How a request is sealed:**
  - a fresh key encapsulation per request;
  - HKDF-SHA256 into one AES-256-GCM key per direction;
  - the Clerk token and body inside the envelope;
  - method, path, time, nonce and key id authenticated.
- **Replay protection:** replays (10-minute nonce window) and stale times (±5 min) are refused.
- **Responses:** sealed with the request's key.
- **Middleware order:** runs before rate limiting, Clerk and the routers, so authentication reads the token from the envelope.
- **Vendored code:** `transport.ts` is copied verbatim from PostQ `packages/crypto` (commit 88f2291). The app's React Native port (pure `@noble`, no `node:crypto`) is checked against it by `postqTransport.test.ts`, which seals with the app's code, opens with PostQ's, and runs a real HTTP round trip.
- **App rules:**
  - The app checks the key's fingerprint, and pins if `EXPO_PUBLIC_POSTQ_PINS` is set.
  - Once it has sealed, it never falls back to plain requests in that session.
  - It refuses a plain success answer to a sealed request (downgrade).
  - On `transport_key_unknown` it refreshes the key once (rotation).
- **Keys:** `POSTQ_TRANSPORT_KEYS="kid:base64(64-byte seed),old:…"`, first active; keep the old key listed for a day after rotating. Without it, one key is derived from `AUTOTRADE_ENCRYPTION_KEY` (or `CLERK_SECRET_KEY`).
- **Enforcement:** `POSTQ_TRANSPORT_REQUIRED=true` refuses unsealed changes (POST/PUT/PATCH/DELETE) on sensitive routes with 426. Reads and browser OAuth redirects are never refused. It stays off until the updated app is on every phone.

**2. The API as a PostQ node** (`services/postqNode.ts`, table `postq_node`, migration 0046)

With `POSTQ_API_KEY` set, the server:
- keeps an ML-KEM-768 node key pair (the secret is encrypted with secretBox and included in the re-key job);
- registers it with PostQ;
- runs a PostQ handshake at boot and before each session expires;
- sends a heartbeat every 60 s;
- records security events in PostQ's audit log (secrets scrubbed). Every change to a sensitive route is recorded with whether it arrived sealed, along with sealed-request rejections (at most one a minute), startup, and the secret re-key.

All calls to PostQ use PostQ's own sealed transport. The SDK is vendored from the PostQ repo. **The npm package named `@postq/sdk` belongs to a different vendor (PostQDev) and must not be installed.**

**3. Setup guide.** Every guide shows a "Post-quantum security (PostQ)" step after "Server ready", with the transport key, whether sealing is required, and the node's last handshake. It's optional, so it never blocks setup.

## Not covered

Connections from the API to brokers (TradeLocker, Tradovate, Jupiter, Coinbase, Robinhood) use their TLS; those providers would have to support PostQ. Stored secrets are protected by AES-256-GCM with a 256-bit key (secretBox), which a quantum computer doesn't break.
