import { Router } from "express";
import healthRouter from "./health.js";
import authRouter from "./auth.js"; // also registers passport strategies as side-effect
import stripeRouter from "./stripe.js";
import signalsRouter from "./signals.js";
import newsRouter from "./news.js";
import marketRouter from "./market.js";
import adminRouter from "./admin.js";
import communityRouter from "./community.js";
import watchlistRouter from "./watchlist.js";
import mentorshipRouter from "./mentorship.js";
import tradeReviewsRouter from "./tradeReviews.js";
import supportRouter from "./support.js";
import referralsRouter from "./referrals.js";
import notificationsRouter from "./notifications.js";
import mcpRouter from "./mcp.js";
import autotradeRouter from "./autotrade.js"; // admin-only auto-trading; also starts its runner
import robinhoodRouter from "./robinhood.js"; // admin-only Robinhood Agentic Trading + options desk
import memberRobinhoodRouter from "./memberRobinhood.js"; // a member's own Robinhood sign-in (on; ROBINHOOD_MEMBERS_ENABLED=false turns it off)
import stocksRouter from "./stocks.js"; // admin-only stock bot (Robinhood Agentic)
import optionsLabRouter from "./optionsLab.js"; // admin-only Alpaca paper options lab
import cryptobotRouter from "./cryptobot.js"; // admin-only pump.fun bot; also starts its runner (off until turned on in the app)
import tradesDashboardRouter from "./tradesDashboard.js"; // admin-only active trades + P&L
import journalRouter from "./journal.js"; // admin-only trade journal + P&L calendar
import botModeRouter from "./botMode.js"; // admin-only DEMO/LIVE switch
import chartRouter from "./chart.js"; // admin-only chart mode (candles + bot trades)
import membersRouter from "./members.js"; // member bots: templates, own strategies, AI builder, approve-each-order paper trading
import ashheadsRouter from "./ashheads.js"; // ASHHEADS: SOL-only mint on the website, holdings, plain bot colors; starts its sweeper
import "../services/signalScanner.js"; // self-starting scheduler(s), side-effect import only — swing/LEAPS (2-day) + day-trade (daily)
import "../services/emailDigestScheduler.js"; // self-starting weekly ops digest, side-effect import only
import "../services/referralRewardScheduler.js"; // self-starting referral credit issuance, side-effect import only

const router = Router();

router.use("/healthz", healthRouter);
router.use("/auth", authRouter);
router.use("/stripe", stripeRouter);
router.use("/signals", signalsRouter);
router.use("/news", newsRouter);
router.use("/market", marketRouter);
router.use("/admin/autotrade", autotradeRouter); // before /admin so it isn't shadowed
router.use("/admin/robinhood", robinhoodRouter); // before /admin so its OAuth callback stays public
router.use("/member/robinhood", memberRobinhoodRouter);
router.use("/admin/stocks", stocksRouter);
router.use("/admin/options-lab", optionsLabRouter);
router.use("/admin/cryptobot", cryptobotRouter);
router.use("/admin/trades", tradesDashboardRouter);
router.use("/admin/journal", journalRouter);
router.use("/admin/mode", botModeRouter);
router.use("/admin/chart", chartRouter);
router.use("/admin", adminRouter);
router.use("/members", membersRouter);
router.use("/ashheads", ashheadsRouter);
router.use("/community", communityRouter);
router.use("/watchlist", watchlistRouter);
router.use("/mentorship", mentorshipRouter);
router.use("/trade-reviews", tradeReviewsRouter);
router.use("/support", supportRouter);
router.use("/referrals", referralsRouter);
router.use("/notifications", notificationsRouter);
router.use("/mcp", mcpRouter); // AI-agent signal feed (MCP) — see routes/mcp.ts

export default router;
