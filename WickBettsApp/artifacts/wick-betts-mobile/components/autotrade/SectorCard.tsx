// Sector leadership (top-25 Nasdaq names + SMH, XLF, VOO, GLD, DIA, QQQ)
// and options ideas for review. Ideas are never published automatically.
import React from 'react';
import { Text, View } from 'react-native';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { BiasBar, Btn, GREEN, fmtTime, s, type Api, type OptionIdea, type Run, type SectorScan } from './shared';
import { AddToWatchlist } from './AddToWatchlist';

const pts = (n: number | null) => (n === null ? 'n/a' : `${n >= 0 ? '+' : ''}${n.toFixed(1)}`);
const usd = (n: number) => `$${n.toFixed(2)}`;

export function SectorCard({ scan, busy, run, api, adminApi }: { scan: SectorScan | null; busy: string | null; run: Run; api: Api; adminApi?: Api }) {
  const colors = useColors();
  return (
    <Card style={{ marginBottom: 14 }}>
      <View style={s.rowBetween}>
        <Text style={[s.cardTitle, { color: colors.foreground }]}>AI analyst · sector leadership & options ideas</Text>
        {scan ? <Tag tone="muted">{fmtTime(scan.at)}</Tag> : <Tag tone="muted">NOT RUN</Tag>}
      </View>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Top 25 Nasdaq-100 names by market cap (refreshed weekly) plus SMH, XLF, VOO, GLD, DIA and QQQ. A sector leads when it beats the S&P (VOO) over 5 and 20 days with most members participating; tight correlation between members means it's moving as a group. Refreshes every 2 hours on weekdays. Semis leadership also feeds the NAS100 bias.
      </Text>

      {scan ? (
        <>
          {scan.universe ? (
            <Text style={[s.small, { color: scan.universe.source === 'fallback' ? '#FDBA74' : colors.mutedForeground, marginTop: 6 }]}>
              Universe: {scan.universe.note}
            </Text>
          ) : null}
          <Text style={{ fontSize: 13, lineHeight: 19, fontFamily: 'Inter_600SemiBold', color: colors.foreground, marginTop: 10 }}>{scan.headline}</Text>

          <Text style={[s.section, { color: colors.mutedForeground }]}>SECTORS VS S&P 500 (PERCENTAGE POINTS)</Text>
          {scan.groups.filter((g) => g.id !== 'sp500').sort((a, b) => b.score - a.score).map((g) => (
            <View key={g.id} style={{ marginBottom: 9 }}>
              <View style={[s.rowBetween, { marginBottom: 3 }]}>
                <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_700Bold', flex: 1 }]}>
                  {g.label}{g.etf ? ` (${g.etf})` : ''}
                </Text>
                <Tag tone={g.status === 'Leading' ? 'green' : g.status === 'Lagging' ? 'orange' : 'muted'}>{g.status.toUpperCase()}</Tag>
              </View>
              <BiasBar value={g.score} />
              <Text style={[s.small, { color: colors.mutedForeground, marginTop: 3 }]}>
                1d {pts(g.rs1d)} · 5d {pts(g.rs5d)} · 20d {pts(g.rs20d)}
                {g.breadthAbove20d !== null && ['semis', 'software', 'megacap', 'other'].includes(g.id) ? ` · ${Math.round(g.breadthAbove20d * 100)}% above 20d avg` : ''}
                {g.cohesion !== null ? ` · corr ${g.cohesion.toFixed(2)}` : ''}
              </Text>
            </View>
          ))}

          <Text style={[s.section, { color: colors.mutedForeground }]}>OPTIONS IDEAS (FOR REVIEW · 21–45 DAYS · ≤ $15/SHARE)</Text>
          {scan.ideas.length === 0 ? (
            <Text style={[s.small, { color: colors.mutedForeground }]}>No setups passed the filters this run.</Text>
          ) : (
            scan.ideas.map((idea) => <IdeaRow adminApi={adminApi} key={idea.id} idea={idea} busy={busy} run={run} api={api} />)
          )}

          {scan.skipped.length ? (
            <Text style={[s.small, { color: colors.mutedForeground, marginTop: 6 }]}>Skipped: {scan.skipped.slice(0, 6).join(' · ')}</Text>
          ) : null}
          {scan.missingData.length ? (
            <Text style={[s.small, { color: '#FDBA74' }]}>No data for {scan.missingData.join(', ')}.</Text>
          ) : null}
        </>
      ) : null}

      <View style={s.btnRow}>
        <Btn label={busy === 'sectors' ? 'Scanning… (~30s)' : 'Run sector scan now'} icon="git-network-outline" disabled={busy !== null}
          onPress={() => void run('sectors', () => api('/sectors/scan', 'POST'))} />
      </View>
    </Card>
  );
}

function IdeaRow({ idea, busy, run, api, adminApi }: { idea: OptionIdea; busy: string | null; run: Run; api: Api; adminApi?: Api }) {
  const colors = useColors();
  const call = idea.optionType === 'Call';
  return (
    <View style={[s.subCard, { borderColor: colors.border }]}>
      <View style={s.rowBetween}>
        <Text style={{ fontSize: 13, fontFamily: 'Inter_700Bold', color: colors.foreground, flex: 1 }}>{idea.contract}</Text>
        <Tag tone={call ? 'green' : 'orange'}>{call ? 'CALL' : 'PUT'}</Tag>
      </View>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        {idea.group ?? idea.ticker} · {idea.dte} days · premium {usd(idea.premium)} (bid {usd(idea.bid)} / ask {usd(idea.ask)}) · Δ {idea.delta.toFixed(2)} · IV {(idea.iv * 100).toFixed(0)}% · OI {idea.openInterest.toLocaleString('en-US')}
      </Text>
      <Text style={[s.small, { color: colors.foreground, marginTop: 4 }]}>
        {idea.ticker} {usd(idea.underlying.price)} → target {usd(idea.underlying.target)} · stop {usd(idea.underlying.stop)}
      </Text>
      {adminApi ? <AddToWatchlist api={adminApi} symbol={idea.ticker} /> : null}
      <Text style={[s.small, { color: colors.foreground }]}>
        Option ≈ <Text style={{ color: GREEN }}>{usd(idea.option.target)}</Text> at target · ≈ <Text style={{ color: colors.destructive }}>{usd(idea.option.stop)}</Text> at stop (modeled, ~1 week out)
      </Text>
      <Text style={[s.small, { color: colors.mutedForeground, marginTop: 4 }]}>{idea.reasons.join(' · ')}{idea.contextNote ? ` · ${idea.contextNote}` : ''}</Text>
      <View style={s.btnRow}>
        {idea.publishedSignalId ? (
          <Tag tone="green">SENT TO SIGNALS (WATCHING)</Tag>
        ) : (
          <Btn label={busy === `pub-${idea.id}` ? 'Sending…' : 'Send to Signals as Watching'} icon="paper-plane-outline" disabled={busy !== null}
            onPress={() => void run(`pub-${idea.id}`, () => api(`/sectors/ideas/${idea.id}/publish`, 'POST'))} />
        )}
      </View>
    </View>
  );
}
