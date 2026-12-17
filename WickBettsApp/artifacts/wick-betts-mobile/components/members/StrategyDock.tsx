// Strategy dock (Dec 17 2026): drag strategies onto your bots. WickBetts strategies (the ones
// taught in WickBetts, offered as templates) and your own (AI chat or blocks) are cards; hold one
// and drop it on a bot, or tap it and then a bot. Every attached strategy trains on demo (paper,
// approve each order) before it can move to a live bot. Guided steps on top say what's next.
// Logic: lib/strategyDock.ts (tested). Server: routes/members.ts (attach, copy, builder).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import { useColors } from '@/hooks/useColors';
import { Card, Tag } from '@/components/WickUI';
import { Btn, s as ui, GREEN } from '@/components/autotrade/shared';
import { ApiError, useMemberApi, type MemberMe, type MemberStrategy, type Template } from '@/components/members/api';
import { BOTS, hitBot, type BotMarket } from '@/lib/botBuilder';
import { currentStep, dockSteps, dragKey, trainingBadge, type DragItem } from '@/lib/strategyDock';

type Box = { x: number; y: number; width: number; height: number };

export function StrategyDock({ me, onChange }: { me: MemberMe; onChange: () => void }) {
  const colors = useColors();
  const router = useRouter();
  const api = useMemberApi();
  const [mine, setMine] = useState<MemberStrategy[] | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [minTrades, setMinTrades] = useState(20);
  const [picked, setPicked] = useState<DragItem | null>(null);
  const [hover, setHover] = useState<BotMarket | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const refs = useRef<Partial<Record<BotMarket, View | null>>>({});
  const boxes = useRef<Partial<Record<BotMarket, Box>>>({});

  const load = useCallback(async () => {
    const [a, b] = await Promise.all([
      api<{ strategies: MemberStrategy[]; training?: { minTrades: number } }>('/members/strategies'),
      api<{ templates: Template[] }>('/members/templates'),
    ]);
    setMine(a.strategies);
    if (a.training?.minTrades) setMinTrades(a.training.minTrades);
    setTemplates(b.templates);
  }, [api]);
  useEffect(() => {
    void load().catch((e) => setMsg(e instanceof Error ? e.message : 'Could not load strategies'));
  }, [load]);

  const measure = useCallback(() => {
    for (const b of BOTS) refs.current[b.market]?.measureInWindow((x, y, width, height) => (boxes.current[b.market] = { x, y, width, height }));
  }, []);

  const drop = async (item: DragItem, bot: BotMarket) => {
    setPicked(null);
    setBusy(true);
    setMsg('');
    try {
      if (item.kind === 'template') {
        const r = await api<{ strategy: MemberStrategy }>(`/members/templates/${item.id}/copy`, 'POST', { bot });
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        onChange();
        // Straight to the review: every rule is confirmed before it trades.
        router.push({ pathname: '/member-bot/strategy', params: { id: r.strategy.id } });
      } else {
        await api(`/members/strategies/${item.id}/attach`, 'POST', { bot });
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        await load();
        onChange();
      }
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not attach');
    } finally {
      setBusy(false);
    }
  };

  const detach = async (id: string) => {
    try {
      await api(`/members/strategies/${id}/attach`, 'POST', { bot: null });
      await load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not detach');
    }
  };

  const goLive = async (id: string) => {
    try {
      await api(`/members/strategies/${id}/attach`, 'POST', { bot: mine?.find((s) => s.id === id)?.bot ?? 'stocks', mode: 'live' });
    } catch (e) {
      setMsg(e instanceof ApiError || e instanceof Error ? e.message : 'Not yet');
    }
  };

  const tapBot = (bot: BotMarket) => {
    if (picked) void drop(picked, bot);
  };

  const steps = dockSteps(
    (mine ?? []).map((s) => ({ id: s.id, name: s.name, status: s.status, bot: s.bot ?? null, placements: s.placements, training: s.training })),
    minTrades,
  );
  const now = currentStep(steps);
  const canUse = me.agreement.accepted;

  return (
    <View>
      {/* Guided: where you are and what's next. */}
      <Card style={{ marginTop: 6 }}>
        <Text style={[ui.cardTitle, { color: colors.foreground }]}>Set up your bot</Text>
        {steps.map((st, i) => {
          const isNow = now?.key === st.key;
          return (
            <View key={st.key} style={styles.step}>
              <View style={[styles.stepDot, { backgroundColor: st.done ? GREEN : isNow ? colors.primary : colors.secondary }]}>
                {st.done ? <Ionicons name="checkmark" size={13} color="#0B1220" /> : <Text style={[styles.stepNum, { color: isNow ? '#fff' : colors.mutedForeground }]}>{i + 1}</Text>}
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[ui.small, { color: colors.foreground, fontFamily: isNow ? 'Inter_700Bold' : 'Inter_600SemiBold' }]}>{st.title}</Text>
                {isNow || (st.key === 'live' && !st.done) ? <Text style={[ui.small, { color: colors.mutedForeground }]}>{st.body}</Text> : null}
              </View>
            </View>
          );
        })}
        {!canUse ? <Text style={ui.warn}>Sign the member agreement (Setup) to start.</Text> : null}
      </Card>

      <Text style={[ui.section, { color: colors.mutedForeground }]}>YOUR BOTS · DROP STRATEGIES HERE</Text>
      <View style={styles.bots}>
        {BOTS.map((b) => {
          const on = (mine ?? []).filter((s) => s.bot === b.market);
          const lit = hover === b.market || (!!picked && !hover);
          return (
            <View key={b.market} ref={(v) => { refs.current[b.market] = v; }} onLayout={measure} collapsable={false} style={styles.botSlot}>
              <Pressable onPress={() => tapBot(b.market)} accessibilityRole="button" accessibilityLabel={`${b.name}${picked ? ', drop here' : ''}`}
                style={[styles.bot, { borderColor: lit ? b.color : on.length ? b.color : colors.border, borderStyle: lit && !on.length ? 'dashed' : 'solid', backgroundColor: on.length ? `${b.color}14` : colors.card }]}>
                <View style={styles.botHead}>
                  <View style={[styles.botIcon, { backgroundColor: on.length ? b.color : colors.secondary }]}>
                    <Ionicons name={b.icon as keyof typeof Ionicons.glyphMap} size={16} color={on.length ? '#111' : colors.mutedForeground} />
                  </View>
                  <Text style={[styles.botName, { color: colors.foreground }]}>{b.name}</Text>
                  <Tag tone="muted">DEMO</Tag>
                </View>
                {on.length === 0 ? <Text style={[styles.empty, { color: colors.mutedForeground }]}>{picked ? 'Tap to drop here' : 'Drop a strategy here'}</Text> : null}
                {on.map((s) => {
                  const badge = trainingBadge({ id: s.id, name: s.name, status: s.status, bot: s.bot ?? null, placements: s.placements, training: s.training });
                  return (
                    <View key={s.id} style={[styles.attached, { borderColor: colors.border }]}>
                      <Pressable style={{ flex: 1 }} onPress={() => router.push({ pathname: '/member-bot/strategy', params: { id: s.id } })} accessibilityRole="button">
                        <Text style={[ui.small, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]} numberOfLines={1}>{s.name}</Text>
                        <Text style={[styles.tiny, { color: colors.mutedForeground }]} numberOfLines={1}>{s.training?.ready ? 'Passed demo training' : s.training?.next ?? ''}</Text>
                      </Pressable>
                      <Tag tone={badge.tone}>{badge.label}</Tag>
                      {s.training?.ready ? (
                        <Pressable onPress={() => void goLive(s.id)} hitSlop={8} accessibilityLabel="Move to a live bot"><Ionicons name="rocket-outline" size={16} color={GREEN} /></Pressable>
                      ) : null}
                      <Pressable onPress={() => void detach(s.id)} hitSlop={8} accessibilityLabel={`Take ${s.name} off ${b.name}`}><Ionicons name="close" size={15} color={colors.mutedForeground} /></Pressable>
                    </View>
                  );
                })}
              </Pressable>
            </View>
          );
        })}
      </View>
      <Text style={[styles.tiny, { color: colors.mutedForeground, marginTop: 6 }]}>
        Every bot starts on DEMO: it proposes paper trades and you approve each one. A strategy moves to a live bot after {minTrades} closed demo trades with a profit.
      </Text>
      {msg ? <Text style={[ui.warn]}>{msg}</Text> : null}
      {busy ? <ActivityIndicator color={colors.primary} style={{ marginTop: 6 }} /> : null}

      <Text style={[ui.section, { color: colors.mutedForeground }]}>WICKBETTS STRATEGIES · WHAT YOU LEARNED</Text>
      <Text style={[styles.tiny, { color: colors.mutedForeground }]}>Hold a card and drag it onto a bot, or tap it, then tap a bot. You get your own copy to review; results shown are simulated.</Text>
      <View style={styles.deck}>
        {templates.length === 0 ? <Text style={[ui.small, { color: colors.mutedForeground }]}>No WickBetts strategies published yet.</Text> : null}
        {templates.map((t) => {
          const item: DragItem = { kind: 'template', id: t.id };
          return (
            <DragCard key={t.id} title={t.family ?? t.title} sub={t.blurb ?? t.description} meta={t.stats ? `${t.stats.trades ?? 0} sim. trades · ${Math.round((t.stats.winRate ?? 0) * 100)}% wins` : t.title}
              accent="#C49BFF" picked={!!picked && dragKey(picked) === dragKey(item)} disabled={!canUse || busy}
              onPick={() => setPicked((p) => (p && dragKey(p) === dragKey(item) ? null : item))}
              onStart={measure} onMove={(x, y) => setHover(hitBot(x, y, boxes.current))}
              onDrop={(x, y) => { setHover(null); const m = hitBot(x, y, boxes.current); if (m) void drop(item, m); }} />
          );
        })}
      </View>

      <Text style={[ui.section, { color: colors.mutedForeground }]}>MY STRATEGIES</Text>
      <View style={styles.deck}>
        {mine === null ? <ActivityIndicator color={colors.primary} /> : null}
        {mine?.length === 0 ? <Text style={[ui.small, { color: colors.mutedForeground }]}>Build one with the AI below, or drop a WickBetts strategy on a bot.</Text> : null}
        {mine?.map((s) => {
          const item: DragItem = { kind: 'mine', id: s.id };
          const bot = BOTS.find((b) => b.market === s.bot);
          return (
            <DragCard key={s.id} title={s.name} sub={bot ? `On ${bot.name}` : 'Not on a bot yet'} meta={s.status === 'adopted' ? 'Adopted' : 'Draft · review it'}
              accent={bot?.color ?? '#7AB8FF'} picked={!!picked && dragKey(picked) === dragKey(item)} disabled={busy}
              onPick={() => setPicked((p) => (p && dragKey(p) === dragKey(item) ? null : item))}
              onStart={measure} onMove={(x, y) => setHover(hitBot(x, y, boxes.current))}
              onDrop={(x, y) => { setHover(null); const m = hitBot(x, y, boxes.current); if (m) void drop(item, m); }} />
          );
        })}
      </View>

      <BuilderChat me={me} onBuilt={async () => { await load(); onChange(); }} />
    </View>
  );
}

function DragCard({ title, sub, meta, accent, picked, disabled, onPick, onStart, onMove, onDrop }: {
  title: string; sub: string; meta: string; accent: string; picked: boolean; disabled?: boolean;
  onPick: () => void; onStart: () => void; onMove: (x: number, y: number) => void; onDrop: (x: number, y: number) => void;
}) {
  const colors = useColors();
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const lift = useSharedValue(1);
  const [dragging, setDragging] = useState(false);
  const pan = Gesture.Pan()
    .enabled(!disabled)
    .runOnJS(true)
    .activateAfterLongPress(140)
    .onStart(() => {
      onStart();
      setDragging(true);
      lift.value = withSpring(1.06);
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
  const tap = Gesture.Tap().enabled(!disabled).runOnJS(true).onEnd(onPick);
  const style = useAnimatedStyle(() => ({ transform: [{ translateX: tx.value }, { translateY: ty.value }, { scale: lift.value }] }));
  return (
    <GestureDetector gesture={Gesture.Exclusive(pan, tap)}>
      <Animated.View accessibilityRole="button" accessibilityLabel={`${title}. Drag onto a bot, or tap then tap a bot.`} accessibilityState={{ selected: picked, disabled }}
        style={[styles.card, { borderColor: picked ? accent : colors.border, backgroundColor: colors.card, opacity: disabled ? 0.55 : 1, zIndex: dragging ? 10 : 0 }, dragging && styles.lifted, style]}>
        <View style={[styles.stripe, { backgroundColor: accent }]} />
        <Text style={[styles.cardTitle, { color: colors.foreground }]} numberOfLines={2}>{title}</Text>
        <Text style={[styles.tiny, { color: colors.mutedForeground }]} numberOfLines={3}>{sub}</Text>
        <Text style={[styles.tiny, { color: accent, marginTop: 4 }]} numberOfLines={1}>{meta}</Text>
        {picked ? <Text style={[styles.tiny, { color: accent }]}>Now tap a bot</Text> : null}
      </Animated.View>
    </GestureDetector>
  );
}

type ChatLine = { from: 'you' | 'ai'; text: string };

/**
 * The AI builder as a chat: describe your rules; it builds a draft strategy (credits). Follow-ups
 * edit that same draft. Pick the bot it goes under; review and adopt it before it trades.
 */
function BuilderChat({ me, onBuilt }: { me: MemberMe; onBuilt: () => Promise<void> | void }) {
  const colors = useColors();
  const router = useRouter();
  const api = useMemberApi();
  const [lines, setLines] = useState<ChatLine[]>([]);
  const [text, setText] = useState('');
  const [bot, setBot] = useState<BotMarket>(((me.profile?.markets ?? [])[0] as BotMarket) ?? 'stocks');
  const [draftId, setDraftId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const enabled = me.agreement.accepted && me.aiBuilder;

  const send = async () => {
    const prompt = text.trim();
    if (prompt.length < 15) return;
    setLines((l) => [...l, { from: 'you', text: prompt }]);
    setText('');
    setBusy(true);
    try {
      const r = await api<{ reply: { status: string; questions?: string[]; reason?: string; notes?: string[]; name?: string }; strategy: MemberStrategy | null; charged: number; balance: number }>(
        '/members/builder', 'POST', draftId ? { prompt, strategyId: draftId } : { prompt, bot },
      );
      let reply: string;
      if (r.reply.status === 'ok' && r.strategy) {
        setDraftId(r.strategy.id);
        reply = `${draftId ? 'Updated' : 'Built'} "${r.strategy.name}"${draftId ? '' : ` on your ${BOTS.find((b) => b.market === bot)?.name ?? 'bot'}`}. ${(r.reply.notes ?? []).join(' ')} Tell me what to change, or review and adopt it. (${r.charged} credit${r.charged === 1 ? '' : 's'}, ${r.balance} left)`;
        await onBuilt();
      } else if (r.reply.status === 'needs_info') reply = `A few details first:\n• ${(r.reply.questions ?? []).join('\n• ')}`;
      else if (r.reply.status === 'refused') reply = r.reply.reason ?? 'I can only turn rules you write into a strategy.';
      else reply = "I couldn't build that. Try rewording it.";
      setLines((l) => [...l, { from: 'ai', text: reply }]);
    } catch (e) {
      setLines((l) => [...l, { from: 'ai', text: e instanceof ApiError && e.status === 402 ? 'Out of credits. Top up in the Credits tab.' : e instanceof Error ? e.message : 'Failed' }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card style={{ marginTop: 14 }}>
      <View style={ui.rowBetween}>
        <Text style={[ui.cardTitle, { color: colors.foreground }]}>Build your own with AI</Text>
        <Ionicons name="sparkles-outline" size={18} color={colors.primary} />
      </View>
      <Text style={[styles.tiny, { color: colors.mutedForeground }]}>
        Describe your rules in your own words: chart, entry, stop, target. It builds a draft on the bot you pick; keep chatting to change it. It won't pick a strategy for you. Uses credits.
      </Text>
      {!draftId ? (
        <View style={styles.botPick}>
          {BOTS.map((b) => (
            <Pressable key={b.market} onPress={() => setBot(b.market)} accessibilityRole="radio" accessibilityState={{ selected: bot === b.market }}
              style={[styles.botChip, { borderColor: bot === b.market ? b.color : colors.border, backgroundColor: bot === b.market ? `${b.color}22` : 'transparent' }]}>
              <Text style={[styles.tiny, { color: colors.foreground }]}>{b.name}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {lines.map((l, i) => (
        <View key={i} style={[styles.bubble, l.from === 'you' ? { alignSelf: 'flex-end', backgroundColor: colors.secondary } : { alignSelf: 'flex-start', borderColor: colors.border, borderWidth: 1 }]}>
          <Text style={[ui.small, { color: colors.foreground }]}>{l.text}</Text>
        </View>
      ))}
      {busy ? <ActivityIndicator color={colors.primary} style={{ marginTop: 6 }} /> : null}
      <TextInput value={text} onChangeText={setText} multiline maxLength={2000} editable={enabled && !busy}
        placeholder={enabled ? (draftId ? 'e.g. Make the stop 1.5 ATR and only trade the New York session.' : 'e.g. 1H chart. Buy when price bounces off the 50 SMA in an uptrend. Stop below the wick, target 3R.') : 'Sign the agreement to use the AI builder.'}
        placeholderTextColor={colors.mutedForeground}
        style={[ui.input, styles.input, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]} />
      <View style={ui.btnRow}>
        <Btn label={busy ? 'Thinking…' : draftId ? 'Send change' : 'Build it'} icon="send-outline" tone="go" onPress={() => void send()} disabled={!enabled || busy || text.trim().length < 15} />
        {draftId ? <Btn label="Review & adopt" icon="checkmark-done-outline" onPress={() => router.push({ pathname: '/member-bot/strategy', params: { id: draftId } })} /> : null}
        {draftId ? <Btn label="New strategy" icon="add-outline" onPress={() => { setDraftId(null); setLines([]); }} /> : null}
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  step: { flexDirection: 'row', gap: 8, alignItems: 'flex-start', marginTop: 8 },
  stepDot: { width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  stepNum: { fontSize: 11, fontFamily: 'Inter_700Bold' },
  bots: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  botSlot: { width: '48.5%', flexGrow: 1, minWidth: 160 },
  bot: { borderWidth: 1.5, borderRadius: 14, padding: 10, minHeight: 96 },
  botHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  botIcon: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  botName: { flex: 1, fontSize: 13, fontFamily: 'Inter_700Bold' },
  empty: { fontSize: 12, textAlign: 'center', marginTop: 18 },
  attached: { flexDirection: 'row', alignItems: 'center', gap: 6, borderTopWidth: 1, paddingTop: 6, marginTop: 6 },
  deck: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8, zIndex: 5 },
  card: { width: '48%', minWidth: 140, flexGrow: 1, borderWidth: 1, borderRadius: 12, padding: 10, paddingTop: 12, overflow: 'hidden' },
  lifted: { shadowColor: '#000', shadowOpacity: 0.35, shadowRadius: 10, shadowOffset: { width: 0, height: 6 }, elevation: 8 },
  stripe: { position: 'absolute', top: 0, left: 0, right: 0, height: 3 },
  cardTitle: { fontSize: 13, fontFamily: 'Inter_700Bold' },
  tiny: { fontSize: 11, lineHeight: 15 },
  botPick: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 },
  botChip: { borderWidth: 1, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 5 },
  bubble: { maxWidth: '92%', borderRadius: 12, padding: 8, marginTop: 8 },
  input: { minHeight: 70, marginTop: 10, textAlignVertical: 'top' },
});
