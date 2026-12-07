// AI financial analyst: daily pre-market brief and intraday updates.
import React, { useState } from 'react';
import { Text, View } from 'react-native';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { BiasBar, Btn, Chips, fmtSigned, fmtTime, s, type AnalystReport, type Api, type Overview, type Run } from './shared';

export function AnalystCard({ analyst, busy, run, api }: { analyst: Overview['analyst']; busy: string | null; run: Run; api: Api }) {
  const colors = useColors();
  const hasIntraday = analyst.latest && analyst.latest.kind === 'intraday';
  const [view, setView] = useState<'daily' | 'intraday'>(hasIntraday ? 'intraday' : 'daily');
  const report = view === 'daily' ? analyst.daily : hasIntraday ? analyst.latest : null;

  return (
    <Card style={{ marginBottom: 14 }}>
      <View style={s.rowBetween}>
        <Text style={[s.cardTitle, { color: colors.foreground }]}>AI financial analyst</Text>
        {report ? <Tag tone={Date.now() - report.at < 3 * 3_600_000 ? 'green' : 'muted'}>{report.regime}</Tag> : <Tag tone="muted">NO REPORT</Tag>}
      </View>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Reads price action first (trend, momentum, key levels, fair value gaps), then VIX, the dollar, yields and whether those relationships are holding, then the calendar and headlines. Reports three times a day (New York time): the New York session open (8:00), end of day (17:00, with what worked and what didn't) and the Asia session open (19:00). The New York and end-of-day reports include the sector scan below. Each report lands in the bell. Its per-symbol view feeds the bot for 3 hours.
      </Text>
      <Chips options={['daily', 'intraday'] as const} value={view} onChange={setView} labels={{ daily: 'NY open brief', intraday: 'Latest report' }} />

      {report ? <ReportView report={report} /> : (
        <Text style={[s.small, { color: colors.mutedForeground, marginTop: 10 }]}>
          No {view === 'daily' ? 'daily brief' : 'intraday update'} yet. It needs ANTHROPIC_API_KEY on the server and a connected account.
        </Text>
      )}

      <View style={s.btnRow}>
        <Btn label={busy === 'analyst-daily' ? 'Writing brief… (~30s)' : 'Run daily brief now'} icon="newspaper-outline" disabled={busy !== null}
          onPress={() => void run('analyst-daily', () => api('/analyst/run', 'POST', { kind: 'daily' }))} />
        <Btn label={busy === 'analyst-intraday' ? 'Updating…' : 'Run intraday update'} icon="time-outline" disabled={busy !== null}
          onPress={() => void run('analyst-intraday', () => api('/analyst/run', 'POST', { kind: 'intraday' }))} />
      </View>
    </Card>
  );
}

function ReportView({ report }: { report: AnalystReport }) {
  const colors = useColors();
  return (
    <View style={{ marginTop: 10 }}>
      <Text style={[s.small, { color: colors.mutedForeground }]}>{report.kind === 'daily' ? 'Daily brief' : 'Intraday update'} · {fmtTime(report.at)} · {report.model}</Text>
      <Text style={{ fontSize: 13, lineHeight: 19, fontFamily: 'Inter_400Regular', color: colors.foreground, marginTop: 6 }}>{report.summary}</Text>
      {report.relationships ? (
        <Text style={[s.small, { color: colors.mutedForeground, marginTop: 6 }]}>Relationships: {report.relationships}</Text>
      ) : null}
      {report.risks.length ? (
        <>
          <Text style={[s.section, { color: colors.mutedForeground }]}>RISKS TO WATCH</Text>
          {report.risks.map((r) => <Text key={r} style={[s.small, { color: colors.foreground }]}>• {r}</Text>)}
        </>
      ) : null}
      <Text style={[s.section, { color: colors.mutedForeground }]}>VIEW BY SYMBOL</Text>
      {Object.entries(report.symbols).map(([sym, v]) => (
        <View key={sym} style={{ marginBottom: 9 }}>
          <View style={[s.rowBetween, { marginBottom: 3 }]}>
            <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold' }]}>{sym}</Text>
            <Text style={[s.small, { color: v.bias >= 0 ? '#7AE2AA' : colors.destructive, fontFamily: 'Inter_700Bold' }]}>
              {fmtSigned(v.bias)} · {(v.confidence * 100).toFixed(0)}% conf.
            </Text>
          </View>
          <BiasBar value={v.bias} />
          {v.rationale ? <Text style={[s.small, { color: colors.mutedForeground, marginTop: 3 }]}>{v.rationale}</Text> : null}
          {v.keyLevels ? <Text style={[s.small, { color: colors.mutedForeground }]}>Levels: {v.keyLevels}</Text> : null}
        </View>
      ))}
    </View>
  );
}
