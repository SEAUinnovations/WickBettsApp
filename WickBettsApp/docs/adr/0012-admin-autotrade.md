# 0012: Admin-only auto-trader (GenesisFX via TradeLocker)

## Status

Accepted, 2026-12-06. Demo-first; live trading stays off until deliberately enabled.

## Context

The owner wants WickBetts to run their own rules-based trading bot against
their own GenesisFX Markets account, with their own risk management. GenesisFX
runs on TradeLocker, which has a public REST API (JWT login with the same
email, password and server used to sign in to TradeLocker; demo and live
environments). Tradovate was considered and dropped.

The broker handoff plan (docs/broker-handoff-plan.md) rules out auto-trading
and copy-trading **for members**. This feature doesn't change that: it is
admin-only, trades only the owner's own accounts, and does not act on member
signals. Opening it to members would mean trading other people's money, which
needs regulatory review (CFTC/NFA for forex) and is out of scope.

## Decision

### Pieces

| File | Role |
|---|---|
| `lib/db/src/schema/autotrade.ts`, `drizzle/0016_autotrade.sql` | `autotrade_accounts` (login + risk rules + runtime state), `autotrade_strategies`, `autotrade_events` (audit log) |
| `api-server/src/lib/secretBox.ts` | AES-256-GCM for the saved TradeLocker password |
| `api-server/src/services/autotrade/tradelocker.ts` | TradeLocker REST client |
| `api-server/src/services/autotrade/strategy.ts` | EMA crossover with optional trend filter and ATR stop (pure) |
| `api-server/src/services/autotrade/risk.ts` | Risk manager and position sizing (pure) |
| `api-server/src/services/autotrade/runner.ts` | One-minute loop: equity → daily-loss check → signals → risk → order |
| `api-server/src/routes/autotrade.ts` | `/api/admin/autotrade/*`, `requireAuth` + `requireAdmin` |
| `wick-betts-mobile/app/admin/autotrade.tsx` | Admin screen (Home → Admin quick actions → Auto-trader) |

### Strategy

EMA fast/slow crossover on **closed** bars only. Optional trend EMA (default
200): longs only above it, shorts only below. Stop = ATR × multiple; take
profit = stop × reward:risk. Each crossover can trigger at most one order,
because `lastSignalBarTime` is saved before the order is sent. Signals from a bar
that closed more than one bar ago (after a restart or outage) are skipped.

### Risk rules (per account, editable in the screen)

| Rule | Default | Hard ceiling |
|---|---|---|
| Risk per trade (% of equity, entry to stop) | 1% | 5% |
| Max daily loss: **halts the bot and closes all positions** | 3% | 20% |
| Max open positions | 1 | 10 |
| Max trades per day | 3 | 50 |
| Max lots per order | 0.10 | 100 |
| Trading session (UTC) | 07:00–20:00 | n/a |

Also: one position per symbol, no new entries over the FX weekend, and every
order is sent with an absolute stop loss and take profit attached. Lots are
rounded **down**. If even 0.01 lot would risk more than the budget, the trade
is skipped instead of being oversized. This matters for very small accounts.

The daily loss limit is measured from equity at 00:00 UTC. A halt stays in
place across days until "Clear halt" is tapped.

### Kill switches

1. `AUTOTRADE_ENABLED=true` on the server, or nothing runs.
2. `AUTOTRADE_ALLOW_LIVE=true`, or live accounts are refused (demo only).
3. Per-account **Turn bot on** (two-tap confirm). New accounts and strategies start off.
4. **Stop & flatten**: turns the bot off, halts it, and closes every position.

### Credentials

The password is entered once in the admin screen, verified with a real
login, encrypted with `AUTOTRADE_ENCRYPTION_KEY`, and never returned by the
API. It's only decrypted in memory to log in. Rotating the key means
reconnecting.

## Known limits

- **Sizing assumes the quote currency matches the account currency** (e.g.
  EURUSD, XAUUSD on a USD account). Six-letter FX pairs whose quote currency
  differs (USDJPY, EURGBP on a USD account) are blocked by the runner until
  currency conversion is added. Non-FX symbols aren't checked, so set their
  contract size carefully.
- **Contract size is set per strategy** (default 100,000 for FX). Gold, indices
  and crypto CFDs differ by broker, so check GenesisFX's contract specs before
  enabling one.
- TradeLocker returns positions and account state as arrays whose columns are
  defined by `/trade/config`. The client maps them by column id (`balance`,
  `projectedBalance`, `qty`, `tradableInstrumentId`…). If GenesisFX's config
  uses different ids, equity reads fail loudly (`lastError`) rather than
  guessing.
- Runs inside the API process. A Railway restart pauses it for the restart;
  open trades keep their broker-side stop and take profit.
- No backtester yet. Validate on demo for several weeks before considering live.

## Rollout

1. Set `AUTOTRADE_ENCRYPTION_KEY` (`openssl rand -base64 32`) and `AUTOTRADE_ENABLED=true` in Railway. Leave `AUTOTRADE_ALLOW_LIVE=false`.
2. Connect a **GenesisFX demo** login, add a strategy, turn both on.
3. Watch the Activity log for at least a few weeks: signals, risk blocks, fills, and that SL/TP show up on the orders in TradeLocker.
4. Only then, consider live with small size and `AUTOTRADE_ALLOW_LIVE=true`.

Check GenesisFX's terms on automated trading/API use before going live.
*Not financial advice.*
