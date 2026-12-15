// One member strategy: edit its blocks, backtest it, review and adopt it as
// your own (every rule confirmed), then put it on your tickers. Any edit sends
// it back to draft; its tickers pause until it's adopted again.
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { Btn, Metric, s as ui, GREEN } from '@/components/autotrade/shared';
import { ApiError, SIMULATED_NOTE, useMemberApi, type Backtest, type MemberMe, type MemberStrategy } from '@/components/members/api';
import { BlockEditor, emptyRules, formToRules, rulesToForm, starterRules, type RulesForm } from '@/components/members/BlockEditor';
import { strategyById } from '@/lib/learningPath';

export default function MemberStrategyScreen() {
  const router = useRouter();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const api = useMemberApi();
  const { id, new: isNew, starter } = useLocalSearchParams<{ id?: string; new?: string; starter?: string }>();
  const [st, setSt] = useState<MemberStrategy | null>(null);
  const [me, setMe] = useState<MemberMe | null>(null);
  // From the Academy path: that strategy's blocks, laid out with every value empty.
  const fromPath = !id ? strategyById(starter) : null;
  const [name, setName] = useState(fromPath ? `My ${fromPath.name}`.slice(0, 60) : '');
  const [form, setForm] = useState<RulesForm>(fromPath?.bot ? starterRules(fromPath.bot) : emptyRules());
  const [dirty, setDirty] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<Set<string>>(new Set());
  const [btSymbol, setBtSymbol] = useState('');
  const [bt, setBt] = useState<Backtest | null>(null);
  const [ticker, setTicker] = useState('');
  const [aiEdit, setAiEdit] = useState('');

  const load = useCallback(async () => {
    const [m, s] = await Promise.all([
      api<MemberMe>('/members/me'),
      id ? api<{ strategy: MemberStrategy }>(`/members/strategies/${id}`) : Promise.resolve(null),
    ]);
    setMe(m);
    if (s) {
      setSt(s.strategy);
      setName(s.strategy.name);
      setForm(rulesToForm(s.strategy.rules));
      setBt(s.strategy.lastBacktest);
      setDirty(false);
      setConfirmed(new Set());
    }
  }, [api, id]);

  useEffect(() => {
    void load().catch((e) => setMsg(e instanceof Error ? e.message : 'Could not load'));
  }, [load]);

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setErrors([]);
    setMsg('');
    try {
      await fn();
    } catch (e) {
      if (e instanceof ApiError) {
        setMsg(e.message);
        setErrors(e.errors);
      } else setMsg(e instanceof Error ? e.message : 'Failed');
    } finally {
      setBusy(null);
    }
  };

  const save = () =>
    run('save', async () => {
      if (!st) {
        const r = await api<{ strategy: MemberStrategy }>('/members/strategies', 'POST', { name, rules: formToRules(form) });
        router.replace({ pathname: '/member-bot/strategy', params: { id: r.strategy.id } });
        return;
      }
      await api(`/members/strategies/${st.id}`, 'PUT', { name, rules: formToRules(form) });
      await load();
      setMsg('Saved as a draft. Review and adopt it again to trade it.');
    });

  const adopt = () =>
    run('adopt', async () => {
      await api(`/members/strategies/${st!.id}/adopt`, 'POST', { confirmedRules: [...confirmed] });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await load();
      setMsg('Adopted. Put it on your tickers below.');
    });

  const backtest = () =>
    run('bt', async () => {
      const r = await api<{ backtest: Backtest }>(`/members/strategies/${st!.id}/backtest`, 'POST', { symbol: btSymbol });
      setBt(r.backtest);
    });

  const place = () =>
    run('place', async () => {
      await api('/members/placements', 'POST', { strategyId: st!.id, symbol: ticker });
      setTicker('');
      await load();
    });

  const togglePlacement = (pid: string, enabled: boolean) => run('p' + pid, async () => { await api(`/members/placements/${pid}`, 'PATCH', { enabled }); await load(); });
  const removePlacement = (pid: string) => run('r' + pid, async () => { await api(`/members/placements/${pid}`, 'DELETE'); await load(); });

  const aiChange = () =>
    run('ai', async () => {
      const r = await api<{ reply: { status: string; questions?: string[]; reason?: string } }>('/members/builder', 'POST', { prompt: aiEdit, strategyId: st!.id });
      if (r.reply.status === 'ok') {
        setAiEdit('');
        await load();
        setMsg('Updated. Review and adopt it again to trade it.');
      } else if (r.reply.status === 'needs_info') setMsg(`Add these details: ${(r.reply.questions ?? []).join(' ')}`);
      else setMsg(r.reply.reason ?? "Couldn't apply that change. Try rewording it.");
    });

  const archive = () => run('archive', async () => { await api(`/members/strategies/${st!.id}/archive`, 'POST'); router.back(); });

  const isTemplate = st?.origin === 'template';
  const draft = st && st.status !== 'adopted';
  const allChecked = !!st && st.checklist.every((c) => confirmed.has(c.key));

  return (
    <View style={[styles.root, { backgroundColor: colors.background, paddingTop: insets.top }]}>
      <View style={styles.headerRow}>
        <Pressable onPress={() => router.back()} style={styles.back} accessibilityRole="button" accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={21} color={colors.foreground} />
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text style={[styles.eyebrow, { color: colors.mutedForeground }]}>{isNew ? 'NEW STRATEGY' : isTemplate ? 'TEMPLATE COPY · YOURS TO EDIT' : st?.origin === 'ai' ? 'FROM THE AI BUILDER' : 'MY STRATEGY'}</Text>
          <Text style={[styles.title, { color: colors.foreground }]} numberOfLines={1}>{st?.name ?? 'Build from blocks'}</Text>
        </View>
        {st ? <Tag tone={st.status === 'adopted' ? 'green' : 'muted'}>{st.status}</Tag> : null}
      </View>
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 80 + insets.bottom }} keyboardShouldPersistTaps="handled">
        {!me ? <ActivityIndicator color={colors.primary} /> : null}
        {msg ? <Text style={[ui.warn]}>{msg}</Text> : null}
        {errors.map((e) => <Text key={e} style={[ui.small, { color: colors.destructive }]}>• {e}</Text>)}

        {st?.sourceText ? (
          <Card style={{ marginBottom: 10 }}>
            <Text style={[ui.fieldLabel, { color: colors.mutedForeground }]}>Your words the AI builder translated</Text>
            <Text style={[ui.small, { color: colors.foreground }]}>{st.sourceText}</Text>
          </Card>
        ) : null}

        <Card>
          <Text style={[ui.fieldLabel, { color: colors.mutedForeground }]}>Name</Text>
          <TextInput value={name} onChangeText={(t) => { setName(t); setDirty(true); }} maxLength={60} placeholder="Name your strategy" placeholderTextColor={colors.mutedForeground}
            style={[ui.input, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]} />
          <BlockEditor form={form} onChange={(f) => { setForm(f); setDirty(true); }} allowPlaybook={isTemplate} />
          <View style={ui.btnRow}>
            <Btn label={st ? (st.status === 'adopted' ? 'Save changes (back to draft)' : 'Save draft') : 'Save draft'} icon="save-outline" onPress={save} disabled={!!busy || (!!st && !dirty)} />
          </View>
        </Card>

        {st && !isTemplate && me ? (
          <Card style={{ marginTop: 12 }}>
            <Text style={[ui.cardTitle, { color: colors.foreground }]}>Change it in your words</Text>
            <TextInput value={aiEdit} onChangeText={setAiEdit} multiline maxLength={2000} placeholder="e.g. Only take trades between 10:00 and 15:00, and make the stop 1.5%."
              placeholderTextColor={colors.mutedForeground} style={[ui.input, styles.promptBox, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]} />
            <View style={ui.btnRow}><Btn label="Apply change" icon="sparkles-outline" onPress={aiChange} disabled={!!busy || !me.aiBuilder || aiEdit.trim().length < 15} /></View>
          </Card>
        ) : null}

        {st && st.valid ? (
          <Card style={{ marginTop: 12 }}>
            <Text style={[ui.cardTitle, { color: colors.foreground }]}>Backtest</Text>
            <Text style={[ui.small, { color: colors.mutedForeground }]}>Replays your rules on past bars with the same exits the bot uses. Tickers: AAPL, SPY, ES=F, BTC-USD…</Text>
            <View style={styles.inline}>
              <TextInput value={btSymbol} onChangeText={setBtSymbol} autoCapitalize="characters" placeholder="Ticker" placeholderTextColor={colors.mutedForeground}
                style={[ui.input, { flex: 1, color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]} />
              <Btn label={busy === 'bt' ? 'Running…' : 'Run'} icon="play-outline" onPress={backtest} disabled={!!busy || !btSymbol.trim()} />
            </View>
            {bt ? (
              <View style={{ marginTop: 8 }}>
                <Text style={[ui.small, { color: colors.mutedForeground }]}>{bt.symbol} · {bt.from ? new Date(bt.from).toLocaleDateString() : ''} – {bt.to ? new Date(bt.to).toLocaleDateString() : ''}</Text>
                <View style={styles.metrics}>
                  <Metric label="Trades" value={String(bt.trades)} />
                  <Metric label="Win rate" value={`${Math.round(bt.stats.winRate * 100)}%`} />
                  <Metric label="Avg / trade" value={`${bt.stats.avgR >= 0 ? '+' : ''}${bt.stats.avgR.toFixed(2)}R`} tone={bt.stats.avgR >= 0 ? 'good' : 'bad'} />
                  <Metric label="Profit factor" value={bt.stats.profitFactor === null ? '∞' : bt.stats.profitFactor.toFixed(2)} />
                  <Metric label="Max drawdown" value={`${bt.stats.maxDrawdownR.toFixed(1)}R`} />
                </View>
                <Text style={[styles.fine, { color: colors.mutedForeground }]}>{SIMULATED_NOTE}</Text>
              </View>
            ) : null}
          </Card>
        ) : null}

        {st && draft && st.valid ? (
          <Card style={{ marginTop: 12 }}>
            <Text style={[ui.cardTitle, { color: colors.foreground }]}>Review and adopt</Text>
            <Text style={[ui.small, { color: colors.mutedForeground }]}>Check every rule. Adopting makes this strategy yours: you decide to use it, and you approve every order it proposes.</Text>
            {dirty ? <Text style={ui.warn}>Save your changes first.</Text> : null}
            {st.checklist.map((c) => {
              const on = confirmed.has(c.key);
              return (
                <Pressable key={c.key} style={styles.checkRow} accessibilityRole="checkbox" accessibilityState={{ checked: on }}
                  onPress={() => setConfirmed((prev) => { const n = new Set(prev); if (on) n.delete(c.key); else n.add(c.key); return n; })}>
                  <Ionicons name={on ? 'checkbox' : 'square-outline'} size={19} color={colors.primary} />
                  <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>{c.label}</Text>
                </Pressable>
              );
            })}
            <View style={ui.btnRow}><Btn label="Adopt as my strategy" icon="shield-checkmark-outline" tone="go" onPress={adopt} disabled={!!busy || dirty || !allChecked || !me?.agreement.accepted} /></View>
            {!me?.agreement.accepted ? <Text style={[ui.small, { color: colors.mutedForeground }]}>Sign the member agreement on the previous screen first.</Text> : null}
          </Card>
        ) : null}

        {st ? (
          <Card style={{ marginTop: 12 }}>
            <Text style={[ui.cardTitle, { color: colors.foreground }]}>Tickers</Text>
            {st.status !== 'adopted' ? <Text style={[ui.small, { color: colors.mutedForeground }]}>Adopt the strategy to put it on tickers. Tickers on a draft are paused.</Text> : null}
            {(st.placements ?? []).map((p) => (
              <View key={p.id} style={[styles.placeRow, { borderColor: colors.border }]}>
                <Text style={[ui.small, { color: colors.foreground, flex: 1 }]}>{p.symbol}{p.enabled ? '' : ' · paused'}</Text>
                <Btn label={p.enabled ? 'Pause' : 'Resume'} onPress={() => togglePlacement(p.id, !p.enabled)} disabled={!!busy} />
                <Btn label="Remove" tone="danger" onPress={() => removePlacement(p.id)} disabled={!!busy} />
              </View>
            ))}
            {st.status === 'adopted' ? (
              <View style={styles.inline}>
                <TextInput value={ticker} onChangeText={setTicker} autoCapitalize="characters" placeholder="Add a ticker" placeholderTextColor={colors.mutedForeground}
                  style={[ui.input, { flex: 1, color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]} />
                <Btn label="Add" icon="add" tone="go" onPress={place} disabled={!!busy || !ticker.trim() || !me?.ready} />
              </View>
            ) : null}
            {st.status === 'adopted' && me && !me.ready ? <Text style={[ui.small, { color: colors.mutedForeground }]}>Finish setup on the previous screen first.</Text> : null}
            <Text style={[styles.fine, { color: colors.mutedForeground }]}>When a ticker signals, you get a notification to approve or skip the order. Nothing is placed without you.</Text>
          </Card>
        ) : null}

        {st ? <View style={ui.btnRow}><Btn label="Archive strategy" icon="archive-outline" tone="danger" onPress={archive} disabled={!!busy} /></View> : null}
        {busy && busy !== 'bt' ? <ActivityIndicator color={GREEN} style={{ marginTop: 10 }} /> : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8 },
  back: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  eyebrow: { fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 1.3 },
  title: { fontSize: 22, fontFamily: 'Inter_700Bold', letterSpacing: -0.5 },
  metrics: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 6 },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 8 },
  checkRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginTop: 8 },
  placeRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  promptBox: { minHeight: 80, textAlignVertical: 'top', marginTop: 8 },
  fine: { fontSize: 10, lineHeight: 14, fontFamily: 'Inter_400Regular', marginTop: 6 },
});
