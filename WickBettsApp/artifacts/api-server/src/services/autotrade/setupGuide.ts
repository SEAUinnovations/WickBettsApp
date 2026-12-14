// First-time setup guides, one per bot: Prop bot (Lucid via Tradovate),
// Futures (GenesisFX on TradeLocker) and Crypto (pump.fun). Pure: every step
// is checked against the state passed in, so the app always shows the real
// next step and an action that does it.

import { genesisSignupUrl } from "./brokerPresets.js";
export type StepStatus = "done" | "todo" | "blocked" | "optional";

/**
 * What the app does when the step's button is tapped:
 *   terms           open the terms and sign
 *   oauth           start Sign in with Tradovate (demo: where prop accounts live)
 *   pick            show the account picker for a finished sign-in
 *   connect-futures open the GenesisFX connect form
 *   accounts        open "Accounts the bots can trade"
 *   prop            open the Prop firm bot card (plan, size, bot on)
 *   copy            open Copy trading
 *   crypto          open the Crypto bot card (wallet, two-factor, on/off)
 *   test-crypto     run the Crypto connection test (pump.fun, RPC, Jupiter, Coinbase) and show the results
 *   link            open `url`
 *   none            nothing to tap (automatic or server-side)
 */
export type StepAction = "terms" | "oauth" | "pick" | "connect-futures" | "accounts" | "prop" | "copy" | "crypto" | "test-crypto" | "link" | "none";

export interface Step {
  key: string;
  title: string;
  status: StepStatus;
  /** What to do, in plain words. */
  how: string;
  /** Why it's done or blocked, from the current state. */
  state?: string;
  action: StepAction;
  actionLabel?: string;
  url?: string;
}

export interface Guide {
  bot: "prop" | "futures" | "crypto";
  name: string;
  summary: string;
  steps: Step[];
  /** Index of the first step that still needs doing, or null when everything required is done. */
  next: number | null;
  ready: boolean;
}

export interface GuideInput {
  termsAccepted: boolean;
  /** The Crypto bot's mode (each bot has its own switch). */
  mode: "demo" | "live";
  /** The Prop bot's mode: DEMO trades evaluation accounts only, LIVE also funded accounts. */
  propMode?: "demo" | "live";
  server: {
    encryptionKey: boolean;
    /** SEAU PostQ: this server as a post-quantum node, and app ↔ server sealed transport. */
    postq?: { configured: boolean; registered: boolean; lastHandshakeAt: string | null; error: string | null };
    transport?: { fingerprint: string | null; source: "env" | "derived" | null; required: boolean; sealed: number; plainSensitive: number };
    /** The key is derived from CLERK_SECRET_KEY (works, but rotating Clerk would lock every saved secret). */
    encryptionKeyDerived?: boolean;
    autotradeEnabled: boolean;
    allowLive: boolean;
    tradovateOauth: boolean;
    tradovateRedirectUri: string | null;
    databento: boolean;
    tradelockerDeveloperKey: boolean;
    cryptoEnabled: boolean;
    cryptoLive: boolean;
    solanaRpc: boolean;
  };
  accounts: Array<{ id: string; label: string; provider: string; environment: string; enabled: boolean; oauth: boolean; signedIn: boolean; propFirm: string | null; propPhase: string | null }>;
  gradedAccounts: string[];
  propLanesTradable: number;
  propLanesTotal: number;
  pendingSignIns: number;
  copyGroups: Array<{ kind: string; enabled: boolean }>;
  crypto: {
    enabled: boolean;
    wallet: boolean;
    backedUp: boolean;
    mfa: boolean;
    owner: boolean;
    /** The bot's PumpPortal stream is up (only while the bot is on). */
    feedConnected?: boolean;
    /** Last "Test connection" result. */
    lastTest?: { at: number; ok: boolean } | null;
    pumpportalKey?: boolean;
    /** Playbook stages: new_launch, trending, majors. */
    stages?: Record<string, string>;
  } | null;
}

const LUCID_URL = "https://lucidtrading.com";
const GENESIS_URL = genesisSignupUrl();

function termsStep(accepted: boolean): Step {
  return {
    key: "terms",
    title: "Read and accept the automated trading terms",
    status: accepted ? "done" : "todo",
    how: "Bots and the copy trader place real orders through broker APIs that can be slow, fail or fill at different prices. Read what that means and sign with your name. No bot can be turned on until you do.",
    state: accepted ? "Accepted" : undefined,
    action: "terms",
    actionLabel: accepted ? "View terms" : "Read & accept",
  };
}

function finish(bot: Guide["bot"], name: string, summary: string, steps: Step[]): Guide {
  const next = steps.findIndex((s) => s.status === "todo" || s.status === "blocked");
  return { bot, name, summary, steps, next: next === -1 ? null : next, ready: next === -1 };
}

export function propGuide(i: GuideInput): Guide {
  const tv = i.accounts.filter((a) => a.provider === "tradovate");
  const signedIn = tv.filter((a) => a.oauth && a.signedIn);
  const props = tv.filter((a) => a.propFirm);
  const on = props.filter((a) => a.enabled);
  const missing = [
    !i.server.encryptionKey && "AUTOTRADE_ENCRYPTION_KEY",
    !i.server.tradovateOauth && "TRADOVATE_OAUTH_CLIENT_ID and TRADOVATE_OAUTH_CLIENT_SECRET",
    !i.server.databento && "DATABENTO_API_KEY",
  ].filter(Boolean) as string[];
  const steps: Step[] = [
    termsStep(i.termsAccepted),
    {
      key: "server",
      title: "Server ready for Lucid",
      status: missing.length ? "blocked" : "done",
      how:
        "One-time, in Railway → Variables: an encryption key for sign-ins (openssl rand -base64 32 → AUTOTRADE_ENCRYPTION_KEY), your Tradovate OAuth app (Tradovate → Application Settings → API Access → OAuth Registration, redirect URI " +
        (i.server.tradovateRedirectUri ?? "https://<your API domain>/api/admin/autotrade/tradovate/oauth/callback") +
        ") as TRADOVATE_OAUTH_CLIENT_ID / TRADOVATE_OAUTH_CLIENT_SECRET, and DATABENTO_API_KEY for real-time CME prices.",
      state: missing.length ? `Missing: ${missing.join(", ")}` : "Encryption key, Tradovate sign-in and futures data are set",
      action: "none",
    },
    {
      key: "lucid",
      title: "Get a Lucid account on Tradovate",
      status: tv.length || props.length ? "done" : "todo",
      how: "At Lucid checkout pick the Tradovate (CQG) platform, not Rithmic. Lucid emails a Tradovate username and password for it. Keep that email.",
      state: tv.length ? "A Tradovate login is connected" : undefined,
      action: "link",
      actionLabel: "Open Lucid Trading",
      url: LUCID_URL,
    },
    {
      key: "signin",
      title: "Sign in with Tradovate",
      status: signedIn.length ? "done" : missing.length ? "blocked" : "todo",
      how: "Opens Tradovate's own page; you type the username and password Lucid sent there, never in this app. Choose DEMO: every Lucid account, funded included, lives in Tradovate's demo environment. The app only ever holds an encrypted sign-in token, which you can end with Sign out.",
      state: signedIn.length ? `${signedIn.length} account${signedIn.length === 1 ? "" : "s"} signed in` : missing.length ? "Finish the server step first" : undefined,
      action: "oauth",
      actionLabel: "Sign in with Tradovate",
    },
    {
      key: "pick",
      title: "Pick your accounts and mark them as Lucid",
      status: props.length ? (i.pendingSignIns ? "todo" : "done") : i.pendingSignIns ? "todo" : signedIn.length ? "todo" : "blocked",
      how: "For each account the sign-in found: add it or leave it out, tick Lucid and choose the plan (Flex, Pro, Direct, Daily), phase (evaluation or funded) and size. The bot then trades it by exactly those rules.",
      state: i.pendingSignIns ? "A sign-in is waiting for your picks" : props.length ? `${props.length} Lucid account${props.length === 1 ? "" : "s"} set up` : undefined,
      action: i.pendingSignIns ? "pick" : "prop",
      actionLabel: i.pendingSignIns ? "Choose accounts" : "Set up in Prop firm bot",
    },
    {
      key: "lanes",
      title: "Strategy lanes graded (automatic)",
      status: i.propLanesTradable > 0 ? "done" : "optional",
      how: "The bot replays the playbooks at 1:2, 1:3 and 1:4 on 60 days of futures bars under the prop rules, and only trades lanes that pass. This runs by itself and refreshes daily.",
      state: i.propLanesTotal ? `${i.propLanesTradable} of ${i.propLanesTotal} lanes tradable` : "Grading starts when the first prop account ticks",
      action: "none",
    },
    {
      key: "on",
      title: "Turn the Prop bot on",
      status: on.length ? "done" : !i.termsAccepted || !props.length ? "blocked" : "todo",
      how: `In Prop firm bot · Lucid, turn the bot on for each account. It holds trades at least 2 minutes, always has a stop, trails once in profit, and is flat by 4:40 PM ET.${i.propMode === "live" ? " The Prop bot is LIVE: evaluation and funded accounts trade." : " The Prop bot is in DEMO: evaluation accounts trade; funded accounts start once its evaluation record passes and you switch Prop to LIVE."}${i.server.autotradeEnabled ? "" : " Also set AUTOTRADE_ENABLED=true in Railway."}`,
      state: on.length ? `On for ${on.map((a) => a.label).join(", ")}` : !i.termsAccepted ? "Accept the terms first" : !props.length ? "Set up a Lucid account first" : undefined,
      action: "prop",
      actionLabel: "Open Prop firm bot",
    },
    {
      key: "copy",
      title: "Copy trading across your Lucid accounts (optional)",
      status: i.copyGroups.some((g) => g.kind === "prop" && g.enabled) ? "done" : "optional",
      how: "Pick one Lucid account to lead; the others copy its trades on the same side, each sized to its own loss limits. Lucid allows copying only between your own accounts (5 funded, 10 evaluations per household) and never in opposite directions.",
      action: "copy",
      actionLabel: "Open copy trading",
    },
  ];
  return finish("prop", "Prop bot", "Trades your Lucid Trading accounts by each account's rules.", steps);
}

export function futuresGuide(i: GuideInput): Guide {
  const tl = i.accounts.filter((a) => a.provider === "tradelocker");
  const on = tl.filter((a) => a.enabled);
  const graded = tl.filter((a) => i.gradedAccounts.includes(a.id));
  const steps: Step[] = [
    termsStep(i.termsAccepted),
    {
      key: "server",
      title: "Server ready",
      status: i.server.encryptionKey ? "done" : "blocked",
      how: "In Railway → Variables set AUTOTRADE_ENCRYPTION_KEY (openssl rand -base64 32) so logins are stored encrypted. Optional: TRADELOCKER_DEVELOPER_API_KEY for live streaming prices and positions.",
      state: i.server.encryptionKey
        ? `${i.server.encryptionKeyDerived ? "Encryption key derived from CLERK_SECRET_KEY: set AUTOTRADE_ENCRYPTION_KEY (openssl rand -hex 32) so rotating Clerk can't lock saved logins and the bot wallet" : "Encryption key set"}${i.server.tradelockerDeveloperKey ? ", streaming on" : "; streaming off (polling instead)"}`
        : "Missing: AUTOTRADE_ENCRYPTION_KEY",
      action: "none",
    },
    {
      key: "account",
      title: "Open a GenesisFX account",
      status: tl.length ? "done" : "todo",
      how: "GenesisFX runs on TradeLocker. Its welcome email (\"Your Account Details\") has the login email, password and server (GenFX). Start with a demo account.",
      state: tl.length ? "A GenesisFX login is connected" : undefined,
      action: "link",
      actionLabel: "Open a GenesisFX account",
      url: GENESIS_URL,
    },
    {
      key: "connect",
      title: "Connect your TradeLocker login",
      status: tl.length ? "done" : i.server.encryptionKey ? "todo" : "blocked",
      how: "Type the email, password and server from the email. If the login holds several accounts, you pick all the ones to add in one go. The password is encrypted on the server and never shown again; all accounts of one login share one session.",
      state: tl.length ? `${tl.length} account${tl.length === 1 ? "" : "s"} connected` : undefined,
      action: "connect-futures",
      actionLabel: tl.length ? "Add more accounts" : "Connect",
    },
    {
      key: "choose",
      title: "Choose which accounts the bot trades",
      status: on.length ? "done" : !i.termsAccepted || !tl.length ? "blocked" : "todo",
      how: "Turn on each account the Futures bot may trade; the others stay connected but untouched. Live accounts ask you to type LIVE and need AUTOTRADE_ALLOW_LIVE=true on the server.",
      state: on.length ? `Trading: ${on.map((a) => a.label).join(", ")}` : !i.termsAccepted ? "Accept the terms first" : undefined,
      action: "accounts",
      actionLabel: "Choose accounts",
    },
    {
      key: "lanes",
      title: "Strategy lanes graded (automatic)",
      status: graded.length ? "done" : "optional",
      how: "Each account's playbooks are backtested per symbol and only lanes with an edge trade. The first grading takes a few minutes after connecting.",
      state: graded.length ? `${graded.length} account${graded.length === 1 ? "" : "s"} with lanes trading` : "Grading runs after connecting",
      action: "none",
    },
    {
      key: "copy",
      title: "Copy trading across your GenesisFX accounts (optional)",
      status: i.copyGroups.some((g) => g.kind === "tradelocker" && g.enabled) ? "done" : "optional",
      how: "Pick one account to lead; the others copy its trades on the same side, each sized by its own risk %. Followers stop taking their own trades while they follow.",
      action: "copy",
      actionLabel: "Open copy trading",
    },
  ];
  return finish("futures", "Futures", "Trades gold, indices and FX on your GenesisFX (TradeLocker) accounts.", steps);
}

export function cryptoGuide(i: GuideInput): Guide {
  const c = i.crypto;
  const live = i.mode === "live";
  const steps: Step[] = [
    termsStep(i.termsAccepted),
    {
      key: "server",
      title: "Server ready",
      status: i.server.cryptoEnabled && i.server.encryptionKey ? "done" : "blocked",
      how: "In Railway → Variables: AUTOTRADE_ENCRYPTION_KEY (wallet keys are encrypted with it), and CRYPTO_BOT_ENABLED must not be false. Recommended: SOLANA_RPC_URL from a paid RPC (Helius, QuickNode) so swaps land fast. Live trading also needs CRYPTO_ALLOW_LIVE=true.",
      state: [!i.server.encryptionKey && "Missing AUTOTRADE_ENCRYPTION_KEY", !i.server.cryptoEnabled && "CRYPTO_BOT_ENABLED is false", !i.server.solanaRpc && "public RPC (slower)"].filter(Boolean).join("; ") || "Ready",
      action: "none",
    },
    (() => {
      const tested = c?.lastTest && Date.now() - c.lastTest.at < 7 * 86_400_000 ? c.lastTest : null;
      const ok = Boolean(c?.feedConnected || tested?.ok);
      return {
        key: "pumpfun",
        title: "Connect pump.fun",
        status: ok ? "done" : "todo",
        how:
          "pump.fun has no account, login or official API, so there's nothing to sign up for. The bot connects through PumpPortal: a free live stream of new launches and graduations, and PumpPortal's trade API, which builds each buy or sell for the bot wallet to sign (0.5% fee). Tap Test connection: it checks the stream, builds a test trade (not signed, nothing spent), and checks the Solana RPC, Jupiter and Coinbase. Optional: PUMPPORTAL_API_KEY in Railway for real-time prices after a token graduates to PumpSwap.",
        state: c?.feedConnected
          ? `Live stream connected${c.pumpportalKey ? ", PumpSwap stream on" : ""}`
          : tested
            ? tested.ok
              ? `Connection test passed ${new Date(tested.at).toISOString().slice(0, 16).replace("T", " ")} UTC`
              : "Last connection test found a problem: tap Test connection to see it"
            : "Not tested yet",
        action: "test-crypto",
        actionLabel: "Test connection",
      } satisfies Step;
    })(),
    {
      key: "paper",
      title: "Start in paper mode",
      status: "done",
      how: "With the switch at the top on DEMO, the Crypto bot trades a paper wallet on real prices: nothing is spent. Watch it for a while before going live.",
      state: live ? "The app is in LIVE mode" : "Paper (DEMO mode)",
      action: "none",
    },
    {
      key: "wallet",
      title: "Bot wallet: create a new one and back it up",
      status: c?.wallet && c.backedUp ? "done" : live ? "todo" : "optional",
      how: "Create a NEW wallet just for the bot (or import one that holds only bot money). The key is shown once: save it, then confirm its last 6 characters. Never use your main wallet.",
      state: c?.wallet ? (c.backedUp ? "Wallet connected and backed up" : "Wallet waiting for its backup check") : live ? undefined : "Needed only for live",
      action: "crypto",
      actionLabel: "Open Crypto bot",
    },
    {
      key: "mfa",
      title: "Protect the wallet with two-factor",
      status: c?.mfa ? "done" : "optional",
      how: "Turn on two-factor so exporting or removing the wallet needs a code from your authenticator app, and verify your own wallet as the owner for withdrawals.",
      state: c?.mfa ? `Two-factor on${c.owner ? ", owner wallet verified" : ""}` : undefined,
      action: "crypto",
      actionLabel: "Open Crypto bot",
    },
    {
      key: "fund",
      title: "Fund the bot wallet (live only)",
      status: live ? (c?.wallet ? "optional" : "blocked") : "optional",
      how: "Send only the money you set aside for the bot to its address (the card shows a QR code): SOL for pump.fun trades and fees, and USDC for majors (BTC, ETH, SOL and the other blue chips trade USDC ↔ coin). Each trade is capped in size and a daily loss limit halts it.",
      action: "crypto",
      actionLabel: "Open Crypto bot",
    },
    {
      key: "on",
      title: "Turn the Crypto bot on",
      status: c?.enabled ? "done" : !i.termsAccepted ? "blocked" : "todo",
      how: "Turn it on in the Crypto bot card. Every position has a stop and a take-profit ladder; a rug check runs before each buy.",
      state: c?.enabled ? "On" : !i.termsAccepted ? "Accept the terms first" : undefined,
      action: "crypto",
      actionLabel: "Open Crypto bot",
    },
    {
      key: "playbooks",
      title: "Playbooks: what's trading",
      status: "optional",
      how:
        "Each playbook earns its way up on its own record: study (tracked only, no money), test (paper at half size), active (full size, the only stage allowed live). Majors trades 4h trend breakouts. The pump.fun playbooks (new launches, trending) are followed on every coin they would buy and go back to paper trading by themselves once that record is good enough: the pump.fun connection stays ready for it.",
      state: c?.stages ? Object.entries(c.stages).map(([k, v]) => `${k.replace("_", " ")}: ${v}`).join(" · ") : undefined,
      action: "crypto",
      actionLabel: "Open Crypto bot",
    },
  ];
  return finish("crypto", "Crypto", "Trades crypto majors and pump.fun tokens on Solana from a wallet of its own.", steps);
}

/** Post-quantum security (SEAU PostQ), shown after "Server ready" in every guide. Optional: never blocks setup. */
export function securityStep(i: GuideInput): Step {
  const p = i.server.postq;
  const t = i.server.transport;
  const parts = [
    t?.fingerprint ? `sealed transport on (key ${t.fingerprint.slice(0, 12)}…${t.source === "derived" ? ", derived" : ""})${t.required ? ", required for sensitive changes" : ", not yet required"}` : "sealed transport unavailable",
    !p?.configured ? "PostQ node off (no POSTQ_API_KEY)" : p.error ? `PostQ node error: ${p.error}` : p.lastHandshakeAt ? `PostQ node live, last handshake ${p.lastHandshakeAt.slice(11, 16)} UTC` : "PostQ node starting",
  ];
  return {
    key: "postq",
    title: "Post-quantum security (PostQ)",
    status: p?.configured && !p.error && t?.fingerprint && t.required ? "done" : "optional",
    how:
      "The app seals broker logins, wallet and two-factor actions and LIVE switches with SEAU PostQ: ML-KEM-768 (FIPS 203) inside TLS, so a recorded connection can't be decrypted later, even by a quantum computer. To finish: in PostQ (seaupostq.com → Dashboard → API keys) create a key and set POSTQ_API_KEY in Railway (this server then registers as a PostQ node, handshakes and logs security events to PostQ's audit trail); set POSTQ_TRANSPORT_KEYS (kid:base64 64-byte seed) for a dedicated transport key; once the updated app is on every phone, set POSTQ_TRANSPORT_REQUIRED=true.",
    state: parts.join(" · "),
    action: "none",
  };
}

export function buildGuides(i: GuideInput) {
  const withSecurity = (g: Guide): Guide => {
    const at = g.steps.findIndex((s) => s.key === "server");
    const steps = [...g.steps];
    steps.splice(at === -1 ? 1 : at + 1, 0, securityStep(i));
    return finish(g.bot, g.name, g.summary, steps);
  };
  return { termsAccepted: i.termsAccepted, guides: [propGuide(i), futuresGuide(i), cryptoGuide(i)].map(withSecurity) };
}
