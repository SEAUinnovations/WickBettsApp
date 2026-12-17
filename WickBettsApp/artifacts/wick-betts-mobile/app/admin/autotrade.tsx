// Admin-only auto-trader (docs/adr/0012-admin-autotrade.md).
// Connect your own GenesisFX (TradeLocker) demo or live account, set risk
// rules, size trades with the risk calculator, watch the built-in strategy pipeline (S/R + FVG +
// RSI confluence or EMA crossover), backtest them, and watch the
// market-context agents and everything the bot does. Members never see this
// screen, and the API behind it is requireAdmin.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Switch, Text, View, useWindowDimensions, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import * as WebBrowser from 'expo-web-browser';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { API_BASE } from '@/lib/apiUrl';
import {
  Btn, Chips, EnvToggle, Field, GREEN, Metric, ORANGE, LIVE_RED, fmtMoney, fmtTime, s as ui,
  type Account, type Api, type ConfirmTap, type Overview, type Run, type Strategy,
} from '@/components/autotrade/shared';
import { ContextCard } from '@/components/autotrade/ContextCard';
import { AnalystCard } from '@/components/autotrade/AnalystCard';
import { SectorCard } from '@/components/autotrade/SectorCard';
import { VisionCard } from '@/components/autotrade/VisionCard';
import { NotificationBell } from '@/components/autotrade/NotificationBell';
import { RiskPreviewCard } from '@/components/autotrade/RiskPreviewCard';
import { RiskLevelPicker, type Level } from '@/components/autotrade/RiskLevelPicker';
import { BalancesPanel } from '@/components/autotrade/BalancesPanel';
import { OptionsLocks } from '@/components/autotrade/LiveReadinessView';
import { BrokerRow } from '@/components/autotrade/BrokerRow';
import { TradesDashboardCard } from '@/components/autotrade/TradesDashboardCard';
import { CryptoBotCard, walletInfo, type CryptoOverview } from '@/components/autotrade/CryptoBotCard';
import { postqFetch } from '@/lib/postqFetch';
import { ModeSwitch, modeSummary, type ModeStatus } from '@/components/autotrade/ModeSwitch';
import { WalletPanel } from '@/components/autotrade/WalletPanel';
import { BotWorld } from '@/components/autotrade/world3d/BotWorld';
import { PipelineCard } from '@/components/autotrade/PipelineCard';
import { DecisionBoard } from '@/components/autotrade/DecisionBoard';
import { Collapsible } from '@/components/autotrade/Collapsible';
import { OptionsDeskCard } from '@/components/autotrade/OptionsDeskCard';
import { RobinhoodLiveCard } from '@/components/autotrade/RobinhoodLiveCard';
import { StockBotCard } from '@/components/autotrade/StockBotCard';
import { BotTabs, sectionOn, useBotTab, type BotTab } from '@/components/autotrade/BotTabs';
import { onOpenSection, openSection } from '@/components/autotrade/sectionBus';
import { PropFirmCard } from '@/components/autotrade/PropFirmCard';
import { OptionsLabCard } from '@/components/autotrade/OptionsLabCard';
import { BotWatchlistPicker } from '@/components/autotrade/BotWatchlistPicker';
import { AffordabilityCard } from '@/components/autotrade/AffordabilityCard';
import { LivePricesStrip } from '@/components/autotrade/LivePricesStrip';
import { SetupGuide, type SetupState } from '@/components/autotrade/SetupGuide';
import { TermsSheet } from '@/components/autotrade/TermsSheet';
import { SignInPicker } from '@/components/autotrade/SignInPicker';
import { AccountsTradeCard } from '@/components/autotrade/AccountsTradeCard';
import { CopyTradingCard, copyRoles, type CopyState } from '@/components/autotrade/CopyTradingCard';
import { setSectionScroller } from '@/components/autotrade/sectionBus';
import { useActive } from '@/hooks/useActive';
import { useDisplayTimeZone } from '@/lib/displayTime';
import { ApprovalsCard } from '@/components/autotrade/ApprovalsCard';

interface Choice { id: string; accNum: string; name: string; currency: string | null; balance: number | null; connected?: boolean }

const RISK_FIELDS: Array<{ key: keyof Account; label: string; hint: string }> = [
  { key: 'riskPerTradePct', label: 'Default risk per trade %', hint: 'symbols can override' },
  { key: 'riskPerTradeAmount', label: 'Or fixed risk per trade ($)', hint: 'blank = use the %' },
  { key: 'maxDailyLossPct', label: 'Max daily loss %', hint: 'halts and closes everything' },
  { key: 'maxOpenPositions', label: 'Max open positions', hint: 'whole number' },
  { key: 'maxLotsPerOrder', label: 'Max lots / order', hint: 'hard cap' },
  { key: 'sessionStartUtc', label: 'Session start (UTC)', hint: 'HH:MM' },
  { key: 'sessionEndUtc', label: 'Session end (UTC)', hint: 'HH:MM' },
];
const NUMERIC_RULES = new Set(['riskPerTradePct', 'maxDailyLossPct', 'maxOpenPositions', 'maxTradesPerDay', 'maxLotsPerOrder']);

/** Desk decisions (bots working together): blocked by or agreeing with another bot. */
export const isDeskEvent = (msg: string) => /(^|[\s(;·])desk:/i.test(msg);
const DESK_CYAN = '#22D3EE';

function eventTone(kind: string): 'purple' | 'green' | 'orange' | 'muted' {
  if (kind === 'order_placed' || kind === 'resume' || kind === 'connect') return 'green';
  if (kind === 'halt' || kind === 'flatten' || kind === 'error' || kind === 'order_failed') return 'orange';
  if (kind === 'signal') return 'purple';
  return 'muted';
}

export default function AdminAutotradeScreen() {
  // Re-render every time on screen when Settings → Timezone changes.
  const displayTz = useDisplayTimeZone();
  const active = useActive();
  // What the Futures / Options / Crypto panels show (null = follow that bot's mode).
  const [futuresView, setFuturesView] = useState<'demo' | 'live' | null>(null);
  const [optionsView, setOptionsView] = useState<'demo' | 'live' | null>(null);
  const [cryptoView, setCryptoView] = useState<'demo' | 'live' | null>(null);
  // Top tabs: All / Futures / Crypto / Options. Each shows only its bot's sections.
  const [tab, setTab] = useBotTab();
  const on = (id: string) => sectionOn(tab, id);
  // The setup guide jumps to sections by id: if this tab hides it, switch to All, then jump.
  const tabRef = useRef<BotTab>(tab);
  tabRef.current = tab;
  useEffect(
    () =>
      onOpenSection((id) => {
        if (sectionOn(tabRef.current, id)) return;
        setTab('all');
        setTimeout(() => openSection(id), 250);
      }),
    [setTab],
  );
  const router = useRouter();
  const colors = useColors();
  const { getToken, user } = useAuth();
  const isAdmin = user?.role === 'admin';

  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null);

  const [crypto, setCrypto] = useState<CryptoOverview | null>(null);
  const [modeStatus, setModeStatus] = useState<ModeStatus | null>(null);
  // Setup guide, terms and copy trading reload whenever the screen reloads.
  const [tick, setTick] = useState(0);
  const [termsOpen, setTermsOpen] = useState(false);
  const [setup, setSetup] = useState<SetupState | null>(null);
  const [copy, setCopy] = useState<CopyState | null>(null);
  const termsAccepted = setup?.termsAccepted ?? false;
  const needTerms = useCallback(() => setTermsOpen(true), []);
  const scrollRef = useRef<ScrollView | null>(null);
  useEffect(() => {
    setSectionScroller((y) => scrollRef.current?.scrollTo({ y, animated: true }));
    return () => setSectionScroller(null);
  }, []);

  /** Calls /api/admin<path>; `api` below is the /admin/autotrade shortcut. */
  const adminApi: Api = useCallback(
    async <T,>(path: string, method = 'GET', body?: unknown): Promise<T> => {
      const token = await getToken();
      // PostQ sealed transport: the session token and body travel inside a post-quantum envelope.
      const res = await postqFetch<T & { error?: string }>(`${API_BASE}/admin${path}`, { method, token, body });
      const json = res.json ?? ({} as T & { error?: string });
      if (!res.ok) throw Object.assign(new Error(json.error ?? `Request failed (${res.status})`), { status: res.status, json });
      return json;
    },
    [getToken],
  );
  const api: Api = useCallback(
    <T,>(path: string, method = 'GET', body?: unknown) => adminApi<T>(`/autotrade${path}`, method, body),
    [adminApi],
  );
  // Once a live connection exists, each panel opens on LIVE (you can still flip it to DEMO).
  const [rhConnected, setRhConnected] = useState(false);
  useEffect(() => { adminApi<{ connected: boolean }>('/robinhood').then((r) => setRhConnected(!!r.connected)).catch(() => undefined); }, [adminApi]);

  const load = useCallback(async () => {
    try {
      const [overview, cryptoOverview, mode] = await Promise.all([
        api<Overview>(''),
        adminApi<CryptoOverview>('/cryptobot').catch(() => null),
        adminApi<ModeStatus>('/mode').catch(() => null),
      ]);
      setData(overview);
      setTick((t) => t + 1);
      if (cryptoOverview) setCrypto(cryptoOverview);
      if (mode) setModeStatus(mode);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the auto-trader.');
    } finally {
      setLoading(false);
    }
  }, [api, adminApi]);

  useEffect(() => {
    if (!active) return; // paused while not visible
    if (!isAdmin) return;
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [isAdmin, load, active]);

  const run: Run = async (key, fn) => {
    setBusy(key);
    setError('');
    try {
      await fn();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
      // Turning a bot on before the terms are accepted: open them right here.
      if ((e as { json?: { reason?: string } }).json?.reason === 'terms') setTermsOpen(true);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setBusy(null);
      setArmed(null);
    }
  };

  /**
   * Only for risky actions (real money, closing or deleting): first tap arms
   * and relabels the button, second tap within 5 s fires. Everything else is
   * a single tap.
   */
  const armTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const confirmTap: ConfirmTap = (key, fn) => {
    if (armed !== key) {
      setArmed(key);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      if (armTimer.current) clearTimeout(armTimer.current);
      armTimer.current = setTimeout(() => setArmed((k) => (k === key ? null : k)), 5000);
      return;
    }
    if (armTimer.current) clearTimeout(armTimer.current);
    void run(key, fn);
  };

  // Pause the 3D world while it's scrolled out of view, so the JS thread is
  // free for taps and typing further down the screen.
  const { height: viewH } = useWindowDimensions();
  const worldBox = useRef({ y: 0, h: 0 });
  const [worldVisible, setWorldVisible] = useState(true);
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = e.nativeEvent.contentOffset.y;
    const { y: wy, h } = worldBox.current;
    const visible = h === 0 || (wy + h > y && wy < y + viewH);
    if (visible !== worldVisible) setWorldVisible(visible);
  };

  if (!isAdmin) {
    return (
      <View style={[styles.root, { backgroundColor: colors.background }]}>
        <View style={styles.gate}>
          <Ionicons name="shield-outline" size={30} color={colors.mutedForeground} />
          <Text style={[styles.gateTitle, { color: colors.foreground }]}>Admin only</Text>
          <Btn label="Go back" onPress={() => (router.canGoBack() ? router.back() : router.replace('/(tabs)'))} />
        </View>
      </View>
    );
  }

  const r = data?.runner;

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <ScrollView key={displayTz} ref={scrollRef} contentContainerStyle={styles.content} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag" onScroll={onScroll} scrollEventThrottle={200} stickyHeaderIndices={[1]}>
        <View style={styles.topBar}>
          <Pressable onPress={() => (router.canGoBack() ? router.back() : router.replace('/(tabs)'))} style={styles.backButton} accessibilityRole="button">
            <Ionicons name="arrow-back" size={21} color={colors.foreground} />
          </Pressable>
          <View style={{ flex: 1 }}>
            <Text style={[styles.eyebrow, { color: colors.primary }]}>WICK BETTS / ADMIN</Text>
            <Text style={[styles.title, { color: colors.foreground }]}>Auto-trader</Text>
          </View>
          <NotificationBell api={api} alerts={data?.alerts ?? null} busy={busy} />
        </View>
        {/* Pinned while scrolling: which bot's sections show. */}
        <BotTabs api={adminApi} tab={tab} onChange={setTab} />

        <Collapsible id="mode" title="Mode · demo / live per bot" summary={modeSummary(modeStatus)?.text ?? null}
          summaryColor={modeSummary(modeStatus)?.anyLive ? LIVE_RED : GREEN}>
        <ModeSwitch
          status={modeStatus}
          api={adminApi}
          onChanged={() => void load()}
          fixes={
            crypto ? (
              <WalletPanel
                compact
                wallet={{ connected: crypto.settings.walletConnected, publicKey: crypto.settings.walletPublicKey }}
                info={walletInfo(crypto.settings)}
                balanceSol={crypto.balances.liveSol}
                api={adminApi}
                run={run}
                busy={busy}
                armed={armed}
                confirmTap={confirmTap}
              />
            ) : null
          }
        />
        </Collapsible>

        {error ? <Text style={[ui.error, { color: colors.destructive }]}>{error}</Text> : null}

        <TermsSheet visible={termsOpen} onClose={() => setTermsOpen(false)} api={api} onAccepted={() => void load()} />

        {loading || !data ? (
          <ActivityIndicator style={{ marginTop: 40 }} color={colors.primary} />
        ) : (
          <>
            {/* LIVE trades from low win-rate lanes wait here for Approve / Skip (hidden when there are none). */}
            <ApprovalsCard api={api} />
            {/* First-time setup: one guide per bot, every step checked against the real state. */}
            <Collapsible id="setup" title="Setup guide" defaultOpen={!setup || setup.guides.some((g) => !g.ready)}
              summary={setup ? `${setup.guides.filter((g) => g.ready).length} of ${setup.guides.length} bots ready` : null}
              summaryColor={setup && setup.guides.every((g) => g.ready) ? GREEN : undefined}>
              <SetupGuide api={api} adminApi={adminApi} run={run} busy={busy} refreshKey={tick} onTerms={needTerms} onState={setSetup} />
            </Collapsible>
            {tab === 'all' ? (
              // Every bot's open and closed trades in one list (filter chips inside narrow it).
              <TradesDashboardCard api={adminApi} active={modeStatus?.mode ?? 'demo'} />
            ) : null}
            {on('accounts') ? (
            <Collapsible id="accounts" title="Accounts the bots can trade" summary={`${data.accounts.filter((a) => a.enabled).length} of ${data.accounts.length} trading`}>
              <AccountsTradeCard accounts={data.accounts} api={api} run={run} busy={busy} armed={armed} confirmTap={confirmTap} allowLive={Boolean(r?.allowLive)}
                termsAccepted={termsAccepted} onNeedTerms={needTerms} roles={copyRoles(copy)} mode={modeStatus?.mode ?? 'demo'} />
            </Collapsible>
            ) : null}
            {on('copy') ? (
            <Collapsible id="copy" title="Copy trading · leader → followers" defaultOpen={false}
              summary={copy ? `${copy.groups.filter((g) => g.enabled).length} on` : null}>
              <CopyTradingCard api={api} run={run} busy={busy} armed={armed} confirmTap={confirmTap} termsAccepted={termsAccepted} onNeedTerms={needTerms} refreshKey={tick} onState={setCopy} />
            </Collapsible>
            ) : null}
            <View onLayout={(e) => { worldBox.current = { y: e.nativeEvent.layout.y, h: e.nativeEvent.layout.height }; }}>
            <BotWorld
              api={adminApi}
              paused={!worldVisible}
              controls={<BotControlCard overview={data} busy={busy} armed={armed} confirmTap={confirmTap} api={api} />}
              controlTone={r?.enabled === false ? 'off' : data.accounts.some((a) => a.enabled) ? 'on' : 'idle'}
              // Market context + the AI analyst's brief live in the newspaper on the platform.
              newspaper={
                <>
                  <AnalystCard analyst={data.analyst} busy={busy} run={run} api={api} />
                  <SectorCard scan={data.sectorScan} busy={busy} run={run} api={api} adminApi={adminApi} />
                  <VisionCard api={api} busy={busy} run={run} />
                  <ContextCard context={data.context} symbols={data.symbols} busy={busy} run={run} api={api} />
                </>
              }
              edition={
                data.analyst?.latest
                  ? { id: `analyst:${data.analyst.latest.at}`, headline: `${String(data.analyst.latest.regime ?? 'Market')}: ${String(data.analyst.latest.summary ?? '').split('. ')[0]}`.slice(0, 160) }
                  : data.context
                    ? { id: `context:${Math.floor(data.context.at / 3_600_000)}`, headline: data.context.macro ? `${data.context.macro.regime}: ${data.context.macro.note}`.slice(0, 160) : 'Market context' }
                    : null
              }
              data={{
                mode: modeStatus?.mode ?? 'demo',
                accounts: data.accounts,
                agents: data.context?.agents ?? [],
                symbols: data.context?.symbols ?? {},
                regime: data.analyst?.latest?.regime ?? data.context?.macro?.regime ?? null,
                crypto: crypto
                  ? {
                      enabled: crypto.settings.enabled,
                      feedConnected: crypto.feed.connected,
                      launchesSeen: crypto.scanner.launchesSeen,
                      marketLabel: crypto.context?.label ?? null,
                      todayPnlSol: crypto.today.pnlSol,
                      halted: crypto.settings.haltedReason,
                    }
                  : null,
              }}
            />
            </View>
            {on('capital') ? (
            <Collapsible id="capital" title="Capital & risk · every bot">
              <BalancesPanel api={adminApi} theme="app" />
              {(() => {
                const mode = modeStatus?.mode ?? 'demo';
                const inMode = data.accounts.filter((a) => a.environment === mode);
                if (!inMode.length) return null;
                const level = ((inMode[0] as { riskProfile?: Level }).riskProfile ?? 'moderate') as Level;
                const mixed = inMode.some((a) => ((a as { riskProfile?: Level }).riskProfile ?? 'moderate') !== level);
                const capital = inMode.reduce((m, a) => Math.max(m, a.lastEquity ?? 0), 0) || 500;
                return (
                  <View style={{ marginTop: 10 }}>
                    <Text style={[ui.fieldLabel, { color: colors.mutedForeground }]}>RISK LEVEL · ALL {mode.toUpperCase()} ACCOUNTS{mixed ? ' (currently mixed)' : ''}</Text>
                    <RiskLevelPicker
                      api={api}
                      profiles={data.riskProfiles}
                      value={level}
                      capital={capital}
                      maxRiskPct={data.limits.maxRiskPerTradePct}
                      applyLabel={`Apply to ${inMode.length} ${mode} account${inMode.length === 1 ? '' : 's'}`}
                      note={mode === 'live' ? 'LIVE money: this changes real accounts.' : 'Applies to GenesisFX and Tradovate demo accounts; each account can still be set on its own below.'}
                      onApply={(v) => void run('risk-all', async () => { for (const a of inMode) await api(`/accounts/${a.id}`, 'PATCH', { riskProfile: v }); })}
                    />
                  </View>
                );
              })()}
            </Collapsible>
            ) : null}
            {on('prop') ? (
            <Collapsible id="prop" title="Prop firm bot · Lucid" defaultOpen={false}
              summary={(() => { const n = data.accounts.filter((x) => (x as { propFirm?: string | null }).propFirm).length; return n ? `${n} account${n === 1 ? '' : 's'}` : null; })()}>
              <PropFirmCard api={api} run={run} busy={busy} confirmTap={confirmTap} />
            </Collapsible>
            ) : null}
            {on('crypto') ? (
            <Collapsible id="crypto" title="Crypto bot"
              summary={crypto ? `${crypto.settings.enabled ? 'on' : 'off'} · ${crypto.settings.mode === 'live' ? 'LIVE' : 'paper'} · today ${crypto.today.pnlSol >= 0 ? '+' : '−'}${Math.abs(crypto.today.pnlSol).toFixed(3)} SOL` : null}
              summaryColor={crypto ? (crypto.today.pnlSol >= 0 ? GREEN : colors.destructive) : undefined}>
              <EnvToggle value={cryptoView ?? (crypto?.settings.walletConnected || crypto?.settings.mode === 'live' ? 'live' : 'demo')} onChange={setCryptoView} demoLabel="DEMO · paper" liveLabel="LIVE · real SOL"
                active={crypto?.settings.mode === 'live' ? 'live' : 'demo'} />
              <TradesDashboardCard api={adminApi} only="crypto" view={cryptoView ?? (crypto?.settings.walletConnected || crypto?.settings.mode === 'live' ? 'live' : 'demo')} />
              <CryptoBotCard data={crypto} api={adminApi} run={run} busy={busy} armed={armed} confirmTap={confirmTap}
                view={cryptoView ?? (crypto?.settings.walletConnected || crypto?.settings.mode === 'live' ? 'live' : 'demo')} />
            </Collapsible>
            ) : null}
            {on('watchlist') ? (
            <Collapsible id="watchlist" title="Bot watchlist · tickers the bots search">
              <BotWatchlistPicker adminApi={adminApi} run={run} busy={busy} />
            </Collapsible>
            ) : null}
            {/* One options bot: the lab learns on Alpaca paper; the desk trades Robinhood once the lab's record unlocks live. */}
            {on('stocks') ? (
            <Collapsible id="stocks" title="Stock bot · Robinhood" defaultOpen={false}>
              <StockBotCard adminApi={adminApi} run={run} busy={busy} confirmTap={confirmTap} armed={armed} />
            </Collapsible>
            ) : null}
            {on('options') ? (
            <Collapsible id="options" title="Options bot" defaultOpen={false}
              summary={(modeStatus?.bots?.options?.mode ?? 'demo') === 'live' ? 'LIVE · Robinhood' : 'demo · Alpaca paper lab'}>
              {/* DEMO: the lab learns on Alpaca paper. LIVE: the desk trades Robinhood once the lab's record unlocks it. */}
              <EnvToggle value={optionsView ?? (rhConnected ? 'live' : modeStatus?.bots?.options?.mode ?? 'demo')} onChange={setOptionsView}
                demoLabel="DEMO · lab (paper)" liveLabel="LIVE · Robinhood desk" active={modeStatus?.bots?.options?.mode ?? 'demo'} />
              {(optionsView ?? (rhConnected ? 'live' : modeStatus?.bots?.options?.mode ?? 'demo')) === 'demo' ? (
                <>
                  <TradesDashboardCard api={adminApi} only="options" view="demo" />
                  <OptionsLabCard adminApi={adminApi} run={run} busy={busy} />
                </>
              ) : (
                // LIVE: the Agentic account's P&L, then the desk's proposals and fills.
                <>
                  <RobinhoodLiveCard adminApi={adminApi} />
                  <OptionsDeskCard adminApi={adminApi} run={run} busy={busy} confirmTap={confirmTap} />
                </>
              )}
              <View style={{ height: 14 }} />
              <Text style={[ui.section, { color: colors.mutedForeground }]}>OPTIONS THAT FIT YOUR BALANCE</Text>
              <AffordabilityCard adminApi={adminApi} run={run} busy={busy} />
            </Collapsible>
            ) : null}

            {/* Futures: demo and live accounts in one section; the toggle picks which to show. */}
            {(() => {
              const fut = data.accounts.filter((a) => !(a as { propFirm?: string | null }).propFirm);
              const shown = futuresView ?? (data.accounts.some((x) => x.environment === 'live' && !(x as { propFirm?: string | null }).propFirm) ? 'live' : modeStatus?.mode ?? 'demo');
              const sum = (env: 'demo' | 'live') => {
                const list = fut.filter((a) => a.environment === env && a.lastEquity !== null);
                return list.length ? fmtMoney(list.reduce((x, a) => x + (a.lastEquity ?? 0), 0), list[0]!.currency) : '—';
              };
              const list = fut.filter((a) => a.environment === shown);
              return fut.length && on('futures-accounts') ? (
                <Collapsible id="futures-accounts" title="Futures · GenesisFX accounts" summary={`${shown} ${sum(shown)}`}>
                  <EnvToggle value={shown} onChange={setFuturesView} active={modeStatus?.mode ?? 'demo'} />
                  <LivePricesStrip api={adminApi} env={shown} symbols={[...new Set(data.strategies.filter((st) => st.enabled && list.some((a) => a.id === st.accountId)).map((st) => st.symbol))]} />
                  <TradesDashboardCard api={adminApi} only="futures" view={shown} active={modeStatus?.mode ?? 'demo'} />
                  {list.length === 0 ? (
                    <Text style={[ui.small, { color: colors.mutedForeground }]}>No {shown} account connected. Add one in Connect brokers.</Text>
                  ) : null}
                  {list.map((a) => (
                    <AccountCard
                      key={a.id}
                      account={a}
                      overview={data}
                      mode={modeStatus?.mode ?? 'demo'}
                      propMode={modeStatus?.bots?.prop.mode ?? 'demo'}
                      strategies={data.strategies.filter((st) => st.accountId === a.id)}
                      busy={busy}
                      armed={armed}
                      run={run}
                      confirmTap={confirmTap}
                      api={api}
                    />
                  ))}
                </Collapsible>
              ) : null;
            })()}

            {!on('prop-accounts') ? null : data.accounts.filter((a) => (a as { propFirm?: string | null }).propFirm).map((a) => (
              <Collapsible key={a.id} id={`acct-${a.id}`} title={`${a.label} · ${a.environment === 'live' ? 'LIVE' : 'demo'}`}
                summary={a.lastEquity !== null ? fmtMoney(a.lastEquity, a.currency) : null}>
              <AccountCard
                key={a.id}
                account={a}
                overview={data}
                mode={modeStatus?.mode ?? 'demo'}
                propMode={modeStatus?.bots?.prop.mode ?? 'demo'}
                strategies={data.strategies.filter((st) => st.accountId === a.id)}
                busy={busy}
                armed={armed}
                run={run}
                confirmTap={confirmTap}
                api={api}
              />
              </Collapsible>
            ))}

            {on('connect') ? (
            <Collapsible id="connect" title="Connect brokers" defaultOpen={data.accounts.length === 0}
              summary={`${data.accounts.length} account${data.accounts.length === 1 ? '' : 's'} · GenesisFX, Tradovate, Robinhood, Alpaca`}>
              {/* Every broker in one place: GenesisFX (CFDs), Tradovate (CME futures, Lucid prop accounts), Robinhood, Alpaca. */}
              <ConnectCard busy={busy} run={run} api={api} disabled={!r?.encryptionKeySet} connected={data.accounts.filter((a) => (a as { provider?: string }).provider !== 'tradovate')} />
              <TradovateConnectCard busy={busy} run={run} api={api} disabled={!r?.encryptionKeySet} connected={data.accounts.filter((a) => (a as { provider?: string }).provider === 'tradovate')} />
              {/* Accounts a Tradovate sign-in found, waiting to be added (Lucid evaluation / funded). */}
              <SignInPicker api={api} run={run} busy={busy} termsAccepted={termsAccepted} onNeedTerms={needTerms} refreshKey={tick} />
              <RobinhoodConnectRow adminApi={adminApi} run={run} busy={busy} armed={armed} confirmTap={confirmTap} />
              <AlpacaRow adminApi={adminApi} />
            </Collapsible>
            ) : null}
            {r && !r.encryptionKeySet ? (
              <Text style={[ui.small, { color: ORANGE }]}>The server has no encryption key for broker passwords: set CLERK_SECRET_KEY or AUTOTRADE_ENCRYPTION_KEY in Railway.</Text>
            ) : null}

            {on('activity') ? (() => {
            // Only the selected side's activity: viewing LIVE hides everything from demo accounts.
            const viewEnv = futuresView ?? (data.accounts.some((x) => x.environment === 'live' && !(x as { propFirm?: string | null }).propFirm) ? 'live' : modeStatus?.mode ?? 'demo');
            const envOf = new Map(data.accounts.map((a) => [a.id, a.environment === 'live' ? 'live' : 'demo']));
            const events = data.events.filter((e) => !envOf.has(e.accountId) || envOf.get(e.accountId) === viewEnv);
            return (
            <Collapsible id="activity" title={`Activity · ${viewEnv === 'live' ? 'LIVE' : 'DEMO'}`} summary={`${events.length} recent`}>
            {events.length === 0 ? (
              <Text style={[ui.small, { color: colors.mutedForeground }]}>Nothing yet on {viewEnv === 'live' ? 'live' : 'demo'}.</Text>
            ) : (
              events.map((e) => {
                // Bots working together (desk decisions) stand out in cyan; Bot World animates them too.
                const desk = isDeskEvent(e.message);
                return (
                <View key={e.id} style={[styles.eventRow, { borderBottomColor: colors.border }, desk && { borderLeftWidth: 3, borderLeftColor: DESK_CYAN, paddingLeft: 6 }]}>
                  {desk ? (
                    <View style={{ backgroundColor: 'rgba(34,211,238,0.15)', borderColor: DESK_CYAN, borderWidth: 1, borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2, alignSelf: 'flex-start' }}>
                      <Text style={{ color: DESK_CYAN, fontSize: 10, fontWeight: '800', letterSpacing: 0.5 }}>DESK</Text>
                    </View>
                  ) : null}
                  <Tag tone={eventTone(e.kind)}>{e.kind.replace('_', ' ')}</Tag>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.eventMsg, { color: desk ? DESK_CYAN : colors.foreground }]}>{e.symbol ? `${e.symbol} · ` : ''}{e.message}</Text>
                    <Text style={[ui.small, { color: colors.mutedForeground }]}>{fmtTime(e.createdAt)}</Text>
                  </View>
                </View>
                );
              })
            )}
            </Collapsible>
            );
            })() : null}
          </>
        )}
      </ScrollView>
    </View>
  );
}

type SettingsTab = 'risk' | 'balance' | 'alerts' | 'account';

function AccountCard({ account: a, overview, mode, propMode = 'demo', busy, armed, run, confirmTap, api }: {
  account: Account; overview: Overview; mode: 'demo' | 'live'; propMode?: 'demo' | 'live'; strategies: Strategy[]; busy: string | null; armed: string | null;
  run: Run; confirmTap: ConfirmTap; api: Api;
}) {
  const colors = useColors();
  const [showRules, setShowRules] = useState(false);
  const [showRisk, setShowRisk] = useState(false);
  const [rules, setRules] = useState<Record<string, string>>({});
  const [showFunds, setShowFunds] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('risk');
  const [funds, setFunds] = useState({ liveCapitalUsd: '', tradeCreditUsd: '', leverage: '500' });
  const [fundsMsg, setFundsMsg] = useState('');
  const [brokerRead, setBrokerRead] = useState('');
  const [creditInput, setCreditInput] = useState('');
  const tradelocker = (a as { provider?: string }).provider !== 'tradovate';
  const notificationsOn = a.notificationsEnabled !== false;

  const isLive = a.environment === 'live';
  const dd = a.dayStartEquity && a.lastEquity !== null ? ((a.lastEquity - a.dayStartEquity) / a.dayStartEquity) * 100 : null;
  const status = a.haltedReason ? 'HALTED' : a.enabled ? 'ON' : 'OFF';

  // Demo starts on one tap; real money needs a second tap.
  const turnOn = () =>
    isLive
      ? confirmTap(`on-${a.id}`, () => api(`/accounts/${a.id}`, 'PATCH', { enabled: true, confirm: 'LIVE' }))
      : void run(`on-${a.id}`, () => api(`/accounts/${a.id}`, 'PATCH', { enabled: true }));
  // Lucid accounts follow the Prop switch (DEMO = evaluations only); others follow Futures.
  const funded = a.propPhase === 'funded' || a.propPlan === 'direct';
  const accountActiveInMode = a.propFirm ? propMode === 'live' || !funded : mode === a.environment;

  return (
    <Card style={[styles.card, isLive ? { borderColor: ORANGE, borderWidth: 1 } : null]}>
      <View style={ui.rowBetween}>
        <Text style={[ui.cardTitle, { color: colors.foreground }]} numberOfLines={1}>{a.label}</Text>
        <View style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
          <Tag tone={isLive ? 'red' : 'green'}>{isLive ? 'LIVE · REAL MONEY' : 'DEMO'}</Tag>
          <Tag tone={status === 'ON' ? 'green' : status === 'HALTED' ? 'orange' : 'muted'}>{status}</Tag>
          <Pressable onPress={() => setSettingsOpen(true)} hitSlop={10} accessibilityRole="button" accessibilityLabel={`Settings for ${a.label}`}
            style={({ pressed }) => ({ padding: 6, borderRadius: 999, borderWidth: 1, borderColor: colors.border, opacity: pressed ? 0.6 : 1 })}>
            <Ionicons name="settings-outline" size={16} color={colors.foreground} />
          </Pressable>
        </View>
      </View>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        {(a as { provider?: string }).provider === 'tradovate' ? `Tradovate · ${(a as { brokerAccNum?: string }).brokerAccNum ?? ''} · CME micro futures` : `${a.email} · ${a.server}`}
      </Text>
      {a.riskState?.auto !== false && a.riskState?.last ? (
        <Text style={[ui.small, { color: a.riskState.last.block ? colors.destructive : colors.mutedForeground }]}>
          Auto risk: {a.riskState.last.riskPct}% ≈ {fmtMoney((a.riskState.last.cash * a.riskState.last.riskPct) / 100, a.currency)} a trade · {a.riskState.last.maxOpen} open max · session loss limit {a.riskState.last.sessionLossPct}%
          {/your [\d.]+% setting/.test(a.riskState.last.note ?? '') ? ' · from your settings' : ' · from the cash tier'}
          {a.riskState.last.drawdownPct > 0 ? ` · down ${a.riskState.last.drawdownPct}% from peak` : ''}
          {/losses in a row/.test(a.riskState.last.note ?? '') ? ` · ${a.riskState.last.lossesInARow} losses in a row (half size)` : ''}
          {a.riskState.last.block ? `\n${a.riskState.last.block}` : ''}
        </Text>
      ) : null}
      <Pressable onPress={() => { setSettingsTab('risk'); setSettingsOpen(true); }} hitSlop={6} style={{ alignSelf: 'flex-start', marginTop: 4 }} accessibilityRole="button">
        <Text style={[ui.small, { color: colors.primary, fontFamily: 'Inter_600SemiBold' }]}>
          Risk: {(a.riskProfile ?? 'moderate').replace(/^./, (x) => x.toUpperCase())} · {a.riskPerTradeAmount ? `${fmtMoney(a.riskPerTradeAmount, a.currency)} fixed` : `${a.riskPerTradePct}%`} a trade · auto risk {a.riskState?.auto === false ? 'off' : 'on'} · change in settings
        </Text>
      </Pressable>


      {a.handLimit?.locked ? (
        <View style={{ marginTop: 12, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: colors.destructive, backgroundColor: 'rgba(239,68,68,0.10)' }}>
          <Text style={[ui.small, { color: colors.destructive, fontWeight: '700' }]}>SESSION LOCKOUT · HAND TRADES</Text>
          <Text style={[ui.small, { color: colors.foreground, marginTop: 4 }]}>
            {a.handLimit.used} of {a.handLimit.limit} hand trades used this {a.handLimit.sessionLabel}. Any new trade you open by hand is closed right away until {fmtTime(a.handLimit.unlocksAt)}. The bot's own lanes keep running.
          </Text>
        </View>
      ) : a.handLimit?.enabled && a.handLimit.used > 0 ? (
        <Text style={[ui.small, { color: a.handLimit.used >= a.handLimit.limit - 2 ? ORANGE : colors.mutedForeground, marginTop: 10 }]}>
          Hand trades this {a.handLimit.sessionLabel}: {a.handLimit.used} of {a.handLimit.limit} (then locked out until the next session)
        </Text>
      ) : null}

      <View style={[ui.btnRow, { marginTop: 12 }]}>
        <Metric label={isLive ? 'Equity (cash + open P&L)' : 'Equity'} value={fmtMoney(a.lastEquity, a.currency)} />
        <Metric label="This session" value={dd === null ? '—' : `${dd >= 0 ? '+' : ''}${dd.toFixed(2)}%`} tone={dd === null ? undefined : dd >= 0 ? 'good' : 'bad'} />
        <Metric label="Last check" value={fmtTime(a.lastTickAt)} />
      </View>

      {tradelocker ? (
        <View style={[ui.btnRow, { marginTop: 6 }]}>
          <Metric label="Balance (cash)" value={fmtMoney(a.lastCashBalance ?? null, a.currency)} />
          <Metric label={a.tradeCreditUsd ? 'Trade credit (fixed, margin only)' : 'Trade credit (from broker)'} value={fmtMoney(a.lastCredit ?? 0, a.currency)} />
          <Metric label="Free margin" value={fmtMoney(a.lastMarginAvailable ?? null, a.currency)} />
          <Metric label="Leverage" value="1:500" />
        </View>
      ) : null}
      {a.haltedReason ? <Text style={ui.warn}>Halted: {a.haltedReason}</Text> : null}
      {a.lastError ? <Text style={[ui.error, { color: colors.destructive }]}>Last error: {a.lastError}</Text> : null}

      <View style={ui.btnRow}>
        <Btn
          label={a.enabled ? 'Turn bot off' : armed === `on-${a.id}` ? 'Tap again: real money' : busy === `on-${a.id}` ? 'Starting…' : 'Turn bot on'}
          icon={a.enabled ? 'pause' : 'play'}
          tone={a.enabled ? 'default' : isLive ? 'danger' : 'go'}
          disabled={busy !== null || (!a.enabled && isLive && !overview.runner.allowLive)}
          onPress={() => (a.enabled ? void run(`off-${a.id}`, () => api(`/accounts/${a.id}`, 'PATCH', { enabled: false })) : turnOn())}
        />
        <Btn
          label={armed === `flat-${a.id}` ? 'Tap again: close ALL' : 'Stop & flatten'}
          icon="hand-left-outline"
          tone="danger"
          disabled={busy !== null}
          onPress={() => confirmTap(`flat-${a.id}`, () => api(`/accounts/${a.id}/flatten`, 'POST'))}
        />
        {a.haltedReason ? (
          <Btn label="Clear halt" icon="refresh" disabled={busy !== null} onPress={() => void run(`resume-${a.id}`, () => api(`/accounts/${a.id}/resume`, 'POST'))} />
        ) : null}
      </View>
      {a.enabled && !accountActiveInMode ? (
        <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>
          {a.propFirm
            ? 'On, but idle: this is a funded Lucid account and the Prop bot is in DEMO (evaluations only). Switch Prop to LIVE once its evaluation passes.'
            : `On, but idle: this is a ${a.environment.toUpperCase()} account and Futures is switched to ${isLive ? 'DEMO' : 'LIVE'}.`}
        </Text>
      ) : null}
      {!a.enabled && isLive && !overview.runner.allowLive ? (
        <Text style={[ui.small, { color: ORANGE, marginTop: 6 }]}>Locked: set AUTOTRADE_ALLOW_LIVE=true in Railway to allow live trading.</Text>
      ) : null}

      <Collapsible id={`board-${a.id}`} title="Live decision board">
        <DecisionBoard api={api} accountId={a.id} />
      </Collapsible>

      <Collapsible id={`pipeline-${a.id}`} title="Strategy pipeline & confluences">
        <PipelineCard api={api} accountId={a.id} />
      </Collapsible>

      <Modal visible={settingsOpen} animationType="slide" transparent onRequestClose={() => setSettingsOpen(false)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'flex-end' }}>
          <View style={{ maxHeight: '92%', backgroundColor: colors.background, borderTopLeftRadius: 18, borderTopRightRadius: 18, borderWidth: 1, borderColor: isLive ? ORANGE : colors.border, padding: 16 }}>
            <View style={ui.rowBetween}>
              <View style={{ flex: 1 }}>
                <Text style={[ui.cardTitle, { color: colors.foreground }]} numberOfLines={1}>{a.label} settings</Text>
                <Text style={[ui.small, { color: isLive ? ORANGE : colors.mutedForeground }]}>{isLive ? 'LIVE · real money: changes apply to this account only' : 'DEMO: changes apply to this account only'}</Text>
              </View>
              <Pressable onPress={() => setSettingsOpen(false)} hitSlop={10} accessibilityRole="button" accessibilityLabel="Close settings">
                <Ionicons name="close" size={22} color={colors.foreground} />
              </Pressable>
            </View>
            <Chips
              options={(tradelocker ? ['risk', 'balance', 'alerts', 'account'] : ['risk', 'alerts', 'account']) as readonly SettingsTab[]}
              value={settingsTab}
              onChange={setSettingsTab}
              labels={{ risk: 'Risk', balance: 'Balance & credit', alerts: 'Alerts', account: 'Account' }}
            />
            <ScrollView style={{ marginTop: 8 }} contentContainerStyle={{ paddingBottom: 30 }}>
              {settingsTab === 'risk' ? (
                <>
                <Btn
                  label={a.riskState?.auto === false ? 'Turn auto risk on' : 'Turn auto risk off'}
                  icon="speedometer-outline"
                  disabled={busy !== null}
                  onPress={() => void run(`auto-risk-${a.id}`, () => api(`/accounts/${a.id}/auto-risk`, 'POST', { on: a.riskState?.auto === false }))}
                />
                {!isLive ? (
                  <>
                    <Btn
                      label={a.riskState?.sprint?.on ? 'Turn Sprint off' : 'Turn Sprint on (demo)'}
                      icon="flash-outline"
                      disabled={busy !== null}
                      onPress={() => void run(`sprint-${a.id}`, () => api(`/accounts/${a.id}/sprint`, 'POST', { on: !a.riskState?.sprint?.on }))}
                    />
                    <Text style={[ui.small, { color: colors.mutedForeground }]}>
                      Sprint: 25% a trade at 1:2, 2 trades a day, done after a win or two losses; any setup with a backtest edge at 1:2 or better. 15% and 3 a day from 2.5× the start; back to normal risk at 5×.
                      {a.riskState?.sprint?.on && a.riskState.sprint.startCash ? ` Started at ${fmtMoney(a.riskState.sprint.startCash, a.currency)}.` : ''}
                      {a.riskState?.sprint?.graduatedAt ? ' Graduated: normal risk now.' : ''}
                    </Text>
                  </>
                ) : null}
                <Btn
                  label={a.riskState?.handLockout?.on ? `Hand-trade lockout: on (${a.riskState.handLockout.limit ?? 10} a session)` : 'Hand-trade lockout: off'}
                  icon="lock-closed-outline"
                  disabled={busy !== null}
                  onPress={() => void run(`hand-lockout-${a.id}`, () => api(`/accounts/${a.id}/hand-lockout`, 'POST', { on: !a.riskState?.handLockout?.on, limit: a.riskState?.handLockout?.limit ?? 10 }))}
                />
                <Text style={[ui.small, { color: colors.mutedForeground }]}>
                  Optional. When on, a trade you open by hand past the session's limit is closed right away, until the next session. Bot trades are never affected.
                </Text>
                <Text style={[ui.small, { color: colors.foreground, marginTop: 8 }]}>Small account mode</Text>
                <Chips
                  options={['auto', 'on', 'off'] as const}
                  value={a.riskState?.small?.mode ?? 'auto'}
                  onChange={(m) => void run(`small-${a.id}`, () => api(`/accounts/${a.id}/small-account`, 'POST', { mode: m, maxLots: a.riskState?.small?.maxLots ?? null }))}
                  labels={{ auto: 'Auto (under $1,000)', on: 'On', off: 'Off' }}
                />
                <Text style={[ui.small, { color: colors.mutedForeground }]}>
                  More trades at the minimum lot (never over 5% of cash at the stop), break-even at +0.4R then a tight trail. After a session with no bot trade it loosens so the next session finds one.
                </Text>
                <Text style={[ui.small, { color: colors.mutedForeground }]}>
                  {a.riskState?.auto !== false ? 'Ceiling from settings: ' : ''}Risk per trade: {a.riskPerTradeAmount ? `${fmtMoney(a.riskPerTradeAmount, a.currency)} fixed` : `${a.riskPerTradePct}%`}
                  {a.lastEquity ? ` ≈ ${fmtMoney(a.riskPerTradeAmount ?? (a.lastEquity * a.riskPerTradePct) / 100, a.currency)} now` : ''} · session loss limit {a.maxDailyLossPct}%
                  {a.lastEquity ? ` (${fmtMoney((a.lastEquity * a.maxDailyLossPct) / 100, a.currency)})` : ''}
                </Text>
                {isLive && tradelocker ? (
                  <View style={[ui.btnRow, { marginTop: 6 }]}>
                    <Btn
                      label={armed === `copy-${a.id}` ? 'Tap again: copy & turn demo off' : busy === `copy-${a.id}` ? 'Copying…' : 'Copy risk settings from demo'}
                      icon="copy-outline"
                      disabled={busy !== null}
                      onPress={() => confirmTap(`copy-${a.id}`, () => api(`/accounts/${a.id}/copy-from-demo`, 'POST', { turnDemoOff: true }))}
                    />
                  </View>
                ) : null}
                {isLive && tradelocker ? (
                  <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 4 }]}>
                    Live finds its own trades: it grades its own lanes on its own prices, using the real results of every bot (demo and live) as shared data, and benches a lane that loses here even if demo likes it. Going live copies only the demo's risk settings and switches the demo bot off; turn the demo back on to keep testing lanes.
                  </Text>
                ) : null}
                <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 10 }]}>RISK LEVEL</Text>
                {/* Picking a level (or "?") opens the simulator on this account's capital; nothing changes until Apply. */}
                <RiskLevelPicker
                  api={api}
                  profiles={overview.riskProfiles}
                  value={(a.riskProfile ?? 'moderate') as Level}
                  capital={a.lastEquity ?? 500}
                  maxRiskPct={overview.limits.maxRiskPerTradePct}
                  applyLabel={isLive ? 'Apply to this LIVE account' : 'Apply to this account'}
                  note={isLive ? 'LIVE money: this changes a real account.' : undefined}
                  onApply={(v) => void run(`profile-${a.id}`, () => api(`/accounts/${a.id}`, 'PATCH', { riskProfile: v }))}
                />

                <Disclosure label="RISK CALCULATOR · SIZE & STOP PER SYMBOL" open={showRisk} onToggle={() => setShowRisk((v) => !v)} />
                {showRisk ? (
                  <RiskPreviewCard account={a} timeframes={overview.timeframes} maxRiskPct={overview.limits.maxRiskPerTradePct} api={api} run={run} busy={busy} />
                ) : null}


                <Disclosure
                  label="ACCOUNT RISK RULES"
                  open={showRules}
                  onToggle={() => {
                    if (!showRules) setRules(Object.fromEntries(RISK_FIELDS.map((f) => [f.key, a[f.key] === null || a[f.key] === undefined ? '' : String(a[f.key])])));
                    setShowRules((v) => !v);
                  }}
                />
                {showRules ? (
                  <>
                    {RISK_FIELDS.map((f) => (
                      <Field key={f.key} label={f.label} hint={f.hint} value={rules[f.key] ?? ''} numeric={NUMERIC_RULES.has(f.key) || f.key === 'riskPerTradeAmount'}
                        onChange={(v) => setRules((p) => ({ ...p, [f.key]: v }))} />
                    ))}
                    <RiskExample account={a} rules={rules} maxPct={overview.limits.maxRiskPerTradePct} />
                    <View style={ui.btnRow}>
                      <Btn
                        label={busy === `rules-${a.id}` ? 'Saving…' : 'Save rules'}
                        icon="save-outline"
                        disabled={busy !== null}
                        onPress={() => void run(`rules-${a.id}`, () =>
                          api(`/accounts/${a.id}`, 'PATCH', Object.fromEntries(Object.entries(rules).map(([k, v]) => [
                            k,
                            k === 'riskPerTradeAmount' ? (v.trim() === '' ? null : Number(v)) : NUMERIC_RULES.has(k) ? Number(v) : v.trim(),
                          ]))))}
                      />
                    </View>
                  </>
                ) : null}

                </>
              ) : null}
              {settingsTab === 'balance' ? (
                <>
                {tradelocker ? (
                  <View style={[ui.btnRow, { marginTop: 6, alignItems: 'center' }]}>
                    <Btn
                      label={busy === `bal-${a.id}` ? 'Reading the broker…' : 'Refresh balance from broker'}
                      icon="refresh"
                      disabled={busy !== null}
                      onPress={() =>
                        void run(`bal-${a.id}`, async () => {
                          const r = await api<{ cash: number | null; equity: number | null; others: Array<{ accNum: string; name: string; balance: number | null }> }>(`/accounts/${a.id}/refresh-balance`, 'POST');
                          const others = r.others.filter((o) => o.balance !== null);
                          setBrokerRead(
                            `Broker says ${fmtMoney(r.equity, a.currency)} equity, ${fmtMoney(r.cash, a.currency)} cash on this account.` +
                              (others.length
                                ? ` Other accounts on this login: ${others.map((o) => `#${o.accNum} ${o.name} ${fmtMoney(o.balance, a.currency)}`).join(' · ')}. A transfer that doesn't show here may have gone to one of those.`
                                : ' No other accounts on this login. A transfer shows once the broker posts it to the account.'),
                          );
                        })
                      }
                    />
                    {brokerRead ? <Text style={[ui.small, { color: colors.mutedForeground, flex: 1 }]}>{brokerRead}</Text> : null}
                  </View>
                ) : null}
                {isLive ? (
                  <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 4 }]}>
                    Risk is sized from this account's real cash balance at the broker (trade credit never counts). Deposits and withdrawals move the session start, so they never count as profit or loss.
                  </Text>
                ) : null}
                {isLive && tradelocker ? (
                  <View style={{ marginTop: 8, gap: 6 }}>
                    <Text style={[ui.small, { color: colors.mutedForeground }]}>
                      {a.tradeCreditUsd
                        ? `Balance ${fmtMoney((a.lastCashBalance ?? 0) + (a.lastCredit ?? 0), a.currency)} = cash ${fmtMoney(a.lastCashBalance ?? 0, a.currency)} + trade credit ${fmtMoney(a.lastCredit ?? 0, a.currency)} (fixed, backs margin only). Cash is the real money: risk, P&L, the session and the drawdown use it. Deposits add to cash.`
                        : 'GenesisFX may show trade credit inside Balance without listing it. If part of the balance is credit, enter how much so cash = balance − credit.'}
                    </Text>
                    <View style={[ui.btnRow, { alignItems: 'flex-end' }]}>
                      <View style={{ flex: 1, minWidth: 160 }}>
                        <Field label="Trade credit inside the balance ($)" value={creditInput} numeric placeholder={a.tradeCreditUsd ? String(a.tradeCreditUsd) : 'e.g. 319.76'} onChange={setCreditInput} />
                      </View>
                      <Btn
                        label={busy === `credit-${a.id}` ? 'Saving…' : 'Set credit'}
                        disabled={busy !== null || !(Number(creditInput) > 0)}
                        onPress={() => void run(`credit-${a.id}`, () => api(`/accounts/${a.id}/balance-is-credit`, 'POST', { amount: Number(creditInput) }).then(() => setCreditInput('')))}
                      />
                      {a.tradeCreditUsd ? (
                        <Btn label="Clear" disabled={busy !== null} onPress={() => void run(`credit-${a.id}`, () => api(`/accounts/${a.id}/balance-is-credit`, 'POST', { clear: true }))} />
                      ) : null}
                    </View>
                  </View>
                ) : null}

                </>
              ) : null}
              {settingsTab === 'alerts' ? (
                <>
                <View style={[ui.rowBetween, { marginTop: 8 }]}>
                  <Text style={[ui.small, { color: colors.mutedForeground, flex: 1 }]}>
                    Notifications {notificationsOn ? 'on' : isLive ? 'off (critical LIVE alerts still come through)' : 'off'}
                  </Text>
                  <Switch
                    value={notificationsOn}
                    disabled={busy !== null}
                    onValueChange={(v) => void run(`notify-${a.id}`, () => api(`/accounts/${a.id}`, 'PATCH', { notificationsEnabled: v }))}
                    accessibilityLabel={`Notifications for ${a.label}`}
                  />
                </View>
                  <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>Trade, halt and error alerts for this account. Critical LIVE alerts (a halt, an unprotected trade, the hand-trade lockout) always come through.</Text>
                </>
              ) : null}
              {settingsTab === 'account' ? (
                <>
                  <Text style={[ui.small, { color: colors.mutedForeground }]}>
                    {(a as { provider?: string }).provider === 'tradovate' ? `Tradovate · ${(a as { brokerAccNum?: string }).brokerAccNum ?? ''}` : `${a.email} · ${a.server}`}
                  </Text>
                {(a as { provider?: string }).provider === 'tradovate' ? (
                  <View style={[ui.btnRow, { marginTop: 6 }]}>
                    <Btn label="Sign in with Tradovate" icon="log-in-outline" disabled={busy !== null}
                      onPress={() => void run(`tv-in-${a.id}`, async () => {
                        const r = await api<{ url: string }>('/tradovate/oauth/start', 'POST', { environment: a.environment, accountId: a.id });
                        await WebBrowser.openBrowserAsync(r.url);
                      })} />
                    <Btn label="Sign out" icon="log-out-outline" tone="danger" disabled={busy !== null}
                      onPress={() => confirmTap(`tv-out-${a.id}`, () => api(`/accounts/${a.id}/tradovate/signout`, 'POST'))} />
                  </View>
                ) : null}
                  <View style={[ui.btnRow, { marginTop: 12 }]}>
                    <Btn label={armed === `del-${a.id}` ? 'Tap again to remove' : 'Remove account'} icon="trash-outline" tone="danger" disabled={busy !== null}
                      onPress={() => confirmTap(`del-${a.id}`, () => api(`/accounts/${a.id}`, 'DELETE'))} />
                  </View>
                  <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 4 }]}>Removes the saved login, lanes and log here. It doesn't close positions: Stop & flatten first if any are open.</Text>
                </>
              ) : null}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </Card>
  );
}

/** Live example of the risk rules being edited, in money. */
function RiskExample({ account: a, rules, maxPct }: { account: Account; rules: Record<string, string>; maxPct: number }) {
  const colors = useColors();
  const eq = a.lastEquity;
  if (!eq) return <Text style={[ui.small, { color: colors.mutedForeground }]}>Examples in money show once the bot has read this account's equity.</Text>;
  const pct = Number(rules.riskPerTradePct) || 0;
  const amt = rules.riskPerTradeAmount?.trim() ? Number(rules.riskPerTradeAmount) : null;
  const riskPct = Math.min(amt && amt > 0 ? (amt / eq) * 100 : pct, maxPct);
  const risk = (eq * riskPct) / 100;
  const daily = (eq * (Number(rules.maxDailyLossPct) || 0)) / 100;
  return (
    <View style={[ui.subCard, { borderColor: colors.border }]}>
      <Text style={[ui.small, { color: colors.foreground }]}>
        On {fmtMoney(eq, a.currency)}: each trade risks <Text style={{ color: colors.destructive, fontFamily: 'Inter_700Bold' }}>{fmtMoney(risk, a.currency)}</Text> ({riskPct.toFixed(2)}%
        {amt && (amt / eq) * 100 > maxPct ? `, capped at ${maxPct}%` : ''}). At 2R a winner makes <Text style={{ color: GREEN, fontFamily: 'Inter_700Bold' }}>{fmtMoney(risk * 2, a.currency)}</Text>.
      </Text>
      <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 4 }]}>
        The bot stops for the day after losing {fmtMoney(daily, a.currency)}, about {risk > 0 ? Math.max(1, Math.floor(daily / risk)) : 0} full losses
; no limit on the number of trades.
      </Text>
    </View>
  );
}

const SERIES_LABEL: Record<string, string> = {
  NAS100: 'Nasdaq 100', SPX500: 'S&P 500', US30: 'Dow 30', XAUUSD: 'Gold', XAGUSD: 'Silver', GBPJPY: 'GBP/JPY', EURUSD: 'EUR/USD', GBPUSD: 'GBP/USD', USDJPY: 'USD/JPY', AUDUSD: 'AUD/USD', USDCAD: 'USD/CAD', USDCHF: 'USD/CHF', NZDUSD: 'NZD/USD',
  BTCUSD: 'Bitcoin', ETHUSD: 'Ethereum', SOLUSD: 'Solana', VIX: 'VIX', DXY: 'Dollar index', US10Y: '10-yr yield',
};

/** Which free API is feeding each series, and how fresh it is. */
function MarketDataList({ data }: { data: Overview['marketData'] }) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  if (!data) return null;
  const ok = data.series.filter((x) => x.source && !(x.error && !x.fetchedAt));
  const failing = data.series.filter((x) => x.error && !x.source);
  return (
    <View style={{ marginTop: 8 }}>
      <Pressable onPress={() => setOpen((v) => !v)} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Ionicons name={failing.length ? 'cloud-offline-outline' : 'cloud-done-outline'} size={15} color={failing.length ? ORANGE : GREEN} />
        <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>
          Live market data: {ok.length} feeds{failing.length ? `, ${failing.length} failing` : ''}
          {data.twelveData.configured ? ` · Twelve Data ${data.twelveData.creditsToday}/800 today` : ' · add TWELVE_DATA_API_KEY for gold, FX and indexes'}
        </Text>
        <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={14} color={colors.mutedForeground} />
      </Pressable>
      {open
        ? data.series.map((x) => (
            <View key={x.key} style={[ui.rowBetween, { paddingVertical: 3 }]}>
              <Text style={[ui.small, { color: colors.foreground, width: 92 }]}>{SERIES_LABEL[x.key] ?? x.key}</Text>
              <Text style={[ui.small, { color: x.source ? colors.mutedForeground : ORANGE, flex: 1 }]} numberOfLines={2}>
                {x.source ?? `no data: ${x.error ?? 'not fetched yet'}`}
                {x.lastBarAt ? ` · ${fmtTime(x.lastBarAt)}` : ''}
              </Text>
            </View>
          ))
        : null}
    </View>
  );
}

/** Top of the screen: what's running on its own, and the master controls. */
function BotControlCard({ overview, busy, armed, confirmTap, api }: {
  overview: Overview; busy: string | null; armed: string | null; confirmTap: ConfirmTap; api: Api;
}) {
  const colors = useColors();
  const r = overview.runner;
  const on = overview.accounts.filter((a) => a.enabled);
  const last = r.lastMarketTickAt ?? null;
  const agentsOk = last !== null && Date.now() - last < 5 * 60_000 && !r.lastMarketError;
  const ctx = overview.context;
  return (
    <Card style={styles.card}>
      <View style={ui.rowBetween}>
        <Text style={[ui.cardTitle, { color: colors.foreground }]}>Bot control</Text>
        <Tag tone={!r.enabled ? 'orange' : on.length ? 'green' : 'muted'}>{!r.enabled ? 'STOPPED ON SERVER' : on.length ? `TRADING ${on.length}/${overview.accounts.length}` : 'NOT TRADING'}</Tag>
      </View>

      <View style={[styles.statusRow, { borderColor: colors.border }]}>
        <Ionicons name={agentsOk ? 'pulse' : 'alert-circle-outline'} size={16} color={agentsOk ? GREEN : ORANGE} />
        <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>
          {agentsOk ? 'Market agents run automatically every minute' : last === null ? 'Market agents start within a minute of the server starting' : 'Market agents are behind'}
          {last !== null ? ` · last run ${fmtTime(last)}` : ''}
          {r.lastMarketError ? ` · ${r.lastMarketError}` : ''}
        </Text>
      </View>
      <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 4 }]}>
        Indexes, VIX, dollar, rates, relationships, news and the calendar refresh every few minutes; the sector scan runs every 2 hours in US hours
        {r.anthropicKeySet ? '; the AI analyst writes a daily brief and hourly updates.' : '. The AI analyst and news reader are off until ANTHROPIC_API_KEY is set in Railway.'}
        {ctx?.priceSources && Object.values(ctx.priceSources).some((v) => v !== 'broker') ? ' Prices come from free market data until a GenesisFX account is connected.' : ''}
        {' '}Every trade uses all of them together.
      </Text>

      <MarketDataList data={overview.marketData} />

      <View style={[ui.btnRow, { marginTop: 10 }]}>
        {on.length ? (
          <Btn
            label={armed === 'pause-all' ? 'Tap again: pause all' : 'Pause all trading'}
            icon="pause-circle-outline"
            tone="danger"
            disabled={busy !== null}
            onPress={() => confirmTap('pause-all', () => api('/pause-all', 'POST'))}
          />
        ) : null}
      </View>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        {overview.accounts.length === 0
          ? 'Connect a GenesisFX account below, add a strategy, then turn the bot on for that account.'
          : on.length
            ? `Trading on ${on.map((a) => a.label).join(', ')}. Pause all turns every account off; open trades keep their stops and targets.`
            : 'No account is trading. Turn the bot on in an account below.'}
        {r.allowLive ? '' : ' Live accounts stay locked until AUTOTRADE_ALLOW_LIVE=true is set in Railway (a safety switch for real money).'}
        {r.enabled ? '' : ' AUTOTRADE_ENABLED=false is set in Railway, which stops all trading.'}
      </Text>
    </Card>
  );
}

function Disclosure({ label, open, onToggle }: { label: string; open: boolean; onToggle: () => void }) {
  const colors = useColors();
  return (
    <Pressable onPress={onToggle} style={styles.disclosure} accessibilityRole="button">
      <Text style={[ui.section, { color: colors.mutedForeground, marginTop: 0, marginBottom: 0 }]}>{label}</Text>
      <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={14} color={colors.mutedForeground} />
    </Pressable>
  );
}

type Presets = {
  genesisfx: { name: string; platform: string; server: string; signupUrl: string; affiliateDisclosure: string };
  adminLive: { label: string; accountNumber: string; server: string; environment: 'demo' | 'live' };
};
const DEFAULT_PRESETS: Presets = {
  genesisfx: {
    name: 'GenesisFX Markets', platform: 'TradeLocker', server: 'GenFX',
    signupUrl: 'https://dashboard.genesisfxmarkets.com/auth/register?ref=GFX11D25B98',
    affiliateDisclosure: 'WickBetts may earn a referral fee if you open a GenesisFX account with this link.',
  },
  adminLive: { label: 'WICKBOT', accountNumber: 'L#931145', server: 'GenFX', environment: 'live' },
};

function ConnectCard({ busy, run, api, disabled, connected }: { busy: string | null; run: Run; api: Api; disabled: boolean; connected: Overview['accounts'] }) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const empty = { label: '', environment: 'demo' as 'demo' | 'live', server: 'GenFX', email: '', password: '', accountNumber: '' };
  const [form, setForm] = useState(empty);
  // GenFX server, the WickBetts GenesisFX signup link and the owner's WICKBOT live account (server: brokerPresets.ts).
  const [presets, setPresets] = useState<Presets>(DEFAULT_PRESETS);
  useEffect(() => {
    if (!open) return;
    void api<Presets>('/presets').then(setPresets).catch(() => undefined);
  }, [open, api]);
  const [choices, setChoices] = useState<Choice[] | null>(null);
  // Several accounts on one login: which to add, and which the Futures bot may trade.
  const [addIds, setAddIds] = useState<string[]>([]);
  const [tradeIds, setTradeIds] = useState<string[]>([]);
  const [formError, setFormError] = useState('');
  const [done, setDone] = useState('');
  const set = (p: Partial<typeof empty>) => {
    setForm((f) => {
      const next = { ...f, ...p };
      // "L#931145" is a live account, "D#…" a demo one: set the mode to match.
      if (p.accountNumber !== undefined) {
        const head = p.accountNumber.trim().toUpperCase();
        if (head.startsWith('L')) next.environment = 'live';
        else if (head.startsWith('D')) next.environment = 'demo';
      }
      return next;
    });
    setFormError('');
  };
  const fillAdminLive = () =>
    set({ environment: presets.adminLive.environment, server: presets.adminLive.server, label: presets.adminLive.label, accountNumber: presets.adminLive.accountNumber });
  const ready = form.email.trim().includes('@') && form.password.length > 0;
  const toggleIn = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

  const submit = (picked?: { add: string[]; trade: string[] }) =>
    run('connect', async () => {
      setFormError('');
      try {
        const r = await api<{ note?: string | null; accounts?: Array<{ label: string; enabled: boolean }> }>('/accounts', 'POST', {
          ...form,
          email: form.email.trim(),
          server: form.server.trim() || presets.genesisfx.server,
          label: form.label.trim() || 'GenesisFX',
          accountNumber: form.accountNumber.trim() || undefined,
          ...(picked ? { brokerAccountIds: picked.add, tradeIds: picked.trade } : {}),
        });
        const env = form.environment;
        setForm(empty);
        setChoices(null);
        setAddIds([]);
        setTradeIds([]);
        setOpen(false);
        const added = r?.accounts ?? [];
        const trading = added.filter((a) => a.enabled).length;
        setDone(
          `Connected ${added.length || 1} account${added.length === 1 ? '' : 's'}.${r?.note ? ` ${r.note}.` : ''} ` +
            (env === 'demo'
              ? trading
                ? `The Futures bot trades ${trading} of them; change that any time in Accounts the bots can trade.`
                : 'The bot is off on them until you switch them on in Accounts the bots can trade.'
              : 'LIVE accounts stay off until you turn them on.'),
        );
      } catch (e) {
        const err = e as Error & { status?: number; json?: { choices?: Choice[] } };
        if (err.status === 409 && err.json?.choices) {
          const fresh = err.json.choices.filter((c) => !c.connected);
          setChoices(err.json.choices);
          setAddIds(fresh.map((c) => c.id));
          setTradeIds(form.environment === 'demo' ? fresh.map((c) => c.id) : []);
          return;
        }
        // Show the reason right here, next to the fields.
        setFormError(err.message);
        throw e;
      }
    });

  if (!open) {
    return (
      <View style={{ marginBottom: 14 }}>
        {done ? <Text style={[ui.small, { color: GREEN, marginBottom: 6 }]}>{done}</Text> : null}
        <BrokerRow broker="genesisfx" ok={connected.length > 0} status={connected.length ? connected.map((a) => `${a.label} (${a.environment})`).join(', ') : 'Not connected'} action={connected.length ? 'Add account' : 'Connect'} disabled={disabled} onPress={() => { setOpen(true); setDone(''); }} />
      </View>
    );
  }

  return (
    <Card style={styles.card}>
      <Text style={[ui.cardTitle, { color: colors.foreground }]}>Connect GenesisFX (TradeLocker)</Text>
      <Text style={[ui.small, { color: colors.mutedForeground, marginBottom: 10 }]}>
        Copy these from the GenesisFX welcome email ("Your Account Details"). The server is already filled in (GenFX). Your password is encrypted on the server and never shown again.
      </Text>

      <Pressable onPress={fillAdminLive} accessibilityRole="button" style={[styles.pill, { borderColor: ORANGE, alignSelf: 'flex-start', marginBottom: 8 }]}>
        <Text style={[ui.btnText, { color: ORANGE }]}>
          Fill in {presets.adminLive.label} · {presets.adminLive.accountNumber} · {presets.adminLive.server} LIVE
        </Text>
      </Pressable>

      <Text style={[ui.fieldLabel, { color: colors.mutedForeground }]}>ACCOUNT MODE (from the email)</Text>
      <View style={[ui.btnRow, { marginBottom: 6 }]}>
        {(['demo', 'live'] as const).map((env) => (
          <Pressable key={env} onPress={() => set({ environment: env })} accessibilityRole="radio" accessibilityState={{ selected: form.environment === env }}
            style={[styles.pill, { borderColor: form.environment === env ? (env === 'live' ? LIVE_RED : colors.primary) : colors.border }]}>
            <Text style={[ui.btnText, { color: form.environment === env ? (env === 'live' ? LIVE_RED : colors.primary) : colors.mutedForeground }]}>
              {env === 'demo' ? 'DEMO' : 'LIVE (real money)'}
            </Text>
          </Pressable>
        ))}
      </View>

      <Field label="Login Email" kind="email" placeholder="you@example.com" value={form.email} onChange={(v) => set({ email: v })} />
      <Field label="Password" kind="password" placeholder="Password from the email" value={form.password} onChange={(v) => set({ password: v })}
        help="Type every character, including any punctuation at the end. Tap the eye to check it." />
      <Field label="Server" placeholder="GenFX" value={form.server} onChange={(v) => set({ server: v })}
        help='Filled in for GenesisFX ("GenFX"). Leave it unless your email says otherwise.' />
      <Field label="Account number" hint="optional" placeholder="L#931145" value={form.accountNumber} onChange={(v) => set({ accountNumber: v })}
        help="From the email (L# = live, D# = demo). Picks that account and sets the mode for you." />
      <Field label="Name in this app" hint="optional" placeholder={`GenesisFX ${form.environment}`} value={form.label} onChange={(v) => set({ label: v })} />
      <Text style={{ color: colors.mutedForeground, fontSize: 10, marginTop: -4, marginBottom: 6 }}>
        No account number? If your login has more than one account, you'll pick the ones to add next. LIVE accounts connect with the bot off.
      </Text>
      <Pressable onPress={() => void WebBrowser.openBrowserAsync(presets.genesisfx.signupUrl)} accessibilityRole="link" style={{ marginBottom: 8 }}>
        <Text style={[ui.small, { color: colors.primary }]}>No GenesisFX account yet? Open one here (WickBetts referral link) →</Text>
      </Pressable>

      {formError ? (
        <View style={[styles.statusRow, { borderColor: colors.destructive, marginTop: 4 }]}>
          <Ionicons name="alert-circle" size={16} color={colors.destructive} />
          <Text style={[ui.small, { color: colors.destructive, flex: 1 }]}>{formError}</Text>
        </View>
      ) : null}

      {choices ? (
        <>
          <Text style={[ui.section, { color: colors.mutedForeground }]}>THIS LOGIN HAS {choices.length} ACCOUNTS: PICK THE ONES TO ADD</Text>
          {choices.map((c) => {
            const add = addIds.includes(c.id);
            const trade = tradeIds.includes(c.id);
            return (
              <View key={c.id} style={[ui.subCard, { borderColor: add ? colors.primary : colors.border }]}>
                <Pressable disabled={c.connected} onPress={() => { setAddIds((l) => toggleIn(l, c.id)); if (add) setTradeIds((l) => l.filter((x) => x !== c.id)); }}
                  accessibilityRole="checkbox" accessibilityState={{ checked: add, disabled: !!c.connected }} style={{ flexDirection: 'row', gap: 10, alignItems: 'center' }}>
                  <Ionicons name={c.connected ? 'checkmark-done' : add ? 'checkbox' : 'square-outline'} size={20} color={c.connected ? colors.mutedForeground : add ? GREEN : colors.mutedForeground} />
                  <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>
                    {c.name} (#{c.accNum}){c.balance !== null ? ` · ${c.balance} ${c.currency ?? ''}` : ''}{c.connected ? ' · already connected' : ''}
                  </Text>
                </Pressable>
                {add && form.environment === 'demo' ? (
                  <Pressable onPress={() => setTradeIds((l) => toggleIn(l, c.id))} accessibilityRole="switch" accessibilityState={{ checked: trade }} style={{ flexDirection: 'row', gap: 10, alignItems: 'center', marginTop: 6 }}>
                    <Ionicons name={trade ? 'toggle' : 'toggle-outline'} size={24} color={trade ? GREEN : colors.mutedForeground} />
                    <Text style={[ui.small, { color: colors.foreground }]}>Futures bot may trade it now</Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
          {form.environment === 'live' ? <Text style={[ui.small, { color: ORANGE, marginTop: 6 }]}>LIVE accounts are added with the bot off; turn each on in its card.</Text> : null}
          <View style={[ui.btnRow, { marginTop: 8 }]}>
            <Btn label={busy === 'connect' ? 'Adding…' : `Add ${addIds.length} account${addIds.length === 1 ? '' : 's'}`} icon="add-circle-outline" tone="go" disabled={busy !== null || !addIds.length}
              onPress={() => void submit({ add: addIds, trade: tradeIds.filter((id) => addIds.includes(id)) })} />
            <Btn label="Cancel" onPress={() => { setOpen(false); setChoices(null); setFormError(''); }} />
          </View>
        </>
      ) : (
        <View style={[ui.btnRow, { marginTop: 8 }]}>
          <Btn label={busy === 'connect' ? 'Signing in to TradeLocker…' : 'Sign in & connect'} icon="log-in-outline" disabled={busy !== null || !ready} onPress={() => void submit()} />
          <Btn label="Cancel" onPress={() => { setOpen(false); setChoices(null); setFormError(''); }} />
        </View>
      )}
    </Card>
  );
}

/**
 * Connect a Tradovate account (regulated US futures broker). Needs Tradovate's
 * API Access add-on (live account with $1,000+): its API key ID (cid) and secret.
 * Trades CME micros on Databento real-time futures data.
 */
function TradovateConnectCard({ busy, run, api, disabled, connected }: { busy: string | null; run: Run; api: Api; disabled: boolean; connected: Overview['accounts'] }) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const empty = { label: '', environment: 'demo' as 'demo' | 'live', username: '', password: '', cid: '', sec: '', accountName: '' };
  const [form, setForm] = useState(empty);
  const [formError, setFormError] = useState('');
  const [done, setDone] = useState('');
  const set = (p: Partial<typeof empty>) => {
    setForm((f) => ({ ...f, ...p }));
    setFormError('');
  };
  const ready = form.username.trim().length > 0 && form.password.length > 0 && /^\d+$/.test(form.cid.trim()) && form.sec.trim().length > 0;
  const [useKey, setUseKey] = useState(false);
  const [oauth, setOauth] = useState<{ configured: boolean; redirectUri: string | null } | null>(null);
  useEffect(() => {
    if (!open) return;
    api<{ configured: boolean; redirectUri: string | null }>('/tradovate/oauth/config').then(setOauth).catch(() => setOauth(null));
  }, [open, api]);
  const signIn = () =>
    run('connect-tradovate', async () => {
      setFormError('');
      try {
        const r = await api<{ url: string }>('/tradovate/oauth/start', 'POST', { environment: form.environment, label: form.label.trim() || undefined });
        await WebBrowser.openBrowserAsync(r.url);
        setDone('Finish signing in on the Tradovate page, then come back: your accounts appear right here to choose from (nothing is added until you pick).');
        setOpen(false);
      } catch (e) {
        setFormError((e as Error).message);
        throw e;
      }
    });

  const submit = () =>
    run('connect-tradovate', async () => {
      setFormError('');
      try {
        const r = await api<{ databento: boolean; accounts: string[] }>('/accounts/tradovate', 'POST', {
          environment: form.environment,
          username: form.username.trim(),
          password: form.password,
          cid: Number(form.cid.trim()),
          sec: form.sec.trim(),
          accountName: form.accountName.trim() || undefined,
          label: form.label.trim() || undefined,
        });
        setForm(empty);
        setOpen(false);
        setDone(
          `Tradovate connected (accounts: ${r.accounts.join(', ')}). The bot starts OFF: turn it on in its card below.` +
            (r.databento ? '' : ' Add DATABENTO_API_KEY in Railway for real-time futures data; the bot can\'t trade without it.'),
        );
      } catch (e) {
        setFormError((e as Error).message);
        throw e;
      }
    });

  if (!open) {
    return (
      <View style={{ marginBottom: 14 }}>
        {done ? <Text style={[ui.small, { color: GREEN, marginBottom: 6 }]}>{done}</Text> : null}
        <BrokerRow broker="tradovate" ok={connected.length > 0} status={connected.length ? connected.map((a) => `${a.label} (${a.environment})`).join(', ') : 'Not connected'} action={connected.length ? 'Add account' : 'Connect'} disabled={disabled} onPress={() => { setOpen(true); setDone(''); }} />
      </View>
    );
  }

  return (
    <Card style={styles.card}>
      <Text style={[ui.cardTitle, { color: colors.foreground }]}>Connect Tradovate (Lucid prop accounts, CME futures)</Text>
      <Text style={[ui.small, { color: colors.mutedForeground, marginBottom: 10 }]}>
        Trades micro futures (MNQ, MES, MYM, MGC, SIL) with the same proven strategies, sized by your risk %. Needs Tradovate's API Access add-on: in Tradovate go to Application Settings → API Access → Generate API Key, then copy the key ID (cid) and secret. Passwords and the secret are encrypted on the server and never shown again. Real-time prices come from Databento (DATABENTO_API_KEY in Railway).
      </Text>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground }]}>ENVIRONMENT</Text>
      <View style={[ui.btnRow, { marginBottom: 6 }]}>
        {(['demo', 'live'] as const).map((env) => (
          <Pressable key={env} onPress={() => set({ environment: env })} accessibilityRole="radio" accessibilityState={{ selected: form.environment === env }}
            style={[styles.pill, { borderColor: form.environment === env ? (env === 'live' ? LIVE_RED : colors.primary) : colors.border }]}>
            <Text style={[ui.btnText, { color: form.environment === env ? (env === 'live' ? LIVE_RED : colors.primary) : colors.mutedForeground }]}>
              {env === 'demo' ? 'DEMO (simulated)' : 'LIVE (real money)'}
            </Text>
          </Pressable>
        ))}
      </View>
      {!useKey ? (
        <>
          <Btn label={busy === 'connect-tradovate' ? 'Opening Tradovate…' : 'Sign in with Tradovate'} icon="log-in-outline" tone="go"
            disabled={busy !== null || (oauth !== null && !oauth.configured)} onPress={() => void signIn()} />
          <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>
            Opens Tradovate's own sign-in page; your password never touches this app. For Lucid accounts (evaluation or funded) pick DEMO and use the Tradovate username and password Lucid emailed you. Afterwards you choose which accounts to add and which are Lucid. Sign out any time from an account card.
          </Text>
          {oauth && !oauth.configured ? (
            <Text style={[ui.small, { color: ORANGE, marginTop: 6 }]}>
              One-time setup: in Tradovate open Application Settings → API Access → OAuth Registration, set the Redirect URI to {oauth.redirectUri ?? 'https://<your API domain>/api/admin/autotrade/tradovate/oauth/callback'}, then put the client ID and secret in Railway as TRADOVATE_OAUTH_CLIENT_ID and TRADOVATE_OAUTH_CLIENT_SECRET.
            </Text>
          ) : null}
          {formError ? <Text style={[ui.small, { color: colors.destructive, marginTop: 6 }]}>{formError}</Text> : null}
          <Pressable onPress={() => setUseKey(true)} style={{ marginTop: 10 }} accessibilityRole="button">
            <Text style={[ui.small, { color: colors.primary }]}>Use an API key instead</Text>
          </Pressable>
        </>
      ) : null}
      {useKey ? (
      <>
      <Field label="Tradovate username" placeholder="Your Tradovate login" value={form.username} onChange={(v) => set({ username: v })} />
      <Field label="Password" kind="password" placeholder="Tradovate password" value={form.password} onChange={(v) => set({ password: v })} />
      <Field label="API key ID (cid)" placeholder="e.g. 9658" value={form.cid} onChange={(v) => set({ cid: v.replace(/[^0-9]/g, '') })} />
      <Field label="API secret (sec)" kind="password" placeholder="The long secret shown once when you made the key" value={form.sec} onChange={(v) => set({ sec: v })} />
      <Field label="Account name" hint="optional" placeholder="Leave blank to use the first account" value={form.accountName} onChange={(v) => set({ accountName: v })} />
      <Field label="Name in this app" hint="optional" placeholder={`Tradovate ${form.environment}`} value={form.label} onChange={(v) => set({ label: v })} />
      {formError ? (
        <View style={[styles.statusRow, { borderColor: colors.destructive, marginTop: 4 }]}>
          <Ionicons name="alert-circle" size={16} color={colors.destructive} />
          <Text style={[ui.small, { color: colors.destructive, flex: 1 }]}>{formError}</Text>
        </View>
      ) : null}
      <View style={[ui.btnRow, { marginTop: 8 }]}>
        <Btn label={busy === 'connect-tradovate' ? 'Signing in to Tradovate…' : 'Connect with API key'} icon="key-outline" disabled={busy !== null || !ready} onPress={() => void submit()} />
        <Btn label="Back" onPress={() => setUseKey(false)} />
      </View>
      </>
      ) : null}
      <View style={[ui.btnRow, { marginTop: 8 }]}>
        <Btn label="Cancel" onPress={() => { setOpen(false); setFormError(''); setUseKey(false); }} />
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: 20, paddingTop: 25, paddingBottom: 60 },
  topBar: { minHeight: 60, flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 18 },
  backButton: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  eyebrow: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1.5, marginBottom: 6 },
  title: { fontSize: 27, fontFamily: 'Inter_700Bold', letterSpacing: -0.7 },
  notice: { borderWidth: 1, borderRadius: 14, padding: 12, flexDirection: 'row', alignItems: 'flex-start', gap: 9, marginBottom: 16 },
  noticeText: { flex: 1, fontSize: 11, lineHeight: 16, fontFamily: 'Inter_400Regular' },
  card: { marginBottom: 14 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 10, borderWidth: 1, borderRadius: 10, padding: 9 },
  disclosure: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 16, paddingVertical: 4 },
  pill: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 7 },
  eventRow: { flexDirection: 'row', gap: 10, alignItems: 'flex-start', paddingVertical: 9, borderBottomWidth: 1 },
  eventMsg: { fontSize: 12, lineHeight: 17, fontFamily: 'Inter_500Medium' },
  gate: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, padding: 24 },
  gateTitle: { fontSize: 18, fontFamily: 'Inter_700Bold' },
});

/** Robinhood (options desk): sign in with Robinhood's own page; once signed in the button becomes Sign out. */
function RobinhoodConnectRow({ adminApi, run, busy, armed, confirmTap }: { adminApi: Api; run: Run; busy: string | null; armed: string | null; confirmTap: ConfirmTap }) {
  const active = useActive();
  const colors = useColors();
  const [st, setSt] = useState<{ connected: boolean; connectedAt: string | null; lastError: string | null } | null>(null);
  const load = useCallback(() => adminApi<{ connected: boolean; connectedAt: string | null; lastError: string | null }>('/robinhood').then(setSt).catch(() => setSt(null)), [adminApi]);
  useEffect(() => {
    if (!active) return; // paused while not visible
    void load();
    const h = setInterval(() => void load(), 20_000);
    return () => clearInterval(h);
  }, [load, active]);
  const on = !!st?.connected;
  // Paste-back sign-in: Robinhood only finishes sign-ins for apps it approved; this uses the localhost
  // address desktop agents use, and you paste the address the browser lands on.
  const [paste, setPaste] = useState<{ url: string; msg: string } | null>(null);
  const finishPaste = (url: string) => run('rh-paste', async () => {
    try {
      await adminApi('/robinhood/connect/paste', 'POST', { url });
      setPaste(null);
      await load();
    } catch (e) {
      setPaste({ url, msg: (e as Error).message });
    }
  });
  return (
    <>
    <BrokerRow
      broker="robinhood"
      ok={st ? on : null}
      status={!st ? 'Checking…' : on ? `Signed in${st.connectedAt ? ` since ${new Date(st.connectedAt).toLocaleDateString()}` : ''}` : st.lastError ? `Not signed in · ${st.lastError}` : 'Not signed in'}
      action={on ? 'Sign out' : 'Sign in'}
      danger={on}
      armed={armed === 'rh-signout'}
      disabled={busy !== null}
      onPress={() =>
        on
          ? confirmTap('rh-signout', async () => { await adminApi('/robinhood/disconnect', 'POST'); await load(); })
          : void run('rh-signin', async () => {
              const r = await adminApi<{ url: string }>('/robinhood/connect', 'POST');
              await WebBrowser.openBrowserAsync(r.url);
              await load();
            })
      }
    />
    {!on ? (
      paste ? (
        <View style={{ gap: 6, marginTop: 4, marginBottom: 6 }}>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>
            After you approve, the browser lands on a page at localhost that won't load: that's expected. Copy that page's full address (it starts with http://localhost:8976/callback?code=), come back and tap Paste & finish. First time? Robinhood walks you through opening an Agentic account before this step.
          </Text>
          <Field label="Address from the browser" value={paste.url} onChange={(v) => { setPaste({ ...paste, url: v }); if (/[?&]code=[^&\s]+/.test(v) && /[?&]state=[^&\s]+/.test(v)) void finishPaste(v); }} placeholder="http://localhost:8976/callback?code=…" />
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Btn label="Paste & finish" icon="clipboard-outline" tone="go" disabled={busy !== null} onPress={() => void (async () => {
              // One tap: read the copied address and finish (falls back to the box if the browser blocks it).
              const text = await (globalThis as { navigator?: { clipboard?: { readText?: () => Promise<string> } } }).navigator?.clipboard?.readText?.().catch(() => '') ?? '';
              if (!text) { setPaste({ ...paste, msg: 'Couldn\'t read the clipboard here: paste the address into the box.' }); return; }
              setPaste({ ...paste, url: text });
              await finishPaste(text);
            })()} />
            <Btn label="Finish sign-in" icon="checkmark" disabled={busy !== null || !paste.url.trim()} onPress={() => void finishPaste(paste.url)} />
            <Btn label="Cancel" icon="close" onPress={() => setPaste(null)} />
          </View>
          {paste.msg ? <Text style={[ui.small, { color: colors.destructive }]}>{paste.msg}</Text> : null}
        </View>
      ) : (
        <Pressable disabled={busy !== null} onPress={() => void run('rh-paste-start', async () => {
          const r = await adminApi<{ url: string }>('/robinhood/connect', 'POST', { mode: 'paste' });
          setPaste({ url: '', msg: '' });
          await WebBrowser.openBrowserAsync(r.url);
        })} style={{ marginTop: 2, marginBottom: 6 }}>
          <Text style={{ color: colors.primary, fontSize: 12, fontFamily: 'Inter_600SemiBold' }}>Sign-in failing? Sign in by pasting a link instead</Text>
        </Pressable>
      )
    ) : null}
    </>
  );
}

/** Alpaca paper (options lab): keys live in Railway; this shows whether Alpaca accepts them. */
function AlpacaRow({ adminApi }: { adminApi: Api }) {
  const [s, setS] = useState<{ configured: boolean; keyCheck: string | null; account: { equity: number } | null } | null>(null);
  useEffect(() => {
    adminApi<{ status: { configured?: boolean; keyCheck?: string | null }; account: { equity: number } | null }>('/options-lab')
      .then((x) => setS({ configured: x.status.configured !== false, keyCheck: x.status.keyCheck ?? null, account: x.account }))
      .catch(() => setS(null));
  }, [adminApi]);
  const ok = s ? !!s.account : null;
  return (
    <BrokerRow
      broker="alpaca"
      ok={ok}
      status={!s ? 'Checking…' : s.account ? `Connected · paper equity $${s.account.equity.toLocaleString('en-US', { maximumFractionDigits: 0 })}` : s.keyCheck ? `Keys not accepted: ${s.keyCheck}` : 'Add ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY (paper) in Railway'}
    />
  );
}
