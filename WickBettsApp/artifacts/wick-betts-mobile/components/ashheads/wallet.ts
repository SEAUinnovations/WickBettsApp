// Browser wallets for the ASHHEADS shop (website only): Phantom and Solflare,
// through the providers they inject. WickBetts never holds the buyer's keys:
// the wallet signs, and only SOL moves, straight to the business treasury.
import { Platform } from 'react-native';

export type WalletId = 'phantom' | 'solflare';

interface Provider {
  isPhantom?: boolean;
  isSolflare?: boolean;
  publicKey?: { toString(): string } | null;
  connect(opts?: { onlyIfTrusted?: boolean }): Promise<{ publicKey: { toString(): string } } | void>;
  disconnect(): Promise<void>;
  signMessage(message: Uint8Array, display?: 'utf8'): Promise<{ signature: Uint8Array } | Uint8Array>;
  signTransaction<T>(tx: T): Promise<T>;
}

type Win = Window & { phantom?: { solana?: Provider }; solana?: Provider; solflare?: Provider };

export const WALLET_NAMES: Record<WalletId, string> = { phantom: 'Phantom', solflare: 'Solflare' };

export function provider(id: WalletId): Provider | null {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return null;
  const w = window as Win;
  if (id === 'phantom') return w.phantom?.solana ?? (w.solana?.isPhantom ? w.solana : null) ?? null;
  return w.solflare?.isSolflare ? w.solflare : null;
}

export const installedWallets = (): WalletId[] => (['phantom', 'solflare'] as WalletId[]).filter((id) => !!provider(id));

export async function connect(id: WalletId): Promise<string> {
  const p = provider(id);
  if (!p) throw new Error(`${WALLET_NAMES[id]} isn't installed in this browser`);
  const r = await p.connect();
  const key = (r && 'publicKey' in r ? r.publicKey : p.publicKey)?.toString();
  if (!key) throw new Error('The wallet did not share an address');
  return key;
}

export async function signMessage(id: WalletId, message: string): Promise<string> {
  const p = provider(id);
  if (!p) throw new Error('Wallet not connected');
  const r = await p.signMessage(new TextEncoder().encode(message), 'utf8');
  const sig = r instanceof Uint8Array ? r : r.signature;
  let bin = '';
  sig.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin); // the server accepts base64 or base58
}

/**
 * The server sends a transaction it already partly signed (asset key + mint
 * authority). The wallet adds the buyer's signature and we hand it back to the
 * server, which checks it's unchanged and sends it.
 */
export async function signServerTransaction(id: WalletId, base64: string): Promise<string> {
  const p = provider(id);
  if (!p) throw new Error('Wallet not connected');
  const { Transaction } = await import('@solana/web3.js');
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const tx = Transaction.from(bytes);
  const signed = await p.signTransaction(tx);
  const out = signed.serialize({ requireAllSignatures: true, verifySignatures: true });
  let bin = '';
  out.forEach((b: number) => (bin += String.fromCharCode(b)));
  return btoa(bin);
}

/** On a phone browser with no wallet: open this page inside the wallet app's own browser. */
export function openInWalletApp(id: WalletId): string {
  const url = typeof window !== 'undefined' ? window.location.href : 'https://wickbetts.com/ashheads';
  const ref = typeof window !== 'undefined' ? window.location.origin : 'https://wickbetts.com';
  return id === 'phantom'
    ? `https://phantom.app/ul/browse/${encodeURIComponent(url)}?ref=${encodeURIComponent(ref)}`
    : `https://solflare.com/ul/v1/browse/${encodeURIComponent(url)}?ref=${encodeURIComponent(ref)}`;
}

/** Where to buy SOL. WickBetts never sells crypto; the wallet app or exchange does, with its own checks. */
export const GET_SOL_LINKS: { label: string; url: string; note: string }[] = [
  { label: 'Buy in Phantom', url: 'https://phantom.com/learn/guides/how-to-buy-solana', note: 'Open Phantom, tap Buy, choose SOL.' },
  { label: 'Buy in Solflare', url: 'https://solflare.com/buy-crypto/', note: 'Open Solflare, tap Buy, choose SOL.' },
  { label: 'Coinbase', url: 'https://www.coinbase.com/how-to-buy/solana', note: 'Buy SOL, then send it to your wallet address.' },
  { label: 'Kraken', url: 'https://www.kraken.com/learn/buy-solana-sol', note: 'Buy SOL, then withdraw it to your wallet address.' },
];
