// The Auto Trader: one place for a member's bot. It mirrors the admin console:
// Bot World on top (their own bots: a plain free bot, or one character per
// ASHHEAD they hold), then what they need next:
//   1. a base plan (Membership $50, Signals or Mentorship)
//   2. the Auto Trader add-on (its own monthly price; AI-builder credits extra)
//   3. setup + the member agreement
//   4. the bot: approvals, strategies, credits, its look
// The server enforces all of it (lib/autotraderAccess.ts); this screen explains it.
// Paper trading only; every order waits for the member. The admin console is separate.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as WebBrowser from 'expo-web-browser';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { useAuth, type Plan } from '@/context/AuthContext';
import { Btn, Chips, Metric, s as ui, GREEN } from '@/components/autotrade/shared';
import { ManageBillingButton } from '@/components/Billing';
import {
  ApiError,
  formatAddonPrice,
  tierForBasePlan,
  TIER_LABEL,
  type AddonPrices,
  type AutotraderTier,
  type BillingInterval,
  openCheckout,
  SIMULATED_NOTE,
  usd,
  useMemberApi,
  type MemberAccess,
  type MemberMe,
  type MemberOrder,
  type MemberStrategy,
  type Template,
  type CreditPack,
} from '@/components/members/api';
import { BotLookCard } from '@/components/ashheads/BotLook';
import { DataFeedCard } from '@/components/members/DataFeedCard';
import { BotWorld } from '@/components/autotrade/world3d/BotWorld';
import { useMemberWorld } from '@/components/members/memberWorld';
import { useActive } from '@/hooks/useActive';

type Tab = 'orders' | 'strategies' | 'credits';
const MARKETS = ['stocks', 'options', 'futures', 'crypto'] as const;

const FEATURES: { icon: React.ComponentProps<typeof Ionicons>['name']; title: string; body: string }[] = [
  { icon: 'shield-checkmark-outline', title: 'Every order has a stop', body: 'A stop loss on every entry, and you see the entry, stop and target before you approve.' },
  { icon: 'analytics-outline', title: 'The WickBetts playbook', body: 'Start from strategies WickBetts has tested, or build your own from blocks or plain words.' },
  { icon: 'hand-left-outline', title: 'You approve every order', body: 'Your bot proposes; nothing is placed until you tap Approve.' },
  { icon: 'planet-outline', title: 'Your bot in Bot World', body: 'Watch it work in town. Hold an ASHHEAD and it walks in as your bot.' },
];

const BASE_PLANS: { plan: Plan; label: string; price: string; tier: AutotraderTier }[] = [
  { plan: 'membership', label: 'Membership', price: '$50/mo', tier: 'membership' },
  { plan: 'signals', label: 'Signals', price: '$250/mo', tier: 'signals' },
  { plan: 'mentorship', label: 'Mentorship', price: '$500/mo', tier: 'signals' },
];

export default function AutoTraderHub() {
  const active = useActive();
  const router = useRouter();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const api = useMemberApi();
  const params = useLocalSearchParams<{ credits?: string; checkout?: string; app?: string }>();
  const [me, setMe] = useState<MemberMe | null>(null);
  const [tab, setTab] = useState<Tab>(params.credits ? 'credits' : 'orders');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [checkoutReady, setCheckoutReady] = useState(true);
  const [prices, setPrices] = useState<AddonPrices | null>(null);
  const isAdmin = user?.role === 'admin';
  const world = useMemberWorld(api, me);

  const loadMe = useCallback(async () => {
    try {
      setMe(await api<MemberMe>('/members/me'));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load your Auto Trader');
    } finally {
      setLoading(false);
    }
  }, [api]);

  // On every visit (coming back from Stripe lands here): sync the subscription from Stripe, then reload.
  useFocusEffect(
    useCallback(() => {
      if (!user) return;
      void api<{ checkoutReady: boolean }>('/auth/autotrader-access')
        .then((r) => setCheckoutReady(r.checkoutReady))
        .catch(() => undefined)
        .finally(() => void loadMe());
      void api<AddonPrices>('/stripe/addon-price')
        .then(setPrices)
        .catch(() => undefined);
    }, [api, user, loadMe]),
  );

  useEffect(() => {
    if (!active) return; // paused while not visible
    if (!user) return;
    const id = setInterval(() => void loadMe(), 30_000);
    return () => clearInterval(id);
  }, [user, loadMe, active]);

  const access = me?.access ?? null;
  const unlocked = !!access?.access;
  const justPaid = params.checkout === 'success';
  const confirming = usePaymentConfirm(justPaid, unlocked, api, loadMe);
  const handBack = Platform.OS === 'web' && params.app === '1';

  // Opened from the phone app's checkout or billing window: send the member
  // back to the app, which closes that window on this screen.
  useEffect(() => {
    if (!handBack || typeof window === 'undefined') return;
    window.location.href = appReturnLink(params.checkout);
  }, [handBack, params.checkout]);

  return (
    <View style={[styles.root, { backgroundColor: colors.background, paddingTop: insets.top }]}>
      <View style={[styles.headerRow, styles.column]}>
        <Pressable onPress={() => (router.canGoBack() ? router.back() : router.replace('/(tabs)'))} style={styles.back} accessibilityRole="button" accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={21} color={colors.foreground} />
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text style={[styles.eyebrow, { color: colors.mutedForeground }]}>WICKBETTS · PAPER TRADING</Text>
          <Text style={[styles.title, { color: colors.foreground }]}>Auto Trader</Text>
        </View>
        {me ? <Tag tone={unlocked ? (me.ready ? 'green' : 'orange') : 'muted'}>{unlocked ? (me.ready ? 'ON' : 'SETUP') : 'LOCKED'}</Tag> : null}
      </View>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={[styles.column, { padding: 16, paddingBottom: 60 + insets.bottom }]} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
        {loading && !me ? <HubSkeleton /> : null}
        {error ? <Text style={[ui.error, { color: colors.destructive }]}>{error}</Text> : null}
        {handBack ? <HandBackCard checkout={params.checkout} /> : null}
        {me ? (
          <>
            {justPaid && unlocked ? <WelcomeCard ready={me.ready} /> : null}
            <BotWorld member data={world.data} api={world.api} />

            {isAdmin ? (
              <Card style={{ marginBottom: 12 }} onPress={() => router.push('/admin/autotrade')}>
                <View style={ui.rowBetween}>
                  <Text style={[ui.cardTitle, { color: colors.foreground }]}>Admin console</Text>
                  <Ionicons name="chevron-forward" size={16} color={colors.mutedForeground} />
                </View>
                <Text style={[ui.small, { color: colors.mutedForeground }]}>Your own automated bots, accounts and the full Bot World live in the admin auto-trader.</Text>
              </Card>
            ) : null}

            {!unlocked && access && !access.access ? (
              <Paywall access={access} checkoutReady={checkoutReady && prices?.ready !== false} prices={prices} returned={params.checkout === 'success' ? confirming : params.checkout === 'cancelled' ? 'cancelled' : null} onRefresh={loadMe} />
            ) : null}

            {unlocked ? (
              <>
                <Card>
                  <View style={styles.metrics}>
                    <Metric label="Paper balance" value={usd(me.profile?.paperBalance ?? null)} />
                    <Metric label="To approve" value={String(me.pendingOrders)} tone={me.pendingOrders ? 'good' : undefined} />
                    <Metric label="Open" value={String(me.openPositions)} />
                    <Metric label="Credits" value={String(me.credits)} />
                  </View>
                  <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 8 }]}>
                    Your bot proposes orders from the strategies you adopt. Nothing is placed until you approve it. Paper trading only.
                  </Text>
                  {!me.enabled ? <Text style={ui.warn}>Member bots are paused right now; proposals resume when they're back on.</Text> : null}
                </Card>
                {!me.ready ? <Setup me={me} onDone={loadMe} /> : null}
                <BotLookCard />
                <View style={{ marginTop: 14 }}>
                  <Chips options={['orders', 'strategies', 'credits'] as const} value={tab} onChange={setTab}
                    labels={{ orders: `Orders${me.pendingOrders ? ` (${me.pendingOrders})` : ''}`, strategies: 'Strategies', credits: 'Credits' }} />
                </View>
                {tab === 'orders' ? <Orders onChange={loadMe} /> : null}
                {tab === 'strategies' ? <Strategies me={me} onChange={loadMe} /> : null}
                {tab === 'credits' ? <Credits me={me} justBought={params.credits === 'success'} onChange={loadMe} /> : null}
                {access?.access && access.via === 'subscription' ? <AddonBilling access={access} onChange={loadMe} /> : null}
              </>
            ) : null}
            {me.broker && !isAdmin ? <BrokerSignup broker={me.broker} /> : null}
            {!isAdmin ? <MemberRobinhood /> : null}
            {/* Their own live data key (we can't resell exchange data). */}
            <DataFeedCard />
            <Text style={[styles.fine, { color: colors.mutedForeground, textAlign: 'center', marginTop: 16 }]}>
              Trading involves risk of loss. The Auto Trader is software that follows the rules you adopt; it is not financial advice and returns aren't guaranteed.
            </Text>
          </>
        ) : null}
      </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

/** Placeholder blocks while the Auto Trader loads, so the page doesn't sit blank. */
function HubSkeleton() {
  const colors = useColors();
  return (
    <View accessibilityLabel="Loading your Auto Trader" style={{ gap: 12 }}>
      {[180, 120, 220].map((h, i) => (
        <View key={i} style={{ height: h, borderRadius: 14, backgroundColor: colors.secondary, opacity: 0.6 }} />
      ))}
    </View>
  );
}

// ── Coming back from Stripe ────────────────────────────────────────────────

type Confirming = 'waiting' | 'slow' | 'done';

/**
 * After a paid checkout the webhook usually lands within seconds. Until the
 * Auto Trader unlocks, sync with Stripe and reload every 2 s, for up to 30 s.
 */
function usePaymentConfirm(justPaid: boolean, unlocked: boolean, api: ReturnType<typeof useMemberApi>, reload: () => Promise<void>): Confirming {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!justPaid || unlocked) return;
    const started = Date.now();
    const id = setInterval(() => {
      if (Date.now() - started > 30_000) {
        setSlow(true);
        clearInterval(id);
        return;
      }
      void api('/auth/autotrader-access').catch(() => undefined).finally(() => void reload());
    }, 2_000);
    return () => clearInterval(id);
  }, [justPaid, unlocked, api, reload]);
  return unlocked ? 'done' : slow ? 'slow' : 'waiting';
}

/** The phone app's link to this screen, with the checkout result. */
function appReturnLink(checkout?: string): string {
  return `wick-betts-mobile://autotrader${checkout === 'success' || checkout === 'cancelled' ? `?checkout=${checkout}` : ''}`;
}

function HandBackCard({ checkout }: { checkout?: string }) {
  const colors = useColors();
  return (
    <Card style={{ marginBottom: 12 }}>
      <Text style={[ui.cardTitle, { color: colors.foreground }]}>{checkout === 'success' ? 'Payment received' : 'Back to the app'}</Text>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>If the WickBetts app didn't open by itself, tap below.</Text>
      <View style={ui.btnRow}>
        <Btn label="Open the WickBetts app" icon="phone-portrait-outline" tone="go" onPress={() => { if (typeof window !== 'undefined') window.location.href = appReturnLink(checkout); }} />
      </View>
    </Card>
  );
}

function WelcomeCard({ ready }: { ready: boolean }) {
  const colors = useColors();
  return (
    <Card style={{ marginBottom: 12, borderColor: GREEN, borderWidth: 1 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Ionicons name="checkmark-circle" size={22} color={GREEN} />
        <Text style={[ui.cardTitle, { color: colors.foreground, flex: 1 }]}>You're in. The Auto Trader is unlocked.</Text>
      </View>
      <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 4 }]}>
        {ready ? 'Pick a strategy under Strategies and your bot starts proposing paper trades.' : 'Finish the short setup below: your markets, your risk level and the member agreement. Then pick a strategy.'}
      </Text>
    </Card>
  );
}

// ── Paywall: the Auto Trader, priced by the member's plan ─────────────────

/** "$99/mo" for a tier and interval, or null when prices aren't loaded. */
function tierPrice(prices: AddonPrices | null, tier: AutotraderTier, interval: BillingInterval): string | null {
  const p = prices?.tiers?.[tier]?.[interval];
  return p ? formatAddonPrice(p) : null;
}

/** "$198" saved by paying yearly instead of 12 months, or null. */
function yearlySaving(prices: AddonPrices | null, tier: AutotraderTier): string | null {
  const m = prices?.tiers?.[tier]?.month;
  const y = prices?.tiers?.[tier]?.year;
  if (!m || !y || m.currency !== y.currency) return null;
  const saved = m.unitAmount * 12 - y.unitAmount;
  if (saved <= 0) return null;
  return formatAddonPrice({ unitAmount: saved, currency: y.currency, interval: null });
}

/** The buy button: says exactly what happens, e.g. "Start 14-day free trial, then $99/mo". */
function buyLabel(lapsed: boolean, trialDays: number, price: string | null): string {
  if (lapsed) return price ? `Restart the Auto Trader · ${price}` : 'Restart the Auto Trader';
  if (trialDays) return price ? `Start ${trialDays}-day free trial, then ${price}` : `Start ${trialDays}-day free trial`;
  return price ? `Start the Auto Trader · ${price}` : 'Start the Auto Trader';
}

function Paywall({ access, checkoutReady, prices, returned, onRefresh }: {
  access: Extract<MemberAccess, { access: false }>; checkoutReady: boolean; prices: AddonPrices | null;
  returned: Confirming | 'cancelled' | null; onRefresh: () => void;
}) {
  const colors = useColors();
  const { startCheckout } = useAuth();
  const [busy, setBusy] = useState<Plan | null>(null);
  const [msg, setMsg] = useState('');
  const [billing, setBilling] = useState<BillingInterval>('month');
  const [allPrices, setAllPrices] = useState(false);
  const router = useRouter();
  const tier = tierForBasePlan(access.base?.plan);
  const paymentProblem = access.reason === 'lapsed' && (access.status === 'past_due' || access.status === 'unpaid');
  const firstTime = access.reason === 'no_addon' && !access.addon;
  const trialDays = firstTime ? prices?.trialDays ?? 0 : 0;
  const myPrice = tierPrice(prices, tier, billing);
  const yearSaving = yearlySaving(prices, tier);

  const buy = async (plan: Plan) => {
    setMsg('');
    setBusy(plan);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    try {
      await startCheckout(plan, plan === 'autotrader' ? { interval: billing } : undefined);
      onRefresh();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not start checkout. Please try again.');
    } finally {
      setBusy(null);
    }
  };

  const headline = access.reason === 'no_addon' ? 'Put your bot to work.' : paymentProblem ? 'Your Auto Trader payment didn\'t go through.' : 'Your Auto Trader has paused.';
  const sub =
    access.reason === 'no_addon'
      ? access.base
        ? `Your ${access.base.plan} plan gets the Auto Trader at the ${tier === 'signals' ? 'Signals' : 'Membership'} price.`
        : 'Start the Auto Trader on its own, or pay less with a WickBetts plan.'
      : paymentProblem
        ? 'Update your card and your bot picks back up where it left off.'
        : 'Restart it any time; your strategies and settings are kept.';

  return (
    <Card style={{ marginBottom: 12 }}>
      <Text style={[styles.paywallTitle, { color: colors.foreground }]}>{headline}</Text>
      <Text style={[ui.small, { color: colors.mutedForeground, fontSize: 13, lineHeight: 19 }]}>{sub}</Text>
      {returned === 'waiting' ? (
        <View style={[styles.notice, { borderColor: GREEN }]}>
          <ActivityIndicator color={GREEN} size="small" />
          <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>Payment received. Confirming with Stripe; this usually takes a few seconds.</Text>
        </View>
      ) : returned === 'slow' ? (
        <View style={[styles.notice, { borderColor: colors.border }]}>
          <Ionicons name="time-outline" size={18} color={colors.mutedForeground} />
          <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>Stripe is taking longer than usual. Your payment is safe; this page unlocks as soon as it confirms.</Text>
          <Btn label="Check again" icon="refresh-outline" onPress={onRefresh} />
        </View>
      ) : returned === 'cancelled' ? (
        <View style={[styles.notice, { borderColor: colors.border }]}>
          <Ionicons name="information-circle-outline" size={18} color={colors.mutedForeground} />
          <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>Checkout cancelled. No charge was made; start again whenever you're ready.</Text>
        </View>
      ) : null}

      <View style={[styles.priceCard, { borderColor: colors.primary }]}>
        <Text style={[ui.section, { color: colors.mutedForeground, marginTop: 0 }]}>YOUR PRICE · {TIER_LABEL[tier].toUpperCase()}</Text>
        <Text style={[styles.bigPrice, { color: colors.foreground }]} numberOfLines={1} adjustsFontSizeToFit>{myPrice ?? '—'}</Text>
        <Chips options={['month', 'year'] as const} value={billing} onChange={setBilling}
          labels={{ month: 'Monthly', year: yearSaving ? `Yearly · save ${yearSaving}` : 'Yearly' }} />
      </View>
      <Pressable onPress={() => setAllPrices((v) => !v)} style={styles.disclosure} accessibilityRole="button" accessibilityState={{ expanded: allPrices }}>
        <Text style={[ui.small, { color: colors.primary }]}>{allPrices ? 'Hide other prices' : 'See all prices'}</Text>
        <Ionicons name={allPrices ? 'chevron-up' : 'chevron-down'} size={14} color={colors.primary} />
      </Pressable>
      {allPrices
        ? (['standalone', 'membership', 'signals'] as const).map((t) => (
            <View key={t} style={[styles.priceRow, { borderColor: t === tier ? colors.primary : colors.border }]}>
              <Text style={[styles.featureTitle, { color: t === tier ? colors.foreground : colors.mutedForeground, flex: 1 }]} numberOfLines={1}>
                {TIER_LABEL[t]}{t === tier ? ' · you' : ''}
              </Text>
              <Text style={[styles.featureTitle, { color: t === tier ? colors.primary : colors.mutedForeground }]}>{tierPrice(prices, t, billing) ?? '—'}</Text>
            </View>
          ))
        : null}
      {trialDays ? (
        <Text style={[ui.small, { color: GREEN, marginTop: 6 }]}>
          First {trialDays} days free. Test your bot on paper before you pay; cancel before day {trialDays} and you're not charged.
        </Text>
      ) : null}
      <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 4 }]}>
        Bots trade paper money first and only qualify for live trading after they pass their test. Credits for the AI strategy builder are bought separately.
      </Text>

      <View style={{ marginTop: 12, gap: 8 }}>
        {paymentProblem ? (
          <ManageBillingButton />
        ) : checkoutReady ? (
          <>
            <View style={ui.btnRow}>
              <Btn
                label={busy === 'autotrader' ? 'Opening secure checkout…' : buyLabel(access.reason === 'lapsed', trialDays, myPrice)}
                icon="flash-outline" tone="go" onPress={() => void buy('autotrader')} disabled={busy !== null} />
            </View>
            {!access.base ? (
              <>
                <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 4 }]}>Or save with a plan first</Text>
                <View style={ui.btnRow}>
                  {BASE_PLANS.map((p) => (
                    <Btn key={p.plan} label={busy === p.plan ? 'Opening…' : `${p.label} ${p.price} → Auto Trader ${tierPrice(prices, p.tier, billing) ?? ''}`.trim()} icon="card-outline" onPress={() => void buy(p.plan)} disabled={busy !== null} />
                  ))}
                </View>
                <Text style={[ui.small, { color: colors.mutedForeground }]}>Come back here after that checkout to start the Auto Trader at the lower price.</Text>
              </>
            ) : null}
          </>
        ) : (
          <Text style={[ui.small, { color: colors.mutedForeground }]}>Auto Trader checkout isn't switched on in this environment yet.</Text>
        )}
        {msg ? <Text style={[ui.error, { color: colors.destructive }]}>{msg}</Text> : null}
        <Text style={[styles.fine, { color: colors.mutedForeground }]}>
          Secure checkout by Stripe. {trialDays ? `No charge for ${trialDays} days; ` : ''}cancel any time from this page. Trading involves risk of loss and the bot can lose money.{' '}
          <Text style={{ color: colors.primary }} onPress={() => router.push('/legal')} accessibilityRole="link">Terms and risk disclosure</Text>
        </Text>
      </View>

      <Text style={[ui.section, { color: colors.mutedForeground }]}>WHAT'S INCLUDED</Text>
      {FEATURES.map((f) => (
        <View key={f.title} style={styles.featureRow}>
          <Ionicons name={f.icon} size={20} color={colors.primary} />
          <View style={{ flex: 1 }}>
            <Text style={[styles.featureTitle, { color: colors.foreground }]}>{f.title}</Text>
            <Text style={[ui.small, { color: colors.mutedForeground }]}>{f.body}</Text>
          </View>
        </View>
      ))}

    </Card>
  );
}

/** Where to open a GenesisFX account (WickBetts affiliate link), for when a bot qualifies for live. */
/**
 * The member's own Robinhood sign-in (stored apart from everyone else's): paste-back flow, since
 * Robinhood only sends approved apps back automatically. Sign-in only: nothing here places orders.
 */
function MemberRobinhood() {
  const colors = useColors();
  const api = useMemberApi();
  const [st, setSt] = useState<{ connected: boolean; connectedAt: string | null; lastError: string | null } | null>(null);
  const [off, setOff] = useState(false);
  const [paste, setPaste] = useState<{ url: string; msg: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<{ connected: boolean; connectedAt: string | null; lastError: string | null }>('/member/robinhood').then(setSt).catch((e) => { if ((e as { status?: number }).status === 403) setOff(true); }), [api]);
  useEffect(() => { void load(); }, [load]);
  const finish = async (url: string) => {
    setBusy(true);
    try {
      await api('/member/robinhood/connect/paste', 'POST', { url });
      setPaste(null);
      await load();
    } catch (e) {
      setPaste({ url, msg: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  if (off || !st) return null;
  return (
    <Card style={{ marginTop: 12 }}>
      <Text style={[ui.cardTitle, { color: colors.foreground }]}>Robinhood</Text>
      <Text style={[ui.small, { color: st.connected ? GREEN : colors.mutedForeground }]}>
        {st.connected ? `Connected${st.connectedAt ? ` since ${new Date(st.connectedAt).toLocaleDateString()}` : ''}` : st.lastError ? `Not connected · ${st.lastError}` : 'Not connected'}
      </Text>
      {st.connected ? (
        <Pressable disabled={busy} onPress={() => { setBusy(true); void api('/member/robinhood/disconnect', 'POST').then(load).finally(() => setBusy(false)); }} style={{ marginTop: 6 }}>
          <Text style={{ color: colors.destructive, fontSize: 12 }}>Disconnect</Text>
        </Pressable>
      ) : paste ? (
        <View style={{ gap: 6, marginTop: 6 }}>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>
            Sign in and approve in the Robinhood window. It then lands on a localhost page that won't load: that's expected. Copy that page's full address (http://localhost:8976/callback?code=…), come back and tap Paste & finish. First time? Robinhood opens your Agentic account first.
          </Text>
          <TextInput value={paste.url} onChangeText={(v) => { setPaste({ ...paste, url: v }); if (/[?&]code=[^&\s]+/.test(v) && /[?&]state=[^&\s]+/.test(v)) void finish(v); }}
            placeholder="http://localhost:8976/callback?code=…" placeholderTextColor={colors.mutedForeground} autoCapitalize="none"
            style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 8, color: colors.foreground, fontSize: 12 }} />
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Pressable disabled={busy} onPress={() => void (async () => {
              const text = await (globalThis as { navigator?: { clipboard?: { readText?: () => Promise<string> } } }).navigator?.clipboard?.readText?.().catch(() => '') ?? '';
              if (!text) { setPaste({ ...paste, msg: "Couldn't read the clipboard here: paste the address into the box." }); return; }
              await finish(text);
            })()} style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, backgroundColor: GREEN }}>
              <Text style={{ color: '#0B1220', fontFamily: 'Inter_700Bold', fontSize: 12 }}>{busy ? 'Finishing…' : 'Paste & finish'}</Text>
            </Pressable>
            <Pressable onPress={() => setPaste(null)} style={{ paddingHorizontal: 12, paddingVertical: 8 }}>
              <Text style={{ color: colors.mutedForeground, fontSize: 12 }}>Cancel</Text>
            </Pressable>
          </View>
          {paste.msg ? <Text style={[ui.small, { color: colors.destructive }]}>{paste.msg}</Text> : null}
        </View>
      ) : (
        <Pressable disabled={busy} onPress={() => void (async () => {
          setBusy(true);
          try {
            const r = await api<{ url: string }>('/member/robinhood/connect', 'POST');
            setPaste({ url: '', msg: '' });
            await WebBrowser.openBrowserAsync(r.url);
          } catch (e) {
            setPaste({ url: '', msg: (e as Error).message });
          } finally {
            setBusy(false);
          }
        })()} style={{ marginTop: 8, alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: colors.border }}>
          <Text style={{ color: colors.foreground, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>Connect Robinhood</Text>
        </Pressable>
      )}
    </Card>
  );
}

function BrokerSignup({ broker }: { broker: NonNullable<MemberMe['broker']> }) {
  const colors = useColors();
  return (
    <Card style={{ marginTop: 12 }} onPress={() => void Linking.openURL(broker.signupUrl)}>
      <View style={ui.rowBetween}>
        <Text style={[ui.cardTitle, { color: colors.foreground }]}>Need a broker account?</Text>
        <Ionicons name="open-outline" size={16} color={colors.mutedForeground} />
      </View>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        Open a {broker.name} account ({broker.platform}, server {broker.server}) for when your bot passes its test and qualifies for live. {broker.affiliateDisclosure}
      </Text>
    </Card>
  );
}

function Step({ n, done, title, body }: { n: string; done: boolean; title: string; body: string }) {
  const colors = useColors();
  return (
    <View style={styles.stepRow}>
      <View style={[styles.stepDot, { backgroundColor: done ? GREEN : colors.secondary }]}>
        {done ? <Ionicons name="checkmark" size={14} color="#0B1220" /> : <Text style={[styles.stepNum, { color: colors.primary }]}>{n}</Text>}
      </View>
      <View style={{ flex: 1 }}>
        <Text style={[styles.featureTitle, { color: colors.foreground }]}>{title}</Text>
        <Text style={[ui.small, { color: colors.mutedForeground }]}>{body}</Text>
      </View>
    </View>
  );
}

// ── The add-on's own billing (cancel / resume just the Auto Trader) ─────────

function AddonBilling({ access, onChange }: { access: Extract<MemberAccess, { access: true }>; onChange: () => void }) {
  const colors = useColors();
  const api = useMemberApi();
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [msg, setMsg] = useState('');
  const ends = access.renewsAt ? new Date(access.renewsAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : null;

  const act = async (path: '/stripe/cancel-subscription' | '/stripe/resume-subscription') => {
    setBusy(true);
    setMsg('');
    try {
      await api(path, 'POST', { plan: 'autotrader' });
      setArmed(false);
      onChange();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card style={{ marginTop: 14 }}>
      <Text style={[ui.cardTitle, { color: colors.foreground }]}>Auto Trader add-on</Text>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        {access.cancelAtPeriodEnd ? `Ends ${ends ?? 'at the end of this period'}. Your plan stays active.` : `Active${ends ? ` · renews ${ends}` : ''}. Billed separately from your plan.`}
      </Text>
      <ManageBillingButton returnPath="/autotrader" />
      {!access.cancelAtPeriodEnd ? <YearlySwitch onChange={onChange} /> : null}
      <View style={ui.btnRow}>
        {access.cancelAtPeriodEnd ? (
          <Btn label="Keep the Auto Trader" icon="refresh-outline" onPress={() => void act('/stripe/resume-subscription')} disabled={busy} tone="go" />
        ) : (
          <Btn label={armed ? 'Tap again to cancel' : 'Cancel the add-on'} icon="close-circle-outline" tone={armed ? 'danger' : undefined} disabled={busy}
            onPress={() => (armed ? void act('/stripe/cancel-subscription') : setArmed(true))} />
        )}
      </View>
      {msg ? <Text style={[ui.error, { color: colors.destructive }]}>{msg}</Text> : null}
    </Card>
  );
}

type YearlyQuote =
  | { canSwitch: false; interval: 'month' | 'year' | null; error?: string }
  | { canSwitch: true; interval: 'month'; yearly: { unitAmount: number; currency: string }; dueNow: number; trialEndsAt: string | null };

/** Monthly → yearly for the Auto Trader. Says exactly what is charged before the member confirms. */
function YearlySwitch({ onChange }: { onChange: () => void }) {
  const colors = useColors();
  const api = useMemberApi();
  const [quote, setQuote] = useState<YearlyQuote | null>(null);
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [done, setDone] = useState('');

  useEffect(() => {
    void api<YearlyQuote>('/stripe/autotrader/yearly-quote').then(setQuote).catch(() => undefined);
  }, [api]);

  if (done) return <Text style={[ui.small, { color: GREEN, marginTop: 10 }]}>{done}</Text>;
  if (!quote) return null;
  if (!quote.canSwitch) return quote.interval === 'year' ? <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 10 }]}>Billed yearly.</Text> : null;

  const yearly = formatAddonPrice({ ...quote.yearly, interval: 'year' });
  const money = (cents: number) => formatAddonPrice({ unitAmount: cents, currency: quote.yearly.currency, interval: null });
  const trialEnd = quote.trialEndsAt ? new Date(quote.trialEndsAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : null;
  const what = quote.dueNow > 0
    ? `You'll pay ${money(quote.dueNow)} today (${yearly}, less the unused part of this month). Renews yearly from today.`
    : trialEnd
      ? `No charge now. Your trial still ends ${trialEnd}, then it's ${yearly}.`
      : `No charge now. Then ${yearly}.`;

  const go = async () => {
    setBusy(true);
    setMsg('');
    try {
      const r = await api<{ ok: true; charged: number }>('/stripe/autotrader/switch-to-yearly', 'POST', {});
      setDone(r.charged > 0 ? `You're on yearly. ${money(r.charged)} charged.` : `You're on yearly.`);
      onChange();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not switch');
      setArmed(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ marginTop: 10 }}>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>{armed ? what : `Switch to yearly: ${yearly}.`}</Text>
      <View style={ui.btnRow}>
        {armed ? (
          <>
            <Btn label={busy ? 'Switching…' : quote.dueNow > 0 ? `Pay ${money(quote.dueNow)} and switch` : 'Switch to yearly'} icon="checkmark-circle-outline" tone="go" onPress={() => void go()} disabled={busy} />
            <Btn label="Not now" onPress={() => setArmed(false)} disabled={busy} />
          </>
        ) : (
          <Btn label="Switch to yearly" icon="calendar-outline" onPress={() => setArmed(true)} />
        )}
      </View>
      {msg ? <Text style={[ui.error, { color: colors.destructive }]}>{msg}</Text> : null}
    </View>
  );
}

// ── Setup + agreement ───────────────────────────────────────────────────────

function Setup({ me, onDone }: { me: MemberMe; onDone: () => void }) {
  const colors = useColors();
  const api = useMemberApi();
  const [markets, setMarkets] = useState<string[]>(me.profile?.markets ?? []);
  const [experience, setExperience] = useState<string | null>(me.profile?.experience ?? null);
  const [risk, setRisk] = useState<string | null>(me.profile?.riskLevel ?? null);
  const [agreement, setAgreement] = useState<{ version: string; text: string; hash: string } | null>(null);
  const [understood, setUnderstood] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const profileDone = !!me.profile && me.profile.markets.length > 0 && !!me.profile.experience && !!me.profile.riskLevel;

  useEffect(() => {
    void api<{ version: string; text: string; hash: string }>('/members/agreement').then(setAgreement).catch(() => undefined);
  }, [api]);

  const saveProfile = async () => {
    setBusy(true);
    try {
      await api('/members/profile', 'PUT', { markets, experience, riskLevel: risk });
      setMsg('');
      onDone();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  const sign = async () => {
    if (!agreement) return;
    setBusy(true);
    try {
      await api('/members/agreement', 'POST', { typedName: name, version: agreement.version, hash: agreement.hash, understood });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setMsg('');
      onDone();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not sign');
    } finally {
      setBusy(false);
    }
  };

  const pick = (opt: string, on: boolean) => setMarkets((m) => (on ? m.filter((x) => x !== opt) : [...m, opt]));

  return (
    <Card style={{ marginTop: 14 }}>
      <Text style={[ui.cardTitle, { color: colors.foreground }]}>Set up your bot</Text>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>Two steps: a few answers, then the member agreement.</Text>

      <Text style={[ui.section, { color: colors.mutedForeground }]}>1 · ABOUT YOU {profileDone ? '✓' : ''}</Text>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground }]}>Markets you want to trade</Text>
      <View style={ui.chips}>
        {MARKETS.map((m) => {
          const on = markets.includes(m);
          return (
            <Pressable key={m} onPress={() => pick(m, on)} style={[ui.chip, { borderColor: on ? colors.primary : colors.border, backgroundColor: on ? colors.secondary : 'transparent' }]} accessibilityRole="checkbox" accessibilityState={{ checked: on }}>
              <Text style={[ui.chipText, { color: on ? colors.primary : colors.mutedForeground }]}>{m}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>Experience</Text>
      <NullChips options={['new', 'some', 'experienced']} value={experience} onChange={setExperience} labels={{ new: 'New to trading', some: 'Some', experienced: 'Experienced' }} />
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>Risk level (sets position size only)</Text>
      <NullChips options={['low', 'medium', 'high']} value={risk} onChange={setRisk} labels={{ low: 'Low · 0.5% per trade', medium: 'Medium · 1%', high: 'High · 2%' }} />
      <View style={ui.btnRow}><Btn label={profileDone ? 'Update answers' : 'Save answers'} icon="save-outline" onPress={saveProfile} disabled={busy} /></View>

      <Text style={[ui.section, { color: colors.mutedForeground }]}>2 · MEMBER AGREEMENT {me.agreement.accepted ? '✓' : ''}</Text>
      {me.agreement.accepted ? (
        <Text style={[ui.small, { color: colors.mutedForeground }]}>Signed (version {me.agreement.version}).</Text>
      ) : agreement ? (
        <>
          <ScrollView style={[styles.agreementBox, { borderColor: colors.border }]} nestedScrollEnabled>
            <Text style={[ui.small, { color: colors.foreground }]}>{agreement.text}</Text>
          </ScrollView>
          <Pressable onPress={() => setUnderstood((v) => !v)} style={styles.checkRow} accessibilityRole="checkbox" accessibilityState={{ checked: understood }}>
            <Ionicons name={understood ? 'checkbox' : 'square-outline'} size={20} color={colors.primary} />
            <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>I understand I can lose money and I accept full responsibility for any losses or gains.</Text>
          </Pressable>
          <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>Type your full name to sign</Text>
          <TextInput value={name} onChangeText={setName} placeholder="Full name" placeholderTextColor={colors.mutedForeground} autoCapitalize="words"
            style={[ui.input, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]} />
          <View style={ui.btnRow}><Btn label="Sign agreement" icon="create-outline" onPress={sign} disabled={busy || !understood || name.trim().length < 2} tone="go" /></View>
        </>
      ) : (
        <ActivityIndicator color={colors.primary} />
      )}
      {msg ? <Text style={[ui.error, { color: colors.destructive }]}>{msg}</Text> : null}
    </Card>
  );
}

function NullChips({ options, value, onChange, labels }: { options: string[]; value: string | null; onChange: (v: string) => void; labels?: Record<string, string> }) {
  const colors = useColors();
  return (
    <View style={ui.chips}>
      {options.map((o) => {
        const on = o === value;
        return (
          <Pressable key={o} onPress={() => onChange(o)} style={[ui.chip, { borderColor: on ? colors.primary : colors.border, backgroundColor: on ? colors.secondary : 'transparent' }]} accessibilityRole="button" accessibilityState={{ selected: on }}>
            <Text style={[ui.chipText, { color: on ? colors.primary : colors.mutedForeground }]}>{labels?.[o] ?? o}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

// ── Orders: approve or skip every one ───────────────────────────────────────

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

const fmtLeft = (ms: number) => {
  if (ms <= 0) return 'expired';
  const m = Math.floor(ms / 60_000), sec = Math.floor((ms % 60_000) / 1000);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m left` : `${m}:${String(sec).padStart(2, '0')} left`;
};

function Orders({ onChange }: { onChange: () => void }) {
  const active = useActive();
  const colors = useColors();
  const api = useMemberApi();
  const now = useNow();
  const [orders, setOrders] = useState<MemberOrder[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState('');

  const load = useCallback(async () => {
    try {
      setOrders((await api<{ orders: MemberOrder[] }>('/members/orders')).orders);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not load orders');
    }
  }, [api]);

  useEffect(() => {
    if (!active) return; // paused while not visible
    void load();
    const id = setInterval(() => void load(), 20_000);
    return () => clearInterval(id);
  }, [load, active]);

  const act = async (id: string, action: 'approve' | 'reject' | 'close') => {
    setBusy(id + action);
    try {
      await api(`/members/orders/${id}/${action}`, 'POST');
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setMsg('');
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Failed');
    } finally {
      setBusy(null);
      await load();
      onChange();
    }
  };

  if (!orders) return <ActivityIndicator color={colors.primary} style={{ marginTop: 16 }} />;
  const pending = orders.filter((o) => o.status === 'pending');
  const open = orders.filter((o) => o.status === 'open');
  const done = orders.filter((o) => !['pending', 'open'].includes(o.status)).slice(0, 25);

  return (
    <View>
      {msg ? <Text style={[ui.error, { color: colors.destructive }]}>{msg}</Text> : null}
      <Text style={[ui.section, { color: colors.mutedForeground }]}>WAITING FOR YOUR APPROVAL</Text>
      {pending.length === 0 ? <Text style={[ui.small, { color: colors.mutedForeground }]}>Nothing to approve. You'll get a notification when one of your strategies proposes an order.</Text> : null}
      {pending.map((o) => (
        <Card key={o.id} style={{ marginTop: 8 }}>
          <View style={ui.rowBetween}>
            <Text style={[ui.cardTitle, { color: colors.foreground }]}>{o.side === 'buy' ? 'BUY' : 'SELL'} {o.quantity} {o.symbol}</Text>
            <Tag tone="orange">{fmtLeft(new Date(o.expiresAt).getTime() - now)}</Tag>
          </View>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>{o.reason}</Text>
          <View style={[ui.subCard, { borderColor: colors.border }]}>
            {o.preview.map((r) => (
              <View key={r.label} style={styles.previewRow}>
                <Text style={[ui.small, { color: colors.mutedForeground }]}>{r.label}</Text>
                <Text style={[ui.small, { color: colors.foreground, flexShrink: 1, textAlign: 'right' }]}>{String(r.value)}</Text>
              </View>
            ))}
            <View style={styles.previewRow}>
              <Text style={[ui.small, { color: colors.mutedForeground }]}>Risk if stopped (paper)</Text>
              <Text style={[ui.small, { color: colors.foreground }]}>{usd(o.riskUsd)}</Text>
            </View>
          </View>
          <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>Fills at the price when you approve. If price already ran more than half the stop distance, it's skipped instead of chased.</Text>
          <View style={ui.btnRow}>
            <Btn label="Approve" icon="checkmark-circle-outline" tone="go" onPress={() => act(o.id, 'approve')} disabled={!!busy} />
            <Btn label="Skip" icon="close-circle-outline" onPress={() => act(o.id, 'reject')} disabled={!!busy} />
          </View>
        </Card>
      ))}

      <Text style={[ui.section, { color: colors.mutedForeground }]}>OPEN POSITIONS</Text>
      {open.length === 0 ? <Text style={[ui.small, { color: colors.mutedForeground }]}>None.</Text> : null}
      {open.map((o) => (
        <Card key={o.id} style={{ marginTop: 8 }}>
          <View style={ui.rowBetween}>
            <Text style={[ui.cardTitle, { color: colors.foreground }]}>{o.side === 'buy' ? 'Long' : 'Short'} {o.quantity} {o.symbol}</Text>
            <Tag tone="green">open</Tag>
          </View>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>
            Filled {o.fillPrice} · stop {o.currentStop?.toFixed(4) ?? o.stop.toFixed(4)}{o.target ? ` · target ${o.target.toFixed(4)}` : ''}
          </Text>
          <View style={ui.btnRow}><Btn label="Close now" icon="exit-outline" tone="danger" onPress={() => act(o.id, 'close')} disabled={!!busy} /></View>
        </Card>
      ))}

      <Text style={[ui.section, { color: colors.mutedForeground }]}>HISTORY</Text>
      {done.length === 0 ? <Text style={[ui.small, { color: colors.mutedForeground }]}>No closed or skipped orders yet.</Text> : null}
      {done.map((o) => (
        <View key={o.id} style={[styles.historyRow, { borderColor: colors.border }]}>
          <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>{o.side === 'buy' ? 'Long' : 'Short'} {o.symbol} · {o.status}{o.exitReason && o.status === 'closed' ? ` (${o.exitReason.replace('_', ' ')})` : ''}</Text>
          <Text style={[ui.small, { color: (o.pnlUsd ?? 0) >= 0 ? GREEN : colors.destructive }]}>{o.pnlUsd === null ? '' : usd(o.pnlUsd, true)}</Text>
        </View>
      ))}
    </View>
  );
}

// ── Strategies, catalog and AI builder ──────────────────────────────────────

function Strategies({ me, onChange }: { me: MemberMe; onChange: () => void }) {
  const colors = useColors();
  const router = useRouter();
  const api = useMemberApi();
  const [mine, setMine] = useState<MemberStrategy[] | null>(null);
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [questions, setQuestions] = useState<string[]>([]);
  const [describing, setDescribing] = useState(false);

  const load = useCallback(async () => {
    const [a, b] = await Promise.all([
      api<{ strategies: MemberStrategy[] }>('/members/strategies'),
      api<{ templates: Template[] }>('/members/templates'),
    ]);
    setMine(a.strategies);
    setTemplates(b.templates);
  }, [api]);

  useEffect(() => {
    void load().catch((e) => setMsg(e instanceof Error ? e.message : 'Could not load strategies'));
  }, [load]);

  const copy = async (t: Template) => {
    setBusy(true);
    try {
      const r = await api<{ strategy: MemberStrategy }>(`/members/templates/${t.id}/copy`, 'POST');
      router.push({ pathname: '/member-bot/strategy', params: { id: r.strategy.id } });
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not copy');
    } finally {
      setBusy(false);
    }
  };

  const build = async () => {
    setBusy(true);
    setQuestions([]);
    try {
      const r = await api<{ reply: { status: string; questions?: string[]; reason?: string; notes?: string[] }; strategy: MemberStrategy | null; charged: number }>('/members/builder', 'POST', { prompt });
      onChange();
      if (r.reply.status === 'ok' && r.strategy) {
        setPrompt('');
        router.push({ pathname: '/member-bot/strategy', params: { id: r.strategy.id } });
      } else if (r.reply.status === 'needs_info') {
        setQuestions(r.reply.questions ?? []);
        setMsg('Add these details and try again.');
      } else if (r.reply.status === 'refused') {
        setMsg(r.reply.reason ?? 'I can only translate rules you write yourself.');
      } else setMsg("Couldn't build that. Try rewording it.");
    } catch (e) {
      setMsg(e instanceof ApiError && e.status === 402 ? 'Out of credits. Top up in the Credits tab.' : e instanceof Error ? e.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };

  const canBuild = me.agreement.accepted;
  return (
    <View>
      {msg ? <Text style={[ui.warn]}>{msg}</Text> : null}

      <Text style={[ui.section, { color: colors.mutedForeground }]}>MAKE YOUR OWN</Text>
      <View style={styles.makeRow}>
        <Pressable onPress={() => router.push({ pathname: '/member-bot/strategy', params: { new: '1' } })} disabled={!canBuild} accessibilityRole="button"
          style={[styles.makeBtn, { borderColor: colors.primary, backgroundColor: colors.secondary, opacity: canBuild ? 1 : 0.5 }]}>
          <Ionicons name="construct-outline" size={22} color={colors.primary} />
          <Text style={[styles.makeLabel, { color: colors.foreground }]}>Build</Text>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>Pick blocks</Text>
        </Pressable>
        <Pressable onPress={() => setDescribing((d) => !d)} disabled={!canBuild || !me.aiBuilder} accessibilityRole="button" accessibilityState={{ expanded: describing }}
          style={[styles.makeBtn, { borderColor: describing ? colors.primary : colors.border, backgroundColor: describing ? colors.secondary : 'transparent', opacity: canBuild && me.aiBuilder ? 1 : 0.5 }]}>
          <Ionicons name="sparkles-outline" size={22} color={colors.primary} />
          <Text style={[styles.makeLabel, { color: colors.foreground }]}>Describe</Text>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>{me.aiBuilder ? 'In your words' : 'Coming soon'}</Text>
        </Pressable>
      </View>
      {describing ? (
        <Card style={{ marginTop: 10 }}>
          <TextInput value={prompt} onChangeText={setPrompt} multiline maxLength={2000} autoFocus
            placeholder="e.g. 15-minute bars. Buy when price closes above the first 30 minutes' high. Stop 1%, target 2R."
            placeholderTextColor={colors.mutedForeground}
            style={[ui.input, styles.promptBox, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]} />
          {questions.map((q) => <Text key={q} style={[ui.small, { color: colors.foreground }]}>• {q}</Text>)}
          <View style={ui.btnRow}>
            <Btn label={busy ? 'Building…' : 'Build it'} icon="sparkles-outline" onPress={build} tone="go"
              disabled={busy || prompt.trim().length < 15} />
          </View>
          <CreditMeter me={me} />
          <Text style={[styles.fine, { color: colors.mutedForeground }]}>Your rules, your words. It won't pick a strategy for you.</Text>
        </Card>
      ) : null}

      <Text style={[ui.section, { color: colors.mutedForeground }]}>MY STRATEGIES</Text>
      {mine === null ? <ActivityIndicator color={colors.primary} /> : null}
      {mine?.length === 0 ? <Text style={[ui.small, { color: colors.mutedForeground }]}>None yet.</Text> : null}
      {mine?.map((st) => (
        <Card key={st.id} style={{ marginTop: 8 }} onPress={() => router.push({ pathname: '/member-bot/strategy', params: { id: st.id } })}>
          <View style={ui.rowBetween}>
            <Text style={[ui.cardTitle, { color: colors.foreground }]} numberOfLines={1}>{st.name}</Text>
            <Tag tone={st.status === 'adopted' ? 'green' : 'muted'}>{st.status === 'adopted' ? 'adopted' : 'draft · review'}</Tag>
          </View>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>
            {st.placements?.length ? st.placements.map((p) => p.symbol + (p.enabled ? '' : ' (paused)')).join(', ') : 'No tickers yet'}
          </Text>
        </Card>
      ))}
      <View style={ui.btnRow}>
        <Btn label="Learn a strategy" icon="school-outline" onPress={() => router.push('/learning' as never)} />
      </View>

      <Text style={[ui.section, { color: colors.mutedForeground }]}>TEMPLATES · EXAMPLES TO MAKE YOUR OWN</Text>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        Strategies WickBetts has tested, offered as editable starting points, not recommendations. Copy one, change what you like, confirm every rule and adopt it as yours. Statistics are simulated.
      </Text>
      {templates?.length === 0 ? <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>No templates published yet.</Text> : null}
      {templates?.map((t) => (
        <Card key={t.id} style={{ marginTop: 8 }}>
          <Text style={[ui.cardTitle, { color: colors.foreground }]}>{t.title}</Text>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>{t.description}</Text>
          {t.stats ? (
            <View style={[styles.metrics, { marginTop: 8 }]}>
              <Metric label="Sim. trades" value={String(t.stats.trades ?? '—')} />
              <Metric label="Sim. win rate" value={t.stats.winRate !== undefined ? `${Math.round(t.stats.winRate * 100)}%` : '—'} />
              <Metric label="Sim. avg" value={t.stats.avgR !== undefined ? `${t.stats.avgR >= 0 ? '+' : ''}${t.stats.avgR.toFixed(2)}R` : '—'} />
            </View>
          ) : null}
          <Text style={[styles.fine, { color: colors.mutedForeground }]}>{SIMULATED_NOTE} Graded on {t.gradedSymbol}.</Text>
          <View style={ui.btnRow}><Btn label="Copy to my strategies" icon="copy-outline" onPress={() => copy(t)} disabled={busy || !me.agreement.accepted} /></View>
        </Card>
      ))}
    </View>
  );
}

/** Credits left out of everything bought: a fuel gauge, no per-request prices. */
function CreditMeter({ me, big }: { me: MemberMe; big?: boolean }) {
  const colors = useColors();
  const full = Math.max(me.credits, me.creditsFunded ?? 0, 1);
  const share = Math.max(0, Math.min(1, me.credits / full));
  const low = share < 0.2;
  const tone = me.credits === 0 ? colors.destructive : low ? '#F59E0B' : colors.primary;
  return (
    <View style={{ marginTop: big ? 4 : 10 }} accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: full, now: me.credits }} accessibilityLabel="Credits left">
      <View style={ui.rowBetween}>
        <Text style={[big ? ui.cardTitle : ui.small, { color: colors.foreground }]}>{me.credits} credits left</Text>
        {me.creditsFunded ? <Text style={[ui.small, { color: colors.mutedForeground }]}>of {me.creditsFunded}</Text> : null}
      </View>
      <View style={[styles.meterTrack, { backgroundColor: colors.border, height: big ? 10 : 6 }]}>
        <View style={[styles.meterFill, { backgroundColor: tone, width: `${Math.round(share * 100)}%` }]} />
      </View>
    </View>
  );
}

// ── Credits ─────────────────────────────────────────────────────────────────

function Credits({ me, justBought, onChange }: { me: MemberMe; justBought: boolean; onChange: () => void }) {
  const colors = useColors();
  const api = useMemberApi();
  const [history, setHistory] = useState<{ id: string; delta: number; reason: string; createdAt: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(justBought ? 'Thanks! Credits appear here as soon as Stripe confirms the payment.' : '');

  useEffect(() => {
    void api<{ history: typeof history }>('/members/credits').then((r) => setHistory(r.history)).catch(() => undefined);
    if (justBought) onChange();
  }, [api, justBought, onChange]);

  const buy = async (p: CreditPack) => {
    setBusy(true);
    try {
      const { url } = await api<{ url: string }>('/stripe/member-credits-checkout', 'POST', { packId: p.id });
      await openCheckout(url);
      onChange();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not start checkout');
    } finally {
      setBusy(false);
    }
  };

  const reasons: Record<string, string> = useMemo(() => ({ purchase: 'Purchase', ai_create: 'New lane', ai_edit: 'Lane edit', refund: 'Refund', admin_grant: 'Bonus', stripe_reversal: 'Payment reversed' }), []);

  return (
    <View>
      {msg ? <Text style={ui.warn}>{msg}</Text> : null}
      <Card style={{ marginTop: 10 }}>
        <CreditMeter me={me} big />
        <View style={ui.btnRow}>
          {me.pricing.packs.map((p) => (
            <Btn key={p.id} label={`${p.credits} credits · ${usd(p.usdCents / 100)}`} icon="card-outline" onPress={() => buy(p)} disabled={busy} />
          ))}
        </View>
        <Text style={[styles.fine, { color: colors.mutedForeground }]}>Secure checkout opens in Stripe. Credits are non-refundable once used.</Text>
      </Card>
      <Text style={[ui.section, { color: colors.mutedForeground }]}>HISTORY</Text>
      {history.length === 0 ? <Text style={[ui.small, { color: colors.mutedForeground }]}>No credit activity yet.</Text> : null}
      {history.map((h) => (
        <View key={h.id} style={[styles.historyRow, { borderColor: colors.border }]}>
          <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>{reasons[h.reason] ?? h.reason} · {new Date(h.createdAt).toLocaleDateString()}</Text>
          <Text style={[ui.small, { color: h.delta >= 0 ? GREEN : colors.foreground }]}>{h.delta >= 0 ? '+' : ''}{h.delta}</Text>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  makeRow: { flexDirection: 'row', gap: 10 },
  makeBtn: { flex: 1, borderWidth: 1.5, borderRadius: 14, alignItems: 'center', justifyContent: 'center', paddingVertical: 16, gap: 4, minHeight: 100 },
  makeLabel: { fontSize: 16, fontFamily: 'Inter_700Bold' },
  meterTrack: { borderRadius: 999, overflow: 'hidden', marginTop: 6 },
  meterFill: { height: '100%', borderRadius: 999 },
  priceCard: { borderWidth: 1.5, borderRadius: 14, padding: 14, marginTop: 12, gap: 8 },
  bigPrice: { fontSize: 34, fontFamily: 'Inter_700Bold', letterSpacing: -1 },
  disclosure: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', minHeight: 44 },
  notice: { flexDirection: 'row', alignItems: 'center', gap: 10, borderWidth: 1, borderRadius: 10, padding: 10, marginTop: 10, flexWrap: 'wrap' },
  priceRow: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, marginTop: 6 },
  root: { flex: 1 },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8 },
  back: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  column: { width: '100%', maxWidth: 720, alignSelf: 'center' },
  eyebrow: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1.3 },
  title: { fontSize: 24, fontFamily: 'Inter_700Bold', letterSpacing: -0.5 },
  metrics: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  agreementBox: { maxHeight: 260, borderWidth: 1, borderRadius: 10, padding: 10, marginTop: 6 },
  checkRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginTop: 10 },
  previewRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 10, paddingVertical: 2 },
  historyRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  promptBox: { minHeight: 110, textAlignVertical: 'top', marginTop: 8 },
  fine: { fontSize: 10, lineHeight: 14, fontFamily: 'Inter_400Regular', marginTop: 6 },
  paywallTitle: { fontSize: 20, lineHeight: 26, fontFamily: 'Inter_700Bold', marginBottom: 6 },
  featureRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingVertical: 6 },
  featureTitle: { fontSize: 14, fontFamily: 'Inter_700Bold', marginBottom: 2 },
  stepRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 5 },
  stepDot: { width: 24, height: 24, borderRadius: 12, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  stepNum: { fontSize: 12, fontFamily: 'Inter_700Bold' },
});
