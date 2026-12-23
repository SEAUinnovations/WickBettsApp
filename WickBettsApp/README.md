# Wick Betts

A subscription trading-signals app: stock/crypto/options signals (manual +
automated), a member community, mentorship booking, and AI-assisted trade
review. Ships as a React Native (Expo) app — native iOS/Android plus a web
export — backed by an Express API on Railway with Postgres.

For the reasoning behind non-obvious architectural choices, see
[`docs/adr/`](./docs/adr/) rather than re-deriving it from the code.

## Monorepo layout

```
artifacts/
  api-server/       Express API (this is what deploys to Railway)
  wick-betts-mobile/ Expo app — native + web export (this is wickbetts.com)
  wick-betts/        Legacy web build output target (railway:build assembles into this)
lib/
  db/                Drizzle ORM schema + migrations — shared by api-server
  integrations/       Shared third-party integration helpers
scripts/             One-off/maintenance scripts (e.g. verify:stripe:prod-test)
docs/adr/            Architecture Decision Records
docs/diagrams/       Bot workflow diagrams (draw.io source + editable SVGs)
```

Package manager is **pnpm** (workspace root `pnpm-workspace.yaml`), Node
`>=22 <23`. The root `preinstall` script actively refuses non-pnpm installs.

## How the bots work

The trading bots live in `artifacts/api-server/src/services/`. Each one is
a small team of agents: deterministic **code agents** do the math and the
hard rules, **AI agents** (Claude) read news, research and pick from what
already passed, and every order goes through a chain of gates before it
reaches a broker. The diagrams below show that flow for each bot.

**Editing the diagrams:** the source is
[`docs/diagrams/wickbetts-bots.drawio`](./docs/diagrams/wickbetts-bots.drawio)
(one tab per bot, plus member bots). Open it in [diagrams.net](https://app.diagrams.net) or
the VS Code *Draw.io Integration* extension. Each image below is an
editable `.drawio.svg` too, so you can open and change one directly. When
a bot's flow changes, update its tab and its `.drawio.svg` in the same PR.

Colour key (same on every page): grey = data / broker, blue = code agent,
purple = AI agent, orange = gate / check, red = stop / veto / halt,
green = order / execution, yellow = shared desk bus, teal = alerts / outputs.

### Overview: how the bots work together

Every bot reads the same market brain (context agents, coordinator, AI
analyst, sector scan), checks the **desk bus** (`services/deskBus.ts`) so
no bot opens against another bot's position on the same market, and
follows the same stop, break-even and trailing rules.

![Overview of all WickBetts bots](./docs/diagrams/overview.drawio.svg)

### Futures bot (GenesisFX on TradeLocker + Tradovate micros)

Before each New York, London and Asia session the strategy pipeline replays
each playbook × symbol ("lane") on broker history, grades it and stages it
(learning → probation → active → benched → retired). Every minute, only the
proven lanes look for a signal, which then has to pass the session, desk
bus, risk, confluence, higher-timeframe trend, chart-read and setup-edge
gates before one bracket order goes out. Code: `services/autotrade/`
(`runner.ts`, `pipeline.ts`, `pipelineRunner.ts`, `entryChecks.ts`,
`tradovateRunner.ts`).

- **Demo trains, live trades.** Demo tests every lane (probation at half
  size). A lane reaches live only after its real demo trades prove it
  (`demoProof`: consistency ratio ≥ 1.15, profit factor ≥ 1.2, 8+ trades, 3+ wins, a
  profit, and its last 8 trades above 0R on average). Live grades only its approved lanes, re-checks demo within the
  hour after demo trades close, and benches a lane that loses on live (it
  goes back to demo).
- **Reads.** Candlesticks and liquidity grabs at key levels (`candles.ts`);
  key levels include month and week volume profiles (`rangeProfile.ts`);
  the setup edge combines price action, order flow, volume, chart patterns
  and the vision agent's AI chart read (`setupScore.ts`,
  `vision/chartRead.ts`).
- **Risk.** Sized from cash only (trade credit backs margin), by the auto
  risk engine's tier, drawdown and streak throttles, and the setup edge
  (`autoRisk.ts`, `risk.ts`); free margin at 1:500 caps the size.
- **In the app.** The account card (gear for per-account settings), the
  live decision board, the trades card's stop-to-target rail, the strategy
  pipeline and the journal.

![Futures bot workflow](./docs/diagrams/futures-bot.drawio.svg)

### Prop bot (Lucid Trading via Tradovate)

The same playbooks on CME micros at fixed 1:2 / 1:3 / 1:4, graded with
prop rules and sized by Monte Carlo pass odds. The guard keeps its own
tighter limits inside Lucid's rules (daily loss, MLL cushion, correlated
open risk, consistency cap, 2-minute hold, no hyper-trading, no hedging).
Code: `services/autotrade/propfirm/`. Design record:
[`docs/adr/0014-prop-firm-bot.md`](./docs/adr/0014-prop-firm-bot.md).

![Prop bot workflow](./docs/diagrams/prop-bot.drawio.svg)

### Options bot (Alpaca lab → Robinhood desks)

Option lanes learn first in the **options lab** on Alpaca (nightly
backtest on real option bars, paper trades, consistency-first learning).
Real money goes through Robinhood Agentic and only for horizons whose
paper record has unlocked live trading. The **options desk** is a
six-agent team (Thesis, Scout, Quant, Strategist, Manager, Executor). The
**0DTE desk** trades SPX same-day contracts, entry ≤ $2.00. Code:
`services/alpaca/`, `services/options/`, `services/robinhood/`.

![Options bot workflow](./docs/diagrams/options-bot.drawio.svg)

### Crypto bot (v5: majors on Solana)

Crypto is traded like stocks now: one 4-hour trend breakout on Solana blue
chips (BTC, ETH, SOL and other majors), only while bitcoin's 4-hour trend is
up. It uses a 3×ATR stop, moves to break-even at +0.4R, and exits on a 10-bar
channel low. It starts in test (paper, half size) and needs to reach active,
`CRYPTO_ALLOW_LIVE` and USDC in the bot wallet before it trades live money.
The memecoin playbooks are back in study after a negative live record: they
only shadow-trade until they prove themselves again. Code: `services/crypto/`
(`majors.ts`, `majorsRunner.ts`, `cryptoRunner.ts`). Design record:
[`docs/adr/0013-crypto-bot.md`](./docs/adr/0013-crypto-bot.md).

![Crypto bot workflow](./docs/diagrams/crypto-bot.drawio.svg)

### Copy trading

A bot-traded leader account's order is copied to its followers in
parallel, in the same process, the moment the broker accepts it. Each copy
is checked first (price moved too far, stop gone, follower would hedge
itself, duplicate), then sized by the follower's own rules. GenesisFX
copies to GenesisFX; Lucid prop copies to Lucid prop. Code:
`services/autotrade/copy/`. Design record:
[`docs/adr/0016-accounts-copy-trading.md`](./docs/adr/0016-accounts-copy-trading.md).

![Copy trading workflow](./docs/diagrams/copy-trading.drawio.svg)

### Member bots (customers' own strategies)

Customers get a strategy in one of three ways:

- build it from blocks;
- copy an admin-greenlit lane as an editable template, then review and adopt it;
- describe their own rules to the AI builder, which uses paid credits and only translates what they wrote.

The member bot only **proposes** orders: every one waits for the member to
tap Approve, and approval re-checks the price so it never chases. Paper only.
The admin auto-trader is separate and stays fully automated. Code:
`services/members/`, `routes/members.ts`, app screens under `app/member-bot/`.
Design record:
[`docs/adr/0017-member-strategy-selector.md`](./docs/adr/0017-member-strategy-selector.md).

![Member bots workflow](./docs/diagrams/member-bots.drawio.svg)

## Local setup

```bash
pnpm install
cp artifacts/api-server/.env.example artifacts/api-server/.env
cp artifacts/wick-betts-mobile/.env.example artifacts/wick-betts-mobile/.env
# fill in the values below, then:
pnpm --filter @workspace/db push   # or see "Database migrations" below
pnpm --filter @workspace/api-server dev
```

For the mobile app: `pnpm --filter @workspace/wick-betts-mobile start`
(Expo CLI; scan the QR code or press `w` for the web build).

## Required environment variables (api-server)

See `artifacts/api-server/.env.example` for the full annotated list. The
short version:

| Variable | Required for |
|---|---|
| `DATABASE_URL` | Everything — Postgres connection |
| `CLERK_PUBLISHABLE_KEY` / `CLERK_SECRET_KEY` | Auth |
| `APP_ORIGIN` | Stripe redirect URLs, CORS allowlist |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | Billing |
| `STRIPE_PRICE_SIGNALS` / `_MENTORSHIP` / `_MEMBERSHIP` | Checkout (accepts either a Stripe Product ID `prod_...` or Price ID `price_...` — see `resolvePriceId` in `routes/stripe.ts`) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth |
| `OPENAI_API_KEY` | Admin screenshot-to-signal scanning **and** Review My Trade (both use OpenAI vision — see `docs/adr/0003-trade-review-ai-provider.md`). Neither feature is configured in production as of this writing. |
| `RESEND_API_KEY` / `EMAIL_FROM` | Email alerts for new signals and major news (raw HTTP fetch, no SDK — see `utils/emailNotifications.ts`). Not configured in production as of this writing; without it, email sends are skipped and only push notifications go out. |

Nothing here needs an Anthropic/Claude key — an earlier build of Review My
Trade used Claude, but it was switched to OpenAI (see ADR 0003) before it
shipped.

## Database migrations

**Use `drizzle-kit generate`, not `drizzle-kit push`, for anything that
needs to reach production.** Full reasoning and a real incident writeup in
[`docs/adr/0001-drizzle-migrations-vs-push.md`](./docs/adr/0001-drizzle-migrations-vs-push.md) —
short version: a migration file that exists on disk but isn't listed in
`lib/db/drizzle/meta/_journal.json` never runs, silently, and that exact
gap took two tables and a set of columns missing from production for a
while before anyone noticed.

```bash
cd lib/db
DATABASE_URL=<your-db> pnpm exec drizzle-kit generate --config ./drizzle.config.ts
# review the generated SQL + journal diff, then commit it
```

The api-server runs pending migrations automatically at boot
(`artifacts/api-server/src/index.ts`, non-fatal on failure — it logs and
starts anyway so a migration hiccup doesn't take the whole app down, but
routes touching the missing schema will 500 until it's fixed). No manual
migration step is needed on deploy beyond committing the generated files.

`drizzle-kit push --force` is used in `.github/workflows/backend-test.yml`
to stand up a disposable schema for CI smoke tests — that's intentional
and fine there (fast, no history needed for a throwaway test DB); don't
copy that pattern into anything that touches a real database.

## Deploy

- **API (`artifacts/api-server`)**: Railway auto-deploys on push to `main`
  via Railway's own GitHub integration — no GitHub Actions workflow
  drives this. Build is a multi-stage `Dockerfile` at the repo root
  (`pnpm run railway:build` → `railway:start`). Healthcheck: `/healthz`.
- **Web (`wickbetts.com`)**: `.github/workflows/deploy-web.yml` builds the
  Expo web export and deploys it to a Cloudflare Worker on every push to
  `main`. This is separate from the API deploy — the Worker serves static
  assets and proxies `/api/*` through to the Railway API.
- **Mobile (iOS/Android)**: no CI pipeline yet. Built/submitted manually
  via EAS — see
  [`docs/app-store-submission-guide.md`](./docs/app-store-submission-guide.md)
  for the full walkthrough (`app.json`/`eas.json` config, account setup,
  build/submit commands, and the App Store payment-links compliance note).

## Security

See [`docs/adr/0004-security-hardening.md`](./docs/adr/0004-security-hardening.md)
for what's covered (rate limiting, security headers, CORS anchoring, body
size limits) and explicitly what isn't (no CSP, no edge-level DDoS
mitigation — the API domain isn't currently proxied through Cloudflare the
way the web frontend is).

## Testing

- `pnpm run typecheck` — project-wide TypeScript check.
- `.github/workflows/backend-test.yml` (`Backend Test` / job `test`) runs
  on every push to `main` and PR: builds the API, stands up a disposable
  Postgres schema via `drizzle-kit push --force`, and runs API smoke
  tests plus Stripe readiness checks against test-mode keys.
- No frontend test suite currently exists.
