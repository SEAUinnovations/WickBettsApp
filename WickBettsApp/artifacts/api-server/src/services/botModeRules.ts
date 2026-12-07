// Pure rules for the DEMO ↔ LIVE switch (see botMode.ts).

export type BotMode = "demo" | "live";

export interface SideReadiness {
  ready: boolean;
  reason: string | null;
}

/** What LIVE would mean for each side, given what's configured. Pure. */
export function liveReadiness(i: {
  futuresAllowLive: boolean;
  liveAccounts: number;
  cryptoAllowLive: boolean;
  walletConnected: boolean;
}): { futures: SideReadiness; crypto: SideReadiness; anyReady: boolean } {
  const futures: SideReadiness = !i.liveAccounts
    ? { ready: false, reason: "no live GenesisFX account connected" }
    : !i.futuresAllowLive
      ? { ready: false, reason: "AUTOTRADE_ALLOW_LIVE=true isn't set in Railway" }
      : { ready: true, reason: null };
  const crypto: SideReadiness = !i.walletConnected
    ? { ready: false, reason: "no bot wallet connected" }
    : !i.cryptoAllowLive
      ? { ready: false, reason: "CRYPTO_ALLOW_LIVE=true isn't set in Railway" }
      : { ready: true, reason: null };
  return { futures, crypto, anyReady: futures.ready || crypto.ready };
}

/** Which GenesisFX accounts trade in a mode. */
export const accountTradesIn = (environment: string, mode: BotMode) => (mode === "live" ? environment === "live" : environment === "demo");
