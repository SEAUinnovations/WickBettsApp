// ASHHEADS: season one mint (website only) and the member's own ASHHEADS.
//
// Website: random ($50) or custom ($250), paid in SOL from the buyer's own
// Phantom or Solflare wallet straight to the business treasury. A short
// wallet gets a "Get SOL" step and a 30-minute hold. No cards.
// Phone apps: only the ASHHEADS a member already holds. Nothing is sold there.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Btn, Chips, Metric, s as ui, GREEN } from '@/components/autotrade/shared';
import { useMemberApi } from '@/components/members/api';
import { API_BASE } from '@/lib/apiUrl';
import {
  RARITY_COLOR,
  SLOT_ORDER,
  layerUrl,
  lookBus,
  shortAddr,
  slotAllowed,
  sol,
  tidy,
  type BuildResult,
  type CatalogSlot,
  type Checkout,
  type Holdings,
  type Shop,
  type SlotKey,
  type Traits,
} from '@/components/ashheads/api';
import { GET_SOL_LINKS, WALLET_NAMES, connect, installedWallets, openInWalletApp, signMessage, signServerTransaction, type WalletId } from '@/components/ashheads/wallet';

const IS_WEB = Platform.OS === 'web';
type Phase = 'idle' | 'working' | 'needSol' | 'signing' | 'minting' | 'done';

export default function AshheadsScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { user } = useAuth();
  const userId = user?.id ?? null;
  // Calls go through a ref so loads key on the signed-in user, not on hook identity.
  const memberApi = useMemberApi();
  const apiRef = useRef(memberApi);
  apiRef.current = memberApi;
  const api = useCallback(<T,>(path: string, method?: string, body?: unknown) => apiRef.current<T>(path, method, body), []);
  const { width } = useWindowDimensions();
  const wide = width >= 900;

  const [shop, setShop] = useState<Shop | null>(null);
  const [holdings, setHoldings] = useState<Holdings | null>(null);
  const [mode, setMode] = useState<'random' | 'custom'>('random');
  const [traits, setTraits] = useState<Traits>({});
  const [slot, setSlot] = useState<SlotKey>('head');
  const [wallet, setWallet] = useState<{ id: WalletId; address: string } | null>(null);
  const [checkout, setCheckout] = useState<Checkout | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [needSol, setNeedSol] = useState<Extract<BuildResult, { needSol: true }> | null>(null);
  const [msg, setMsg] = useState('');
  const poll = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadShop = useCallback(async () => {
    try {
      const r = await fetch(`${API_BASE}/ashheads/shop`);
      const body = (await r.json()) as Shop & { error?: string };
      if (!r.ok || !body.catalog) throw new Error(body.error ?? 'unavailable');
      setShop(body);
      setMsg('');
    } catch {
      setMsg('Could not load ASHHEADS right now');
    }
  }, []);
  const loadHoldings = useCallback(async () => {
    if (!userId) return;
    const r = await api<{ holdings: Holdings }>('/ashheads/mine').catch(() => null);
    if (r) setHoldings(r.holdings);
  }, [api, userId]);

  useEffect(() => {
    if (IS_WEB) void loadShop();
    void loadHoldings();
    return () => {
      if (poll.current) clearInterval(poll.current);
    };
  }, [loadShop, loadHoldings]);

  // Start the custom builder from a random, valid look.
  const shuffle = useCallback(() => {
    if (!shop) return;
    const next: Traits = {};
    for (const s of shop.catalog.slots) {
      const avail = s.options.filter((o) => !o.soldOut);
      const none = s.optional && Math.random() < 0.45;
      next[s.key] = none || !avail.length ? null : avail[Math.floor(Math.random() * avail.length)]!.key;
    }
    setTraits(tidy(next, shop.catalog.slots));
  }, [shop]);
  useEffect(() => {
    if (shop && !Object.keys(traits).length) shuffle();
  }, [shop, traits, shuffle]);

  const reset = () => {
    if (poll.current) clearInterval(poll.current);
    setCheckout(null);
    setNeedSol(null);
    setPhase('idle');
    setMsg('');
  };

  const pickWallet = async (id: WalletId) => {
    try {
      setWallet({ id, address: await connect(id) });
      setMsg('');
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not connect the wallet');
    }
  };

  const watchMint = (id: string) => {
    if (poll.current) clearInterval(poll.current);
    poll.current = setInterval(async () => {
      const c = await api<Checkout>(`/ashheads/checkout/${id}`).catch(() => null);
      if (!c) return;
      setCheckout(c);
      if (c.status === 'minted' && c.media) {
        if (poll.current) clearInterval(poll.current);
        setPhase('done');
        void loadShop();
        void loadHoldings();
      } else if (c.status === 'reserved' && c.error) {
        if (poll.current) clearInterval(poll.current);
        setPhase('idle');
        setMsg(c.error);
      }
    }, 1500);
  };

  const buy = async () => {
    if (!wallet) return setMsg('Connect a wallet first');
    setMsg('');
    setPhase('working');
    try {
      let c = checkout;
      const stillHeld = c && c.status !== 'expired' && new Date(c.reservedUntil).getTime() > Date.now();
      if (!c || !stillHeld) {
        c = await api<Checkout>('/ashheads/reserve', 'POST', mode === 'custom' ? { kind: 'custom', traits } : { kind: 'random' });
        setCheckout(c);
      }
      const built = await api<BuildResult>(`/ashheads/checkout/${c.id}/build`, 'POST', { wallet: wallet.address });
      setCheckout(built.ashhead);
      if (built.needSol) {
        const held = await api<Checkout>(`/ashheads/checkout/${c.id}/hold`, 'POST');
        setCheckout(held);
        setNeedSol(built);
        setPhase('needSol');
        return;
      }
      setNeedSol(null);
      setPhase('signing');
      const signed = await signServerTransaction(wallet.id, built.transaction);
      const sent = await api<Checkout>(`/ashheads/checkout/${c.id}/submit`, 'POST', { transaction: signed });
      setCheckout(sent);
      setPhase('minting');
      watchMint(c.id);
    } catch (e) {
      const m = e instanceof Error ? e.message : 'Something went wrong';
      setMsg(/reject|denied|cancel/i.test(m) ? 'You cancelled in your wallet. Your pick is still held.' : m);
      setPhase(needSol ? 'needSol' : 'idle');
    }
  };

  const cancel = async () => {
    if (checkout && checkout.status !== 'minted') await api(`/ashheads/checkout/${checkout.id}/cancel`, 'POST').catch(() => undefined);
    reset();
  };

  const linkWallet = async () => {
    if (!wallet) return;
    try {
      const { message, issuedAt } = await api<{ message: string; issuedAt: string }>(`/ashheads/wallets/link-message?address=${wallet.address}`);
      const signature = await signMessage(wallet.id, message);
      await api('/ashheads/wallets/link', 'POST', { address: wallet.address, issuedAt, signature });
      void loadHoldings();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not link the wallet');
    }
  };

  const showOnBot = async (asset: string) => {
    await api('/ashheads/display', 'PUT', { asset }).then(() => lookBus.emit()).catch((e) => setMsg(e instanceof Error ? e.message : 'Could not update'));
    void loadHoldings();
  };

  const slots = shop?.catalog.slots ?? [];
  const price = mode === 'random' ? shop?.prices.randomUsd : shop?.prices.customUsd;
  const busy = phase === 'working' || phase === 'signing' || phase === 'minting';

  return (
    <View style={[styles.root, { backgroundColor: colors.background, paddingTop: insets.top }]}>
      <View style={styles.headerRow}>
        <Pressable onPress={() => (router.canGoBack() ? router.back() : router.replace('/(tabs)'))} style={styles.back} accessibilityRole="button" accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={21} color={colors.foreground} />
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text style={[styles.eyebrow, { color: colors.mutedForeground }]}>{IS_WEB ? 'SEASON ONE · PAID IN SOL' : 'YOUR CHARACTERS'}</Text>
          <Text style={[styles.title, { color: colors.foreground }]}>ASHHEADS</Text>
        </View>
        {IS_WEB && shop && shop.network !== 'mainnet' ? <Tag>{`TEST NETWORK (${shop.network})`}</Tag> : null}
      </View>

      <ScrollView contentContainerStyle={[styles.scroll, { paddingBottom: 60 + insets.bottom }]}>
        {msg ? <Text style={[ui.warn, { marginBottom: 8 }]}>{msg}</Text> : null}

        {IS_WEB ? (
          !shop ? (
            <ActivityIndicator color={colors.primary} />
          ) : (
            <>
              <Card>
                <View style={styles.metrics}>
                  <Metric label="Left this season" value={`${shop.remaining.toLocaleString('en-US')} / ${shop.supplyCap.toLocaleString('en-US')}`} />
                  <Metric label="Random" value={`$${shop.prices.randomUsd}`} />
                  <Metric label="Custom" value={`$${shop.prices.customUsd}`} />
                </View>
                <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 8 }]}>
                  Each ASHHEAD is a one-of-one character minted to your own Solana wallet, with the image, a 3D model (GLB and VRM) and commercial rights to your character. Prices are set in dollars and paid in SOL at the live rate.
                </Text>
                {!shop.open ? <Text style={ui.warn}>Minting isn't open yet. You can still build a look.</Text> : null}
              </Card>

              <View style={[styles.grid, wide && styles.gridWide]}>
                <View style={wide ? { flex: 1.1 } : undefined}>
                  <Preview mode={mode} traits={traits} checkout={checkout} phase={phase} />
                </View>
                <View style={wide ? { flex: 1 } : undefined}>
                  <Card>
                    <Chips options={['random', 'custom'] as const} value={mode} onChange={(m) => { if (!busy) { reset(); setMode(m); } }}
                      labels={{ random: `Random · $${shop.prices.randomUsd}`, custom: `Custom · $${shop.prices.customUsd}` }} />
                    {mode === 'random' ? (
                      <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 10 }]}>
                        Rolled by rarity from the original layers, like the first drop. You see it once it's minted.
                      </Text>
                    ) : (
                      <SlotPicker slots={slots} traits={traits} slot={slot} onSlot={setSlot} disabled={busy || phase === 'needSol'}
                        onPick={(s, k) => { setCheckout(null); setTraits(tidy({ ...traits, [s]: k }, slots)); }} onShuffle={shuffle} />
                    )}
                  </Card>

                  <Card style={{ marginTop: 12 }}>
                    <Text style={[ui.cardTitle, { color: colors.foreground }]}>Checkout</Text>
                    {!user ? (
                      <View style={ui.btnRow}><Btn label="Sign in to mint" icon="log-in-outline" onPress={() => router.push('/login')} /></View>
                    ) : !wallet ? (
                      <WalletPicker onPick={pickWallet} />
                    ) : (
                      <>
                        <Text style={[ui.small, { color: colors.mutedForeground }]}>
                          {WALLET_NAMES[wallet.id]} · {shortAddr(wallet.address)}
                        </Text>
                        {phase === 'needSol' && needSol ? (
                          <GetSol need={needSol} until={checkout?.reservedUntil ?? null} onRetry={buy} onCancel={cancel} busy={busy} />
                        ) : phase === 'done' && checkout ? (
                          <Done checkout={checkout} onAnother={reset} />
                        ) : (
                          <>
                            <View style={ui.btnRow}>
                              <Btn label={busy ? phaseLabel(phase) : `Mint for $${price}`} icon="sparkles-outline" tone="go" onPress={buy} disabled={busy || !shop.open} />
                              {checkout && !busy ? <Btn label="Cancel" icon="close-outline" onPress={cancel} /> : null}
                            </View>
                            {busy ? <ActivityIndicator style={{ marginTop: 8 }} color={colors.primary} /> : null}
                            <Text style={[styles.fine, { color: colors.mutedForeground }]}>
                              One SOL payment from your wallet to WickBetts mints your ASHHEAD in the same transaction, so you never pay without receiving it. Network fee under $0.01.
                            </Text>
                          </>
                        )}
                      </>
                    )}
                  </Card>
                </View>
              </View>
            </>
          )
        ) : null}

        <Owned holdings={holdings} wallet={wallet} onLink={linkWallet} onShow={showOnBot} />

        {IS_WEB ? (
          <Text style={[styles.fine, { color: colors.mutedForeground, marginTop: 16 }]}>
            ASHHEADS are characters and art, not an investment. Holding one gives no share of WickBetts' profits or revenue and no trading advantage: an ASHHEAD bot trades exactly like a plain bot. Resales pay a {shop?.royaltyPct ?? 5}% royalty to WickBetts. Crypto prices move; WickBetts doesn't sell crypto or take cards.{' '}
            <Text style={{ color: colors.primary }} onPress={() => void Linking.openURL(`${API_BASE}/ashheads/license`)}>Holder license</Text>
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

const phaseLabel = (p: Phase) => (p === 'signing' ? 'Approve in your wallet…' : p === 'minting' ? 'Minting…' : 'Preparing…');

// ── Preview ─────────────────────────────────────────────────────────────────

function Preview({ mode, traits, checkout, phase }: { mode: 'random' | 'custom'; traits: Traits; checkout: Checkout | null; phase: Phase }) {
  const colors = useColors();
  const revealed = checkout?.status === 'minted' && checkout.media;
  const show: Traits | null = revealed ? checkout!.traits : mode === 'custom' ? traits : null;
  return (
    <Card style={{ marginTop: 12 }}>
      <View style={[styles.canvas, { backgroundColor: colors.secondary }]}>
        {show ? (
          SLOT_ORDER.filter((s) => show[s]).map((s) => (
            <Image key={`${s}-${show[s]}`} source={{ uri: layerUrl('preview', s, show[s]!) }} style={StyleSheet.absoluteFill} contentFit="contain" transition={120} />
          ))
        ) : (
          <View style={styles.mystery}>
            <Text style={[styles.mysteryMark, { color: colors.mutedForeground }]}>?</Text>
            <Text style={[ui.small, { color: colors.mutedForeground }]}>{phase === 'minting' ? 'Minting your ASHHEAD…' : 'Your random ASHHEAD'}</Text>
          </View>
        )}
      </View>
      {checkout?.name ? <Text style={[ui.cardTitle, { color: colors.foreground, marginTop: 8 }]}>{checkout.name}</Text> : null}
    </Card>
  );
}

// ── Custom builder ──────────────────────────────────────────────────────────

function SlotPicker({ slots, traits, slot, onSlot, onPick, onShuffle, disabled }: {
  slots: CatalogSlot[]; traits: Traits; slot: SlotKey; onSlot: (s: SlotKey) => void; onPick: (s: SlotKey, k: string | null) => void; onShuffle: () => void; disabled: boolean;
}) {
  const colors = useColors();
  const current = slots.find((s) => s.key === slot);
  const allowed = slotAllowed(slot, traits, slots);
  return (
    <View style={{ marginTop: 10 }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
        {slots.map((s) => (
          <Pressable key={s.key} onPress={() => onSlot(s.key)} accessibilityRole="button"
            style={[styles.slotTab, { borderColor: s.key === slot ? colors.primary : colors.border, backgroundColor: s.key === slot ? colors.secondary : 'transparent' }]}>
            <Text style={[styles.slotTabText, { color: s.key === slot ? colors.primary : colors.mutedForeground }]}>{s.label}</Text>
          </Pressable>
        ))}
      </ScrollView>
      {current ? (
        <>
          {!allowed ? (
            <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 8 }]}>
              {slot === 'scarf' ? 'This look already has a scarf, or a shirt that takes none.' : 'Shirts are a full top, so they take no outfit.'}
            </Text>
          ) : null}
          <View style={styles.options}>
            {current.optional ? (
              <Option label="None" selected={!traits[slot]} onPress={() => onPick(slot, null)} disabled={disabled} />
            ) : null}
            {current.options.map((o) => (
              <Option key={o.key} label={o.name} thumb={layerUrl('thumb', slot, o.key)} rarity={o.rarity} soldOut={o.soldOut}
                selected={traits[slot] === o.key} onPress={() => onPick(slot, o.key)} disabled={disabled || o.soldOut || !allowed} />
            ))}
          </View>
        </>
      ) : null}
      <View style={ui.btnRow}><Btn label="Shuffle" icon="shuffle-outline" onPress={onShuffle} disabled={disabled} /></View>
    </View>
  );
}

function Option({ label, thumb, rarity, selected, soldOut, onPress, disabled }: {
  label: string; thumb?: string; rarity?: keyof typeof RARITY_COLOR; selected: boolean; soldOut?: boolean; onPress: () => void; disabled?: boolean;
}) {
  const colors = useColors();
  return (
    <Pressable onPress={onPress} disabled={disabled} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected, disabled }}
      style={[styles.option, { borderColor: selected ? colors.primary : colors.border, opacity: disabled && !selected ? 0.4 : 1 }]}>
      {thumb ? <Image source={{ uri: thumb }} style={styles.thumb} contentFit="contain" /> : <View style={[styles.thumb, { alignItems: 'center', justifyContent: 'center' }]}><Ionicons name="remove-circle-outline" size={26} color={colors.mutedForeground} /></View>}
      <Text style={[styles.optionText, { color: colors.foreground }]} numberOfLines={2}>{label}</Text>
      {rarity && rarity !== 'common' ? <Text style={[styles.rarity, { color: RARITY_COLOR[rarity] }]}>{soldOut ? 'Sold out' : rarity}</Text> : soldOut ? <Text style={[styles.rarity, { color: colors.mutedForeground }]}>Sold out</Text> : null}
    </Pressable>
  );
}

// ── Wallet + Get SOL ────────────────────────────────────────────────────────

function WalletPicker({ onPick }: { onPick: (id: WalletId) => void }) {
  const colors = useColors();
  const installed = useMemo(() => installedWallets(), []);
  return (
    <>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>Connect the Solana wallet that will pay and hold your ASHHEAD.</Text>
      <View style={ui.btnRow}>
        {(['phantom', 'solflare'] as WalletId[]).map((id) =>
          installed.includes(id) ? (
            <Btn key={id} label={`Connect ${WALLET_NAMES[id]}`} icon="wallet-outline" onPress={() => onPick(id)} />
          ) : (
            <Btn key={id} label={`Open in ${WALLET_NAMES[id]}`} icon="open-outline" onPress={() => void Linking.openURL(openInWalletApp(id))} />
          ),
        )}
      </View>
      {!installed.length ? (
        <Text style={[styles.fine, { color: colors.mutedForeground }]}>
          No wallet found in this browser. On a phone, "Open in" loads this page inside the wallet app. On a computer, install the Phantom or Solflare browser extension.
        </Text>
      ) : null}
    </>
  );
}

function GetSol({ need, until, onRetry, onCancel, busy }: { need: Extract<BuildResult, { needSol: true }>; until: string | null; onRetry: () => void; onCancel: () => void; busy: boolean }) {
  const colors = useColors();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  const mins = until ? Math.max(0, Math.round((new Date(until).getTime() - now) / 60_000)) : null;
  return (
    <View style={[styles.getSol, { borderColor: colors.border }]}>
      <Text style={[ui.cardTitle, { color: colors.foreground }]}>Get SOL to finish</Text>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        Your wallet has {sol(need.balanceSol)}. This mint is {sol(need.priceSol)}, so you need about {sol(need.shortSol)} more (a little extra covers the network fee).
        {mins !== null ? ` We're holding your pick for ${mins} more minutes.` : ''}
      </Text>
      {GET_SOL_LINKS.map((l) => (
        <Pressable key={l.label} onPress={() => void Linking.openURL(l.url)} style={styles.solLink} accessibilityRole="link">
          <Ionicons name="open-outline" size={14} color={colors.primary} />
          <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}><Text style={{ color: colors.primary }}>{l.label}</Text> · {l.note}</Text>
        </Pressable>
      ))}
      <Text style={[styles.fine, { color: colors.mutedForeground }]}>Send SOL to {need.wallet}. WickBetts doesn't sell crypto; the wallet app or exchange handles that purchase and its checks.</Text>
      <View style={ui.btnRow}>
        <Btn label="I have SOL now" icon="refresh-outline" tone="go" onPress={onRetry} disabled={busy} />
        <Btn label="Cancel" icon="close-outline" onPress={onCancel} disabled={busy} />
      </View>
    </View>
  );
}

function Done({ checkout, onAnother }: { checkout: Checkout; onAnother: () => void }) {
  const colors = useColors();
  const m = checkout.media!;
  return (
    <View style={{ marginTop: 8 }}>
      <Text style={[ui.cardTitle, { color: GREEN }]}>{checkout.name} is yours</Text>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>It's in your wallet and on your WickBetts bot. Downloads:</Text>
      <View style={ui.btnRow}>
        <Btn label="Image" icon="image-outline" onPress={() => void Linking.openURL(m.image)} />
        <Btn label="No background" icon="layers-outline" onPress={() => void Linking.openURL(m.imageNoBg)} />
        <Btn label="3D (GLB)" icon="cube-outline" onPress={() => void Linking.openURL(m.glb)} />
        <Btn label="Avatar (VRM)" icon="body-outline" onPress={() => void Linking.openURL(m.vrm)} />
      </View>
      <View style={ui.btnRow}><Btn label="Mint another" icon="add-outline" onPress={onAnother} /></View>
    </View>
  );
}

// ── Owned ───────────────────────────────────────────────────────────────────

function Owned({ holdings, wallet, onLink, onShow }: { holdings: Holdings | null; wallet: { id: WalletId; address: string } | null; onLink: () => void; onShow: (asset: string) => void }) {
  const colors = useColors();
  if (!holdings) return null;
  const linked = wallet ? holdings.wallets.some((w) => w.address === wallet.address) : true;
  return (
    <View style={{ marginTop: 16 }}>
      <Text style={[ui.section, { color: colors.mutedForeground }]}>YOUR ASHHEADS</Text>
      {IS_WEB && wallet && !linked ? (
        <Card style={{ marginTop: 8 }}>
          <Text style={[ui.small, { color: colors.mutedForeground }]}>
            Bought an ASHHEAD somewhere else? Link {shortAddr(wallet.address)} by signing a message. No funds move.
          </Text>
          <View style={ui.btnRow}><Btn label="Link this wallet" icon="link-outline" onPress={onLink} /></View>
        </Card>
      ) : null}
      {holdings.ashheads.length === 0 ? (
        <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>
          {holdings.wallets.length ? 'No ASHHEADS in your linked wallets.' : 'No linked wallets yet.'}
        </Text>
      ) : null}
      <View style={styles.ownedGrid}>
        {holdings.ashheads.map((a) => (
          <Card key={a.asset} style={styles.ownedCard}>
            {a.media?.preview ? <Image source={{ uri: a.media.preview }} style={styles.ownedArt} contentFit="cover" /> : null}
            <Text style={[ui.cardTitle, { color: colors.foreground, marginTop: 6 }]}>{a.name}</Text>
            <Text style={[ui.small, { color: colors.mutedForeground }]} numberOfLines={2}>
              {a.attributes.filter((x) => x.trait_type !== 'Rarity').map((x) => x.value).join(' · ')}
            </Text>
            <View style={ui.btnRow}>
              {holdings.display === a.asset ? <Tag>ON YOUR BOT</Tag> : <Btn label="Show on my bot" icon="happy-outline" onPress={() => onShow(a.asset)} />}
            </View>
          </Card>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  scroll: { padding: 16, maxWidth: 1180, width: '100%', alignSelf: 'center' },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8 },
  back: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  eyebrow: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1.3 },
  title: { fontSize: 24, fontFamily: 'Inter_700Bold', letterSpacing: -0.5 },
  metrics: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  grid: { gap: 12 },
  gridWide: { flexDirection: 'row', alignItems: 'flex-start' },
  canvas: { width: '100%', aspectRatio: 1, borderRadius: 14, overflow: 'hidden' },
  mystery: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 6 },
  mysteryMark: { fontSize: 96, fontFamily: 'Inter_700Bold' },
  slotTab: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6 },
  slotTabText: { fontSize: 12, fontFamily: 'Inter_600SemiBold' },
  options: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  option: { width: 92, borderWidth: 1, borderRadius: 12, padding: 6, alignItems: 'center' },
  thumb: { width: 72, height: 72 },
  optionText: { fontSize: 10, fontFamily: 'Inter_600SemiBold', textAlign: 'center', marginTop: 4 },
  rarity: { fontSize: 9, fontFamily: 'Inter_700Bold', textTransform: 'uppercase', marginTop: 2 },
  getSol: { borderWidth: 1, borderRadius: 12, padding: 12, marginTop: 10 },
  solLink: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 6 },
  ownedGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginTop: 8 },
  ownedCard: { width: 220 },
  ownedArt: { width: '100%', aspectRatio: 1, borderRadius: 12 },
  fine: { fontSize: 10, lineHeight: 14, fontFamily: 'Inter_400Regular', marginTop: 8 },
});
