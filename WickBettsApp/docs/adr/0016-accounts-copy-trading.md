# 0016: Secure account connections, copy trading, setup guides and terms

Date: 2026-12-10 · Status: accepted · Scope: admin auto-trader (owner's own accounts)

## Context

The owner runs several Lucid Trading prop accounts and several GenesisFX accounts. Until now:

- A Tradovate sign-in added every account it found, with no choice.
- A GenesisFX login could add only one of its accounts per connect.
- There was no way to copy one account's trades to others.
- There was no guided first-time setup.
- There was no recorded acceptance of the risks of automated trading.

## Decisions

### Connecting Lucid (Tradovate) securely

- **Sign in with Tradovate (OAuth) is the only route for prop accounts.** Prop accounts can't get a personal API key. The username and password Lucid sends are typed only on Tradovate's own page.
- **The app holds only the sign-in token**, encrypted (AES-256-GCM, `secretBox`). It is never returned by the API.
- **A sign-in is bound to the admin who started it.** The one-time OAuth `state` lasts 15 minutes and records the admin's user id.
- **Nothing is added automatically.** The callback parks the result as a *pending sign-in* that:
  - lives in memory only;
  - expires after 15 minutes;
  - is visible only to that admin.
- **The app then shows a picker.** For each account the admin chooses whether to add it, whether it's a Lucid account (plan, phase, size), and whether the bot may trade it now.
- **One sign-in becomes one login group** (`autotrade_accounts.login_group`):
  - its accounts share one Tradovate client, so the token is renewed once and saved to all of them;
  - signing out ends the sign-in for all of them;
  - signing in again refreshes all of them.
- **Connect attempts are rate limited**: 8 per admin per 10 minutes.

### Several GenesisFX accounts per login

- When a login has several accounts, connecting returns the list with `connected` flags. The app lets the admin tick any number of them and choose which the Futures bot trades.
- **One TradeLocker client per login**, shared by every account on it: one session, one rate budget, and tokens saved to every account of the login.
- An account added with the bot off gets a `starter` event, so the demo auto-start leaves it off.
- **"Accounts the bots can trade"** lists every account with one switch.
  - Live accounts need a second tap and `AUTOTRADE_ALLOW_LIVE`.
  - Accounts that are switched off stay connected, and their open positions stay protected.

### Copy trading (`services/autotrade/copy`, tables `autotrade_copy_*`)

**Group rules**

- A group has one **leader** (traded by the bot as usual) and up to 10 **followers**.
- Like with like only: GenesisFX with GenesisFX, Lucid with Lucid. Demo copies only to demo, and live only to live.
- An account is in at most one group.
- Lucid groups stay inside Lucid's household limits: 5 funded accounts and 10 evaluations.
- Followers take no entries of their own while their group is on, so nothing doubles or hedges.

**How a copy is placed**

- Copies are placed in the same process the moment the leader's order is accepted. All followers are copied in parallel.
- Each follower is sized by its own rules:
  - GenesisFX: its own risk % (times a multiplier from 0.1 to 3) at the leader's stop.
  - Lucid: the leader's dollar risk, scaled by account size and multiplier, then limited by the follower's loss budget, profit cap room and contract limit. It also passes the follower's own Lucid guard (trading windows, MLL/DLL, entries per day, spacing, news, no opposite positions across accounts).
- A copy is a normal bot order on the follower. Its stop and break-even work as for any other trade, and so do its trailing, the 2-minute hold, and flat-by.

**Latency and error safeguards**

- **No late copies**: a leader trade older than 20 s is not copied.
- **No chasing**: the copy is skipped when the follower's price is more than 0.25R worse than the leader's entry, or already past the stop or target.
- **No hedging**: the copy is skipped when the follower holds the opposite side, and on Lucid also across accounts.
- **No duplicates**: each leader order is copied once (in-process key plus a copy record).
- **No blind retries**: a broker call has an 8 s deadline. On a timeout the follower account is checked. A matching position is recorded as the copy; otherwise the copy is marked failed and the owner is alerted. Nothing is resent.
- **Exits mirror**: when the leader's trade closes, the followers' copies are closed too. This can be switched off per group. Copies that close at their own stop are settled automatically.
- **Accounts stay protected**: a follower must have its bot switched on to receive copies. Halts, daily loss limits and the DEMO/LIVE mode all still apply.

**Records**

- Every copied, skipped or failed trade is recorded in `autotrade_copy_links` with the reason. The app shows these records under Copy trading.

### Setup guides

`GET /setup` builds three guides: Prop bot, Futures and Crypto. Each step is checked against the real state: server variables, accounts, Lucid setup, lanes graded, bots on, wallet, two-factor and copy groups. The app shows done, next and blocked steps, each with a button that does the step or opens the part of the screen where it's done.

### Terms

- Plain-English terms (`termsText.ts`, version `2026-12-10`) cover:
  - software, network and API errors and latency;
  - copy trading differences;
  - prop firm and broker rules;
  - risk of loss;
  - the owner's duty to monitor;
  - exclusion and limitation of liability;
  - the safeguards above.
- Acceptance is recorded with a typed name, the SHA-256 fingerprint of the exact text, the version, IP and device. Records are insert-only (`autotrade_agreements`).
- **What needs acceptance:** turning any bot on (Futures, Prop, Crypto), adding accounts with the bot on, and turning copy trading on. The copier also refuses to copy until the terms are accepted.
- **Kept unchanged:** accounts that were already trading are not stopped. The admin auto-trader keeps running as before.
- This is not legal advice. A lawyer should review the text before relying on it, especially before members use any of this.

### Names

| Shown before | Shown now |
| --- | --- |
| GenesisFX bot | **Futures** |
| pump.fun bot | **Crypto** |
| Options desk / Options bot | **Options** |
| Prop bot | **Prop bot** (unchanged) |

Broker names (GenesisFX, TradeLocker, Tradovate) stay wherever the text means the broker.

## Migration

`0040_copy_trading`:
- adds `login_group` to accounts;
- adds the `autotrade_copy_groups`, `autotrade_copy_followers` and `autotrade_copy_links` tables;
- adds the `autotrade_agreements` table.

**Numbering clash:** the member-bots branch also planned `0040`. Whichever merges second must be renumbered.
