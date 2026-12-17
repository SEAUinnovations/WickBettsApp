// Member bots: API types and a small fetch hook (routes/members.ts on the server).
import { useCallback } from 'react';
import { Platform } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { useAuth } from '@/context/AuthContext';
import { API_BASE } from '@/lib/apiUrl';

export interface ChecklistItem { key: string; label: string }

export interface MemberStrategy {
  id: string;
  name: string;
  origin: 'custom' | 'template' | 'ai';
  templateId: string | null;
  rules: Record<string, unknown>;
  status: 'draft' | 'adopted' | 'archived';
  adoptedAt: string | null;
  lastBacktest: Backtest | null;
  sourceText: string | null;
  checklist: ChecklistItem[];
  valid: boolean;
  placements?: Placement[];
  /** The bot it's attached under (Build your bot dock). */
  bot?: 'stocks' | 'options' | 'futures' | 'crypto' | null;
  /** Demo (paper) training toward a live bot. */
  training?: Training;
}

export interface Training {
  closed: number;
  wins: number;
  winRate: number | null;
  pnlUsd: number;
  profitFactor: number | null;
  ready: boolean;
  next: string;
}

export interface Placement { id: string; strategyId: string; symbol: string; enabled: boolean }

export interface Backtest {
  symbol: string;
  at: string;
  trades: number;
  from: number | null;
  to: number | null;
  stats: { trades: number; winRate: number; avgR: number; profitFactor: number | null; maxDrawdownR: number; score: number };
  recent: { t: number; side: 'buy' | 'sell'; r: number; outcome: string }[];
}

export interface Template {
  id: string;
  title: string;
  description: string;
  gradedSymbol: string;
  playbook: string;
  /** High-level strategy name and a plain-English line (server: members/training.ts strategyFamily). */
  family?: string;
  blurb?: string;
  stats: { trades?: number; winRate?: number; avgR?: number; profitFactor?: number | null } | null;
  checklist: ChecklistItem[];
  publishedAt: string;
}

export interface MemberOrder {
  id: string;
  symbol: string;
  side: 'buy' | 'sell';
  entry: number;
  stop: number;
  target: number | null;
  quantity: number;
  riskUsd: number;
  preview: { label: string; value: number | string }[];
  reason: string;
  status: 'pending' | 'open' | 'closed' | 'rejected' | 'expired' | 'stale';
  expiresAt: string;
  fillPrice: number | null;
  currentStop: number | null;
  exitPrice: number | null;
  exitReason: string | null;
  pnlUsd: number | null;
  createdAt: string;
  closedAt: string | null;
}

export interface CreditPack { id: string; credits: number; usdCents: number }

type SubView = { plan: string; status: string; renewsAt: string | null; cancelAtPeriodEnd: boolean };

/** Auto Trader access (server: lib/autotraderAccess.ts). The Auto Trader subscription (with or without a base plan), or admin. */
export type MemberAccess =
  | { access: true; via: 'admin' | 'subscription'; plan: string | null; status: string | null; renewsAt: string | null; cancelAtPeriodEnd: boolean; base: SubView | null; addon: SubView | null }
  | { access: false; reason: 'no_addon' | 'lapsed'; plan: string | null; status: string | null; base: SubView | null; addon: SubView | null };

export interface MemberMe {
  access: MemberAccess;
  enabled: boolean;
  mode: 'paper';
  approvalRequired: true;
  profile: { markets: string[]; experience: string | null; riskLevel: string | null; paperBalance: number; paperStartBalance: number } | null;
  agreement: { accepted: boolean; version: string };
  ready: boolean;
  credits: number;
  /** Credits bought or granted in total (the meter's full mark). */
  creditsFunded?: number;
  pricing: { packs: CreditPack[]; costs: { create: number; edit: number } };
  aiBuilder: boolean;
  pendingOrders: number;
  openPositions: number;
  /** GenesisFX signup with the WickBetts affiliate code, for when a bot qualifies for live. */
  broker?: { name: string; platform: string; server: string; signupUrl: string; affiliateDisclosure: string };
}

/** Auto Trader price tiers (server: lib/autotraderPricing.ts). The discount stops at Signals. */
export type AutotraderTier = 'standalone' | 'membership' | 'signals';
export type BillingInterval = 'month' | 'year';
type TierPrice = { unitAmount: number; currency: string; interval: string };
export interface AddonPrices {
  ready: boolean;
  autotrader: TierPrice | null;
  tiers?: Record<AutotraderTier, Record<BillingInterval, TierPrice>>;
  trialDays?: number;
}

/** Which Auto Trader price a member pays, from their base plan. Mentorship pays the Signals price. */
export function tierForBasePlan(plan: string | null | undefined): AutotraderTier {
  if (plan === 'signals' || plan === 'mentorship') return 'signals';
  if (plan === 'membership') return 'membership';
  return 'standalone';
}

export const TIER_LABEL: Record<AutotraderTier, string> = {
  standalone: 'Without a plan',
  membership: 'With Membership',
  signals: 'With Signals or Mentorship',
};

export class ApiError extends Error {
  errors: string[];
  status: number;
  constructor(message: string, status: number, errors: string[] = []) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

export function useMemberApi() {
  const { getToken } = useAuth();
  return useCallback(
    async <T,>(path: string, method = 'GET', body?: unknown): Promise<T> => {
      const token = await getToken();
      const res = await fetch(`${API_BASE}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as T & { error?: string; errors?: string[] };
      if (!res.ok) throw new ApiError(json.error ?? `Request failed (${res.status})`, res.status, json.errors ?? []);
      return json;
    },
    [getToken],
  );
}

/** Opens Stripe checkout: full-page redirect on web (popup blockers), in-app browser on native. */
export async function openCheckout(url: string): Promise<void> {
  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined') window.location.href = url;
    return;
  }
  await WebBrowser.openBrowserAsync(url);
}

export const usd = (n: number | null | undefined, signed = false) => {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const s = `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return signed ? `${n >= 0 ? '+' : '−'}${s}` : n < 0 ? `−${s}` : s;
};

export const SIMULATED_NOTE =
  'Simulated (hypothetical) results have inherent limitations: they do not represent actual trading and are designed with the benefit of hindsight. No account will necessarily achieve similar results.';

/** "$29/mo" from Stripe's price, or null when it isn't set up. */
export function formatAddonPrice(p: { unitAmount: number; currency: string; interval: string | null } | null): string | null {
  if (!p) return null;
  const amount = p.unitAmount / 100;
  const money = p.currency.toLowerCase() === 'usd' ? `$${amount % 1 ? amount.toFixed(2) : amount}` : `${amount} ${p.currency.toUpperCase()}`;
  return `${money}${p.interval === 'year' ? '/yr' : p.interval === 'month' ? '/mo' : ''}`;
}
