// Finds Solana wallet extensions in the browser (Phantom, MetaMask, Solflare,
// Backpack, …) through the Wallet Standard, with Phantom/Solflare's older
// injected providers as a fallback. Only used to prove which wallet the admin
// owns (signMessage); the bot's own key never touches the browser.
import { Platform } from 'react-native';

export interface BrowserWallet {
  name: string;
  icon?: string;
  /** Asks the extension to connect; returns the base58 address. */
  connect(): Promise<string>;
  /** Signs a UTF-8 message with the connected address; returns the 64-byte signature. */
  signMessage(address: string, message: string): Promise<Uint8Array>;
}

type StdWallet = {
  name: string;
  icon?: string;
  chains?: readonly string[];
  accounts?: readonly { address: string }[];
  features: Record<string, any>;
};

const found = new Map<string, BrowserWallet>();
let listening = false;

function fromStandard(w: StdWallet): BrowserWallet | null {
  const connectF = w.features['standard:connect'];
  const signF = w.features['solana:signMessage'];
  const solana = (w.chains ?? []).some((c) => c.startsWith('solana:')) || Boolean(signF);
  if (!connectF || !signF || !solana) return null;
  return {
    name: w.name,
    icon: w.icon,
    async connect() {
      const r = await connectF.connect();
      const acct = (r?.accounts ?? w.accounts ?? [])[0];
      if (!acct?.address) throw new Error(`${w.name} didn't share an address`);
      return acct.address as string;
    },
    async signMessage(address, message) {
      const account = (w.accounts ?? []).find((a) => a.address === address) ?? (w.accounts ?? [])[0];
      const [out] = await signF.signMessage({ account, message: new TextEncoder().encode(message) });
      return new Uint8Array(out.signature);
    },
  };
}

function legacy(name: string, p: any): BrowserWallet | null {
  if (!p?.connect || !p?.signMessage) return null;
  return {
    name,
    async connect() {
      const r = await p.connect();
      const pk = r?.publicKey ?? p.publicKey;
      if (!pk) throw new Error(`${name} didn't share an address`);
      return pk.toString();
    },
    async signMessage(_address, message) {
      const r = await p.signMessage(new TextEncoder().encode(message), 'utf8');
      return new Uint8Array(r?.signature ?? r);
    },
  };
}

/** Starts listening for Wallet Standard wallets (safe to call repeatedly). */
export function startWalletDiscovery(): void {
  if (Platform.OS !== 'web' || listening || typeof window === 'undefined') return;
  listening = true;
  const register = (...wallets: StdWallet[]) => {
    for (const w of wallets) {
      const bw = fromStandard(w);
      if (bw) found.set(bw.name, bw);
    }
    return () => undefined;
  };
  window.addEventListener('wallet-standard:register-wallet', ((e: CustomEvent) => {
    try {
      e.detail({ register });
    } catch {
      /* ignore a misbehaving wallet */
    }
  }) as EventListener);
  try {
    window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: { register } }));
  } catch {
    /* old browser */
  }
}

/** Wallets found so far; Phantom/Solflare legacy providers added if the standard didn't list them. */
export function browserWallets(): BrowserWallet[] {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return [];
  startWalletDiscovery();
  const w = window as any;
  const list = new Map(found);
  if (!list.has('Phantom')) {
    const p = legacy('Phantom', w.phantom?.solana ?? (w.solana?.isPhantom ? w.solana : null));
    if (p) list.set('Phantom', p);
  }
  if (!list.has('Solflare')) {
    const p = legacy('Solflare', w.solflare);
    if (p) list.set('Solflare', p);
  }
  return [...list.values()];
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return typeof btoa === 'function' ? btoa(s) : '';
}
