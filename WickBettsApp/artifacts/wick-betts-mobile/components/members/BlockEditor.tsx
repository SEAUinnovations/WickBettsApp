// Building-block editor for a member's own strategy. No defaults: every
// value starts empty and the member fills it in (the server validates the
// same rules, services/members/rules.ts). Template copies keep their playbook
// block, which can be removed but not edited.
import React from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { s as ui } from '@/components/autotrade/shared';

type Val = string | null;
export interface BlockForm { kind: string; v: Record<string, Val> }
export interface RulesForm {
  timeframe: Val;
  direction: Val;
  entry: BlockForm[];
  stop: BlockForm | null;
  tp: BlockForm | null;
  timeExitBars: string;
  closeBeforeSessionEnd: boolean;
}

type FieldSpec = { key: string; label: string; type: 'int' | 'num' | 'time' | 'choice'; options?: string[]; labels?: Record<string, string> };

const MA = { options: ['ema', 'sma'], labels: { ema: 'EMA', sma: 'SMA' } };

export const ENTRY_SPECS: Record<string, { title: string; trigger: boolean; help: string; fields: FieldSpec[] }> = {
  ma_cross: { title: 'Moving average cross', trigger: true, help: 'Fast crosses above slow for longs, below for shorts.', fields: [
    { key: 'fast', label: 'Fast period', type: 'int' }, { key: 'slow', label: 'Slow period', type: 'int' }, { key: 'maType', label: 'Type', type: 'choice', ...MA },
  ] },
  breakout: { title: 'Breakout', trigger: true, help: 'Close breaks the N-bar high (longs) or low (shorts).', fields: [{ key: 'lookback', label: 'Lookback (bars)', type: 'int' }] },
  opening_range_break: { title: 'Opening range break', trigger: true, help: 'Close breaks the first minutes’ range after 9:30 New York. 15m or 1H only.', fields: [
    { key: 'minutes', label: 'Range', type: 'choice', options: ['15', '30', '60'], labels: { '15': '15 min', '30': '30 min', '60': '60 min' } },
  ] },
  rsi: { title: 'RSI level', trigger: false, help: 'Read for longs; shorts mirror it (100 − level).', fields: [
    { key: 'period', label: 'Period', type: 'int' }, { key: 'op', label: 'RSI is', type: 'choice', options: ['below', 'above'] }, { key: 'level', label: 'Level (1–99)', type: 'num' },
  ] },
  price_vs_ma: { title: 'Price vs moving average', trigger: false, help: 'Read for longs; shorts mirror it.', fields: [
    { key: 'period', label: 'Period', type: 'int' }, { key: 'maType', label: 'Type', type: 'choice', ...MA }, { key: 'position', label: 'Price is', type: 'choice', options: ['above', 'below'] },
  ] },
  volume_spike: { title: 'Volume spike', trigger: false, help: 'Signal bar volume at least N× the average.', fields: [
    { key: 'lookback', label: 'Average over (bars)', type: 'int' }, { key: 'multiple', label: 'Multiple (×)', type: 'num' },
  ] },
  time_window: { title: 'Time window', trigger: false, help: 'Only enter between these New York times.', fields: [
    { key: 'start', label: 'Start (HH:MM)', type: 'time' }, { key: 'end', label: 'End (HH:MM)', type: 'time' },
  ] },
};

const STOP_SPECS: Record<string, { title: string; fields: FieldSpec[] }> = {
  atr: { title: 'ATR multiple', fields: [{ key: 'period', label: 'ATR period', type: 'int' }, { key: 'multiple', label: 'Multiple', type: 'num' }] },
  pct: { title: 'Percent', fields: [{ key: 'pct', label: 'Percent from entry', type: 'num' }] },
  swing: { title: 'Swing high / low', fields: [{ key: 'lookback', label: 'Lookback (bars)', type: 'int' }] },
  playbook: { title: 'Playbook’s own stop', fields: [] },
};

const TP_SPECS: Record<string, { title: string; fields: FieldSpec[] }> = {
  r: { title: 'R multiple', fields: [{ key: 'r', label: '× the stop distance', type: 'num' }] },
  pct: { title: 'Percent', fields: [{ key: 'pct', label: 'Percent from entry', type: 'num' }] },
};

export function emptyRules(): RulesForm {
  return { timeframe: null, direction: null, entry: [], stop: null, tp: null, timeExitBars: '', closeBeforeSessionEnd: false };
}

/** A strategy's block layout (kinds only), every value empty for the member to fill in. */
export function starterRules(b: { entry: string[]; stop: string; tp: string | null }): RulesForm {
  return {
    ...emptyRules(),
    entry: b.entry.map((kind) => ({ kind, v: {} })),
    stop: { kind: b.stop, v: {} },
    tp: b.tp ? { kind: b.tp, v: {} } : null,
  };
}

/** Server rules JSON → form (strings). */
export function rulesToForm(r: Record<string, unknown>): RulesForm {
  const str = (v: unknown): Val => (v === undefined || v === null ? null : String(v));
  const block = (b: Record<string, unknown>): BlockForm => {
    const { kind, ...rest } = b;
    return { kind: String(kind), v: Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, str(v)])) };
  };
  const exits = (r.exits ?? {}) as Record<string, unknown>;
  return {
    timeframe: str(r.timeframe),
    direction: str(r.direction),
    entry: Array.isArray(r.entry) ? (r.entry as Record<string, unknown>[]).map(block) : [],
    stop: exits.stop ? block(exits.stop as Record<string, unknown>) : null,
    tp: exits.takeProfit ? block(exits.takeProfit as Record<string, unknown>) : null,
    timeExitBars: exits.timeExitBars ? String(exits.timeExitBars) : '',
    closeBeforeSessionEnd: exits.closeBeforeSessionEnd === true,
  };
}

function specFor(kind: string, group: 'entry' | 'stop' | 'tp'): FieldSpec[] {
  if (group === 'entry') return ENTRY_SPECS[kind]?.fields ?? [];
  if (group === 'stop') return STOP_SPECS[kind]?.fields ?? [];
  return TP_SPECS[kind]?.fields ?? [];
}

function blockJson(b: BlockForm, group: 'entry' | 'stop' | 'tp'): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: b.kind };
  if (b.kind === 'playbook' && group === 'entry') return { kind: 'playbook', key: b.v.key };
  for (const f of specFor(b.kind, group)) {
    const raw = b.v[f.key];
    if (raw === null || raw === undefined || raw === '') continue; // left empty: the server says what's missing
    out[f.key] = f.type === 'int' || f.type === 'num' || (f.key === 'minutes') ? Number(raw) : raw;
  }
  return out;
}

/** Form → server rules JSON. Empty values are left out so the server lists them as errors. */
export function formToRules(f: RulesForm): Record<string, unknown> {
  const exits: Record<string, unknown> = {};
  if (f.stop) exits.stop = blockJson(f.stop, 'stop');
  if (f.tp) exits.takeProfit = blockJson(f.tp, 'tp');
  if (f.timeExitBars.trim()) exits.timeExitBars = Number(f.timeExitBars);
  if (f.closeBeforeSessionEnd) exits.closeBeforeSessionEnd = true;
  return {
    ...(f.timeframe ? { timeframe: f.timeframe } : {}),
    ...(f.direction ? { direction: f.direction } : {}),
    entry: f.entry.map((b) => blockJson(b, 'entry')),
    exits,
  };
}

function Choice({ options, value, onChange, labels }: { options: string[]; value: Val; onChange: (v: string) => void; labels?: Record<string, string> }) {
  const colors = useColors();
  return (
    <View style={ui.chips}>
      {options.map((o) => {
        const on = o === value;
        return (
          <Pressable key={o} onPress={() => onChange(o)} accessibilityRole="button" accessibilityState={{ selected: on }}
            style={[ui.chip, { borderColor: on ? colors.primary : colors.border, backgroundColor: on ? colors.secondary : 'transparent' }]}>
            <Text style={[ui.chipText, { color: on ? colors.primary : colors.mutedForeground }]}>{labels?.[o] ?? o}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function Fields({ fields, values, onChange }: { fields: FieldSpec[]; values: Record<string, Val>; onChange: (k: string, v: string) => void }) {
  const colors = useColors();
  return (
    <View style={{ gap: 6 }}>
      {fields.map((f) =>
        f.type === 'choice' ? (
          <View key={f.key}>
            <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>{f.label}</Text>
            <Choice options={f.options!} labels={f.labels} value={values[f.key] ?? null} onChange={(v) => onChange(f.key, v)} />
          </View>
        ) : (
          <View key={f.key}>
            <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 6 }]}>{f.label}</Text>
            <TextInput
              value={values[f.key] ?? ''}
              onChangeText={(t) => onChange(f.key, t)}
              keyboardType={f.type === 'time' ? 'numbers-and-punctuation' : 'decimal-pad'}
              placeholder={f.type === 'time' ? 'HH:MM' : 'Enter a value'}
              placeholderTextColor={colors.mutedForeground}
              style={[ui.input, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
            />
          </View>
        ),
      )}
    </View>
  );
}

export function BlockEditor({ form, onChange, allowPlaybook }: { form: RulesForm; onChange: (f: RulesForm) => void; allowPlaybook?: boolean }) {
  const colors = useColors();
  const set = (patch: Partial<RulesForm>) => onChange({ ...form, ...patch });
  const setEntry = (i: number, b: BlockForm | null) => set({ entry: b ? form.entry.map((x, j) => (j === i ? b : x)) : form.entry.filter((_, j) => j !== i) });
  const hasPlaybook = form.entry.some((b) => b.kind === 'playbook');
  const stopKinds = ['atr', 'pct', 'swing', ...(allowPlaybook && hasPlaybook ? ['playbook'] : [])];

  return (
    <View>
      <Text style={[ui.section, { color: colors.mutedForeground }]}>BARS AND DIRECTION</Text>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground }]}>Timeframe</Text>
      <Choice options={['15m', '1H', '4H', '1D']} value={form.timeframe} onChange={(v) => set({ timeframe: v })} />
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 8 }]}>Direction</Text>
      <Choice options={['long', 'short', 'both']} labels={{ long: 'Longs', short: 'Shorts', both: 'Both' }} value={form.direction} onChange={(v) => set({ direction: v })} />

      <Text style={[ui.section, { color: colors.mutedForeground }]}>ENTRY · ALL BLOCKS MUST AGREE</Text>
      {form.entry.map((b, i) => {
        const spec = ENTRY_SPECS[b.kind];
        return (
          <View key={i} style={[ui.subCard, { borderColor: colors.border }]}>
            <View style={ui.rowBetween}>
              <Text style={[styles.blockTitle, { color: colors.foreground }]}>
                {b.kind === 'playbook' ? `Playbook: ${b.v.key}` : spec?.title ?? b.kind}
                {spec?.trigger ? '  · trigger' : b.kind === 'playbook' ? '  · trigger' : '  · filter'}
              </Text>
              <Pressable onPress={() => setEntry(i, null)} hitSlop={8} accessibilityRole="button" accessibilityLabel="Remove block">
                <Ionicons name="close-circle-outline" size={18} color={colors.mutedForeground} />
              </Pressable>
            </View>
            {spec ? <Text style={[ui.small, { color: colors.mutedForeground }]}>{spec.help}</Text> : null}
            {spec ? <Fields fields={spec.fields} values={b.v} onChange={(k, v) => setEntry(i, { ...b, v: { ...b.v, [k]: v } })} /> : null}
          </View>
        );
      })}
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground, marginTop: 10 }]}>Add a block (at least one trigger)</Text>
      <View style={ui.chips}>
        {Object.entries(ENTRY_SPECS).map(([kind, spec]) => (
          <Pressable key={kind} onPress={() => set({ entry: [...form.entry, { kind, v: {} }] })} accessibilityRole="button"
            style={[ui.chip, { borderColor: colors.border }]}>
            <Text style={[ui.chipText, { color: colors.primary }]}>+ {spec.title}</Text>
          </Pressable>
        ))}
      </View>

      <Text style={[ui.section, { color: colors.mutedForeground }]}>STOP LOSS · REQUIRED</Text>
      <Choice options={stopKinds} labels={Object.fromEntries(stopKinds.map((k) => [k, STOP_SPECS[k]!.title]))} value={form.stop?.kind ?? null}
        onChange={(k) => set({ stop: { kind: k, v: form.stop?.kind === k ? form.stop.v : {} } })} />
      {form.stop ? <Fields fields={STOP_SPECS[form.stop.kind]?.fields ?? []} values={form.stop.v} onChange={(k, v) => set({ stop: { ...form.stop!, v: { ...form.stop!.v, [k]: v } } })} /> : null}

      <Text style={[ui.section, { color: colors.mutedForeground }]}>TAKE PROFIT · OPTIONAL</Text>
      <Choice options={['none', 'r', 'pct']} labels={{ none: 'None (trail out)', r: TP_SPECS.r!.title, pct: TP_SPECS.pct!.title }} value={form.tp?.kind ?? 'none'}
        onChange={(k) => set({ tp: k === 'none' ? null : { kind: k, v: form.tp?.kind === k ? form.tp.v : {} } })} />
      {form.tp ? <Fields fields={TP_SPECS[form.tp.kind]?.fields ?? []} values={form.tp.v} onChange={(k, v) => set({ tp: { ...form.tp!, v: { ...form.tp!.v, [k]: v } } })} /> : null}

      <Text style={[ui.section, { color: colors.mutedForeground }]}>OTHER EXITS · OPTIONAL</Text>
      <Text style={[ui.fieldLabel, { color: colors.mutedForeground }]}>Close after this many bars (leave empty for none)</Text>
      <TextInput value={form.timeExitBars} onChangeText={(t) => set({ timeExitBars: t })} keyboardType="number-pad" placeholder="e.g. 20"
        placeholderTextColor={colors.mutedForeground} style={[ui.input, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]} />
      <Pressable onPress={() => set({ closeBeforeSessionEnd: !form.closeBeforeSessionEnd })} style={styles.toggleRow} accessibilityRole="checkbox" accessibilityState={{ checked: form.closeBeforeSessionEnd }}>
        <Ionicons name={form.closeBeforeSessionEnd ? 'checkbox' : 'square-outline'} size={18} color={colors.primary} />
        <Text style={[ui.small, { color: colors.foreground }]}>Close before the US session ends (15:55 ET)</Text>
      </Pressable>
      <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>
        Every position also follows the platform safety rules: the stop moves to break-even once the trade is 20% of the way to its target, then trails from the first profit.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  blockTitle: { fontSize: 13, fontFamily: 'Inter_700Bold', flex: 1 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 10 },
});
