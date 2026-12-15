// The Academy's learning path, as a visual map: four steps on a line, the
// current one open. Few words on purpose: step names, lesson names, strategy
// names and labels. Data: lib/learningPath.ts.
import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useColors } from '@/hooks/useColors';
import type { LearningProgress } from '@/lib/learningStorage';
import { BASICS, PATH_STEPS, PATH_STRATEGIES, PRACTICE_MODULE, currentStep, stepStatus, strategyById, type PathStepId } from '@/lib/learningPath';

const GREEN = '#22C55E';

export function LearningPath({ progress, onPick, openModule }: {
  progress: LearningProgress;
  onPick: (strategyId: string) => void;
  openModule: (id: string) => void;
}) {
  const colors = useColors();
  const router = useRouter();
  const status = stepStatus(progress);
  const current = currentStep(progress);
  const [open, setOpen] = useState<PathStepId>(current);
  useEffect(() => setOpen(current), [current]);
  const picked = strategyById(progress.pathStrategy);
  const done = (id: string) => progress.completedModules.includes(id);

  const tap = (id: PathStepId) => {
    void Haptics.selectionAsync();
    setOpen(id);
  };

  const body = (id: PathStepId) => {
    if (id === 'learn') {
      return (
        <View style={styles.chips}>
          {BASICS.map((b) => (
            <Chip key={b.id} label={b.label} done={done(b.id)} onPress={() => openModule(b.id)} />
          ))}
        </View>
      );
    }
    if (id === 'strategy') {
      return (
        <View style={styles.grid}>
          {PATH_STRATEGIES.map((s) => {
            const on = s.id === progress.pathStrategy;
            return (
              <Pressable key={s.id} onPress={() => { onPick(s.id); openModule(s.lesson); }} accessibilityRole="button" accessibilityState={{ selected: on }}
                style={[styles.strategy, { borderColor: on ? colors.primary : colors.border, backgroundColor: on ? colors.secondary : 'transparent' }]}>
                <View style={styles.strategyTop}>
                  <Ionicons name={s.icon} size={18} color={on ? colors.primary : colors.foreground} />
                  {done(s.lesson) ? <Ionicons name="checkmark-circle" size={16} color={GREEN} /> : null}
                </View>
                <Text style={[styles.strategyName, { color: colors.foreground }]} numberOfLines={2}>{s.name}</Text>
                <View style={styles.tags}>
                  <Label text={s.bot ? 'Bot' : 'Manual'} tone={s.bot ? colors.primary : colors.mutedForeground} />
                  {s.tags.map((t) => <Label key={t} text={t} tone={colors.mutedForeground} />)}
                </View>
              </Pressable>
            );
          })}
        </View>
      );
    }
    if (id === 'practice') {
      return (
        <View style={styles.chips}>
          <Chip label="Trading simulator" icon="play" done={status.practice} onPress={() => openModule(PRACTICE_MODULE)} />
        </View>
      );
    }
    return (
      <View style={{ gap: 8 }}>
        {picked ? <Text style={[styles.small, { color: colors.mutedForeground }]}>{picked.name}</Text> : null}
        <View style={styles.goRow}>
          <Big
            icon="hardware-chip-outline"
            label="On my bot"
            disabled={!!picked && !picked.bot}
            sub={picked && !picked.bot ? 'Manual only' : undefined}
            onPress={() =>
              picked?.bot
                ? router.push({ pathname: '/member-bot/strategy', params: { new: '1', starter: picked.id } } as never)
                : router.push('/autotrader' as never)
            }
          />
          <Big icon="person-outline" label="Myself" onPress={() => router.push('/signals' as never)} />
        </View>
      </View>
    );
  };

  return (
    <View style={[styles.wrap, { borderColor: colors.border, backgroundColor: colors.card }]}>
      <Text style={[styles.kicker, { color: colors.primary }]}>YOUR PATH</Text>
      {PATH_STEPS.map((st, i) => {
        const isDone = status[st.id];
        const isCurrent = st.id === current;
        const isOpen = st.id === open;
        const last = i === PATH_STEPS.length - 1;
        const dot = isDone ? GREEN : isCurrent ? colors.primary : colors.border;
        return (
          <View key={st.id} style={styles.row}>
            <View style={styles.rail}>
              <View style={[styles.dot, { backgroundColor: isDone || isCurrent ? dot : 'transparent', borderColor: dot }]}>
                {isDone ? <Ionicons name="checkmark" size={15} color="#fff" /> : <Ionicons name={st.icon} size={14} color={isCurrent ? '#fff' : colors.mutedForeground} />}
              </View>
              {!last ? <View style={[styles.line, { backgroundColor: isDone ? GREEN : colors.border }]} /> : null}
            </View>
            <View style={[styles.stepBody, last && { paddingBottom: 0 }]}>
              <Pressable onPress={() => tap(st.id)} accessibilityRole="button" accessibilityState={{ expanded: isOpen }} style={styles.stepHead} hitSlop={6}>
                <Text style={[styles.stepLabel, { color: isDone || isCurrent ? colors.foreground : colors.mutedForeground }]}>{st.label}</Text>
                {st.id === 'strategy' && picked && !isOpen ? <Text style={[styles.small, { color: colors.mutedForeground }]} numberOfLines={1}>{picked.name}</Text> : null}
                <Ionicons name={isOpen ? 'chevron-up' : 'chevron-down'} size={14} color={colors.mutedForeground} />
              </Pressable>
              {isOpen ? <View style={{ marginTop: 10 }}>{body(st.id)}</View> : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

function Chip({ label, done, onPress, icon }: { label: string; done: boolean; onPress: () => void; icon?: keyof typeof Ionicons.glyphMap }) {
  const colors = useColors();
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={[styles.chip, { borderColor: done ? GREEN : colors.border }]}>
      <Ionicons name={done ? 'checkmark-circle' : icon ?? 'ellipse-outline'} size={14} color={done ? GREEN : colors.mutedForeground} />
      <Text style={[styles.chipText, { color: colors.foreground }]}>{label}</Text>
    </Pressable>
  );
}

function Label({ text, tone }: { text: string; tone: string }) {
  return (
    <View style={[styles.label, { borderColor: tone }]}>
      <Text style={[styles.labelText, { color: tone }]}>{text}</Text>
    </View>
  );
}

function Big({ icon, label, sub, onPress, disabled }: { icon: keyof typeof Ionicons.glyphMap; label: string; sub?: string; onPress: () => void; disabled?: boolean }) {
  const colors = useColors();
  return (
    <Pressable onPress={onPress} disabled={disabled} accessibilityRole="button" accessibilityState={{ disabled }}
      style={[styles.big, { borderColor: disabled ? colors.border : colors.primary, backgroundColor: disabled ? 'transparent' : colors.secondary, opacity: disabled ? 0.5 : 1 }]}>
      <Ionicons name={icon} size={24} color={disabled ? colors.mutedForeground : colors.primary} />
      <Text style={[styles.bigLabel, { color: colors.foreground }]}>{label}</Text>
      {sub ? <Text style={[styles.small, { color: colors.mutedForeground }]}>{sub}</Text> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: { borderWidth: 1, borderRadius: 16, padding: 16, marginBottom: 16 },
  kicker: { fontSize: 11, fontWeight: '800', letterSpacing: 1.2, marginBottom: 12 },
  row: { flexDirection: 'row' },
  rail: { width: 30, alignItems: 'center' },
  dot: { width: 28, height: 28, borderRadius: 14, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  line: { width: 2, flex: 1, minHeight: 14, marginVertical: 2 },
  stepBody: { flex: 1, paddingLeft: 10, paddingBottom: 16 },
  stepHead: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 28 },
  stepLabel: { fontSize: 15, fontWeight: '700', flexShrink: 0 },
  small: { fontSize: 12, flex: 1 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderRadius: 999, paddingHorizontal: 12, minHeight: 36 },
  chipText: { fontSize: 13, fontWeight: '600' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  strategy: { width: '48%', flexGrow: 1, borderWidth: 1, borderRadius: 12, padding: 10, gap: 6, minHeight: 104 },
  strategyTop: { flexDirection: 'row', justifyContent: 'space-between' },
  strategyName: { fontSize: 14, fontWeight: '700' },
  tags: { flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
  label: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1 },
  labelText: { fontSize: 10, fontWeight: '700' },
  goRow: { flexDirection: 'row', gap: 10 },
  big: { flex: 1, borderWidth: 1.5, borderRadius: 14, alignItems: 'center', justifyContent: 'center', paddingVertical: 18, gap: 6, minHeight: 96 },
  bigLabel: { fontSize: 15, fontWeight: '800' },
});
