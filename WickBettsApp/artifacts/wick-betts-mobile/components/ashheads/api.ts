// ASHHEADS: API types and helpers (routes/ashheads.ts on the server).
import { API_BASE } from '@/lib/apiUrl';

export type SlotKey = 'background' | 'body' | 'outfit' | 'scarf' | 'chain' | 'head' | 'eyes' | 'lids' | 'nose' | 'lips' | 'bandana';
export type Traits = Partial<Record<SlotKey, string | null>>;
export type Rarity = 'common' | 'uncommon' | 'rare' | 'legendary';

export interface LayerOption {
  key: string;
  name: string;
  rarity: Rarity;
  kind: string | null;
  hasScarf: boolean;
  maxSupply: number | null;
  soldOut: boolean;
}

export interface CatalogSlot { key: SlotKey; label: string; optional: boolean; options: LayerOption[] }

export interface Shop {
  open: boolean;
  network: 'mainnet' | 'devnet' | 'testnet' | 'custom';
  supplyCap: number;
  remaining: number;
  minted: number;
  prices: { randomUsd: number; customUsd: number };
  royaltyPct: number;
  catalog: { canvas: number; slots: CatalogSlot[] };
}

export interface Media { image: string; imageNoBg: string; preview: string; glb: string; vrm: string; license: string }

export interface Checkout {
  id: string;
  kind: 'random' | 'custom';
  status: 'reserved' | 'building' | 'minted' | 'expired';
  number: number | null;
  name: string | null;
  traits: Traits | null;
  attributes: { trait_type: string; value: string }[] | null;
  priceUsd: number;
  priceSol: number | null;
  buyerWallet: string | null;
  assetAddress: string | null;
  txSignature: string | null;
  media: Media | null;
  reservedUntil: string;
  mintedAt: string | null;
  error: string | null;
}

export type BuildResult =
  | { needSol: true; wallet: string; balanceSol: number; priceSol: number; shortSol: number; ashhead: Checkout }
  | { needSol: false; transaction: string; priceSol: number; solUsd: number; ashhead: Checkout; expiresAt: string };

export interface HeldAshhead {
  asset: string;
  name: string;
  traits: Traits;
  attributes: { trait_type: string; value: string }[];
  media: Media | null;
  owner: string;
}

export interface Holdings { wallets: { address: string; linkedAt: string }[]; ashheads: HeldAshhead[]; display: string | null }

export interface PaletteColor { key: string; hex: string }

/** An ASHHEAD as a Bot World character (server: services/ashheads/botLook.ts). */
export interface LookBot {
  asset: string;
  name: string;
  image: string | null;
  displayed: boolean;
  bot: {
    face: string; eyes: 'wide' | 'pool' | 'bloodshot'; iris: string; mouth: 'zipper' | 'teeth' | 'gold'; shirt: string;
    bag: string | null; beanie: string | null; pants: string; headW?: number; puffer?: { yoke: string; patch: string }; sparkle?: boolean;
  };
}

export interface Look {
  palette: PaletteColor[];
  plain: { head: string; top: string };
  ashhead: { asset: string; name: string; traits: Traits; image: string | null } | null;
  /** Every ASHHEAD the member holds, displayed one first (empty for free bots). */
  bots?: LookBot[];
}

/** Tells Bot World to reload the member's look after colors or the displayed ASHHEAD change. */
type LookListener = () => void;
const lookListeners = new Set<LookListener>();
export const lookBus = {
  emit: () => lookListeners.forEach((l) => l()),
  on: (l: LookListener) => {
    lookListeners.add(l);
    return () => {
      lookListeners.delete(l);
    };
  },
};

export const SLOT_ORDER: SlotKey[] = ['background', 'body', 'outfit', 'scarf', 'chain', 'head', 'eyes', 'lids', 'nose', 'lips', 'bandana'];

export const layerUrl = (size: 'preview' | 'thumb', slot: string, key: string) => `${API_BASE}/ashheads/layers/${size}/${slot}/${key}.webp`;

/** Same rules as the server (services/ashheads/catalog.ts slotAllowed). */
export function slotAllowed(slot: SlotKey, traits: Traits, slots: CatalogSlot[]): boolean {
  const opt = (s: SlotKey) => slots.find((x) => x.key === s)?.options.find((o) => o.key === traits[s]);
  if ((slot === 'outfit' || slot === 'scarf') && opt('body')?.kind === 'shirt') return false;
  if (slot === 'scarf' && opt('outfit')?.hasScarf) return false;
  return true;
}

/** Drops layers the rules no longer allow (e.g. after switching to a shirt). */
export function tidy(traits: Traits, slots: CatalogSlot[]): Traits {
  const out: Traits = { ...traits };
  for (const s of SLOT_ORDER) if (out[s] && !slotAllowed(s, out, slots)) out[s] = null;
  return out;
}

export const RARITY_COLOR: Record<Rarity, string> = { common: '#A1A1AA', uncommon: '#22C55E', rare: '#3B82F6', legendary: '#F59E0B' };

export const shortAddr = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
export const sol = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${n.toLocaleString('en-US', { maximumFractionDigits: 4 })} SOL`);
