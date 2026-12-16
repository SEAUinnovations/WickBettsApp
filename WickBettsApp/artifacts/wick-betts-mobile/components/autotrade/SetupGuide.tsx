// First-time setup, one guide per bot (Prop bot, Futures, Crypto). Each step
// is checked on the server against the real state, so the guide always shows
// what's done, what's next, and a button that does the next step or opens the
// part of the screen where it's done.
import React, { useEffect, useRef, useState } from 'react';
import { Linking, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as WebBrowser from 'expo-web-browser';
import { Card } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { Btn, GREEN, ORANGE, s as ui, type Api, type Run } from './shared';
import { openSection } from './sectionBus';

type StepStatus = 'done' | 'todo' | 'blocked' | 'optional';
type StepAction = 'terms' | 'oauth' | 'pick' | 'connect-futures' | 'accounts' | 'prop' | 'copy' | 'crypto' | 'test-crypto' | 'link' | 'none';
interface ConnCheck { key: string; label: string; ok: boolean; optional?: boolean; detail: string }
interface ConnResult { ok: boolean; checks: ConnCheck[]; at: string }
interface Step { key: string; title: string; status: StepStatus; how: string; state?: string; action: StepAction; actionLabel?: string; url?: string }
interface Guide { bot: 'prop' | 'futures' | 'crypto'; name: string; summary: string; steps: Step[]; next: number | null; ready: boolean }
export interface SetupState { termsAccepted: boolean; guides: Guide[] }

const ICON: Record<Guide['bot'], keyof typeof Ionicons.glyphMap> = { prop: 'trophy-outline', futures: 'trending-up-outline', crypto: 'flash-outline' };

export function SetupGuide({ api, adminApi, run, busy, refreshKey, onTerms, onState }: {
  /** Calls under /api/admin/autotrade. */
  api: Api;
  /** Calls under /api/admin (the Crypto bot's connection test lives at /cryptobot). */
  adminApi?: Api;
  run: Run; busy: string | null; refreshKey: number; onTerms: () => void; onState?: (s: SetupState) => void;
}) {
  const colors = useColors();
  const [state, setState] = useState<SetupState | null>(null);
  const [tab, setTab] = useState<Guide['bot']>('prop');
  const [open, setOpen] = useState<string | null>(null);
  const [conn, setConn] = useState<ConnResult | null>(null);

  const report = useRef(onState);
  report.current = onState;
  useEffect(() => {
    api<SetupState>('/setup')
      .then((s) => {
        setState(s);
        report.current?.(s);
      })
      .catch(() => undefined);
  }, [api, refreshKey]);

  if (!state) return null;
  const guide = state.guides.find((g) => g.bot === tab) ?? state.guides[0]!;
  const doneCount = guide.steps.filter((s) => s.status === 'done').length;

  const act = (st: Step) => {
    switch (st.action) {
      case 'terms':
        return onTerms();
      case 'oauth':
        return void run('setup-oauth', async () => {
          // Lucid accounts (evaluation and funded) live in Tradovate's demo environment.
          const r = await api<{ url: string }>('/tradovate/oauth/start', 'POST', { environment: 'demo' });
          await WebBrowser.openBrowserAsync(r.url);
          openSection('connect');
        });
      case 'pick':
        return openSection('connect');
      case 'connect-futures':
        return openSection('connect');
      case 'accounts':
        return openSection('accounts');
      case 'prop':
        return openSection('prop');
      case 'copy':
        return openSection('copy');
      case 'crypto':
        return openSection('crypto');
      case 'test-crypto':
        if (!adminApi) return undefined;
        return void run('setup-conn', async () => {
          setConn(null);
          // run() refreshes the screen afterwards, so the guide re-checks the step.
          setConn(await adminApi<ConnResult>('/cryptobot/connection/test', 'POST'));
        });
      case 'link':
        return st.url ? void Linking.openURL(st.url) : undefined;
      default:
        return undefined;
    }
  };

  return (
    <Card style={{ marginBottom: 14 }}>
      <Text style={[ui.cardTitle, { color: colors.foreground }]}>Set up your bots</Text>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>Follow the steps in order; each one checks itself off when it's really done.</Text>
      <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
        {state.guides.map((g) => {
          const on = g.bot === tab;
          return (
            <Pressable key={g.bot} onPress={() => { setTab(g.bot); setOpen(null); }} accessibilityRole="tab" accessibilityState={{ selected: on }}
              style={{ flex: 1, borderWidth: 1, borderRadius: 12, paddingVertical: 8, alignItems: 'center', gap: 2, borderColor: on ? colors.primary : colors.border, backgroundColor: on ? colors.secondary : 'transparent' }}>
              <Ionicons name={g.ready ? 'checkmark-circle' : ICON[g.bot]} size={18} color={g.ready ? GREEN : on ? colors.primary : colors.mutedForeground} />
              <Text style={{ fontSize: 12, fontFamily: 'Inter_700Bold', color: on ? colors.primary : colors.foreground }}>{g.name}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 10 }]}>
        {guide.summary} {guide.ready ? 'All set.' : `${doneCount} of ${guide.steps.length} done.`}
      </Text>
      {guide.steps.map((st, i) => {
        const isNext = guide.next === i;
        const expanded = open === st.key || (open === null && isNext);
        const color = st.status === 'done' ? GREEN : st.status === 'blocked' ? ORANGE : isNext ? colors.primary : colors.mutedForeground;
        const icon: keyof typeof Ionicons.glyphMap = st.status === 'done' ? 'checkmark-circle' : st.status === 'blocked' ? 'alert-circle-outline' : st.status === 'optional' ? 'ellipse-outline' : isNext ? 'arrow-forward-circle' : 'ellipse-outline';
        return (
          <View key={st.key} style={{ borderTopWidth: 1, borderTopColor: colors.border, marginTop: i === 0 ? 10 : 0, paddingVertical: 9 }}>
            <Pressable onPress={() => setOpen(expanded ? '' : st.key)} accessibilityRole="button" accessibilityState={{ expanded }} style={{ flexDirection: 'row', gap: 10, alignItems: 'center' }}>
              <Ionicons name={icon} size={20} color={color} />
              <Text style={{ flex: 1, color: st.status === 'done' ? colors.mutedForeground : colors.foreground, fontSize: 13, fontFamily: isNext ? 'Inter_700Bold' : 'Inter_600SemiBold' }}>
                {i + 1}. {st.title}
              </Text>
              {st.status === 'optional' ? <Text style={[ui.small, { color: colors.mutedForeground }]}>optional</Text> : null}
              <Ionicons name={expanded ? 'chevron-up' : 'chevron-down'} size={14} color={colors.mutedForeground} />
            </Pressable>
            {expanded ? (
              <View style={{ paddingLeft: 30, marginTop: 6 }}>
                <Text style={[ui.small, { color: colors.foreground }]}>{st.how}</Text>
                {st.state ? <Text style={[ui.small, { color, marginTop: 4 }]}>{st.state}</Text> : null}
                {st.action !== 'none' ? (
                  <View style={[ui.btnRow, { marginTop: 8 }]}>
                    <Btn label={busy === 'setup-oauth' && st.action === 'oauth' ? 'Opening Tradovate…' : busy === 'setup-conn' && st.action === 'test-crypto' ? 'Testing…' : st.actionLabel ?? 'Go'} icon={st.action === 'link' ? 'open-outline' : st.action === 'test-crypto' ? 'pulse-outline' : 'arrow-forward'}
                      tone={isNext ? 'go' : 'default'} disabled={busy !== null || (st.status === 'blocked' && st.action === 'oauth')} onPress={() => act(st)} />
                  </View>
                ) : null}
                {st.action === 'test-crypto' && conn ? (
                  <View style={{ marginTop: 8, gap: 4 }} accessibilityLabel="Connection test results">
                    <Text style={[ui.small, { color: conn.ok ? GREEN : ORANGE, fontFamily: 'Inter_700Bold' }]}>
                      {conn.ok ? 'Connected: every required check passed.' : 'Something needs fixing (details below).'}
                    </Text>
                    {conn.checks.map((c) => (
                      <View key={c.key} style={{ flexDirection: 'row', gap: 6, alignItems: 'flex-start' }}>
                        <Ionicons name={c.ok ? 'checkmark-circle' : c.optional ? 'ellipse-outline' : 'close-circle'} size={15} color={c.ok ? GREEN : c.optional ? colors.mutedForeground : ORANGE} style={{ marginTop: 1 }} />
                        <Text style={[ui.small, { flex: 1, color: colors.foreground }]}>
                          <Text style={{ fontFamily: 'Inter_600SemiBold' }}>{c.label}: </Text>
                          <Text style={{ color: colors.mutedForeground }}>{c.detail}</Text>
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        );
      })}
    </Card>
  );
}
