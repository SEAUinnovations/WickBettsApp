# 0014: Prop firm bot (Lucid Trading)

Status: built, demo-only until proven. Code: `artifacts/api-server/src/services/autotrade/propfirm/`.

## What it does

Trades Lucid Trading accounts with the same GenesisFX playbooks (pipeline.ts),
on CME micros (MNQ, MES, MYM, MGC, SIL), at fixed reward:risk lanes 1:2, 1:3
and 1:4, inside each account's own Lucid rules. The owner marks a connected
Tradovate account as a Lucid account (plan, phase, size, checkout options) in
Auto-trader → Prop firm bot.

## Connecting Lucid

Lucid accounts run on Tradovate (CQG) or Rithmic. Lucid doesn't offer TradeLocker.

- **Tradovate: supported.** Prop accounts live in Tradovate's demo environment
  and personal API keys can't reach them, so the only route is "Sign in with
  Tradovate" (OAuth, already in the app) with the Tradovate login Lucid issues.
  This needs our OAuth app registered with Tradovate (TRADOVATE_OAUTH_CLIENT_ID /
  _SECRET). Confirm with Tradovate that the OAuth app can see prop accounts.
- **Rithmic: not yet.** R|Protocol needs Rithmic to approve the app
  (conformance test). The runner talks to the broker through a small surface
  (positions, equity, bracket order, move stop/target, liquidate), so a Rithmic
  client can be added behind the same calls.

## Rules (propfirm/lucid.ts)

Every plan × phase × size from Lucid's help center (read 2026-12-10, sources
in each rule set): profit target, Max Loss Limit (EOD or intraday trail,
Initial Trail Balance, lock at start + $100), daily loss limit (fixed, and
Pro/Direct's 60%-of-peak-profit scaling DLL), max minis/micros, LucidFlex
funded scaling plan, consistency (Flex eval 40/50%, Pro funded 40%, Direct
20%, Daily eval 50%), payout goals, buffers and caps, flat by 4:45 PM ET,
LucidDaily funded news hard breach, microscalping (>50% of profit from ≤5 s
holds), hedging ban across accounts and firms, 30-day inactivity.

**Lucid changes rules often. Re-check the tables when Lucid announces changes.**

## The bot's own wall (propfirm/guard.ts)

Inside Lucid's rules the bot keeps tighter limits:

| Rule | Bot |
|---|---|
| DLL (soft breach) | stops for the day at 80% of it |
| MLL (hard breach) | never risks the last 15% of the MLL amount (25% on intraday drawdown) |
| Open risk | correlation-weighted risk of all open stops ≤ what's left of the day's budget |
| Consistency | stops new entries at 85% of the day cap = max(c·goal, c·banked/(1−c)) |
| No consistency rule | daily target = goal ÷ 5; stops at 1.5× |
| Close 4:45 PM ET | no entries after 4:00 PM, flat at 4:40 PM; early-close days in EARLY_CLOSE_ET |
| Microscalping | every trade held ≥ 2 min (setting, min 10 s) before it can take profit or trail into profit |
| Owner's rule (all bots) | stop from the fill; stop to at least break-even (+0.05R) once 20% of the way to the target (1:2 → +0.4R, 1:3 → +0.6R, 1:4 → +0.8R), using the shared trailing stop (trailing.ts) like every bot; trail from the first profit |
| HFT | ≤ 4 entries/day (max 6), ≥ 10 min apart, ≤ 6 order changes/min |
| Hedging | never opposite any bot's position in the same correlated group (equities, metals, energy) |
| Max size | Lucid's max (and Flex scaling) in micros |
| Goal reached | no new entries; alert to upgrade phase or request payout |

**Alerts** carry the full order preview: entry, stop, how it trails (incl. the
break-even price), target.

**Bot off.** Prop accounts keep their rule tracking every 5 minutes while the
bot is off (day closes, EOD/intraday peaks, status), so hand trading still moves
the MLL correctly; the bot finishes its own open trades but opens and flattens nothing.

**Fills.** Closed trades use Tradovate's fills for entry, exit and hold time
(microscalping share); they fall back to the last price, marked estimated.

**Hold and stops.** The take-profit is placed with the entry but parked far
away (it stays the stop's OCO partner), then moved to the real 1:R target when
the hold ends (5 s loop). The stop is on the broker from the fill: Lucid's
flag is about quick profits, so a quick stop-out can't trigger it. Setting
"Wider safety stop" keeps up to 2× the strategy stop during the hold and
tightens after it. The bot never trades without a stop.

## Lanes and the math (propfirm/lanes.ts, quant.ts)

Each playbook × micro × R:R is replayed on 60 days of Databento futures bars
with the prop rules (no profit on the fill bar, trail from the first profit,
break-even at 20% to target, 2 ticks of costs), graded and staged like the GenesisFX pipeline. Active lanes
trade every Lucid account; probation lanes only evaluations at half risk. The
same playbook's GenesisFX CFD stats are averaged in by sample size and shown.

For each account and lane, a Monte Carlo of that account's rules (Poisson trade
count, bootstrapped R, DLL/day cap stops, trailing/locking MLL, consistency and
minimum days) gives pass and bust odds per $ risk; the bot trades lanes in order
of pass odds, at the risk with the best pass odds whose bust odds are ≤ 20%.

## Open before real money

1. Run on a Lucid evaluation first and compare the bot's MLL/DLL numbers with
   Lucid's dashboard for a week.
2. Confirm Tradovate OAuth sees the Lucid accounts (account/list) and that
   placeOSO / modifyOrder work on them.
3. Lucid's DLL wording doesn't say realized vs unrealized; the bot counts open P&L (stricter).
4. Check CME holiday early closes each year (EARLY_CLOSE_ET).
