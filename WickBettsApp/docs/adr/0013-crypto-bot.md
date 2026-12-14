# ADR 0013: Admin crypto bot (pump.fun) and trades dashboard

## Status

Accepted. Proof of concept for the owner's own funds; admin-only. Starts in
paper mode.

## Context

The owner wants a crypto specialist that trades:

- **pump.fun new launches:** minutes-old tokens on the bonding curve.
- **pump.fun graduated/trending tokens:** tokens on PumpSwap/Raydium.
- **BTC, ETH and SOL CFDs** on the existing GenesisFX account.

They also want one dashboard of active trades and P&L, filterable between
Futures and Crypto. Their choices:

- A dedicated bot wallet whose key is held on the server.
- Paper trading first.
- At most 1 SOL per pump.fun trade.

## Decisions

### Venue and execution

pump.fun has no official API. The bot uses PumpPortal, the third-party API
most pump.fun bots use:

- **Data:** the free WebSocket streams `subscribeNewToken` and
  `subscribeMigration`, on one connection with backoff (PumpPortal times out
  clients that open many). The per-token trade streams are paid, so the bot
  doesn't use them. Prices, volume, buy/sell counts and liquidity come from
  DexScreener's free API, polled about every 15s for open positions and
  candidates.
- **Trades:** the Local Transaction API (`POST /api/trade-local`, 0.5% fee)
  returns an unsigned transaction. The server signs it with the bot wallet
  and sends it through `SOLANA_RPC_URL`, then reads the real fill (SOL and
  token deltas) from the confirmed transaction.
- **No new packages:** base58 and Ed25519 signing use Node's built-in crypto
  (`services/crypto/solana.ts`).
- **Signing check:** the signer refuses any transaction where the bot wallet
  isn't the fee payer and only signer.

### Wallet

The secret key is pasted once in the admin screen and checked: the public
half must match the seed. It's encrypted with `secretBox` and never
returned. The screen tells the owner to use a new wallet that holds only bot
funds. Paper mode needs no wallet.

### The specialist (`services/crypto/strategy.ts`, `specialist.ts`)

**Rules first.** They're pure and unit-tested.

| | New launch | Trending |
| --- | --- | --- |
| Age | 3–25 min | pool at least 30 min old |
| Market cap | $6k–$70k | $80k–$25M |
| Curve / liquidity | curve 10–80% filled | at least $25k liquidity |
| Buying | at least 20 buys in 5m, buys/sells at least 1.3 | 1h volume at least $40k, 5m buys/sells at least 1.15 |
| Momentum | 5m change +5% to +150% (not chasing) | 1h change +5% to +120%, still rising in the last 5m |
| Other | creator bought at most 3 SOL at launch | not down 40% over 6h |

**Then the AI.** Claude (Haiku) reviews the top candidates, about 40 calls an
hour at most:

- It sees the numbers, the market context, and the token name/symbol, which
  is passed as untrusted, quoted data.
- It must return `take` with confidence of at least 0.55.
- If the AI is configured but errors, the trade is skipped (fail closed).
- With no key, the bot trades on the rules alone.

**Market context.** Memecoins are the highest-beta assets, so their size
follows the tape: BTC and SOL 24h change, the BTC hourly trend, and the
futures agents' Nasdaq bias and VIX score.

| Tape | New launches | Trending |
| --- | --- | --- |
| Risk-off | paused | paused |
| Cautious | paused | ½ size |
| Neutral | ¾ size | full size |
| Risk-on | full size | full size |

**Exits.** Every position has all of these.

| | New launch | Trending |
| --- | --- | --- |
| Hard stop | −25% | −15% |
| Target 1 (sell half) | +50% | +35% |
| Target 2 (sell rest) | +120% | +80% |
| Trailing stop after target 1 | 30% | 20% |
| Time stop | 20 min unless up 10% | 4h unless up 5% |
| Max hold | 2h | 24h |

Exits run every tick for every open position, even with the bot off.

**Risk caps.**

- 1 SOL per trade (hard-coded, the owner's ceiling).
- Max open positions, max trades a day, and a daily loss limit in SOL. The
  limit counts realized plus open losses; it halts new entries and alerts.
- One entry per token per 24h.
- 0.02 SOL is kept for fees.

### Paper mode

Fills are simulated against the pool math (`curve.ts`):

- **On the curve:** constant-product against the bonding-curve reserves
  implied by the price.
- **After graduating:** constant-product against the pool's SOL liquidity.
- **Fees:** curve about 1.25%, AMM about 0.3%, PumpPortal 0.5%, plus the
  priority fee.

Paper trades go through the same rules, specialist, exits and alerts. The
results are a fair rehearsal, not a promise: real fills on fast launches can
be worse.

### Live mode

Live mode requires all of these:

- `CRYPTO_ALLOW_LIVE=true` on the server
- A connected wallet
- Typing LIVE in the app

`CRYPTO_BOT_ENABLED=false` stops the runner server-wide. **Stop & sell all**
turns the bot off and sells everything.

### GenesisFX crypto CFDs

BTCUSD, ETHUSD and SOLUSD join the whitelist as a new `crypto` asset class:

- **Aliases:** BTCUSD/BTCUSDT/BITCOIN and the like.
- **Contract size:** 1 by default; the broker's value wins.
- **Hours:** they trade 24/7, so there's no weekend block. The account's
  session window still applies.
- **Context:** they get their own trend score from the index agent's scorer,
  and a context blend: own trend 0.35, VIX 0.15, index breadth 0.15, a
  softer dollar 0.1, yields 0.05, news 0.05, macro 0.05, plus the AI analyst.
- **Existing tools:** the existing strategies, backtester, risk calculator
  and simulator all work on them.

### Trades dashboard

`GET /api/admin/trades?filter=all|futures|crypto` returns:

- GenesisFX open positions from TradeLocker, classed by symbol: crypto CFDs
  go under Crypto, everything else under Futures.
- pump.fun open positions, marked to market.
- Totals per category.
- Today's P&L: GenesisFX equity change, and pump.fun realized SOL and USD.

The app card refreshes every 15s.

### One DEMO ↔ LIVE switch

A single switch at the top of the screen (`bot_control` table, migration
0021, `POST /api/admin/mode`) drives both bots:

- **DEMO:** only GenesisFX demo accounts trade, and the crypto bot
  paper-trades. Live accounts are turned off.
- **LIVE:** only GenesisFX live accounts trade, and they're turned on if live
  futures is ready. The crypto bot uses real SOL if it's ready.
- **Readiness:** a side that isn't ready stays idle, and the switch says why.
  Futures needs a live account and `AUTOTRADE_ALLOW_LIVE`. Crypto needs a
  wallet and `CRYPTO_ALLOW_LIVE`. LIVE is refused if neither side is ready.
- **Controls:** going LIVE is press-and-hold (about 1.2s); back to DEMO is
  one tap. The typed "LIVE" prompts are gone. Turning on a live account
  directly is a two-tap.
- **Alerts:** a mode change pushes an alert to the admins.
- **Look:** the switch glows green in DEMO and pulses red-orange in LIVE.

### Bot world

`components/autotrade/world3d/` is a small interactive 3D island drawn
live from the same data as the rest of the screen:

- **Center:** the coordinator crystal, colored by the average bias across
  symbols.
- **Rim:** a beacon for each market agent, beamed to the crystal and colored
  by its status.
- **Futures side:** a tower per GenesisFX account, with its open trades as
  orbs (green up, red down).
- **Crypto side:** the pump.fun launchpad, with open positions as coins
  whose height follows P&L, sparks while launches stream in, and a tower for
  GenesisFX crypto CFDs.
- **Mode:** a glowing ring around the island in the mode's color.
- **Controls:** drag to orbit, +/− to zoom, tap anything for its live
  details. It auto-orbits when idle.

**Ashheads.** The owner's characters are the bots (`world3d/ashhead.ts`).
Each is built in 3D from their 2D art: rounded-square head, knit beanie, big
eyes (wide or "pool"), red lips (zipper or teeth), purple bud nose,
sweatshirt, iced chain and crossbody bag. Brand prints from the 2D art are
left off.

- **Who's who:** one ashhead runs each GenesisFX account, on its booth, and
  one runs the pump.fun launchpad.
- **Mood:** set by the bot's live state and open P&L.

  | Mood | Animation |
  | --- | --- |
  | Off | wanders around its spot |
  | Trading | types at a floating chart screen |
  | Open trades up | cheers and hops |
  | Open trades down | slumps |
  | Halted | hands on head |

- **Facing:** working ashheads turn toward the camera.
- **Info card:** tapping one shows its original 2D art (downscaled copies in
  `assets/images/ashheads`).
- **Sorting:** each character is depth-sorted as one object, with face
  details biased forward. Platforms draw with the ground, so painter-sort
  artifacts can't hide anyone.

It's a hand-written engine (perspective projection, Lambert shading, painter
sort) on `react-native-svg`. There's no WebGL and no new packages, so it
runs on iOS, Android and web.

### Real market data (free APIs)

Yahoo throttles cloud servers: from Railway, both of its hosts answered with
errors, and the risk simulator returned 502. So `services/marketData.ts`
gives every series a chain of free sources and tries them in order:

| Series | Sources, in order |
| --- | --- |
| Gold, silver, GBP/JPY, USD/JPY | Twelve Data, then Yahoo |
| Nasdaq 100, S&P 500, Dow | Twelve Data QQQ/SPY/DIA scaled to the live index level (CBOE delayed quote, else Nasdaq), then Yahoo futures |
| BTC, ETH, SOL | Coinbase Exchange candles (no key), then Twelve Data, then Yahoo |
| VIX | Twelve Data VIXY scaled to the live VIX (CBOE), then Yahoo |
| Dollar index | computed from its six FX pairs (Twelve Data) with the ICE formula, then Yahoo |
| 10-year yield | US Treasury daily par-yield CSV (no key), held hourly, then Yahoo |

- **Twelve Data budget:** credits are spent through a budget of 8 a minute
  and 780 a day, against the free plan's 8 a minute and 800 a day. Each
  symbol is cached about an hour, which comes to roughly 13 credits an hour.
- **Logging:** the server logs each series' source when it changes
  (`[marketdata] KEY ← source`).
- **In the app:** the Bot control card lists each feed, its source and how
  fresh it is.
- **Not covered:** the sector scan still uses Yahoo daily bars for its ~35
  stocks.

### Wallet setup

**Create bot wallet** (`POST /cryptobot/wallet/create`) generates a fresh
Ed25519 keypair on the server, checks it round-trips, and stores it
encrypted. The app shows the address with Copy and Solscan buttons.

- **Backup:** **Back up key** (`POST /cryptobot/wallet/backup`, two taps)
  shows the base58 secret once so it can be imported into Phantom. This
  matters because a key encrypted with the derived key is lost if
  `CLERK_SECRET_KEY` ever changes.
- **Removal:** removing a wallet that still holds SOL is refused until the
  key has been backed up.
- **Import:** importing an existing key is still available.
- **LIVE switch:** it shows a "To unlock LIVE" checklist, with these fixes,
  for whichever side is locked.

### Demos

- **pump.fun:** there's no pump.fun test network, so the demo is paper mode
  on live mainnet data. Migration 0022 turns the bot on while it's in paper
  mode.
- **TradeLocker:** the demo is a GenesisFX demo login (email, password,
  server) entered in the Connect form. TradeLocker demos opened through
  Google or Apple sign-in have no password the API can use.

## Configuration

| Variable | Purpose |
| --- | --- |
| `TWELVE_DATA_API_KEY` | Free market data for metals, FX and index ETFs (already set in Railway) |
| `SOLANA_RPC_URL` | Paid RPC (Helius, QuickNode, Chainstack…). The public one rate-limits; fine for paper |
| `CRYPTO_ALLOW_LIVE` | `true` to allow live mode |
| `CRYPTO_BOT_ENABLED` | `false` stops the crypto runner server-wide |
| `PUMPPORTAL_API_KEY` | Optional; only needed for PumpPortal's paid data streams |
| `ANTHROPIC_CRYPTO_MODEL` | Specialist model, default `claude-haiku-5-5` |
| `CRYPTO_ALERT_PAPER` | `false` silences paper-trade pushes |
| `CRYPTO_ALERT_PAPER_EMAIL` | `true` also emails paper trades; live trades always email |

## Known limits

- Polling DexScreener every ~15s is slower than the paid trade streams.
  Launch exits can slip past their stop in a fast dump, and paper results
  will look better than live on the fastest tokens.
- PumpPortal's event fields aren't formally documented. The parser is
  defensive and drops anything it can't read.
- Bonding-curve constants (30 SOL / 1.073B virtual) and fees are pump.fun's
  current values. If pump.fun changes them, paper fills drift until
  `curve.ts` is updated.
- Nothing here can make memecoin trading reliably profitable. The design
  goal is small, capped, quickly cut losses and a log good enough to judge
  the playbooks on paper before any real SOL is used.

*Not financial advice.*

## Addendum: wallet safety, owner wallet and paper top-ups (Dec 2026)

- **Creating a bot wallet takes three steps:**
  1. Name it.
  2. The key is shown once and held as *pending*.
  3. Type the key's last 6 characters; only then does it go live.
  Importing a key counts as backed up. An existing wallet without a confirmed backup shows a warning until the admin backs it up and enters the last 6 characters.
- **Authenticator MFA (TOTP):**
  - Setup gives a key and an `otpauth://` link for Google Authenticator, 1Password or Authy. MFA is turned on only after a correct code.
  - While on, create, import, back up and remove need a current code. Disabling MFA also needs one.
  - Implemented with `node:crypto` (HMAC-SHA1) and tested against the RFC 6238 vectors.
- **Owner wallet (Phantom / MetaMask / Solflare):**
  - On the web, extensions are found through the Wallet Standard, with Phantom's and Solflare's older providers as a fallback.
  - The admin signs a one-time challenge, and the server verifies the ed25519 signature. The key never leaves the wallet, and there is no transaction or fee.
  - "Fund from my wallet" opens a Solana Pay link (`solana:<bot address>`) in whichever wallet app handles it.
- **Paper wallet:** it has a name, and +5 / +10 / +50 / custom buttons add fake SOL (they raise `paperStartSol`).
- **Migration:** 0025.

## Addendum: smart money and the research analyst (Dec 2026)

**What the research says**
- Wallet profitability is partly predictable. One study (arXiv 2601.08641) found about +14% per trade for identified smart-money trades, but only about +3% per trade for copiers under realistic frictions.
- It also found bundle bots in about a quarter of launches, linked to lower returns.
- Leaderboard winners are often uncopyable: insiders, snipers, bundles, wash trading.
- Copiers always fill after the leader, at a worse price.

**Smart money**
- *Wallet tracking* (`walletTracker.ts`):
  - Tracked wallets are polled on chain every 90 s, with a history backfill when a wallet is added.
  - Their swaps are stored and scored on the round trips we actually observed (`smartMoney.ts`).
  - Verified: 8+ round trips, positive average, t-statistic > 1.645.
  - Rejected: median hold under 2 minutes (too fast to copy), or 15+ round trips that don't pay.
- *Copy signals:* a token becomes a candidate when one verified wallet buys it, or two watched wallets agree. Exclusions:
  - buys within 15 s of launch (sniper fills we can't match);
  - tokens already more than 30% above the copied wallets' entry;
  - tokens without basic liquidity.
  These candidates go through the same specialist, rumor check, risk gates and exits as every other trade.

**Research analyst** (`research.ts`, Claude with web search, needs `ANTHROPIC_API_KEY`)
- *Daily edge digest:* keeps a claim as "supported" only with two or more independent sources, and turns each into a bot rule.
- *Per-candidate rumor checks:* a budgeted, cached search that labels each claim verified, unverified or false and lists red flags.
- Rumors can only block a buy, never trigger one. The specialist is told how to weigh smart money and fact-checks.

**Migration:** 0027.

## Addendum: the analyst finds wallets itself

`runWalletDiscovery` (research.ts) uses Claude with web search to pull candidate wallet addresses
from GMGN / Birdeye / Cielo / Kolscan leaderboards and KOLs' published wallets, daily (every 6h while
fewer than 5 are tracked; also "Find wallets now"). Addresses are checked as 32-byte base58 keys and
added as `watching` with source `analyst: <url>`; the claimed P&L is stored only as a lead. The
analyst fills at most 20 of the 30 slots, and drops its own wallets once they're rejected by the
on-chain fact-check or show no trades for 7 days. Verification is unchanged: only observed round trips.

## Addendum: screening rules v2

v1 screened thousands of coins a day and passed none, so the bot missed days when memecoins paid.
Rules now follow common trader setups (GMGN/Axiom "new pairs / final stretch / migrated" filters,
DEXTools' liquidity rule) while keeping the safety checks:
- Launch play: 2–60 min old, curve 8–92% filled (covers the final stretch), ≥ 12 buys and buys ≥ 1.1×
  sells in 5m, ≥ $1.5k 5m volume, 5m change 0% to +200%, market cap $5k–80k, creator buy ≤ 3 SOL.
- Trending / migrated: pool ≥ 10 min old, liquidity ≥ $10k and ≥ 10% of market cap, market cap
  $50k–25M, ≥ $10k 1h volume, ≥ 50 buys in 1h, 5m buys ≥ 1.05× sells, 1h change 0–200%, 5m ≥ −5%,
  6h ≥ −40%.
Every status line now lists the five rules that rejected the most coins, so the next tightening or
loosening is based on what the scanner actually saw. Rumor fact-checks, smart-money boosts, position
limits and the daily loss limit are unchanged.
- Rumor fact-check blocks only on concrete scam evidence (rug history, honeypot or active freeze/mint
  authority, bundled supply, impersonation, paid shilling, dev dumping) or claims shown false.
  Missing information (no site, socials, news or indexed pages, shared tickers), which is normal for
  a coin minutes old, is noted but no longer blocks (`services/crypto/rumorRules.ts`).

## Addendum: v3, real-time exits, pullback entries, rug checks, playbook stages (Dec 2026)

Review of the v2 paper record: 36 trades, 28% wins, −0.61 SOL. Stops filled at −50% to −98% instead of −15/−25% because prices came from DexScreener every 15 s. Winners reached +40–56% and closed red. Six new-launch entries never traded above their entry price. Changes:

- **Real-time exits.** PumpPortal's trade stream follows every held token. Pump.fun bonding-curve trades are free on the stream; PumpSwap trades need `PUMPPORTAL_API_KEY`, and without one Jupiter's price API is used. A 2-second loop prices positions from the stream, then Jupiter, and catches spikes between checks. A dev-wallet sell exits immediately. DexScreener every 15 s stays as the fallback.
- **Exits.** New launches: stop −20%, half at +35%, rest at +120%, trail 25%. Trending: stop −12%, half at +25%, rest at +70%, trail 18%. Both move the stop to break-even once a trade is up 20%.
- **Entries buy pullbacks.** Using 1-minute candles (from the trade tape for curve tokens, GeckoTerminal for pools), a trade needs a higher low after a 5–45% pullback from the peak, a green bounce candle, no minute above +25%, and 15+ distinct buyers in 2 minutes when the tape has them.
- **Rug checks.** The top 10 wallet holders may own at most 30%; the curve and pool accounts don't count, since they're owned by programs rather than wallets. Holders are read over RPC. Also: at most 20% bundled in the first seconds (when we saw the launch), and the dev hasn't sold. When the holder list can't be read, the trade goes ahead at half size.
- **Every fresh launch** is followed on the trade stream for its first 25 minutes, up to 250 at a time.
- **Shadow trades and stages (0037).** Every coin that passes a screen is recorded with its entry features and followed on its real price path (2 h for new launches, 6 h for trending). The playbook's exits are replayed on that path with 7% costs, and these replays are the evidence.
  - Stages: study (shadow only) → test (paper at half size) → active (full size, the only stage allowed live).
  - study → test needs 30+ shadow trades averaging +3% or better, 35% wins and a profit factor of at least 1.2.
  - test → active needs 15+ paper trades over 5+ days, profitable, with 35% wins and a profit factor of at least 1.2.
  - Losing records move a playbook back down.
  - New launches start in study (paused from paper trading); trending starts in test.
  - The crypto card shows each playbook's stage and record, plus a chart of each shadow trade.

The "To unlock live" panel now has a third row: Options (Robinhood). Its bubbles show the paper record of whichever horizon is closest to unlocking, with all three horizons summarised. Each row can be minimized, folding right to left into a dot summary; the choice is remembered on the device.

## Addendum: v5, the majors playbook and the memecoin verdict (Dec 2026)

**The memecoin record.** The LIVE panel showed 80 closed paper trades over 6 days, PF 0.59, net −0.67 SOL. Railway's 7-day logs held 66 of them (Dec 7–13):

| | Value |
|---|---|
| Win rate | 31.8% |
| Average win / loss | +23.4% / −24.9% (payoff 0.94) |
| Win rate needed to break even at that payoff | 51.5% |
| Expectancy | −9.5% per trade (−12.2% without the one +166% trade) |
| t-statistic | −2.31 (p ≈ 0.01): a real negative edge, not bad luck |
| Hard stops (set at −20% / −12%) | filled at −32% on average, 10 of 31 worse than −30% |
| "Break-even" stops | 14 exits averaged −4.4% |

Even if every stop had filled at −24% and every break-even exit at +2%, the same trades still average −2.9% (PF 0.73). Tuning can't fix a negative edge, so both memecoin playbooks go back to **study** (shadow trades only, migration 0041). Quarter-size study paper trades now apply to majors only (`studyPaperSize`). A memecoin playbook gets paper capital again only by clearing the study → test bar on its shadow record.

**The majors playbook** (`services/crypto/majors.ts`, `majorsRunner.ts`). It trades crypto's blue chips like stocks: BTC (cbBTC), ETH, SOL, BONK, WIF, JTO, RAY, PYTH and RENDER. Candles and prices come from Coinbase Exchange (no key). Execution is USDC ↔ coin through Jupiter.

The backtest used 400 days of 1h candles with 0.30% round-trip costs, split into the first 60% (in-sample) and the last 40% (out-of-sample). Every coin fell 17–82% over the period.

- **Lost after costs, in both halves:** 1h pullbacks, 1h breakouts and RSI(2) dip-buying (PF 0.3–0.9), and shorting breakdowns.
- **Won in both halves:** a 4h trend breakout with a BTC regime filter. The shipped code replays at 179 trades, +0.17R per trade, PF 1.57 in R (in-sample 1.21, out-of-sample 1.98).
- **Robustness:** all 27 neighbouring settings were profitable overall. A cluster bootstrap gives about an 89% chance that the edge is real. That's evidence, not proof.

| Rule | Value |
|---|---|
| Regime | BTC 4h close above its 200-bar average; otherwise cash |
| Entry | 4h close above the prior 20 bars' high, volume ≥ 1.2× average |
| Stop | entry − 3 × ATR(14), placed with the entry |
| Break-even | stop to entry + costs once +0.4R (20% of a 2R target, the owner's rule) |
| Exit | 4h close below the prior 10 bars' low (the trail); no fixed target |
| Size | 1% of equity at risk per trade, ≤ 1 SOL, ≤ 4 majors open |

Win rate is low (most trades are small losses or break-even); a few long trends pay for them. Expect losing streaks of 10+.

**How it runs**
- Every minute, bot on or off: prices from the Coinbase ticker, stops, the break-even move, and the 4h trail on each new bar.
- Entries are scanned once per 4h bar, two minutes after the close (00/04/08/12/16/20 UTC).
- Positions are stored in `crypto_positions` with strategy `majors`. The price fields hold USD prices, and `tokens` = entrySol ÷ entry price, so P&L, the paper balance, the daily loss limit and the LIVE checks need no changes.
- Stages: majors starts in **test** (paper, half size). Its record is judged over 90 days because it trades a few times a week. Live still needs **active** and `CRYPTO_ALLOW_LIVE`.
- The live wallet must hold USDC for majors.
- `CRYPTO_MAJORS_ENABLED=false` turns the playbook off.
- The status API returns `majors` (regime, last scan, per-coin signal reasons).

**LIVE record reset (owner's decision).** The crypto LIVE checks (50 trades, 7 days, PF 1.2, drawdown ≤ 25%) now count only playbooks that can go live under v5: majors (`CRYPTO_RECORD_STRATEGIES` in `botModeRules.ts`). The −0.67 SOL memecoin record no longer counts. At about 3 majors trades a week, 50 trades takes roughly 4 months.

**Open**
- Jupiter live swaps are untested with real funds. Run one small manual trade before relying on them.
- Mints in `MAJORS` should be checked once on Solscan.

## Addendum: connecting pump.fun (Dec 2026)

pump.fun has no account, login or official API, so there's nothing to sign up for. The bot connects through PumpPortal: a free WebSocket of launches and graduations, and the Local Transaction API, which builds each trade for the bot wallet to sign.

**Setup guide, Crypto tab.** A **Connect pump.fun** step now sits after the server step. Its **Test connection** button calls `POST /api/admin/cryptobot/connection/test` (`services/crypto/connectionCheck.ts`). That call checks:

| Check | How |
|---|---|
| PumpPortal stream | the bot's own feed, or one short probe socket while the bot is off |
| PumpPortal trade building | builds a 0.001 SOL buy; it's never signed, so nothing is spent |
| Solana RPC | latency, and whether it's the public endpoint |
| Bot wallet | connected and backed up (needed for live) |
| PumpSwap stream (optional) | whether `PUMPPORTAL_API_KEY` is set |
| Jupiter | a quote |
| Coinbase | a ticker |

**Limits and behavior**
- One test every 20 s, so PumpPortal doesn't drop the server.
- The step ticks when the live stream is up, or when a test passed in the last 7 days.
- A **Playbooks** step shows each playbook's stage.
- The funding step says live majors need USDC.

## Addendum: a DEMO/LIVE switch per bot, with evaluation gates (Dec 2026)

The single switch moved every bot at once, so a crypto live test would have stopped the Lucid prop accounts (they run in Tradovate's demo environment). Each bot now has its own switch: Futures, Prop, Crypto and Options. They are stored in `bot_control`, one row per bot (migration 0043), and managed in `services/botMode.ts`.

| Bot | DEMO | LIVE |
|---|---|---|
| Futures | GenesisFX/Tradovate demo-environment accounts | live-environment accounts |
| Prop | Lucid evaluation accounts only | funded accounts too |
| Crypto | paper | real SOL/USDC from the bot wallet |
| Options | Alpaca paper lab only | Robinhood desks, for horizons that passed |

**Evaluation gates**
- A bot goes LIVE only through `POST /api/admin/mode { bot, mode: "live", confirm: "LIVE" }`, and only when its own record passes every check:
  - **Futures:** its demo accounts' record.
  - **Prop:** its evaluation accounts' record (new `propChecks`).
  - **Crypto:** its majors paper record.
  - **Options:** each horizon's paper record.
- **DEMO** is always allowed.
- **Switching affects one bot only.** The Futures switch still turns live-environment accounts on and off. It no longer touches Lucid accounts.

**Adjustable thresholds** (`services/liveGates.ts`, `PUT /api/admin/mode/rules`)
- Each threshold has a default, a floor and a ceiling. Owners can make a check stricter freely, and looser only down to the floor (for example, profit factor never below 1.1 and crypto drawdown never above 30%). The server validates and clamps.
- Values are saved in `bot_control.rules`. They're checked when a bot is switched to LIVE; a bot that's already LIVE isn't switched back automatically, but the app flags it when its record no longer passes.
- Options: each horizon's trades, days, average R, profit factor and drawdown are adjustable; the other standards stay fixed.

**No change on deploy.** Migration 0043 seeds:
- Futures and Crypto from the old switch.
- Prop as LIVE only if funded Lucid accounts were already trading.
- Options as LIVE, because the Robinhood desks still need their own passed record.

**App.** The mode card shows four rows. Each has a DEMO/LIVE pill (press and hold for LIVE), evaluation bubbles, and an **Evaluation settings** editor with steppers limited to the allowed range.

## Addendum: production readiness (Dec 2026)

- **Encryption key.** Stored secrets (broker logins, the bot wallet key, two-factor, Robinhood) used a key derived from `CLERK_SECRET_KEY`, so rotating Clerk would have locked them all. Once `AUTOTRADE_ENCRYPTION_KEY` is set (`openssl rand -hex 32`), startup re-encrypts every `v1d` value as `v1`. Each one is checked by a round trip before it's saved, and admins are told what moved (`lib/rekey.ts`). The setup guide flags a derived key.
- **Schema drift.** `news_overrides.hidden` was in the schema with no migration, so every news query failed in production. Migration 0044 adds the column. A new test (`schemaDrift.test.ts`) fails when a schema column has no migration; 17 older columns created outside migrations are listed as known exceptions.
- **Majors pilot settings.** `crypto_bot_settings.majors_risk_pct` (0.1–2%, default 1) and `majors_max_open` (1–4, default 4), migration 0045.
- **Testing tools**
  - **Paper test trade:** `POST /cryptobot/majors/test-trade`. Paper only, 0.05 SOL, an optional tight stop, at most 3 open. It's marked `test` and left out of the record, the stage and the slots.
  - **Live smoke test:** `POST /cryptobot/smoke-test`, $2–10 of USDC → SOL → USDC via Jupiter. It needs typed SMOKE, `CRYPTO_ALLOW_LIVE` and two-factor if on. It reports cost and slippage against Coinbase.
  - **Paper twins:** while Crypto is LIVE, every live majors entry gets a paper twin on the same signal (`GET /cryptobot/majors/twins`).
- **Coin mints:** all 9 were checked on Solscan on Dec 13 (name, symbol, decimals), and their decimals match `DECIMALS` in `majorsRunner.ts`.
