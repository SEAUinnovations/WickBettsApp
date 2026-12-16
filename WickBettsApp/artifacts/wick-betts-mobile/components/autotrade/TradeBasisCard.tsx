// The lane (or playbook) behind an open trade and its stat card: why the bot
// took it. Shown inside every open trade (api-server services/tradeBasis.ts).
import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { GREEN, ORANGE, fmtTime } from './shared';

export interface TradeBasis {
  kind: 'lane' | 'playbook' | 'hand' | 'unmatched';
  title: string;
  /** Mixed lane: the confluences that must all agree, appended to the strategy. */
  mixed?: string[] | null;
  laneId?: string | null;
  stage?: string | null;
  stageReason?: string | null;
  source?: string | null;
  stats: Array<{ label: string; value: string; tone?: 'good' | 'bad' | 'neutral' }>;
  why?: string | null;
  gradedAt?: string | null;
  asOf: 'entry' | 'current';
}

/** Stage → tag colour: proven lanes green, trial lanes orange, the rest muted. */
function stageTone(stage: string): 'green' | 'orange' | 'muted' {
  const s = stage.toLowerCase();
  if (s === 'active' || s === 'proven') return 'green';
  if (s === 'probation' || s === 'paper' || s === 'test' || s === 'learning' || s === 'study') return 'orange';
  return 'muted';
}

export function TradeBasisCard({ basis }: { basis: TradeBasis | null | undefined }) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  if (!basis) return null;
  const quiet = basis.kind === 'hand' || basis.kind === 'unmatched';
  const toneColor = (t?: string) => (t === 'good' ? GREEN : t === 'bad' ? colors.destructive : colors.foreground);
  return (
    <Pressable
      onPress={() => setOpen((o) => !o)}
      accessibilityRole="button"
      accessibilityLabel={`${basis.kind === 'playbook' ? 'Playbook' : basis.mixed?.length ? 'Mixed' : 'Lane'}: ${basis.title}. ${basis.stats.map((x) => `${x.label} ${x.value}`).join(', ')}. ${open ? 'Hide' : 'Show'} details`}
      style={{ marginTop: 6, borderWidth: 1, borderColor: quiet ? colors.border : `${colors.primary}66`, borderRadius: 10, padding: 8, backgroundColor: quiet ? 'transparent' : `${colors.primary}0F` }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Ionicons name={quiet ? 'help-circle-outline' : 'analytics-outline'} size={13} color={quiet ? colors.mutedForeground : colors.primary} />
        <Text style={{ color: colors.mutedForeground, fontSize: 10, fontFamily: 'Inter_700Bold', letterSpacing: 0.5 }}>
          {basis.kind === 'playbook' ? 'PLAYBOOK' : basis.kind === 'lane' ? (basis.mixed?.length ? 'MIXED' : 'LANE') : 'WHY'}
        </Text>
        <Text style={{ color: colors.foreground, fontSize: 12, fontFamily: 'Inter_700Bold', flex: 1 }} numberOfLines={open ? 3 : 1}>
          {basis.title}
        </Text>
        {basis.stage ? <Tag tone={stageTone(basis.stage)}>{basis.stage.toUpperCase()}</Tag> : null}
        <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={13} color={colors.mutedForeground} />
      </View>

      {basis.stats.length ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
          {basis.stats.map((x) => (
            <View key={x.label} style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, paddingHorizontal: 7, paddingVertical: 3, minWidth: 54 }}>
              <Text style={{ color: colors.mutedForeground, fontSize: 9, fontFamily: 'Inter_600SemiBold' }} numberOfLines={1}>{x.label}</Text>
              <Text style={{ color: toneColor(x.tone), fontSize: 12, fontFamily: 'Inter_700Bold' }} numberOfLines={1}>{x.value}</Text>
            </View>
          ))}
        </View>
      ) : null}

      {basis.why ? (
        <Text style={{ color: colors.foreground, fontSize: 11, marginTop: 6 }} numberOfLines={open ? undefined : 2}>
          <Text style={{ color: colors.mutedForeground, fontFamily: 'Inter_600SemiBold' }}>Signal: </Text>
          {basis.why}
        </Text>
      ) : null}

      {open ? (
        <View style={{ marginTop: 6, gap: 2 }}>
          {basis.stageReason ? <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>Stage: {basis.stageReason}</Text> : null}
          {basis.source ? <Text style={{ color: colors.mutedForeground, fontSize: 11 }}>Stats from {basis.source}{basis.gradedAt ? ` · graded ${fmtTime(basis.gradedAt)}` : ''}</Text> : null}
          <Text style={{ color: basis.asOf === 'entry' ? colors.mutedForeground : ORANGE, fontSize: 11 }}>
            {basis.asOf === 'entry' ? 'Numbers as they were when the bot took this trade.' : "The lane's latest grading (this trade has no snapshot from its entry)."}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
}
