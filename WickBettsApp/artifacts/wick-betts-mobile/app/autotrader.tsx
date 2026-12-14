import React, { useCallback, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Card, PrimaryButton, Screen, SectionLabel, Tag } from '@/components/WickUI';
import { ManageBillingButton } from '@/components/Billing';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { API_BASE } from '@/lib/apiUrl';

/**
 * Member-facing Auto Trader page. The server decides access
 * (GET /api/auth/autotrader-access); this screen only explains it:
 *  - not paid      → what you get, and one button to Stripe checkout
 *  - lapsed        → why it stopped, and how to fix billing
 *  - paid          → status, renewal, and the next steps
 *  - admin         → straight to the owner's console (/admin/autotrade)
 */

type Access =
  | { access: true; via: 'admin' | 'subscription'; plan: string | null; status: string | null; renewsAt: string | null; cancelAtPeriodEnd: boolean; checkoutReady: boolean }
  | { access: false; reason: 'no_subscription' | 'other_plan' | 'lapsed'; plan: string | null; status: string | null; checkoutReady: boolean };

const FEATURES: { icon: keyof typeof Ionicons.glyphMap; title: string; body: string }[] = [
  { icon: 'shield-checkmark-outline', title: 'Every trade has a stop', body: 'Stop loss on entry, break-even once the trade is working, and a trail that locks in profit.' },
  { icon: 'analytics-outline', title: 'The GenesisFX playbook', body: 'Futures, options and crypto lanes that wait for price action, volume and order flow to line up.' },
  { icon: 'notifications-outline', title: 'An order preview with every alert', body: 'Entry, stop, target and trail before the order goes out, so you always know the plan.' },
  { icon: 'grid-outline', title: 'Your watchlist, your bots', body: 'Pick the tickers the bots scan and watch them work in Bot World.' },
];

function fmtDate(iso: string | null): string | null {
  if (!iso) return null;
  try {
    return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return null;
  }
}

export default function AutoTraderScreen() {
  const router = useRouter();
  const colors = useColors();
  const { getToken, startCheckout, refreshSubscription } = useAuth();
  const [data, setData] = useState<Access | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [checkingOut, setCheckingOut] = useState(false);
  const [checkoutError, setCheckoutError] = useState('');

  const load = useCallback(async () => {
    setLoadError('');
    try {
      const token = await getToken();
      if (!token) throw new Error('Sign in to see the Auto Trader.');
      const res = await fetch(`${API_BASE}/auth/autotrader-access`, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error('Could not load your Auto Trader status. Pull to refresh or try again.');
      setData((await res.json()) as Access);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Something went wrong.');
    } finally {
      setLoading(false);
    }
  }, [getToken]);

  // Re-check on every visit: coming back from Stripe checkout lands here.
  useFocusEffect(
    useCallback(() => {
      void load();
      void refreshSubscription().catch(() => undefined);
    }, [load, refreshSubscription]),
  );

  const onSubscribe = async () => {
    setCheckoutError('');
    setCheckingOut(true);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    try {
      await startCheckout('autotrader');
    } catch (e) {
      setCheckoutError(e instanceof Error ? e.message : 'Could not start checkout. Please try again.');
    } finally {
      setCheckingOut(false);
    }
  };

  const backRow = (
    <View style={styles.backRow}>
      <Pressable onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))} style={styles.backButton} accessibilityRole="button" accessibilityLabel="Back">
        <Ionicons name="arrow-back" size={21} color={colors.foreground} />
      </Pressable>
      <Text style={[styles.backTitle, { color: colors.foreground }]}>Auto Trader</Text>
      <View style={{ width: 42 }} />
    </View>
  );

  if (loading) {
    return (
      <Screen contentStyle={styles.content}>
        {backRow}
        <View style={styles.center}><ActivityIndicator color={colors.primary} /></View>
      </Screen>
    );
  }

  if (loadError || !data) {
    return (
      <Screen contentStyle={styles.content}>
        {backRow}
        <Card style={styles.panel}>
          <Ionicons name="cloud-offline-outline" size={26} color={colors.mutedForeground} />
          <Text style={[styles.body, { color: colors.mutedForeground, textAlign: 'center' }]}>{loadError || 'Could not load your Auto Trader status.'}</Text>
          <PrimaryButton icon="refresh-outline" onPress={() => { setLoading(true); void load(); }} testID="autotrader-retry">Try again</PrimaryButton>
        </Card>
      </Screen>
    );
  }

  // ── Admin: the owner's fully automated console, unchanged.
  if (data.access && data.via === 'admin') {
    return (
      <Screen contentStyle={styles.content}>
        {backRow}
        <Card style={styles.panel}>
          <Tag tone="purple">ADMIN</Tag>
          <Text style={[styles.title, { color: colors.foreground }]}>Your bots are running from the console.</Text>
          <Text style={[styles.body, { color: colors.mutedForeground, textAlign: 'center' }]}>Accounts, lanes, watchlists and Bot World live in the admin auto-trader.</Text>
          <PrimaryButton icon="pulse-outline" onPress={() => router.push('/admin/autotrade')} testID="autotrader-open-console">Open auto-trader console</PrimaryButton>
        </Card>
      </Screen>
    );
  }

  // ── Paid member.
  if (data.access) {
    const renew = fmtDate(data.renewsAt);
    return (
      <Screen contentStyle={styles.content}>
        {backRow}
        <View style={[styles.hero, { backgroundColor: colors.secondary, borderColor: colors.border }]}>
          <Tag tone="green">{data.status === 'trialing' ? 'TRIAL ACTIVE' : data.status === 'past_due' ? 'PAYMENT DUE' : 'ACTIVE'}</Tag>
          <Text style={[styles.title, { color: colors.foreground, textAlign: 'left' }]}>You're in.</Text>
          <Text style={[styles.body, { color: colors.mutedForeground }]}>
            {data.plan === 'membership' ? 'Auto Trader is included with your all-access membership.' : 'Your Auto Trader subscription is active.'}
            {renew ? (data.cancelAtPeriodEnd ? ` Access ends ${renew}.` : ` Renews ${renew}.`) : ''}
          </Text>
          {data.status === 'past_due' ? (
            <Text style={[styles.body, { color: colors.destructive }]}>Your last payment didn't go through. Update your card to keep access.</Text>
          ) : null}
        </View>

        <SectionLabel>Getting started</SectionLabel>
        {[
          { n: '1', title: 'Pick your watchlist', body: 'Choose the tickers your bots scan. Smaller accounts: check which names fit your balance first.', done: false },
          { n: '2', title: 'Run in paper mode', body: 'Bots trade simulated money first, so you can see the stops, targets and alerts before any real order.', done: false },
          { n: '3', title: 'Live trading', body: "Connecting your own broker account isn't open to members yet. We'll let you know when it is.", done: false },
        ].map((s) => (
          <Card key={s.n} style={styles.step}>
            <View style={[styles.stepNum, { backgroundColor: colors.secondary }]}><Text style={[styles.stepNumText, { color: colors.primary }]}>{s.n}</Text></View>
            <View style={{ flex: 1 }}>
              <Text style={[styles.featureTitle, { color: colors.foreground }]}>{s.title}</Text>
              <Text style={[styles.small, { color: colors.mutedForeground }]}>{s.body}</Text>
            </View>
          </Card>
        ))}

        <SectionLabel>Billing</SectionLabel>
        <Card style={styles.panel}>
          <ManageBillingButton />
        </Card>
        <Text style={[styles.disclaimer, { color: colors.mutedForeground }]}>Trading involves risk of loss. Past or simulated results don't guarantee future returns.</Text>
      </Screen>
    );
  }

  // ── Not paid (never subscribed, on another plan, or lapsed).
  const headline =
    data.reason === 'lapsed'
      ? 'Your Auto Trader access has paused.'
      : data.reason === 'other_plan'
        ? 'Add the Auto Trader to your plan.'
        : 'Let the bots trade your plan.';
  const sub =
    data.reason === 'lapsed'
      ? data.status === 'past_due' || data.status === 'unpaid'
        ? "Your last payment didn't go through. Update your card and the bots pick back up."
        : 'Your subscription ended. Restart it any time; your settings are kept.'
      : data.reason === 'other_plan'
        ? "Your current plan doesn't include automated trading. The Auto Trader adds it on top."
        : 'Rule-based bots that follow the GenesisFX playbook, with a stop on every trade.';

  return (
    <Screen contentStyle={styles.content}>
      {backRow}
      <View style={[styles.hero, { backgroundColor: colors.secondary, borderColor: colors.border }]}>
        <Text style={[styles.eyebrow, { color: colors.primary }]}>AUTO TRADER</Text>
        <Text style={[styles.title, { color: colors.foreground, textAlign: 'left' }]}>{headline}</Text>
        <Text style={[styles.body, { color: colors.mutedForeground }]}>{sub}</Text>
      </View>

      <SectionLabel>What's included</SectionLabel>
      {FEATURES.map((f) => (
        <Card key={f.title} style={styles.step}>
          <Ionicons name={f.icon} size={22} color={colors.primary} />
          <View style={{ flex: 1 }}>
            <Text style={[styles.featureTitle, { color: colors.foreground }]}>{f.title}</Text>
            <Text style={[styles.small, { color: colors.mutedForeground }]}>{f.body}</Text>
          </View>
        </Card>
      ))}

      <Card style={styles.panel}>
        {data.reason === 'lapsed' && (data.status === 'past_due' || data.status === 'unpaid') ? (
          <ManageBillingButton />
        ) : data.checkoutReady ? (
          <>
            <PrimaryButton icon="flash-outline" onPress={onSubscribe} testID="autotrader-subscribe">
              {checkingOut ? 'Opening checkout…' : data.reason === 'lapsed' ? 'Restart Auto Trader' : 'Start Auto Trader'}
            </PrimaryButton>
            <Text style={[styles.small, { color: colors.mutedForeground, textAlign: 'center' }]}>Secure checkout by Stripe. Price shown before you pay. Cancel any time.</Text>
          </>
        ) : (
          <Text style={[styles.body, { color: colors.mutedForeground, textAlign: 'center' }]} testID="autotrader-not-ready">
            Auto Trader sign-ups open soon. Check back shortly.
          </Text>
        )}
        {checkoutError ? <Text style={[styles.small, { color: colors.destructive, textAlign: 'center' }]}>{checkoutError}</Text> : null}
      </Card>
      <Text style={[styles.disclaimer, { color: colors.mutedForeground }]}>Trading involves risk of loss. The Auto Trader is software that follows rules; it is not financial advice and returns aren't guaranteed.</Text>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { paddingBottom: 110 },
  backRow: { minHeight: 74, paddingTop: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  backButton: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  backTitle: { fontSize: 17, fontFamily: 'Inter_700Bold' },
  center: { paddingVertical: 60, alignItems: 'center' },
  hero: { borderWidth: 1, borderRadius: 22, padding: 20, gap: 10, marginBottom: 16, alignItems: 'flex-start' },
  eyebrow: { fontSize: 12, letterSpacing: 1.4, fontFamily: 'Inter_700Bold' },
  title: { fontSize: 24, lineHeight: 30, fontFamily: 'Inter_700Bold', textAlign: 'center' },
  body: { fontSize: 15, lineHeight: 22, fontFamily: 'Inter_400Regular' },
  small: { fontSize: 13, lineHeight: 19, fontFamily: 'Inter_400Regular' },
  panel: { alignItems: 'center', gap: 12, padding: 20, marginBottom: 12 },
  step: { flexDirection: 'row', alignItems: 'flex-start', gap: 14, padding: 16, marginBottom: 10 },
  stepNum: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  stepNumText: { fontSize: 14, fontFamily: 'Inter_700Bold' },
  featureTitle: { fontSize: 15, fontFamily: 'Inter_700Bold', marginBottom: 3 },
  disclaimer: { fontSize: 12, lineHeight: 17, fontFamily: 'Inter_400Regular', textAlign: 'center', marginTop: 8, paddingHorizontal: 12 },
});
