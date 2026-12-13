// "Test connection" for the Crypto bot: pump.fun (through PumpPortal), the
// Solana RPC, Jupiter and Coinbase. Nothing is signed or spent: the trade
// check asks PumpPortal to BUILD a tiny buy for the bot wallet and throws the
// unsigned transaction away.
//
// pump.fun has no login and no official API. The bot "connects" through
// PumpPortal: a free WebSocket of new launches and graduations, and a Local
// Transaction API that builds each trade for the bot wallet to sign (0.5% fee).

import type { CryptoBotSettings } from "../../lib/db.js";
import { buildTrade } from "./pumpportal.js";
import { getSolBalance, rpcUrl } from "./rpc.js";
import { USDC_MINT, WSOL_MINT } from "./majors.js";

export interface ConnectionCheck {
  key: string;
  label: string;
  ok: boolean;
  /** Optional checks don't stop the bot; they make it faster or enable extras. */
  optional?: boolean;
  detail: string;
}

export interface FeedSnapshot {
  connected: boolean;
  lastMessageAt: number | null;
  lastError: string | null;
}

const timed = async <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000}s`)), ms))]);

/** One short-lived WebSocket to PumpPortal: connects, subscribes to launches, waits for the first message. */
async function probeFeed(timeoutMs = 10_000): Promise<{ ok: boolean; detail: string; mint?: string }> {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    let ws: WebSocket;
    const finish = (ok: boolean, detail: string, mint?: string) => {
      if (done) return;
      done = true;
      try {
        ws.close();
      } catch {
        // already closed
      }
      resolve({ ok, detail, mint });
    };
    try {
      ws = new WebSocket("wss://pumpportal.fun/api/data");
    } catch (err) {
      resolve({ ok: false, detail: err instanceof Error ? err.message : String(err) });
      return;
    }
    const t = setTimeout(() => finish(false, "connected, but no launch arrived within 10s"), timeoutMs);
    ws.addEventListener("open", () => ws.send(JSON.stringify({ method: "subscribeNewToken" })));
    ws.addEventListener("message", (ev: MessageEvent) => {
      const text = typeof ev.data === "string" ? ev.data : "";
      let mint: string | undefined;
      try {
        const m = (JSON.parse(text) as { mint?: unknown }).mint;
        mint = typeof m === "string" ? m : undefined;
      } catch {
        mint = undefined;
      }
      if (mint) {
        clearTimeout(t);
        finish(true, `live launch stream answered in ${((Date.now() - started) / 1000).toFixed(1)}s`, mint);
      }
    });
    ws.addEventListener("error", () => {
      clearTimeout(t);
      finish(false, "couldn't open the PumpPortal stream (network or PumpPortal down)");
    });
  });
}

export async function checkCryptoConnection(i: {
  settings: CryptoBotSettings;
  feed: FeedSnapshot;
  /** A mint seen on the stream recently, used to test trade building. */
  sampleMint: string | null;
  mode: "paper" | "live";
}): Promise<{ ok: boolean; checks: ConnectionCheck[] }> {
  const checks: ConnectionCheck[] = [];
  const wallet = i.settings.walletPublicKey;
  let sampleMint = i.sampleMint;

  // 1. pump.fun launch stream (PumpPortal WebSocket).
  if (i.feed.connected && i.feed.lastMessageAt && Date.now() - i.feed.lastMessageAt < 5 * 60_000) {
    checks.push({ key: "stream", label: "pump.fun live stream (PumpPortal)", ok: true, detail: `connected; last message ${Math.round((Date.now() - i.feed.lastMessageAt) / 1000)}s ago` });
  } else {
    // The bot's own feed only runs while the bot is on; probe once so the check works with it off.
    const p = await probeFeed();
    sampleMint = sampleMint ?? p.mint ?? null;
    checks.push({ key: "stream", label: "pump.fun live stream (PumpPortal)", ok: p.ok, detail: p.ok ? `${p.detail}${i.feed.connected ? "" : " (the bot opens its own stream when it's turned on)"}` : `${p.detail}${i.feed.lastError ? `; last error: ${i.feed.lastError}` : ""}` });
  }

  // 2. pump.fun trades (PumpPortal Local Transaction API): build, never sign.
  if (!sampleMint) {
    checks.push({ key: "trade", label: "pump.fun trade building (PumpPortal)", ok: false, optional: true, detail: "no recent launch to test with yet; try again in a minute" });
  } else {
    try {
      const tx = await timed(
        buildTrade({ publicKey: wallet ?? "11111111111111111111111111111111", action: "buy", mint: sampleMint, amount: 0.001, denominatedInSol: true, slippagePct: 15, priorityFeeSol: 0.0001, pool: "auto" }),
        15_000,
        "PumpPortal",
      );
      checks.push({ key: "trade", label: "pump.fun trade building (PumpPortal)", ok: tx.length > 100, detail: `built a test buy (${tx.length} bytes) for ${wallet ? "the bot wallet" : "a placeholder address"}; not signed, nothing spent` });
    } catch (err) {
      checks.push({ key: "trade", label: "pump.fun trade building (PumpPortal)", ok: false, detail: err instanceof Error ? err.message : String(err) });
    }
  }

  // 3. Solana RPC.
  const customRpc = Boolean(process.env.SOLANA_RPC_URL?.trim());
  try {
    const t0 = Date.now();
    const bal = await timed(getSolBalance(wallet ?? WSOL_MINT), 10_000, "RPC");
    const ms = Date.now() - t0;
    checks.push({
      key: "rpc",
      label: customRpc ? "Solana RPC (your SOLANA_RPC_URL)" : "Solana RPC (public endpoint)",
      ok: true,
      detail: `${ms} ms${wallet ? `; bot wallet holds ${bal.toFixed(4)} SOL` : ""}${customRpc ? "" : ". Add SOLANA_RPC_URL from Helius or QuickNode before live: the public one rate-limits and drops sends"}`,
    });
  } catch (err) {
    checks.push({ key: "rpc", label: "Solana RPC", ok: false, detail: `${err instanceof Error ? err.message : String(err)} (${new URL(rpcUrl()).host})` });
  }

  // 4. Wallet (needed for live only).
  checks.push({
    key: "wallet",
    label: "Bot wallet",
    ok: Boolean(wallet && i.settings.walletBackedUpAt),
    optional: i.mode === "paper",
    detail: !wallet ? "none yet: paper trading doesn't need one; create a new bot wallet before live" : i.settings.walletBackedUpAt ? `connected (${wallet.slice(0, 4)}…${wallet.slice(-4)}) and backed up` : "connected, but the backup check isn't done",
  });

  // 5. Faster exits after graduation (optional paid stream).
  checks.push({
    key: "pumpswap",
    label: "PumpSwap trade stream (optional)",
    ok: Boolean(process.env.PUMPPORTAL_API_KEY?.trim()),
    optional: true,
    detail: process.env.PUMPPORTAL_API_KEY?.trim() ? "PUMPPORTAL_API_KEY set: graduated tokens are priced from the live stream" : "not set: graduated tokens are priced from Jupiter every 2s instead. Add PUMPPORTAL_API_KEY (from pumpportal.fun) for real-time exits",
  });

  // 6. Jupiter (prices for exits, and majors swaps).
  try {
    const r = await fetch(`https://lite-api.jup.ag/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${WSOL_MINT}&amount=1000000&slippageBps=50`, { signal: AbortSignal.timeout(8_000) });
    const j = (await r.json().catch(() => ({}))) as { outAmount?: string };
    checks.push({ key: "jupiter", label: "Jupiter (prices, majors swaps)", ok: r.ok && Number(j.outAmount) > 0, detail: r.ok ? `1 USDC quotes ${(Number(j.outAmount) / 1e9).toFixed(5)} SOL` : `HTTP ${r.status}` });
  } catch (err) {
    checks.push({ key: "jupiter", label: "Jupiter (prices, majors swaps)", ok: false, detail: err instanceof Error ? err.message : String(err) });
  }

  // 7. Coinbase (majors candles).
  try {
    const r = await fetch("https://api.exchange.coinbase.com/products/BTC-USD/ticker", { headers: { "User-Agent": "WickBetts/1.0" }, signal: AbortSignal.timeout(8_000) });
    const j = (await r.json().catch(() => ({}))) as { price?: string };
    checks.push({ key: "coinbase", label: "Coinbase (majors candles)", ok: r.ok && Number(j.price) > 0, detail: r.ok ? `BTC $${Number(j.price).toLocaleString("en-US")}` : `HTTP ${r.status}` });
  } catch (err) {
    checks.push({ key: "coinbase", label: "Coinbase (majors candles)", ok: false, detail: err instanceof Error ? err.message : String(err) });
  }

  return { ok: checks.every((c) => c.ok || c.optional), checks };
}
