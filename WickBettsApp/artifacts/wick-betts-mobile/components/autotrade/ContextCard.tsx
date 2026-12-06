// Market-context panel: what each agent sees and the coordinator's bias per symbol.
import React from 'react';
import { Text, View } from 'react-native';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { BiasBar, Btn, ORANGE, fmtSigned, fmtTime, s, type Api, type ContextSnapshot, type Run, type SymbolInfo } from './shared';

function IntermarketBlock({ im }: { im: NonNullable<ContextSnapshot['intermarket']> }) {
  const colors = useColors();
  const pct = (n: number | null, d = 1) => (n === null ? 'n/a' : `${n >= 0 ? '+' : ''}${n.toFixed(d)}%`);
  const rows: Array<{ title: string; value: string; reading: string; score: number | null }> = [
    {
      title: 'VIX',
      value: im.vix === null ? 'n/a' : `${im.vix.toFixed(2)} (${pct(im.vixChange24hPct)} 24h)`,
      reading:
        im.scores.vix === null ? 'No data' : im.scores.vix <= -0.25 ? 'High or rising fear → indexes lean DOWN' : im.scores.vix >= 0.25 ? 'Calm or falling → indexes lean UP' : 'Neutral',
      score: im.scores.vix,
    },
    {
      title: 'Dollar index',
      value: im.dollarIndex === null ? 'n/a' : `${im.dollarIndex.toFixed(2)} (${pct(im.dollarChange24hPct, 2)} 24h)`,
      reading:
        im.scores.dollar === null ? 'No data' : im.scores.dollar <= -0.25 ? 'Dollar falling → gold & silver lean UP' : im.scores.dollar >= 0.25 ? 'Dollar rising → gold & silver lean DOWN' : 'Flat',
      score: im.scores.dollar === null ? null : -im.scores.dollar,
    },
    {
      title: '10-year yield',
      value: im.yield10y === null ? 'n/a' : `${im.yield10y.toFixed(2)}% (${im.yieldChange5dBps === null ? 'n/a' : `${im.yieldChange5dBps >= 0 ? '+' : ''}${im.yieldChange5dBps.toFixed(0)} bps 5d`})`,
      reading:
        im.scores.rates === null ? 'No data' : im.scores.rates >= 0.25 ? 'Yields rising → pressure on Nasdaq & gold' : im.scores.rates <= -0.25 ? 'Yields falling → tailwind for Nasdaq & gold' : 'Steady',
      score: im.scores.rates === null ? null : -im.scores.rates,
    },
  ];
  return (
    <>
      <Text style={[s.section, { color: colors.mutedForeground }]}>INTERMARKET</Text>
      {rows.map((r) => (
        <View key={r.title} style={{ marginBottom: 8 }}>
          <View style={s.rowBetween}>
            <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>{r.title}</Text>
            <Text style={[s.small, { color: colors.mutedForeground }]}>{r.value}</Text>
          </View>
          <Text style={[s.small, { color: r.score === null ? colors.mutedForeground : r.score >= 0.25 ? '#7AE2AA' : r.score <= -0.25 ? colors.destructive : colors.mutedForeground }]}>
            {r.reading}
          </Text>
        </View>
      ))}
    </>
  );
}

const REL_TONE = { holding: 'green', weak: 'muted', broken: 'orange', inverted: 'orange', unknown: 'muted' } as const;
const REL_TEXT = {
  holding: 'Holding: rule used at full strength',
  weak: 'Weak: rule used at reduced strength',
  broken: 'Broken: rule switched off',
  inverted: 'Inverted: rule flipped to follow what the market is doing',
  unknown: 'Not enough data yet',
} as const;

function RelationshipsBlock({ rels }: { rels: ContextSnapshot['relationships'] }) {
  const colors = useColors();
  const r = (n: number | null) => (n === null ? 'n/a' : n.toFixed(2));
  return (
    <>
      <Text style={[s.section, { color: colors.mutedForeground }]}>ARE THE RULES HOLDING? (CORRELATION OF HOURLY MOVES)</Text>
      {rels.map((x) => (
        <View key={x.id} style={{ marginBottom: 7 }}>
          <View style={s.rowBetween}>
            <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_600SemiBold', flex: 1 }]}>{x.label}</Text>
            <Tag tone={REL_TONE[x.status]}>{x.status.toUpperCase()}</Tag>
          </View>
          <Text style={[s.small, { color: colors.mutedForeground }]}>
            20d {r(x.r20d)} · 5d {r(x.r5d)} · {REL_TEXT[x.status]}
          </Text>
        </View>
      ))}
    </>
  );
}

const AGENT_LABEL: Record<string, string> = {
  index: 'Index trend',
  intermarket: 'VIX, dollar & rates',
  relationships: 'Relationship monitor',
  analyst: 'AI analyst',
  macro: 'Macro (VIX, dollar, gold, bonds)',
  news: 'News sentiment (AI)',
  calendar: 'Economic calendar',
};

export function ContextCard({ context, symbols, busy, run, api }: {
  context: ContextSnapshot | null; symbols: SymbolInfo[]; busy: string | null; run: Run; api: Api;
}) {
  const colors = useColors();
  const ageMin = context ? Math.round((Date.now() - context.at) / 60_000) : null;

  return (
    <Card style={{ marginBottom: 14 }}>
      <View style={s.rowBetween}>
        <Text style={[s.cardTitle, { color: colors.foreground }]}>Market context</Text>
        {context?.blackout ? <Tag tone="orange">BLACKOUT</Tag> : context ? <Tag tone="green">LIVE</Tag> : <Tag tone="muted">NOT RUN</Tag>}
      </View>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        The agents run in parallel every 5 minutes while the bot trades. Their combined bias can block a trade that fights the market or cut its size.
        {ageMin !== null ? ` Updated ${ageMin} min ago.` : ''}
      </Text>

      {context ? (
        <>
          {context.blackout ? (
            <Text style={s.warn}>No new trades: {context.blackout.name} at {fmtTime(context.blackout.at)}</Text>
          ) : null}

          <Text style={[s.section, { color: colors.mutedForeground }]}>AGENTS</Text>
          {context.agents.map((a) => (
            <View key={a.name} style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-start', marginBottom: 6 }}>
              <Tag tone={a.status === 'ok' ? 'green' : a.status === 'error' ? 'orange' : 'muted'}>{a.status.toUpperCase()}</Tag>
              <View style={{ flex: 1 }}>
                <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>{AGENT_LABEL[a.name] ?? a.name}</Text>
                <Text style={[s.small, { color: colors.mutedForeground }]}>{a.detail}</Text>
              </View>
            </View>
          ))}
          {context.intermarket ? <IntermarketBlock im={context.intermarket} /> : null}
          {context.relationships?.length ? <RelationshipsBlock rels={context.relationships} /> : null}

          {context.news?.summary ? (
            <Text style={[s.small, { color: colors.mutedForeground, fontStyle: 'italic', marginTop: 2 }]}>“{context.news.summary}”</Text>
          ) : null}

          <Text style={[s.section, { color: colors.mutedForeground }]}>BIAS BY SYMBOL (−1 BEARISH · +1 BULLISH)</Text>
          {symbols.map((sym) => {
            const v = context.symbols[sym.symbol];
            if (!v) return null;
            return (
              <View key={sym.symbol} style={{ marginBottom: 8 }}>
                <View style={[s.rowBetween, { marginBottom: 3 }]}>
                  <Text style={[s.small, { color: colors.foreground, fontFamily: 'Inter_600SemiBold' }]}>{sym.symbol} · {sym.label}</Text>
                  <Text style={[s.small, { color: v.bias >= 0 ? '#7AE2AA' : colors.destructive, fontFamily: 'Inter_700Bold' }]}>
                    {fmtSigned(v.bias)}{v.confidence < 0.6 ? ' (low data)' : ''}
                  </Text>
                </View>
                <BiasBar value={v.bias} />
                {v.drivers.length ? (
                  <Text style={[s.small, { color: colors.mutedForeground, marginTop: 2 }]} numberOfLines={2}>{v.drivers.join(' · ')}</Text>
                ) : null}
              </View>
            );
          })}

          {context.events.filter((e) => e.at + (e.afterMs ?? 0) > Date.now()).length ? (
            <>
              <Text style={[s.section, { color: colors.mutedForeground }]}>BIG NEWS DAYS · NEW ENTRIES BLOCKED AROUND EACH</Text>
              {context.events.filter((e) => e.at + (e.afterMs ?? 0) > Date.now()).slice(0, 8).map((e) => (
                <View key={`${e.name}-${e.at}`} style={{ flexDirection: 'row', gap: 6, alignItems: 'center', marginBottom: 4 }}>
                  <Tag tone={e.impact === 'medium' ? 'muted' : 'orange'}>{e.impact === 'medium' ? 'MED' : 'HIGH'}</Tag>
                  <Text style={[s.small, { color: e.approximate ? ORANGE : colors.mutedForeground, flex: 1 }]}>
                    {fmtTime(e.at)} · {e.name}
                    {e.scope === 'gbpjpy' ? ' · GBPJPY only' : e.scope === 'indexes' ? ' · indexes only' : ''}
                    {e.beforeMs !== undefined && e.afterMs !== undefined
                      ? ` · ${Math.round(e.beforeMs / 60_000)}m before → ${e.afterMs >= 3 * 3_600_000 ? 'next open' : `${Math.round(e.afterMs / 60_000)}m after`}`
                      : ''}
                  </Text>
                </View>
              ))}
            </>
          ) : null}
        </>
      ) : (
        <Text style={[s.small, { color: colors.mutedForeground, marginTop: 8 }]}>No snapshot yet. Run the agents to see the current read.</Text>
      )}

      <View style={s.btnRow}>
        <Btn
          label={busy === 'context' ? 'Running agents…' : 'Run agents now'}
          icon="pulse-outline"
          disabled={busy !== null}
          onPress={() => void run('context', () => api('/context/refresh', 'POST'))}
        />
      </View>
    </Card>
  );
}
