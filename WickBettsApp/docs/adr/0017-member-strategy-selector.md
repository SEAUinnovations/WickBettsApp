# 0017: Member strategy selector, AI lane builder, approve-each-order

Status: built, paper only. Code: `artifacts/api-server/src/services/members/`,
`routes/members.ts`, app screens `app/member-bot/` and `app/admin/lane-templates.tsx`.
Migration `0042_member_strategies`.

## Context

Members want bots of their own. The owner's admin auto-trader stays private,
fully automated and unchanged. A regulatory check (project doc
"member-bots-regulatory-check") found that what most affects CFTC / SEC
adviser status is conduct, not the customer agreement: directing client
accounts (placing trades without the client's specific authorization) and
advice tailored to one client. The design keeps members in charge of their
strategies and of every order.

## Decisions

1. **Members design their own strategies.** Building blocks with no default
   values (`services/members/rules.ts`): triggers (moving average cross,
   breakout, opening range break), filters (RSI, price vs moving average,
   volume spike, time window), a required stop, optional take profit, time
   and session-end exits. At least one trigger, so a strategy fires once per
   setup.
2. **Admin-greenlit lanes are editable templates.** The admin greenlights an
   *active* pipeline lane (single-timeframe playbooks on 15m / 1H; pattern
   and 5m playbooks aren't offered yet). Members copy it, may change it, and
   must confirm every rule before adopting their copy. The catalog is the same
   for everyone and is never recommended to a particular member. Withdrawing
   a template hides it; members' copies are theirs and never change.
3. **AI lane builder is a translator.** Claude turns the member's own written
   rules into blocks. It never sees balance, goals or risk level; it asks
   instead of filling in missing numbers or a missing stop; it refuses to
   suggest strategies or what to trade. Output goes through the same
   validator as hand-built rules.
4. **Credits pay for inference.** Stripe one-time packs
   (`MEMBER_CREDIT_PACKS`), costs per run (`MEMBER_CREDIT_COST_CREATE`,
   `_EDIT`). Append-only ledger with a per-member advisory lock (no
   overspend under concurrency). Clarifying questions, refusals and failures
   are refunded automatically. Refunded or disputed purchases take back the
   remaining credits.
5. **Every member order waits for the member.** The runner (every 2 min) only
   creates proposals with the order preview (target, break-even trigger,
   entry, stop, trail) and pushes them to the member. Approval re-checks the
   price: past the stop or run more than 0.5R → skipped as stale, not chased.
   Unanswered proposals expire after one bar (15 min to 4 h). There is no
   automatic mode for members. The admin auto-trader remains automated.
6. **Paper only.** Fills at the last Yahoo price on approval; positions follow
   the platform safety rules shared with every bot (break-even at 20% to
   target, trail from the first profit, `autotrade/trailing.ts`). No broker
   connection exists for members. Any future live route must go through
   `approveOrder` and counsel sign-off.
7. **Agreement.** Typed-name signature, versioned, sha256 of the full text,
   IP and device; insert-only. States the member's full responsibility for
   gains and losses, that WickBetts gives no advice, the approval rule, paper
   fills, the CFTC 4.41 hypothetical-results statement, liability cap,
   indemnity and arbitration. Required before adopting, placing, or using the
   AI builder. The same 4.41 statement sits beside every backtest and
   template statistic.

## Not done (follow-ups)

- Counsel review before any real money (questions in the project doc).
- Options contract block and broker connections (official APIs only).
- Gate member bots behind the Auto Trader plan once PR #66 merges (its
  migration must be renumbered: 0041 and 0042 are taken).
- Ashhead bot look in setup.
