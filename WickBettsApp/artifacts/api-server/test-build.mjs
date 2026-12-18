/**
 * Builds and runs the Clerk auth smoke tests.
 * Uses esbuild-plugin-pino so pino's worker threads are placed correctly.
 *
 * Usage: node test-build.mjs
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import esbuildPluginPino from "esbuild-plugin-pino";
import { spawnSync } from "node:child_process";

globalThis.require = createRequire(import.meta.url);

const artifactDir = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(artifactDir, "dist/test");
const testEntries = {
  "clerk.test": path.resolve(artifactDir, "src/routes/clerk.test.ts"),
  "stripe.test": path.resolve(artifactDir, "src/routes/stripe.test.ts"),
  "checkout-urls.test": path.resolve(artifactDir, "src/lib/checkoutUrls.test.ts"),
  "billing-emails.test": path.resolve(artifactDir, "src/lib/billingEmails.test.ts"),
  "autotrader-subscribers.test": path.resolve(artifactDir, "src/lib/autotraderSubscribers.test.ts"),
  "signup-funnel.test": path.resolve(artifactDir, "src/lib/signupFunnelCore.test.ts"),
  "response-cache.test": path.resolve(artifactDir, "src/middlewares/responseCache.test.ts"),
  // Pure unit tests (no DB) for the admin auto-trader's risk manager + strategy
  "autotrade-risk.test": path.resolve(artifactDir, "src/services/autotrade/risk.test.ts"),
  "session-review.test": path.resolve(artifactDir, "src/services/sessionReview.test.ts"),
  "trade-basis.test": path.resolve(artifactDir, "src/services/tradeBasis.test.ts"),
  "autotrade-risk-profile.test": path.resolve(artifactDir, "src/services/autotrade/riskProfile.test.ts"),
  "autotrade-setup-score.test": path.resolve(artifactDir, "src/services/autotrade/setupScore.test.ts"),
  "autotrade-vision.test": path.resolve(artifactDir, "src/services/autotrade/vision/vision.test.ts"),
  "autotrade-htf-trend.test": path.resolve(artifactDir, "src/services/autotrade/htfTrend.test.ts"),
  "autotrade-confluence-mix.test": path.resolve(artifactDir, "src/services/autotrade/confluenceMix.test.ts"),
  "options-math.test": path.resolve(artifactDir, "src/services/alpaca/optionsMath.test.ts"),
  "options-edge-math.test": path.resolve(artifactDir, "src/services/alpaca/edgeMath.test.ts"),
  "options-market-implied.test": path.resolve(artifactDir, "src/services/alpaca/marketImplied.test.ts"),
  "options-event-rules.test": path.resolve(artifactDir, "src/services/alpaca/eventRules.test.ts"),
  "autotrade-trade-approvals.test": path.resolve(artifactDir, "src/services/autotrade/tradeApprovals.test.ts"),
  "autotrade-tradelocker-bars.test": path.resolve(artifactDir, "src/services/autotrade/tradelockerBars.test.ts"),
  "anthropic-breaker.test": path.resolve(artifactDir, "src/lib/anthropic.test.ts"),
  "autotrade-tradovate-restore.test": path.resolve(artifactDir, "src/services/autotrade/tradovateRestore.test.ts"),
  "member-data-feeds.test": path.resolve(artifactDir, "src/services/members/dataFeeds.test.ts"),
  "hand-limit.test": path.resolve(artifactDir, "src/services/autotrade/handLimit.test.ts"),
  "gap.test": path.resolve(artifactDir, "src/services/autotrade/gap.test.ts"),
  "range-profile.test": path.resolve(artifactDir, "src/services/autotrade/rangeProfile.test.ts"),
  "decision-board.test": path.resolve(artifactDir, "src/services/autotrade/decisionBoard.test.ts"),
  "chart-read.test": path.resolve(artifactDir, "src/services/autotrade/vision/chartRead.test.ts"),
  "autotrade-auto-risk.test": path.resolve(artifactDir, "src/services/autotrade/autoRisk.test.ts"),
  "autotrade-fills.test": path.resolve(artifactDir, "src/services/autotrade/fills.test.ts"),
  "autotrade-ownership.test": path.resolve(artifactDir, "src/services/autotrade/ownership.test.ts"),
  "autotrade-cashflows-manual.test": path.resolve(artifactDir, "src/services/autotrade/cashFlows.test.ts"),
  "autotrade-spread-watch.test": path.resolve(artifactDir, "src/services/autotrade/spreadWatch.test.ts"),
  "autotrade-scalp.test": path.resolve(artifactDir, "src/services/autotrade/scalp.test.ts"),
  "autotrade-manual-setup.test": path.resolve(artifactDir, "src/services/autotrade/manualSetup.test.ts"),
  "market-hours.test": path.resolve(artifactDir, "src/utils/marketHours.test.ts"),
  "autotrade-level-reversal.test": path.resolve(artifactDir, "src/services/autotrade/levelReversal.test.ts"),
  "autotrade-strategy.test": path.resolve(artifactDir, "src/services/autotrade/strategy.test.ts"),
  "autotrade-smc.test": path.resolve(artifactDir, "src/services/autotrade/smc.test.ts"),
  "autotrade-symbols.test": path.resolve(artifactDir, "src/services/autotrade/symbols.test.ts"),
  "autotrade-context.test": path.resolve(artifactDir, "src/services/autotrade/context.test.ts"),
  "autotrade-backtest.test": path.resolve(artifactDir, "src/services/autotrade/backtest.test.ts"),
  "autotrade-relationships.test": path.resolve(artifactDir, "src/services/autotrade/relationships.test.ts"),
  "autotrade-analyst.test": path.resolve(artifactDir, "src/services/autotrade/analyst.test.ts"),
  "autotrade-sectors.test": path.resolve(artifactDir, "src/services/autotrade/sectors.test.ts"),
  "anthropic.test": path.resolve(artifactDir, "src/lib/anthropic.test.ts"),
  "market-events.test": path.resolve(artifactDir, "src/services/marketEvents.test.ts"),
  "autotrade-alerts.test": path.resolve(artifactDir, "src/services/autotrade/alerts.test.ts"),
  "email-budget.test": path.resolve(artifactDir, "src/utils/emailBudget.test.ts"),
  "capital-math.test": path.resolve(artifactDir, "src/services/capitalMath.test.ts"),
  "autotrade-tradeplan.test": path.resolve(artifactDir, "src/services/autotrade/tradePlan.test.ts"),
  "autotrade-propfirm.test": path.resolve(artifactDir, "src/services/autotrade/propfirm/propfirm.test.ts"),
  "autotrade-copy.test": path.resolve(artifactDir, "src/services/autotrade/copy/copy.test.ts"),
  "secretbox.test": path.resolve(artifactDir, "src/lib/secretBox.test.ts"),
  "crypto-solana.test": path.resolve(artifactDir, "src/services/crypto/solana.test.ts"),
  "crypto-strategy.test": path.resolve(artifactDir, "src/services/crypto/strategy.test.ts"),
  "crypto-playbooks.test": path.resolve(artifactDir, "src/services/crypto/playbooks.test.ts"),
  "crypto-majors.test": path.resolve(artifactDir, "src/services/crypto/majors.test.ts"),
  "setup-guide.test": path.resolve(artifactDir, "src/services/autotrade/setupGuide.test.ts"),
  "live-gates.test": path.resolve(artifactDir, "src/services/liveGates.test.ts"),
  "crypto-tick-error.test": path.resolve(artifactDir, "src/services/crypto/tickError.test.ts"),
  "rekey.test": path.resolve(artifactDir, "src/lib/rekeyValue.test.ts"),
  "schema-drift.test": path.resolve(artifactDir, "src/lib/schemaDrift.test.ts"),
  "tl-nothing-to-change.test": path.resolve(artifactDir, "src/services/autotrade/nothingToChange.test.ts"),
  "postq-transport.test": path.resolve(artifactDir, "src/lib/postq/postqTransport.test.ts"),
  "trades-summary.test": path.resolve(artifactDir, "src/services/tradesSummary.test.ts"),
  "bot-mode.test": path.resolve(artifactDir, "src/services/botMode.test.ts"),
  "market-data-parse.test": path.resolve(artifactDir, "src/services/marketDataParse.test.ts"),
  "connect-login.test": path.resolve(artifactDir, "src/services/autotrade/connectLogin.test.ts"),
  "pipeline.test": path.resolve(artifactDir, "src/services/autotrade/pipeline.test.ts"),
  "patterns.test": path.resolve(artifactDir, "src/services/autotrade/patterns.test.ts"),
  "orb.test": path.resolve(artifactDir, "src/services/autotrade/orb.test.ts"),
  "trailing.test": path.resolve(artifactDir, "src/services/autotrade/trailing.test.ts"),
  "autotrade-small-account.test": path.resolve(artifactDir, "src/services/autotrade/smallAccount.test.ts"),
  "autotrade-sma-entry.test": path.resolve(artifactDir, "src/services/autotrade/smaEntry.test.ts"),
  "autotrade-sprint.test": path.resolve(artifactDir, "src/services/autotrade/sprint.test.ts"),
  "autotrade-sma-bounce.test": path.resolve(artifactDir, "src/services/autotrade/smaBounce.test.ts"),
  "autotrade-session-levels.test": path.resolve(artifactDir, "src/services/autotrade/sessionLevels.test.ts"),
  "member-training.test": path.resolve(artifactDir, "src/services/members/training.test.ts"),
  "trade-review.test": path.resolve(artifactDir, "src/services/tradeReview.test.ts"),
  "streams.test": path.resolve(artifactDir, "src/services/autotrade/streams.test.ts"),
  "wsClient.test": path.resolve(artifactDir, "src/services/autotrade/wsClient.test.ts"),
  "oanda.test": path.resolve(artifactDir, "src/services/autotrade/oanda.test.ts"),
  "sessions.test": path.resolve(artifactDir, "src/services/autotrade/sessions.test.ts"),
  "goals.test": path.resolve(artifactDir, "src/services/autotrade/goals.test.ts"),
  "volume.test": path.resolve(artifactDir, "src/services/autotrade/volume.test.ts"),
  "rumorRules.test": path.resolve(artifactDir, "src/services/crypto/rumorRules.test.ts"),
  "tradovate.test": path.resolve(artifactDir, "src/services/autotrade/tradovate.test.ts"),
  "databento.test": path.resolve(artifactDir, "src/services/autotrade/databento.test.ts"),
  "journal.test": path.resolve(artifactDir, "src/services/journal.test.ts"),
  "sma.test": path.resolve(artifactDir, "src/services/autotrade/sma.test.ts"),
  "chart-data.test": path.resolve(artifactDir, "src/services/chartData.test.ts"),
  "totp.test": path.resolve(artifactDir, "src/services/crypto/totp.test.ts"),
  "smart-money.test": path.resolve(artifactDir, "src/services/crypto/smartMoney.test.ts"),
  "options-greeks.test": path.resolve(artifactDir, "src/services/robinhood/greeks.test.ts"),
  "zero-dte.test": path.resolve(artifactDir, "src/services/robinhood/zeroDte.test.ts"),
  "robinhood-connection.test": path.resolve(artifactDir, "src/services/robinhood/connection.test.ts"),
  "robinhood-agentic.test": path.resolve(artifactDir, "src/services/robinhood/agenticParse.test.ts"),
  "spx-fallback.test": path.resolve(artifactDir, "src/services/robinhood/spxFallback.test.ts"),
  "options-code-desk.test": path.resolve(artifactDir, "src/services/robinhood/codeDeskMath.test.ts"),
  "confluence.test": path.resolve(artifactDir, "src/services/autotrade/confluence.test.ts"),
  "candles.test": path.resolve(artifactDir, "src/services/autotrade/candles.test.ts"),
  "pnl-periods.test": path.resolve(artifactDir, "src/services/pnlPeriods.test.ts"),
  "desk-bus.test": path.resolve(artifactDir, "src/services/deskBus.test.ts"),
  "live-prices.test": path.resolve(artifactDir, "src/services/autotrade/livePrices.test.ts"),
  "oanda-stream.test": path.resolve(artifactDir, "src/services/autotrade/oandaStream.test.ts"),
  "options-lanes.test": path.resolve(artifactDir, "src/services/alpaca/lanes.test.ts"),
  "options-readiness.test": path.resolve(artifactDir, "src/services/options/liveReadiness.test.ts"),
  "options-projection.test": path.resolve(artifactDir, "src/services/alpaca/projection.test.ts"),
  "market-board.test": path.resolve(artifactDir, "src/services/marketBoard.test.ts"),
  "member-rules.test": path.resolve(artifactDir, "src/services/members/rules.test.ts"),
  "member-paper.test": path.resolve(artifactDir, "src/services/members/paper.test.ts"),
  "member-builder.test": path.resolve(artifactDir, "src/services/members/laneBuilder.test.ts"),
  "ashheads-catalog.test": path.resolve(artifactDir, "src/services/ashheads/catalog.test.ts"),
  "ashheads-solana-tx.test": path.resolve(artifactDir, "src/services/ashheads/solanaTx.test.ts"),
  "ashheads-bot-look.test": path.resolve(artifactDir, "src/services/ashheads/botLook.test.ts"),
  // Auto Trader add-on: access rules, plan mapping, and (DB-backed) the gates
  "autotrader-access.test": path.resolve(artifactDir, "src/lib/autotraderAccess.test.ts"),
  "autotrader-plan.test": path.resolve(artifactDir, "src/lib/autotraderPlan.test.ts"),
  "stock-rules.test": path.resolve(artifactDir, "src/services/stocks/stockRules.test.ts"),
  "trade-stats.test": path.resolve(artifactDir, "src/services/tradeStats.test.ts"),
  "news-impact.test": path.resolve(artifactDir, "src/services/newsImpact.test.ts"),
  "autotrader-pricing.test": path.resolve(artifactDir, "src/lib/autotraderPricing.test.ts"),
  "broker-presets.test": path.resolve(artifactDir, "src/services/autotrade/brokerPresets.test.ts"),
  "account-funds.test": path.resolve(artifactDir, "src/services/autotrade/accountFunds.test.ts"),
  "alert-mute.test": path.resolve(artifactDir, "src/utils/alertMute.test.ts"),
  "lane-source.test": path.resolve(artifactDir, "src/services/autotrade/laneSource.test.ts"),
  "alpaca-stream.test": path.resolve(artifactDir, "src/services/alpaca/stream.test.ts"),
  "autotrader-addon.test": path.resolve(artifactDir, "src/routes/autotraderAddon.test.ts"),
};

await esbuild({
  entryPoints: testEntries,
  platform: "node",
  bundle: true,
  format: "esm",
  outdir: outDir,
  outExtension: { ".js": ".mjs" },
  logLevel: "info",
  external: [
    // supertest must stay external so its http-server helpers work correctly
    "supertest",
    // Native addons / optional deps that cannot be bundled
    "*.node",
    "pg-native",
    "bufferutil",
    "utf-8-validate",
    "sharp",
    "@irys/upload",
    "@irys/upload-solana",
  ],
  sourcemap: "inline",
  banner: {
    js: `import { createRequire as __bannerCrReq } from 'node:module';
import __bannerPath from 'node:path';
import __bannerUrl from 'node:url';
globalThis.require = __bannerCrReq(import.meta.url);
globalThis.__filename = __bannerUrl.fileURLToPath(import.meta.url);
globalThis.__dirname = __bannerPath.dirname(globalThis.__filename);
`,
  },
  plugins: [esbuildPluginPino({ transports: ["pino-pretty"] })],
});

// Run the compiled test suite
const result = spawnSync(
  process.execPath,
  ["--test", "--test-force-exit", ...Object.keys(testEntries).map((name) => path.resolve(outDir, `${name}.mjs`))],
  { stdio: "inherit" },
);
process.exit(result.status ?? 0);
