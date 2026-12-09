# 0012: Admin-only auto-trader (GenesisFX via TradeLocker)

## Status

Accepted, 2026-12-06. Proof of concept. Runs on demo by default; live
GenesisFX accounts are supported behind a server switch plus a typed "LIVE"
confirmation.

## Context

The owner wants WickBetts to run their own rules-based trading system against
their own GenesisFX Markets accounts (demo and live), with adjustable risk
management. GenesisFX runs on TradeLocker, which has a public REST API (JWT
login with the same email, password and server used to sign in to
TradeLocker; demo and live environments). Tradovate was considered and dropped.

Scope set by the owner:

- **Instruments:** NAS100, US30 (Dow), SPX500, XAUUSD (gold), XAGUSD (silver)
  and GBPJPY only.
- **Strategies:** support/resistance, fair value gaps and RSI, plus the
  original EMA crossover.
- **Market awareness:** agents that track the stock indexes and overall
  sentiment in real time, so each trade is positioned with the market.
- **Benchmark:** the owner's target is 90% "correct". The backtester reports
  win rate against that target, but pass/fail is decided on profitability
  (see Backtester), because a high win rate alone says nothing about whether
  a system makes money.

The broker handoff plan (docs/broker-handoff-plan.md) rules out auto-trading
and copy-trading **for members**. This feature doesn't change that: it is
admin-only and trades only the owner's own accounts.

## Decision

### Pieces

| File | Role |
|---|---|
| `lib/db/src/schema/autotrade.ts`, `drizzle/0016_*.sql`, `drizzle/0017_*.sql` | Accounts (login + risk rules + runtime state), strategies, audit events, context snapshots, stored backtests |
| `api-server/src/lib/secretBox.ts` | AES-256-GCM for the saved TradeLocker password |
| `services/autotrade/tradelocker.ts` | TradeLocker REST client (auth, instruments + specs, bars incl. chunked history, quotes, orders, close-all) |
| `services/autotrade/symbols.ts` | The six allowed symbols, broker aliases (US500, USTEC, …), currency conversion (pure) |
| `services/autotrade/strategy.ts` | EMA crossover; RSI, swing pivots, S/R zones, fair value gaps and the confluence strategy (pure) |
| `services/autotrade/risk.ts` | Risk manager, position sizing with currency conversion, risk preview (pure) |
| `services/autotrade/context.ts` | Index trend scoring, economic calendar, news-read validation, coordinator (pure) |
| `services/autotrade/contextAgents.ts` | Runs the four agents in parallel, caches and stores snapshots |
| `services/autotrade/backtest.ts` | Bar-by-bar backtester and benchmark verdict (pure) |
| `services/autotrade/execution.ts` | Shared instrument resolution, strategy dispatch and per-symbol risk |
| `services/autotrade/runner.ts` | One-minute loop: equity → daily-loss check → signals → risk → context gate → order |
| `api-server/src/routes/autotrade.ts` | `/api/admin/autotrade/*`, `requireAuth` + `requireAdmin` |
| `wick-betts-mobile/app/admin/autotrade.tsx`, `components/autotrade/*` | Admin screen (Home → Admin quick actions → Auto-trader) |

### Strategies

Both act on **closed** bars only. Each signal bar can trigger at most one
order (`lastSignalBarTime` is saved before the order is sent), and signals
from a bar that closed more than one bar ago (after a restart or outage) are
skipped.

**S/R + FVG + RSI confluence (`smc_confluence`)**. For a long (shorts mirror it):

1. Trend: close above the trend EMA (default 200; 0 turns it off).
2. Imbalance: an unfilled bullish fair value gap (candle 1 high < candle 3 low)
   formed in the last 30 bars, at least 0.25 × ATR tall.
3. Retest: this bar trades down into the gap, then closes back above the gap's
   bottom and above its own open.
4. Structure: the gap sits on a support zone built from ≥ 2 swing points
   (swing points confirmed by 3 bars each side, clustered within 0.5 × ATR).
5. Momentum: RSI(14) dipped to ≤ 45 in the last 5 bars and is turning up.
6. Room: the next resistance zone is ≥ 1.5 × the stop distance away and
   becomes the target (2R if there's no zone in range).

Stop: below the lower of gap and zone, minus 0.3 × ATR. Every threshold is
editable per strategy.

**EMA crossover (`ema_cross`)**. Fast/slow cross in the direction of the
trend EMA; stop = ATR × multiple; target = stop × reward:risk.

### Market-context agents

Five agents run concurrently (each failure is isolated) at most every 5
minutes while the bot trades, or on demand from the screen:

| Agent | Input | Output | In backtests? |
|---|---|---|---|
| Index | 1H bars for NAS100, US30, SPX500 from TradeLocker | Trend score −1…+1 per index (EMA50/200 position + RSI) | Yes, replayed bar by bar |
| Intermarket | Hourly `^VIX`, `DX-Y.NYB` (dollar index), `^TNX` (10-year yield) from Yahoo | VIX score (level + 24h change), dollar trend (24h), yield trend (5 days) | Yes, replayed bar by bar |
| Macro | VIX, dollar, gold, bonds ETFs, 10-session trend (existing `macroConfluence.ts`) | Risk-on/off score | No |
| News | Last 12h of market headlines (existing news feed) → Claude (`ANTHROPIC_NEWS_MODEL`, default claude-haiku-5-5) | Sentiment for stocks, metals, yen | No |
| Calendar | NFP (first Friday 08:30 ET), CPI (~12th, approximate), FOMC (14:00 ET) | Blackout 15 min before → 30 min after | Yes |

The owner's intermarket rules drive the coordinator:

- **VIX:** high (above ~18, fully bearish at 30+) or rising VIX → indexes lean
  down; low or falling VIX → indexes lean up.
- **Dollar:** dollar down → gold and silver lean up; dollar up → they lean down.
- **Rates:** rising 10-year yields weigh on stocks (Nasdaq most) and metals and
  support GBPJPY; falling yields do the reverse. FOMC days are also blacked out.

The **coordinator** blends everything into a bias per symbol:

| Symbol | Weights |
|---|---|
| NAS100 / US30 / SPX500 | own trend 30%, VIX 25%, index breadth 15%, yields 15% (Nasdaq) / 10%, news 10%, macro 5% |
| Gold / silver | dollar (inverse) 35%, news 25%, yields (inverse) 15%, VIX fear 10%, macro risk-off 10%, weak stocks 5% |
| GBPJPY | VIX 25%, index breadth 25%, news (yen) 25%, yields 15%, macro 10% |

Missing inputs are dropped and the rest re-weighted.

**Relationship monitor (adaptive rules).** Textbook relationships don't always
hold (gold and the dollar often rose together in 2022–2024). Every agent run
measures the correlation of matched hourly moves over 20 days (regime) and 5
days (intraday) for: VIX↔SPX500, dollar↔gold, 10-year yield↔NAS100,
10-year yield↔gold, SPX500↔GBPJPY. Each rule gets a factor: holding (≥ 0.3
correlation in the expected direction) → full weight; weak → reduced; broken
(|r| < 0.1) → off; inverted → the rule is flipped to follow what the market
is actually doing. Hard rules only fire while their relationship is holding
(factor ≥ 0.5). Replayed in backtests.

**AI financial analyst.** A daily pre-market brief (weekdays from 11:00 UTC)
and hourly intraday updates (07:00–21:00 UTC), plus on demand. It gets a
price-first dossier per symbol (24h/5d change, position vs hourly EMA50/200,
RSI, ATR %, nearest support/resistance zones, open fair value gaps, today's
range), the VIX/dollar/yield readings, the relationship monitor, index trend
scores, macro regime, upcoming events, its previous report and recent
headlines. It returns a regime, a written brief, risks, and a bias and
confidence per symbol, which feeds the coordinator (20% weight × confidence)
for up to 3 hours. Runs on Claude via `ANTHROPIC_API_KEY`: the daily brief on `ANTHROPIC_ANALYST_DAILY_MODEL` (default claude-opus-5-5), hourly updates on `ANTHROPIC_ANALYST_MODEL` (default claude-sonnet-5-5). Called over raw HTTP (`lib/anthropic.ts`), no SDK dependency. Reports
are stored in `autotrade_analyst_reports`. It can't be replayed in backtests.

**Sector leadership & options ideas** (`sectors.ts`, `sectorScan.ts`). Every
2 hours on weekdays (11:00–21:00 UTC) and on demand, daily bars (Yahoo, 6
months) for the top 25 Nasdaq-100 names (grouped: semiconductors, software &
internet, mega-cap hardware & consumer, other) and the SMH, XLF, VOO, GLD, DIA
and QQQ ETFs. Per group: relative strength vs VOO over 1/5/20 days, breadth
(% of members up today and above their 20-day average) and cohesion (average
pairwise correlation of members' daily returns over 20 sessions, i.e. whether
the sector is moving as a group). A group is Leading/Lagging at a score of
±0.35; cohesion amplifies the score. Semiconductor leadership feeds the
coordinator (NAS100 15%, US30/SPX500 8%) and the AI analyst's dossier.

Options ideas: call setups need price above rising EMA20/50, RSI 45–70 and
outperformance vs VOO; puts mirror (RSI 30–55). Ranked by sector leadership,
relative strength and trend, then gated by the market-context coordinator
through the CFD each ticker tracks (stocks/SMH/QQQ → NAS100, VOO/XLF → SPX500,
DIA → US30, GLD → XAUUSD). For the top 3 calls and 2 puts, a live contract
21–45 days out, about 2% out of the money, at most $15/share, is picked from
the Yahoo options chain. Underlying target = 20-day high/low if ≥ 1.5 ATR
away (else 2 ATR); stop = the 20-day extreme or 1.5 ATR, capped at 2.5 ATR.
Option values at target and stop are modeled (Black-Scholes, ~1 week
elapsed). Ideas are never published automatically: "Send to Signals as
Watching" files one as a `source: auto`, `status: Watching` options signal
for the normal signal-studio review. Scans are stored in
`autotrade_analyst_reports` with kind `sector_scan`. The top-25 list is
hard-coded in `sectors.ts`; review it quarterly as index weights shift.

**Hard rules**, applied before the blend: no index buys when VIX fear is high
or spiking; no index sells when VIX is low and falling; no metal buys into a
strong dollar rally; no metal sells while the dollar slides hard. A trade is **blocked** when
the bias is ≥ 0.35 against it or during a blackout. Otherwise it's sized at
½ (bias mildly against), ¾ (neutral) or full (bias with it). Strategies can
opt out ("Let market-context agents block or downsize trades").

### Risk rules

Per account (defaults), with each symbol able to set its own risk %:

| Rule | Default | Hard ceiling |
|---|---|---|
| Risk per trade (% of equity, entry to stop) | 1% (per-symbol override allowed) | 5% |
| Max daily loss: **halts the bot and closes all positions** | 3% | 20% |
| Max open positions | 1 | 10 |
| Max trades per day | 3 | 50 |
| Max lots per order | 0.10 | 100 |
| Trading session (UTC) | 07:00–20:00 | n/a |

Also: one position per symbol, no new entries over the weekend, and every
order carries an absolute stop loss and take profit. Lots round **down**, and
the broker's minimum lot and lot step are respected. If the minimum lot would
risk more than the budget, the trade is skipped. GBPJPY P&L is converted from
yen with the live USDJPY price. Contract size comes from TradeLocker's
instrument specs when reported; otherwise the strategy's value, then a
default per symbol. The screen says which one was used.

The **risk calculator** in the screen shows, for every symbol at current
prices: stop distance (ATR × multiple) in price and as % of price, lot size,
money lost at the stop, money made at the target, spread cost, and value per
point per lot. Risk %, stop multiple, target multiple and timeframe are
adjustable.

### Backtester

Replays a strategy over TradeLocker history (up to 1 year, fetched in chunks
under the 20,000-bar limit) with the same strategy code, risk rules, sizing
and context gate as live. Fill model is pessimistic: entry at the next bar's
open plus the live spread, stop assumed first when a bar touches both, gaps
through the stop fill at the open, and per-lot commission is charged. The
last 30% of the period is reported separately as out-of-sample.

**Pass** requires all of: ≥ 20 out-of-sample trades, out-of-sample profit
factor ≥ 1.5, positive out-of-sample expectancy, and max drawdown ≤ 10%.
Win rate is shown against the 90% target alongside, but doesn't decide pass/fail.

Differences from live: the daily-loss halt resets each UTC day in the backtest,
and the macro and news agents can't be replayed.

### Kill switches and live trading

1. Trading is on/off per account in the app. **Pause all trading** turns
   every account off at once. `AUTOTRADE_ENABLED=false` on the server stops
   all trading regardless; the market agents keep running.
2. `AUTOTRADE_ALLOW_LIVE=true`, or live accounts can't be armed.
3. Live accounts are armed per account by typing **LIVE** in the screen (the
   API checks `confirm: "LIVE"`). Demo accounts use a two-tap confirm.
4. New accounts and strategies start off. Enabling a strategy that hasn't
   passed a backtest takes an extra tap with a warning.
5. **Stop & flatten** turns the bot off, halts it, and closes every position.

### Credentials

The password is entered once, verified with a real login, encrypted, and
never returned by the API. The key is `AUTOTRADE_ENCRYPTION_KEY` if set,
otherwise one derived (HKDF) from `CLERK_SECRET_KEY`, so connecting needs no
extra setup. Each ciphertext records which key it used (`v1` / `v1d`), so
adding an explicit key later doesn't break saved accounts. Rotating the key in
use means reconnecting.

### Agents run on their own

Each minute the runner first does the market side, with or without a
connected account:

| Job | How often |
| --- | --- |
| Context agents (indexes, VIX, dollar, rates, relationships, news, calendar) | every 5 minutes |
| AI analyst (needs `ANTHROPIC_API_KEY`) | daily brief and hourly updates |
| Sector scan | every 2 hours in US hours |

Prices come from the first connected account, or from Yahoo stand-ins with
none: NQ=F, YM=F, ES=F, GC=F, SI=F and GBPJPY=X. Only after that does it
trade, on the accounts that are turned on. Every trade checks all of the
agents together through the coordinator.

### Risk in money as well as %

An account can risk a fixed amount per trade (`risk_per_trade_amount`,
migration 0019) instead of a %. It's converted to a % at current equity and
still capped at 5%. A symbol's own % (set on its strategy) still wins.

The **Risk simulator** (`GET /risk-sim`) works with no account connected. It
uses a live Yahoo price and 1h ATR, the symbol's standard contract size and
the bot's sizing code. It shows:

- Entry, stop and target on a price ladder, long or short
- The loss at the stop and the win at the target, in $ and % of the account
- Money per point and per typical hourly move
- The break-even win rate
- 20 trades at a chosen win rate
- A five-loss streak

The account's risk rules show the same examples in money as you edit them.

### Big news days

`services/marketEvents.ts` holds the official release dates, typed in from the
publishers. FOMC comes from the Federal Reserve (2026, the revised 2027
schedule, and Jan 2028). CPI, NFP and PPI come from the BLS. PCE and GDP come
from the BEA, and retail sales from the Census Bureau. Bank of England and
Bank of Japan decisions come from those central banks.

- **Outside the tables:** dates past the published tables use rule-based
  estimates, flagged `approximate`.
- **Mega-cap earnings:** these block indexes only, from the 15:45 ET close
  until 10:00 ET the next trading day.
- **Scope:** each event has an impact level and a scope. BoE and BoJ block
  GBPJPY only; US data blocks everything.
- **Windows:** high impact runs 15 minutes before to 30 after. FOMC runs 30
  before to 90 after. Medium impact (ISM) runs 5 before to 15 after.

The same calendar drives the live runner, the backtester and the app's
"Big news days" list.

### Alerts

- **Event mapping:** `alerts.ts` maps each activity event to critical,
  warning or info.
- **Delivery:** `utils/adminAlerts.ts` sends each alert to every admin as an
  Expo push and an email through Resend. Recipients are users with the admin
  role plus `ADMIN_ALERT_EMAILS`. Each send has a cooldown, so a flapping
  error can't flood the phone.
- **Phone side:** the app sets a foreground notification handler and an
  Android channel, and taps open the right screen.
- **Server side:**
  - Push uses `EXPO_ACCESS_TOKEN` when set, clears dead tokens, and checks
    receipts.
  - Resend calls have a timeout and one retry.
- **Trade-plan emails:** these go out by email even at info level
  (`ADMIN_ALERT_EMAIL_PLANS=false` turns them off). Each email lays the plan
  out in tables (`tradePlan.ts`):
  - **Order placed:** entry, stop and target with distances and %, a 1R
    checkpoint, reward-to-risk, dollar risk and reward, and the strategy's
    reason. It also includes nearby support and resistance, the
    market-context bias and its drivers, VIX, the dollar and yields, which
    relationships hold, the AI analyst's bias and plan, and the next big news
    event. Demo orders are included unless `AUTOTRADE_ALERT_DEMO_ORDERS=false`.
  - **Order failed:** the plan that wasn't placed.
  - **Daily brief:** the regime, a bias table for all six symbols, and for
    each symbol the analyst's plan (entry zone, stop, target 1 and 2) with
    computed support and resistance. It also lists risks, upcoming news, and
    the top options ideas with underlying and option targets.
  - **New options ideas:** sent once a day per ticker and direction.
- **AI plan checks:** the analyst's plan prices are checked before they're
  used. Each must be within 8% of the live price, in the right order, and
  otherwise the plan is dropped, so a made-up price never reaches an email.
- **Admin screen:** "Register this phone" and "Send test alert" check the
  whole path end to end. The test email includes a sample trade plan.
- **Health alerts:** the runner alerts when ticks keep failing (critical
  after 15 minutes, with a recovery notice), when a market-data agent goes
  down, and when intermarket data goes stale during US hours. It also sends
  a notice after a restart.

### Resilience

- **Yahoo data:** requests fail over from query1 to query2 and fall back to
  the last good series for up to 6 hours.
- **Nasdaq top 25:** rebuilt weekly from Nasdaq-100 membership and market
  caps, stored as an analyst report (`nasdaq_top25`). A built-in list is the
  fallback.

### CI

The `Typecheck` workflow runs `tsc` over the shared libs, the API server and
the mobile/web app on every PR. The esbuild build only strips types, so before
this nothing checked them.

## Known limits

- TradeLocker returns positions, account state and instrument specs without a
  published schema. The client maps them by field id. If GenesisFX's names
  differ, equity reads fail loudly (`lastError`), and contract size falls back
  to the configured value (shown in the risk calculator).
- Index CFD contract sizes vary by broker (often 1 or 10 per point). Confirm
  them in the risk calculator before trading indexes.
- Release dates are hand-entered from the official calendars. Extend
  `marketEvents.ts` each year; until then later dates are estimates flagged
  `approximate`. Unscheduled events (emergency Fed moves, surprise
  interventions) are caught only by the news agent.
- The confluence strategy is selective by design. Backtest each symbol and
  timeframe, and loosen thresholds only if out-of-sample results hold up.
- Runs inside the API process. A Railway restart pauses it for the restart;
  open trades keep their broker-side stop and take profit.

## Rollout

1. Railway: `ANTHROPIC_API_KEY` enables the AI analyst, news agent and
   Review My Trade. Nothing else is required to connect accounts or run the
   agents.
   `RESEND_API_KEY` enables alert emails; `EXPO_ACCESS_TOKEN` is needed only if
   push security is on in your Expo project.
2. In the app's admin screen, tap "Register this phone", then "Send test alert".
3. Connect a GenesisFX **demo** login. Open the risk calculator and confirm
   contract sizes and dollar risk look right for each symbol.
4. Add strategies, run 90-day and 1-year backtests, and enable only those that pass.
5. Run on demo and compare the activity log with what the backtest predicted.
6. For live: set `AUTOTRADE_ALLOW_LIVE=true`, connect the live login, and arm it by typing LIVE.

*Not financial advice.*

## Addendum: built-in strategy pipeline and TradeLocker rate limiting (Dec 2026)

**Pipeline.** Hand-made strategies are retired: existing ones are switched off, and `POST /strategies` returns 410. The bot instead manages one lane per playbook × symbol.

- **Playbooks:** S/R + FVG + RSI and EMA 9/21 trend cross, each on 15m and 1H.
- **Symbols:** all 9 allowed symbols, so 36 lanes per account.
- **Grading** (`pipeline.ts`, `pipelineRunner.ts`):
  - Every 6 hours, each lane is replayed bar by bar on broker history: 90 days for 15m, 240 days for 1H.
  - Simulated trades use the live signal code, fill at the next bar's open, check the stop before the target, and pay the spread.
  - Each trade is scored in R. The lane's edge is a recency-weighted average (30-day half-life), shrunk toward 0 by 10 phantom zero-R trades.
- **Stages:**
  - learning: fewer than 15 trades.
  - benched: edge below 0.05R, or the last 30 days average below −0.25R.
  - probation: half risk, demo only.
  - active: edge of at least 0.15R over 30+ trades with profit factor of at least 1.3; full risk, demo and live.
- **One lane per symbol:** only the highest-scoring qualified lane trades a symbol. The runner trades only enabled managed lanes.
- **Starting up:** connecting a demo account turns its bot on once (a `starter` event) and grades immediately. Live accounts are graded but never auto-enabled.
- **Known gaps:**
  - Grading ignores the market-context and SMA gates, which still apply at entry.
  - Real fills are counted (order_placed per lane) but not yet scored separately from the replay.

**Rate limiting.** TradeLocker is behind Cloudflare, which bans an IP that sends too many requests (error 1015, HTTP 429).

- All requests to a TradeLocker host go through one queue with at least 650 ms between requests (`TRADELOCKER_MIN_GAP_MS`).
- A 429 pauses that host for Retry-After, otherwise 1, 2, 4… minutes up to 15.
- GET responses are cached and de-duplicated: state 15 s, positions 8 s, quotes 3 s, history ¼ bar (20 s–5 min), with request windows snapped to that bucket. Recent cached data is served while paused.

### Pattern playbooks: higher-timeframe thesis, 5m entry

These follow the desk's method: the trade thesis comes from 30m and higher, where chart patterns hold best, and execution is on low-timeframe price action.

- **Thesis** (`patterns.ts`):
  - Bullish patterns: double bottom, inverse head & shoulders, cup & handle. Bearish versions are found by mirroring the bars.
  - Patterns come from swing pivots on 30m, 1H or 4H bars. Each has ATR-based shape rules.
  - A pattern is confirmed by the first close through its neckline or rim. It lives for 12 thesis bars and dies on invalidation or when the target is reached.
- **Entry:**
  - After the HTF break, wait for a 5m pullback whose swing low holds above the invalidation (mirrored for shorts).
  - Enter on the first 5m close through the preceding 5m swing high (break of structure).
  - The stop goes just past the 5m swing. The target is the pattern's measured move, and the trade needs at least 2R.
  - One trade per pattern.
- **Pipeline:** three playbooks (`pattern_30m`, `pattern_1h`, `pattern_4h`) are graded on 60 days of 5m bars. Thesis bars are built from those same bars, so the replay can't see the future. Live trading fetches native thesis-timeframe bars from the broker.
- **Grading change:** a lane must also average above 0R overall to leave the bench.

### Opening range break & retest, and trailing stops (Dec 2026)

- **ORB** (`orb.ts`):
  - The opening range is the first 30 minutes of the session. Indices and crypto use the New York cash open (09:30 ET); gold, silver and GBPJPY use the London open (08:00 UK). Daylight saving is handled with Intl time zones.
  - A break counts only on displacement: a 5m close beyond the range on a candle of at least 1.2 × ATR.
  - The entry is the first retest that comes back to the broken level, closes on the breakout side, and hasn't failed (no close back inside by more than ¼ ATR).
  - The stop goes past the retest candle. The target is the larger of 2R or one range height.
  - Signals only within 4 hours of the open; one trade per side per session.
  - Pipeline playbooks:
    - `orb_retest`: ORB on its own.
    - `pattern_1h_orb`: a 1H pattern thesis with ORB as the entry confluence. The ORB must agree with the thesis, and the pattern's target is used when it gives at least 2R.
- **Trailing stops** (`trailing.ts`) are always on once a trade is in profit:
  - The stop follows the best price at 1R from the first favourable move.
  - At +1R it is never below entry + 0.1R.
  - From +2R it tightens to 0.75R.
  - It only ever tightens, in steps of at least 0.1R.
  - The live runner applies this every minute with TradeLocker's modify-position call (`PATCH /trade/positions/{id}`), logging a `trail` event. The initial risk comes from the bot's own order. The grading replay uses the same rule bar by bar.
  - pump.fun: once a position's high is a full trail distance above entry, it exits on giving back the trail % from the high or on falling to +2%. Previously it trailed only after TP1.

### Trade journal and P&L calendar (Dec 2026)

- **GenesisFX trades:**
  - The runner already tracks every position it opened (for trailing). When a tracked position disappears, it writes a row to `autotrade_trades` (migration 0024) and a `position_closed` event.
  - The exit is inferred: at the stop or target when the last quote was within ¼R of it, otherwise the last quote. P&L is the last unrealized P&L scaled to that exit, and the row is flagged as estimated.
  - The "why" is the signal message plus the order message.
- **pump.fun trades** are read directly from `crypto_positions`. Their "why" is the screen reasons, the specialist's read and the market label. P&L is shown in SOL and in USD at the SOL price at entry.
- **Grade** (`journal.ts`), on outcome and process:
  - A: 2R or more. B: 1R or more. C: a small win, a scratch, or a planned loss inside 1R. F: a loss beyond the plan.
  - A winner that gave back most of a 1.5R+ run drops a grade.
- **Review and next step** are rule-based from R, hold time and exit reason:
  - Fast stop-out → wait for the retest close.
  - Oversized loss → avoid news and thin markets.
  - Trail gave back most of the move → take a partial at 1.5R.
  - Target hit → repeat.
- **API:** `GET /api/admin/journal?from&to&tz` returns the entries plus day totals in the viewer's time zone.
- **App** (`app/admin/journal.tsx`):
  - A month calendar: green days made money, red days lost, each showing that day's P&L and trade count.
  - Tap a day for its trades: grade, why, P&L/R, next step and the full review. It can be filtered by bot.
## Addendum: 20/50/100 SMA confluence (Dec 2026)

Every strategy (SMC and EMA cross) can require moving-average confluence before an entry.

- **What is measured.** The 20, 50 and 100 SMA of closed broker bars on 15m, 1H, 4H and 1D.
- **Per-timeframe score (−1 to +1).** Four checks, each worth ±0.25:
  - Is price above or below the 20 SMA?
  - Is the 20 above or below the 50?
  - Is the 50 above or below the 100?
  - Is the 20 rising or falling?
- **Blend.** Weights are 15m 0.15, 1H 0.25, 4H 0.30 and 1D 0.30, so higher timeframes count more.
- **Gate.**
  - A long needs `blend ≥ smaMinScore`; a short needs `blend ≤ −smaMinScore`. The default is 0.25.
  - If fewer than 30% of the weights have data (for example, a new symbol), the gate passes, and the trade plan notes this.
- **Where it is set.** `params.smaFilter` (1/0, default on) and `params.smaMinScore` are edited in the strategy editor. PATCH merges `params`, so the SMC settings are kept.
- **Where it is used.**
  - Live runner: a failed gate is logged as a `risk_block` event and the trade is skipped. SMA bars are cached per timeframe for up to 2 hours.
  - Backtests: the same gate, built from the broker's history.
  - Trade-plan email: a "Moving averages" section with the score per timeframe.
- **Code.** `services/autotrade/sma.ts` (pure, unit-tested).

## Addendum: chart mode (Dec 2026)

Admins can watch any bot trade on a live chart. To open it, tap a row in Trades & P&L, tap "Chart mode", or use "Watch on chart" in the bot world.

- **API**
  - `GET /api/admin/chart/futures?symbol=&tf=&account=`
    - Candles come from TradeLocker for 1m–1D. Without a broker account, it uses the free market-data chain (1H and up).
    - Markers come from `autotrade_events`: `order_placed` entries and `flatten` exits.
    - The open position's entry is drawn with stop and target levels from its last order.
  - `GET /api/admin/chart/crypto/:positionId?tf=`
    - Candles are GeckoTerminal pool OHLCV priced in SOL (`currency=token`).
    - The pool is looked up through GeckoTerminal, then DexScreener, and cached in `meta.pairAddress`.
    - Markers show the buy and the sells (sell events now log `priceSol`).
    - Levels come from the playbook's exit rules: stop, TP1, TP2, and the trailing stop after TP1.
    - Calls stay under GeckoTerminal's public rate limit (25 a minute).
  - Both endpoints return 220 bars with 20/50/100 SMA computed on the full history, and `pollMs` = 5000.
- **App** (`app/admin/chart.tsx`)
  - Flat view: a TradingView-style SVG chart with candles, SMAs, dashed plan levels with axis tags, BUY/SELL/EXIT markers, a last-price tag and a touch crosshair with OHLC/SMA readout.
  - 3D view: the same data on a board in the bot-world engine, with the bot's ashhead watching (mood follows open P&L).
  - Both views poll every 5 s while the screen is focused, and can be paused.
- **Code:** pure logic in `services/chartData.ts` (unit-tested).

### TradeLocker rate limiting, round 2 (Dec 2026)

Cloudflare still banned the server shortly after back-to-back deploys. Each restart started from an empty cache and logged in again, which caused a burst of requests at boot.

- **Sessions persist across restarts.** Each account stores its TradeLocker tokens encrypted (`session_ciphertext`, migration 0026) and reuses them for up to 6 hours after a restart instead of logging in again.
- **Per-minute budget.** Each host has a budget of 20 requests a minute (`TRADELOCKER_SOFT_PER_MIN`). Past that, GETs are served from cached data up to 5× its normal age instead of making new requests. Orders are never blocked by the budget.
- **Longer caches.** Account state is cached for 30 s and positions for 12 s.

## Addendum: TradeLocker Streams API (account push)

With `TRADELOCKER_DEVELOPER_API_KEY` set, the server opens one Socket.IO connection to
`wss://api.tradelocker.com` (namespace `/streams-api`, path `/streams-api/socket.io`, websocket only,
header `developer-api-key`) and subscribes every connected account with tokens from
`POST /backend-api/auth/jwt/accounts/tokens` (sent without the developer key). Account status
(balance, equity, per-position P&L), positions and closes are then pushed, and `getAccountState` /
`getPositions` answer from the stream instead of polling `/state` and `/positions`. Right after an
order the runner reads positions from REST once (`fresh`) so a new fill is never missed.

Socket.IO is spoken by hand over Node's built-in WebSocket (`services/autotrade/streams.ts`): Engine.IO
open, ping/pong, namespace connect, events and acks. Reconnects back off up to 60s, resubscribe every
account on each new connection, and stop for good if the key is rejected (`unauthorized.*`). While the
stream is down everything falls back to the existing rate-limited REST path. Prices are not in the
stream; quotes and bars stay on REST, which now also carries the developer key (higher limits).
Status: `GET /api/admin/autotrade/pipeline` → `stream`, the 10-minute status log, and the pipeline card.

OANDA (`OANDA_API_TOKEN`, practice or live host detected) is a backup price source only
(`services/autotrade/oanda.ts`). TradeLocker stays primary: `getBars` asks TradeLocker first and only
falls back to OANDA mid candles when that request fails (pause, ban, outage). Backup bars are tagged;
the runner keeps managing and trailing open trades on them but takes no new entry until TradeLocker
prices return, because OANDA's CFD prices sit a few points off GenesisFX's.

## Addendum: trading sessions

The GenesisFX bot trades fully only in the New York (08:00–17:00) and Asia (19:00–04:00) sessions,
New York time, DST-aware (`services/autotrade/sessions.ts`, override with `AUTOTRADE_SESSIONS`).
Outside them: the context agents, sector scan and AI analyst don't run (inference and paid API cost),
lanes are scanned every 5 minutes instead of every minute, open trades are still managed and trailed,
and a setup becomes a `suggestion` event + admin alert with entry, stop and target instead of an
order, unless the lane's backtest win rate is 90% or more, in which case it trades as usual.

## Addendum: weekly goal (Bot World)

`autotrade_goals` (0028) holds one profit target per account per week (Monday, New York date); the
target rolls forward each week until removed. Every 5 minutes the runner measures progress from the
week's starting equity and projects the rest of the week from the trading lanes' expectancy
(avgR × trades/day × $ risk, halved). Statuses: met, on track (≥95% projected), behind, no edge.
When behind, the bot raises a `goal_request` (admin alert + Approve/Deny in Bot World) for a risk
multiplier that would close the gap. It never raises risk itself: only an approval sets the
multiplier, which is capped at 2x, 5% per trade and a third of the daily loss limit, and the daily
loss limit, position limits and trade limits are unchanged. With no positive edge it asks for nothing
and suggests a smaller goal, since more risk on a losing edge only loses faster. Once the goal is met,
risk halves for the rest of the week. Logic: `services/autotrade/goals.ts`; bookkeeping:
`goalsRunner.ts`; API: `GET/PUT/DELETE /goals`, `POST /goals/:accountId/decision`.

## Addendum: LIVE unlock needs a proven record

The DEMO ↔ LIVE switch no longer unlocks a side on setup alone. Each side shows track-record
"bubbles" that fill as they're met, and LIVE stays locked until all are green:
- Futures (demo `autotrade_trades`): 30 closed trades, 14 days, win rate ≥ 40%, net profit > 0,
  profit factor ≥ 1.3, max drawdown ≤ 10% of starting equity, at least one ACTIVE lane.
- Crypto (closed paper positions): 50 trades, 7 days, net profit > 0, profit factor ≥ 1.2,
  max drawdown ≤ 25% of the paper balance.
Only then are the setup steps (connect a live login / create the bot wallet, server flags) shown.
Thresholds: `READINESS` in `services/botModeRules.ts`. Bot World also shows today's closed trades as
settled bubbles (green wins, red losses) next to the open-trade orbs.

## Addendum: settled and retired lanes, volume confluence

- Settled: a lane whose backtest wins ≥ 40% over 90–365 days of history (`SETTLE`) is not backtested
  again; its stored stats are reused and its stage still moves with real trades. 5m history went
  from 60 to 90 days so 5m lanes can settle.
- Retired: a lane benched on evidence (backtest or real trades), or whose playbook was removed, is
  switched off, hidden from the pipeline list and never graded again (the row stays so it isn't
  re-seeded). GRADING.version 4 applies both on the next run.
- Volume (`services/autotrade/volume.ts`): on the entry timeframe, relative volume of the signal bar
  (direction-aware), a fixed-range volume profile over the last 120 bars (POC, 70% value area) and an
  order-flow proxy (cumulative close-location delta over 20 bars; CFDs carry tick volume only, no
  tape). Each scores ±1 for the trade's side; the entry is blocked only when all of them are against
  it, otherwise the read is written on the order.
- One position per symbol now also counts orders placed earlier in the same pass.

## Addendum: analyst schedule, bell, force close

- The AI analyst reports three times a day, New York time: the New York session open (08:00, weekdays,
  strongest model), end of day (17:00, weekdays: recap of what worked) and the Asia session open (19:00,
  Sun–Thu). The sector scan no longer runs on its own every 2 hours; it runs right before the New York
  open and end-of-day reports and is part of them. Each report is pushed/emailed and listed in the bell.
- The alerts card is replaced by a bell at the top of the screen: `GET /notifications` lists the last
  3 days of orders, closes, suggestions, goal requests, halts, errors, pump.fun buys/sells, wallet
  events and analyst reports, with an unread count; alert delivery settings sit at the bottom of it.
- Force close: `POST /api/admin/trades/:id/close` closes one active trade at market (GenesisFX
  `DELETE /trade/positions/{id}` with qty 0, or a full pump.fun sell); two-tap button on each trade.
- Demo accounts get a 100-lot cap (migration 0029) so the risk % sizes trades; live keeps 0.1.

## Addendum: real-time context data (OANDA first)

The market-context chains now try OANDA's free v20 candles first (`OANDA_API_TOKEN`), which refresh
every 2 minutes with no per-minute credit budget: DXY from 6 OANDA FX pairs; the 10-year yield as the
Treasury's official close moved intraday by OANDA's 10Y T-note (`USB10Y_USD`, ~7.8 duration, inverse);
XAUUSD, XAGUSD, GBPJPY, USDJPY and the index CFDs from OANDA. Twelve Data and Yahoo stay as fallbacks
(Twelve Data is now mostly free for VIXY). VIX is VIXY scaled to CBOE's delayed VIX level, with that
level written into the current hour so it never lags by Twelve Data's hour-long cache. These feed the
context agents and analyst only; the bot's own trading prices still come from TradeLocker.

## Addendum: Tradovate (second broker) on Databento futures data

A second broker, Tradovate (regulated US futures), trades CME micros: NAS100→MNQ, SPX500→MES,
US30→MYM, XAUUSD→MGC, XAGUSD→SIL. Accounts share `autotrade_accounts` with `provider = 'tradovate'`
(migration 0030 adds `api_key_id` and the encrypted `api_secret_ciphertext`; brokerAccountId = the
Tradovate account id, brokerAccNum = its name). Connect: `POST /accounts/tradovate` (username,
password, API key ID `cid`, secret `sec`; Tradovate requires a live account with $1,000+ and the
API Access add-on to issue them). The bot starts off.

- Orders (`services/autotrade/tradovate.ts`): access token with renewal and time-penalty retry;
  market entry + stop/target OCO via `order/placeOSO`; trailing via `order/modifyOrder`; force
  close / daily-loss flatten via `order/liquidatePosition`.
- Data (`services/autotrade/databento.ts`): Databento Live Raw API (TCP 13000, CRAM auth, JSON
  encoding), `ohlcv-1m` for `ROOT.v.0` continuous contracts, replaying the last 24 h on connect, rolled
  up to any timeframe; older bars from the Historical HTTP API. The symbol mapping gives the front
  contract (e.g. MNQZ6) that orders route to. Needs `DATABENTO_API_KEY` (live license). We don't pay
  CME's API data fee through Tradovate because prices come from Databento.
- Strategy (`services/autotrade/tradovateRunner.ts`): no separate grading. It trades the playbooks
  the pipeline already proved on the matching CFD (demo: active + probation, live: active only),
  evaluated on real futures bars, with the same sessions/90% rule, SMA, volume, context, goal
  multiplier, risk checks, daily loss limit and trailing. Size = floor(risk $ ÷ (stop points ×
  $/point)), capped by max lots (20 by default); a trade is skipped if one contract is over budget.
- Live Tradovate trading needs `AUTOTRADE_ALLOW_LIVE=true`, like GenesisFX.

Sign in with Tradovate (OAuth): `POST /tradovate/oauth/start` returns Tradovate's sign-in URL
(`https://trader.tradovate.com/oauth`) with a one-time state; Tradovate redirects to the public
`GET /api/admin/autotrade/tradovate/oauth/callback`, which exchanges the code
(`/auth/oauthtoken`) and connects every active account on that login (bot off), storing only the
encrypted token in `session_ciphertext`. The bot renews the token while it's valid; Tradovate issues
no refresh token, so once it lapses the account shows "sign in again". Sign out
(`POST /accounts/:id/tradovate/signout`) turns the bot off and forgets the token; positions keep
their broker-side stop and target. Setup: register an OAuth app in Tradovate (Application Settings →
API Access → OAuth Registration) with the redirect URI above, then set TRADOVATE_OAUTH_CLIENT_ID and
TRADOVATE_OAUTH_CLIENT_SECRET (optional TRADOVATE_OAUTH_REDIRECT_URI). The API-key form stays as a
fallback.

## Addendum: Robinhood options desk and 0DTE (Dec 2026)

- **Broker route.** Robinhood's official Agentic Trading MCP server only (OAuth 2.1 + PKCE, dynamic client registration). Unofficial Robinhood APIs are not used. Robinhood agents can't place multi-leg orders, so the desk buys single-leg calls/puts: max loss is the premium.
- **Agents.** Thesis (code, from the AI analyst and sector scan) → Scout (Claude with Robinhood read tools only) → Quant (Black-Scholes in code: value by day at target/flat/stop, theta burn, breakevens, expected return; hard rules on DTE, delta, spread, OI, theta) → Strategist (Claude, no tools) → proposal → Executor (Claude with only the order-placing tools, one limit order). Position manager uses deterministic exit rules. Greeks and projections are code, not model output, so they are exact and repeatable.
- **0DTE.** SPX same-day, entry ask ≤ $2.00 (hard ceiling), one trade a day on the 15-minute opening-range breakout, +100% / −50% / 15:30 ET exits. A nightly study replays ~60 sessions of real SPX 5-minute bars with Black-Scholes on trading-minute time and IV = 1.1 × prior-day VIX, broken down by price cap, entry hour and cutoff. Live 0DTE entries are refused unless the study's expectancy is positive over ≥ 15 trades and is under 4 days old. Exits are watched in code from live SPX (no AI calls while a position is open).
- **Gates.** Default mode is propose (you approve each order). Auto needs `ROBINHOOD_AGENT_ALLOW_AUTO=true` plus an in-app confirm. 0DTE entry proposals expire after 10 minutes.

## Addendum: proven confluences only (Dec 2026)

- Each lane's backtest tags every trade with what each confluence said at entry: SMA stack (15m–1D, built from the lane's bars), volume overall, order flow (delta), fixed-range volume profile, relative volume, NY/Asia session.
- A confluence is **proven** for a lane when trades it agreed with beat trades it disagreed with by ≥ 0.15R per trade, made money on their own, with ≥ 12 / ≥ 6 trades on each side. Live, proven confluences are required; unproven ones are written on the order but never block. Grading version 5 re-runs settled lanes once to measure this.
- The account's old 07:00–20:00 UTC window no longer gates entries; the NY / Asia sessions do (it was blocking the whole Asia session).
- No daily trade-count cap (GenesisFX and Tradovate): the bot takes every qualifying setup the weekly goal needs. Risk is held by the daily loss limit, risk per trade, the open-position limit and one position per symbol. Demo accounts get 10 open positions; live accounts' open-position limit is unchanged.

## Addendum: risk profiles, goal windows, candlesticks, P&L periods, trade emails (Dec 2026)

- **Risk profiles** (riskProfile.ts): Low 0.5% / −2% day / 3 open, active lanes only, SMA stack always required; Moderate (default) 1% / −4% / 6, probation lanes at half size on demo, confluences proven at ≥0.15R required; High 2% / −6% / 10, probation at full size on demo (half on live), only confluences proven at ≥0.3R block. Picking one writes its numbers into the account rules. Demo accounts were moved to Moderate; live accounts keep their numbers until a profile is picked.
- **Goal windows**: this week, 2 weeks or this month (deadline Friday 17:00 ET or the month's last weekday). Pace is measured against trading days left. Agents raise or lower size on their own up to the multiplier you allow when setting the goal (capped by the profile: Low none, Moderate 1.5x, High 2x, and by the rules); more than that still needs approval.
- **Candlesticks** (candles.ts): 24 patterns with meanings, scored on context (move into them, a key level: S/R zone, VAH/VAL/POC, SMA20/50; size; relative volume). Used as a measured confluence ("candles") and as the "Candles at key levels" playbook on 5m/15m/1H, which only trades where its backtest qualifies, entering on the confirming candle.
- **P&L periods**: GET /api/admin/journal/periods: realized P&L today, this week, month, year and all time, every bot, demo/paper and live apart.
- **Trade emails**: every entry and exit emails (futures, Tradovate, pump.fun paper and live, options orders).

## Addendum: Aggressive 10% risk, live session cap, desk bus (Dec 2026)

- **Aggressive** risk level, chosen by the admin for demo and live: 10% risk per trade minimum (a floor applied after every scale-down), −30% daily stop (three straight losers), 3 open positions (open risk ≤ the daily stop). Hard caps raised to 10% per trade and 30% daily. Migration 0033 puts every account on it.
- **Live cap**: 5 orders per session (NY, Asia, or the off-session gap), `AUTOTRADE_LIVE_TRADES_PER_SESSION` to change. Demo has no cap. The Tradovate runner now also ignores the old UTC hours window.
- **Desk bus** (services/deskBus.ts): every bot reports signals, orders and closes, and runners re-sync their open positions each tick. Before opening, each bot checks it: never against another bot's position on the same market (NAS100 / MNQ / QQQ are one market), at most 2 positions per market across bots, demo and live counted apart. Futures orders and signals are handed to the options desk as theses (ETF, entry, stop, target). GET /api/admin/autotrade/desk and the Desk section show it.

## Addendum: live prices (Dec 2026)

- TradeLocker still hasn't enabled Streams for the developer key, so live prices come from: the OANDA v20 pricing stream (free, the existing OANDA_API_TOKEN; OANDA_STREAM=false turns it off), Databento CME futures when DATABENTO_API_KEY is set, and GenesisFX quotes. livePrices.ts measures the gap between each stream and GenesisFX's quotes and shows streamed prices in GenesisFX terms. Orders always use GenesisFX's own quote.
- Open positions are re-quoted from GenesisFX every 5 s (AUTOTRADE_FAST_MS) to trail stops at exact broker prices. The main tick runs 2 s after each minute, so closed-candle signals are acted on within seconds.
- Breakouts through the previous 15-minute range on the stream send a heads-up (push and bell); entries still wait for the candle close, like the backtests.
- Charts put the live price on the forming candle; the trades card shows live prices and recent breakouts.

## Addendum: options lab on Alpaca paper; settled lanes to active (Dec 2026)

- **Options lab** (services/alpaca): 0DTE opening-range lanes on SPY and QQQ (Alpaca has no index option data yet, so SPX stays model-only). Each lane varies ORB length, entry cap (≤ $2.00 always), last entry time, target, stop, time stop and a minimum projected reach chance. Stages: study (backtest on real 0DTE option bars, history since Feb 2024) → paper (1 contract on Alpaca paper, limit at the ask) → proven (≥ 15 paper trades, ≥ 3 weeks, ≥ 60% winning weeks, positive expectancy) → retired. Nightly (16:30 ET) re-scoring is consistency-first, breeds up to 4 variants of the best lanes (population ≤ 30) and emails a day summary. Paper trades store features at entry for later analysis.
- **Trailing**: lab backtests, lab paper trades and the live 0DTE desk trail profits with trailing.ts, the same rules as GenesisFX.
- **Projection** (projection.ts): option value until the time stop if the underlying holds (theta), underlying level needed for the target at each time, and the chance of reaching it (driftless touch probability). Shown as a chart for open paper trades and usable as a lane filter.
- **Live desk**: the Robinhood 0DTE desk follows the best proven lane's rules (cap still ≤ the desk's own cap).
- **GenesisFX pipeline**: a settled lane (≥ 40% backtest wins over 90–365 days) that is also profitable (avg R > 0, PF ≥ 1, not losing over 30 days, real trades not losing) is promoted straight to active. Grading version 6.

## Addendum: options watchlist and market board (Dec 2026)

- **Options watchlist** (services/options/watchlist.ts): SPY/QQQ; semis (AMD, ARM, CRWV, INTC, MRVL, MU, NVDA, SMCI, SNDK, SOXL, TSM); cyber (ACN, CRWD, DDOG, NET, OKTA, PANW, SNOW); banks and Dow financials (JPM, GS, BAC, WFC, MS, C, AXP, V, TRV); Dow industrials (CAT, HON, MMM, BA); big tech (AAPL, ADBE, ASTS, AVGO, CRM, IBM, MDB, META, MSFT, MSTR, NBIS, NDAQ, NFLX, NOW, ORCL, PLTR, RBLX, RKLB, RKT, SPOT, SYM, T, TKO, TMUS, TSLA, TTWO, WMT). OPTIONS_WATCHLIST_EXTRA adds more.
- The analyst's sector scan looks over the watchlist for swing option ideas. The options lab seeds a lane per ticker; single stocks trade on their expiry day (Fridays; SPY/QQQ/IWM daily; ALPACA_LAB_DAILY adds daily tickers), backtests look back 3× further for them, strike spacing follows price.
- **Market board** in Bot World: S&P-style 1-day treemap (sectors → stocks sized by market cap, coloured by % change) from one Nasdaq screener request for all US listings (2-minute cache), index row from Yahoo, watchlist groups with leaders/laggards.

## Addendum: options lab on every horizon (Dec 2026)

The options bot is not a 0DTE-only bot. 0DTE stays the priority strategy, but lanes now carry a horizon:

- **0DTE** (priority): same-day contracts, opening-range breakout, entry ≤ $2.00, flat by 15:55. Six variants each on SPY and QQQ, one per weekly-expiry ticker; its two best lanes breed every night.
- **Day trade**: the same intraday signal on the next expiry (1–7 days out), entry up to $4, flat by 15:55. One lane per watchlist ticker.
- **Swing**: daily chart, close through the 20-day high/low in the direction of the 50-day EMA, monthly contract at least 21 days out, entry up to $8, held 5/10/15 trading days, out at 7 days to expiry. Checked once a day at 15:45 ET, one position per lane. Backtested on daily option bars.

Each horizon has its own parameter grid; mutation never changes a lane's horizon. All horizons trail exactly like GenesisFX. Paper exits run only in market hours so overnight swings aren't stopped on stale quotes. The projection widget works for any expiry (trading minutes to expiry; swings project to the last holding day). Legacy lanes without a horizon read as 0DTE, so nothing existing changes key.

Hand-offs: the best proven 0DTE lane still sets the live 0DTE desk's rules; proven day-trade and swing lanes that signalled in the last day become theses for the Robinhood options desk (multi-agent), which already plans multi-day holds.

UI: "Options lab · paper (Alpaca)", with a horizon filter (0DTE marked as the priority) next to the sector groups.


## Addendum: options live-unlock standards and the email budget (Dec 2026)

**Live unlock.** Real-money options entries on Robinhood stay locked per horizon until that horizon's Alpaca paper record meets every standard (`services/options/liveReadiness.ts`). Exits are never blocked.

| Standard (after costs) | 0DTE | Day trade | Swing |
|---|---|---|---|
| Closed paper trades | ≥ 40 | ≥ 30 | ≥ 20 |
| Weeks traded | ≥ 6 | ≥ 6 | ≥ 10 |
| Average per trade | ≥ +0.10R | ≥ +0.10R | ≥ +0.15R |
| Profit factor | ≥ 1.25 | ≥ 1.30 | ≥ 1.40 |
| Winning weeks | ≥ 60% | ≥ 60% | ≥ 55% |
| Worst drawdown | ≤ 8R | ≤ 8R | ≤ 6R |
| Recent trades (last 20 / 15 / 10) | not losing | not losing | not losing |
| Best week's share of profit | ≤ 50% | ≤ 50% | ≤ 50% |
| Paper entries filled | ≥ 80% | ≥ 80% | ≥ 80% |

The win rate is deliberately not a standard: good options strategies often win under half the time. 0DTE is judged on the best proven 0DTE lane (the one the live desk follows); day and swing on all proven lanes of that horizon together. Enforced in four places: the 0DTE desk (no Scout/proposal while locked), the options desk (contracts on locked horizons are rejected), the Executor (re-checked fresh before any order), and auto mode (needs at least one horizon unlocked). The app shows a checklist per horizon on the options desk and the options lab.

**Email budget.** The email provider's plan caps sends per day (100 on the free plan), and per-trade emails across the demo bots were hitting it. Demo and paper trade emails now go into a digest every `ADMIN_ALERT_DIGEST_MINUTES` (default 60, only when non-empty); push still arrives per trade. Live-money emails and warnings send immediately. A daily cap (`ADMIN_ALERT_EMAIL_DAILY_MAX`, default 90, New York day) keeps a reserve: near it, ordinary info waits for the digest; at it, only critical alerts send.

## Addendum: starting capital, balances, risk pop-up, pipeline grouping (Dec 2026)

**Starting capital.** `paper_capital` (0036) gives every demo / paper bot its own account from a reset point, e.g. $500 each: GenesisFX and Tradovate demo accounts, the crypto paper wallet (converted to SOL at the reset price) and the options lab. Equity = start + realized P&L of trades opened since the reset + open P&L. Sizing, the daily loss limit and goal pacing use it instead of the broker's demo balance. A reset rebases the day's start and scales each goal target to keep its % of the account. Live accounts never use it.

When the smallest size risks more than the account allows (common with futures on $500), the trade is skipped. The existing risk_block events count these, and the balances panel reports them per bot. Options lab entries share one account: one contract may use at most half of it, and only money not already in open contracts. Proven lanes go first, then 0DTE. Skips are recorded as "too big for the account" and don't count against the live-unlock fill rate.

**Balances.** A wallet button and a balance chip in Bot World open a panel: each bot's account (equity, P&L since the reset, trades, size skips) next to the broker's own balance, with a reset to $250 / $500 / $1,000 / $2,500 (two taps). The same panel appears in the "Capital & risk" section.

**Risk.** The risk simulator tab is gone. Picking a risk level, or tapping "?", opens a pop-up for that level on the account's capital: risk per trade, daily stop, losses in a row to halve the account, streaks, and 20-trade runs at 45% and 35% wins (2R target, compounding). It also contains the live single-trade simulator. Nothing changes until Apply. A system-wide picker applies a level to every account in the current mode.

**Pipeline.** Lanes are grouped by strategy or by ticker; groups are collapsed with one summary line each, and lanes are one-liners until tapped. The stage counts are the filters, and "Taking trades" is explained as full risk vs half risk. The grading explanation sits behind "How lanes are graded".

## Addendum: the newspaper (Dec 2026)

Market context and the AI analyst's brief (with the sector scan) left their tabs and became a newspaper on the Bot World platform, on a stand in front of the coordinator. A new edition is the latest analyst report (otherwise the hour's context snapshot). It lies rolled up with a red band and a bobbing "NEW" until you open it; after that it lies open, with columns showing (remembered on the device). Tapping it opens "The Wick Betts Daily", which holds the analyst, sector scan and context cards. When you tap it, or every so often on their own (more often for a new edition), an idle bot walks over, picks the paper up, reads it for about 9 seconds holding it open in front of its face, and walks home, keeping to the no-collision claims. Busy bots never leave their stations. The two options sections were merged into one "Options bot" section, so there are fewer tabs.

## Addendum: a week of record unlocks live (Dec 2026)

The options live unlock now looks at the last 7 days of paper trading at most, pooled across every proven lane of a horizon. The standards are: trading days ≥ 5; trades ≥ 20 (0DTE) / 15 (day) / 8 (swing); average per trade ≥ +0.10R / +0.10R / +0.15R; profit factor ≥ 1.25 / 1.30 / 1.40; winning days ≥ 60% / 60% / 55%; drawdown ≤ 8R / 8R / 6R; recent trades not losing; best day ≤ 40% (swing 50%) of profit; fills ≥ 80%. A lane goes from paper to proven after 5+ paper trades over one week that made money. Retirement still waits for 15 trades. The $500 practice reset has no effect on any of this: readiness reads the paper trades themselves, which the reset neither deletes nor filters. The locks show once, at the top of the Options bot section, and on the options desk in Bot World. Lab lanes are grouped by ticker and collapsed.

## Addendum: brokers, backtest evidence, study → test → active (Dec 2026)

Connect brokers shows one row per broker with an icon and status: GenesisFX, Tradovate, Robinhood (Sign in, then Sign out once connected) and Alpaca (whether the paper keys are accepted). Options lab stages are named Study → Test → Active. A study moves on as soon as its backtest lands, and nightly learning moves Test lanes to Active. Both steps need a real win rate (0DTE 40%, day and swing 45%) and a profit factor of at least 1.2, on top of a positive expectancy. Every backtest keeps up to 80 replayed trades as evidence. Tapping one charts the real Alpaca option bars it ran on, with the entry and exit marked (`GET /options-lab/lanes/:id/evidence/:i`). The $500 reset applies to the options bot's own account; Alpaca's paper balance can only be reset in Alpaca's dashboard and isn't used for sizing.

## Addendum: SPX 0DTE and swings studied as lanes; estimate profits (Dec 2026)

- **SPX 0DTE lanes.** The desk's separate "0DTE study" button and nightly study are gone. SPX 0DTE is now a set of lab lanes, in its own tab ("SPX 0DTE · ≤ $2"): six seed variants, entries ≤ $2.00. Alpaca has no index option data, so SPXW 0DTE prices are modeled from real SPX 5-minute bars (Yahoo ^GSPC) and the prior day's VIX. The model builds option bars for every strike within ±3% of the open, and the same replay runs on them as on real option bars. Paper fills and exits are simulated at the modeled ask and bid (3% each side), using the same rules, stages, trailing and $500 budget as every other lane. The live 0DTE desk follows the best Active SPX lane, and its gate is the 0DTE live unlock.
- **Swings studied the same way.** Swing lanes had all been retired: one position at a time over 30 daily signals rarely reached the 15-trade minimum. They now use 60 signals and an 8-trade minimum. Lanes retired under the old rules get one more study.
- **The Robinhood swing/day desk opens only what an Active lab lane signalled.** Hand-offs from the other bots, the AI analyst and the sector scan are now context only.
- **Estimate profits.** Inside a lane's detail, this button shows the contract the lane would buy now (today's signal, or the side the day leans), its cost, the target and stop in dollars, and the projection chart to the time stop: reach chance, and the value at the time stop if price goes nowhere.
- **Cleanup.** The Robinhood sign-in button now lives only under Connect brokers. The lock bars were removed from the Options section, since they're at the top of the page.
