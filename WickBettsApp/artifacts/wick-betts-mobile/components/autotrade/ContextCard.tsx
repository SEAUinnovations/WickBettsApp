// Market-context panel: what each agent sees and the coordinator's bias per symbol.
import React from 'react';
import { Text, View } from 'react-native';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { BiasBar, Btn, ORANGE, fmtSigned, fmtTime, s, type Api, type ContextSnapshot, type Run, type SymbolInfo } from './shared';

const AGENT_LABEL: Record<string, string> = {
  index: 'Index trend',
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
        Four agents run in parallel every 5 minutes while the bot trades. Their combined bias can block a trade that fights the market or cut its size.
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

          {context.events.filter((e) => e.at > Date.now()).length ? (
            <>
              <Text style={[s.section, { color: colors.mutedForeground }]}>NEXT HIGH-IMPACT EVENTS (NO ENTRIES 15 MIN BEFORE → 30 AFTER)</Text>
              {context.events.filter((e) => e.at > Date.now()).slice(0, 4).map((e) => (
                <Text key={`${e.name}-${e.at}`} style={[s.small, { color: e.approximate ? ORANGE : colors.mutedForeground }]}>
                  {fmtTime(e.at)} · {e.name}
                </Text>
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
