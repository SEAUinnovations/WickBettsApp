// "Build your bot": step 1 of the member setup, as a game. Hold a stat card
// and drag it onto a bot (or tap a card, then tap a bot). The bot powers on and
// its stats fill in, in dollars on the member's paper balance. Saving sends the
// same answers the old form did (PUT /members/profile). Logic: lib/botBuilder.ts.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withSequence, withTiming } from 'react-native-reanimated';
import { useColors } from '@/hooks/useColors';
import { Btn, s as ui, GREEN } from '@/components/autotrade/shared';
import { useMemberApi, usd, type MemberMe, type MemberStrategy, type Template } from '@/components/members/api';
import {
  BOTS, STAT_CARDS, cardKey, dropCard, hitBot, initialBuild, lossesToTenPercent, missing, riskUsd, starterFor, toggleBot,
  type BotDef, type BotMarket, type BuildState, type StatCard,
} from '@/lib/botBuilder';

type Box = { x: number; y: number; width: number; height: number };

export function BotBuilder({ me, onSaved }: { me: MemberMe; onSaved: () => void }) {
  const colors = useColors();
  const api = useMemberApi();
  const [state, setState] = useState<BuildState>(() => initialBuild(me.profile));
  const [picked, setPicked] = useState<string | null>(null); // tap-to-place
  const [hover, setHover] = useState<BotMarket | null>(null);
  const [landed, setLanded] = useState<BotMarket | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const refs = useRef<Partial<Record<BotMarket, View | null>>>({});
  const boxes = useRef<Partial<Record<BotMarket, Box>>>({});
  const balance = me.profile?.paperBalance ?? 10000;
  const todo = missing(state);
  const unchanged = sameAsSaved(state, me);
  const profileSaved = !!me.profile && me.profile.markets.length > 0 && !!me.profile.experience && !!me.profile.riskLevel;

  const measure = useCallback(() => {
    for (const b of BOTS) {
      refs.current[b.market]?.measureInWindow((x, y, width, height) => {
        boxes.current[b.market] = { x, y, width, height };
      });
    }
  }, []);

  const place = useCallback((card: StatCard, market: BotMarket) => {
    setState((s) => dropCard(s, card, market));
    setPicked(null);
    setLanded(market);
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  }, []);

  const tapBot = (market: BotMarket) => {
    const card = STAT_CARDS.find((c) => cardKey(c) === picked);
    if (card) return place(card, market);
    setState((s) => toggleBot(s, market));
    void Haptics.selectionAsync();
  };

  const save = async () => {
    setBusy(true);
    try {
      await api('/members/profile', 'PUT', { markets: state.markets, experience: state.experience, riskLevel: state.risk });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setMsg('');
      onSaved();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        Hold a card and drag it onto a bot, or tap a card and then a bot. A bot with a card is on. Risk and experience cover all your bots. Tap a bot to turn it off.
      </Text>

      <View style={styles.deck}>
        {STAT_CARDS.map((c) => (
          <DraggableCard key={cardKey(c)} card={c} picked={picked === cardKey(c)} used={c.kind === 'risk' ? state.risk === c.value : state.experience === c.value}
            onPick={() => { setPicked((p) => (p === cardKey(c) ? null : cardKey(c))); void Haptics.selectionAsync(); }}
            onStart={measure}
            onMove={(x, y) => setHover(hitBot(x, y, boxes.current))}
            onDrop={(x, y) => { setHover(null); const m = hitBot(x, y, boxes.current); if (m) place(c, m); }} />
        ))}
      </View>

      <View style={styles.bots}>
        {BOTS.map((b) => (
          <View key={b.market} ref={(v) => { refs.current[b.market] = v; }} onLayout={measure} style={styles.botSlot} collapsable={false}>
            <BotCard bot={b} on={state.markets.includes(b.market)} state={state} balance={balance}
              hover={hover === b.market || (!!picked && !hover)} bounce={landed === b.market} onBounced={() => setLanded(null)} onPress={() => tapBot(b.market)} />
          </View>
        ))}
      </View>

      {todo.length ? (
        <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 8 }]}>Next: {todo[0]}.</Text>
      ) : (
        <Text style={[ui.small, { color: GREEN, marginTop: 8 }]}>
          {state.markets.length} bot{state.markets.length > 1 ? 's' : ''} ready · {usd(riskUsd(balance, state.risk))} at risk a trade on your {usd(balance)} paper balance.
        </Text>
      )}
      <View style={ui.btnRow}>
        <Btn label={unchanged ? 'Saved' : profileSaved ? 'Save changes' : 'Save my bots'} icon={unchanged ? 'checkmark-outline' : 'save-outline'} tone="go"
          onPress={save} disabled={busy || todo.length > 0 || unchanged} />
      </View>
      {msg ? <Text style={[ui.error, { color: colors.destructive }]}>{msg}</Text> : null}
      {profileSaved && me.agreement.accepted ? <Starters markets={me.profile!.markets as BotMarket[]} /> : null}
    </View>
  );
}

function sameAsSaved(s: BuildState, me: MemberMe): boolean {
  const p = me.profile;
  if (!p) return false;
  return p.riskLevel === s.risk && p.experience === s.experience && p.markets.length === s.markets.length && s.markets.every((m) => p.markets.includes(m));
}

function DraggableCard({ card, picked, used, onPick, onStart, onMove, onDrop }: {
  card: StatCard; picked: boolean; used: boolean; onPick: () => void; onStart: () => void; onMove: (x: number, y: number) => void; onDrop: (x: number, y: number) => void;
}) {
  const colors = useColors();
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const lift = useSharedValue(1);
  const [dragging, setDragging] = useState(false);
  const accent = card.kind === 'risk' ? (card.value === 'high' ? '#FF7A7A' : card.value === 'medium' ? '#FFB86B' : GREEN) : '#7AB8FF';

  const pan = Gesture.Pan()
    .runOnJS(true)
    .activateAfterLongPress(140)
    .onStart(() => {
      onStart();
      setDragging(true);
      lift.value = withSpring(1.08);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    })
    .onUpdate((e) => {
      tx.value = e.translationX;
      ty.value = e.translationY;
      onMove(e.absoluteX, e.absoluteY);
    })
    .onEnd((e) => onDrop(e.absoluteX, e.absoluteY))
    .onFinalize(() => {
      tx.value = withSpring(0);
      ty.value = withSpring(0);
      lift.value = withSpring(1);
      setDragging(false);
    });
  const tap = Gesture.Tap().runOnJS(true).onEnd(onPick);
  const style = useAnimatedStyle(() => ({ transform: [{ translateX: tx.value }, { translateY: ty.value }, { scale: lift.value }] }));

  return (
    <GestureDetector gesture={Gesture.Exclusive(pan, tap)}>
      <Animated.View accessibilityRole="button" accessibilityLabel={`${card.label}, ${card.detail}`} accessibilityState={{ selected: picked }}
        style={[styles.card, { borderColor: picked ? accent : colors.border, backgroundColor: colors.card, zIndex: dragging ? 10 : 0 }, dragging && styles.cardLifted, style]}>
        <View style={[styles.cardStripe, { backgroundColor: accent }]} />
        <Text style={[styles.cardKind, { color: colors.mutedForeground }]}>{card.kind === 'risk' ? 'RISK' : 'EXPERIENCE'}</Text>
        <Text style={[styles.cardLabel, { color: colors.foreground }]}>{card.label}</Text>
        <Text style={[styles.cardDetail, { color: colors.mutedForeground }]}>{card.detail}</Text>
        {used ? <Ionicons name="checkmark-circle" size={14} color={accent} style={styles.cardCheck} /> : null}
      </Animated.View>
    </GestureDetector>
  );
}

function BotCard({ bot, on, state, balance, hover, bounce, onBounced, onPress }: {
  bot: BotDef; on: boolean; state: BuildState; balance: number; hover: boolean; bounce: boolean; onBounced: () => void; onPress: () => void;
}) {
  const colors = useColors();
  const scale = useSharedValue(1);
  useEffect(() => {
    if (!bounce) return;
    scale.value = withSequence(withTiming(1.07, { duration: 120 }), withSpring(1));
    const t = setTimeout(onBounced, 300);
    return () => clearTimeout(t);
  }, [bounce, onBounced, scale]);
  const style = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const risk = on ? state.risk : null;
  const losses = lossesToTenPercent(risk);
  const fill = risk ? (risk === 'low' ? 0.25 : risk === 'medium' ? 0.5 : 1) : 0;

  return (
    <Pressable onPress={onPress} accessibilityRole="switch" accessibilityState={{ checked: on }} accessibilityLabel={`${bot.name}, ${on ? 'on' : 'off'}`}>
      <Animated.View style={[styles.bot, {
        borderColor: hover ? bot.color : on ? bot.color : colors.border,
        backgroundColor: on ? `${bot.color}18` : colors.card,
        borderStyle: hover && !on ? 'dashed' : 'solid',
      }, style]}>
        <View style={styles.botHead}>
          <View style={[styles.botIcon, { backgroundColor: on ? bot.color : colors.secondary }]}>
            <Ionicons name={bot.icon as keyof typeof Ionicons.glyphMap} size={18} color={on ? '#111' : colors.mutedForeground} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[styles.botName, { color: colors.foreground }]}>{bot.name}</Text>
            <Text style={[styles.botBlurb, { color: colors.mutedForeground }]} numberOfLines={1}>{bot.blurb}</Text>
          </View>
          <Text style={[styles.botPower, { color: on ? bot.color : colors.mutedForeground }]}>{on ? 'ON' : 'OFF'}</Text>
        </View>
        {on ? (
          <>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>RISK A TRADE</Text>
            <View style={[styles.bar, { backgroundColor: colors.secondary }]}>
              <View style={[styles.barFill, { width: `${fill * 100}%`, backgroundColor: bot.color }]} />
            </View>
            <Text style={[styles.statValue, { color: colors.foreground }]}>{risk ? `${usd(riskUsd(balance, risk))} · ${losses} losses in a row = −10%` : 'Drop a risk card'}</Text>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>EXPERIENCE</Text>
            <Text style={[styles.statValue, { color: colors.foreground }]}>
              {state.experience === 'new' ? 'New trader' : state.experience === 'some' ? 'Some experience' : state.experience === 'experienced' ? 'Experienced' : 'Drop an experience card'}
            </Text>
          </>
        ) : (
          <Text style={[styles.botEmpty, { color: colors.mutedForeground }]}>Drop a card here</Text>
        )}
      </Animated.View>
    </Pressable>
  );
}

/** After saving: each bot's best proven WickBetts strategy, to copy, review and adopt. */
function Starters({ markets }: { markets: BotMarket[] }) {
  const colors = useColors();
  const api = useMemberApi();
  const router = useRouter();
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    void api<{ templates: Template[] }>('/members/templates').then((r) => setTemplates(r.templates)).catch(() => setTemplates([]));
  }, [api]);

  const start = async (t: Template) => {
    setBusy(t.id);
    try {
      const r = await api<{ strategy: MemberStrategy }>(`/members/templates/${t.id}/copy`, 'POST');
      router.push({ pathname: '/member-bot/strategy', params: { id: r.strategy.id } });
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not copy');
    } finally {
      setBusy(null);
    }
  };

  if (!templates) return null;
  return (
    <View style={{ marginTop: 12 }}>
      <Text style={[ui.section, { color: colors.mutedForeground }]}>STARTER STRATEGIES</Text>
      {BOTS.filter((b) => markets.includes(b.market)).map((b) => {
        const t = starterFor(templates, b.market);
        return (
          <View key={b.market} style={[styles.starter, { borderColor: colors.border }]}>
            <Ionicons name={b.icon as keyof typeof Ionicons.glyphMap} size={16} color={b.color} />
            <View style={{ flex: 1 }}>
              <Text style={[ui.small, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>{b.name}: {t ? t.title : 'no WickBetts strategy yet'}</Text>
              <Text style={[ui.small, { color: colors.mutedForeground }]}>
                {t ? `${t.stats?.trades ?? 0} graded trades · ${Math.round((t.stats?.winRate ?? 0) * 100)}% wins${t.stats?.profitFactor ? ` · profit factor ${t.stats.profitFactor.toFixed(2)}` : ''}` : 'Build your own under Strategies.'}
              </Text>
            </View>
            {t ? <Btn label={busy === t.id ? '…' : 'Start with this'} icon="play-outline" onPress={() => void start(t)} disabled={!!busy} /> : null}
          </View>
        );
      })}
      <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>You review and confirm every rule before a strategy goes on. Past results don't guarantee future ones.</Text>
      {msg ? <Text style={[ui.error, { color: colors.destructive }]}>{msg}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  deck: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12, zIndex: 5 },
  card: { width: '31%', minWidth: 96, borderWidth: 1, borderRadius: 12, paddingTop: 10, paddingBottom: 8, paddingHorizontal: 8, overflow: 'hidden' },
  cardLifted: { shadowColor: '#000', shadowOpacity: 0.35, shadowRadius: 10, shadowOffset: { width: 0, height: 6 }, elevation: 8 },
  cardStripe: { position: 'absolute', top: 0, left: 0, right: 0, height: 3 },
  cardKind: { fontSize: 9, letterSpacing: 1, fontFamily: 'Inter_600SemiBold' },
  cardLabel: { fontSize: 13, fontFamily: 'Inter_700Bold', marginTop: 2 },
  cardDetail: { fontSize: 11, marginTop: 1 },
  cardCheck: { position: 'absolute', top: 8, right: 6 },
  bots: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 14 },
  botSlot: { width: '48.5%', flexGrow: 1, minWidth: 150 },
  bot: { borderWidth: 1.5, borderRadius: 14, padding: 10, minHeight: 132 },
  botHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  botIcon: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  botName: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  botBlurb: { fontSize: 11 },
  botPower: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1 },
  botEmpty: { fontSize: 12, textAlign: 'center', marginTop: 26 },
  statLabel: { fontSize: 9, letterSpacing: 1, marginTop: 8, fontFamily: 'Inter_600SemiBold' },
  bar: { height: 6, borderRadius: 3, marginTop: 4, overflow: 'hidden' },
  barFill: { height: 6, borderRadius: 3 },
  statValue: { fontSize: 11, marginTop: 3 },
  starter: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderRadius: 10, padding: 8, marginTop: 6 },
});
