// "Your market data": members bring their own data key. Exchange data can't be
// resold, so live prices come from a provider the member subscribes to; their bots
// (signals, approvals, exits, backtests) then read through it. Without a key the
// bots use shared, often delayed, prices.
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Linking, Pressable, Text, TextInput, View } from 'react-native';
import { Card } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { Btn, GREEN, s as ui } from '@/components/autotrade/shared';
import { useMemberApi } from './api';
import { resetFeedLabel } from '@/components/DataBadge';

type Provider = 'twelvedata' | 'massive' | 'alpaca' | 'databento';
interface ProviderInfo {
  key: Provider;
  name: string;
  covers: Array<'stock' | 'crypto' | 'fx' | 'futures' | 'index'>;
  blurb: string;
  signupUrl: string;
  pricingUrl: string;
  keyUrl: string;
  docsUrl: string;
  fields: { key: string; secret?: string };
}
interface FeedState {
  providers: ProviderInfo[];
  feed: { provider: Provider; keyHint: string | null; plan: string | null; status: string; lastError: string | null; verifiedAt: string | null } | null;
}

const RED = '#EF4444';
const COVER_LABEL: Record<string, string> = { stock: 'Stocks & ETFs', crypto: 'Crypto', fx: 'Forex', futures: 'Futures', index: 'Indices' };

function LinkText({ label, url }: { label: string; url: string }) {
  const colors = useColors();
  return (
    <Pressable onPress={() => void Linking.openURL(url)} accessibilityRole="link">
      <Text style={{ color: colors.primary, fontSize: 12, textDecorationLine: 'underline' }}>{label}</Text>
    </Pressable>
  );
}

export function DataFeedCard() {
  const colors = useColors();
  const api = useMemberApi();
  const [st, setSt] = useState<FeedState | null>(null);
  const [pick, setPick] = useState<Provider | null>(null);
  const [key, setKey] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(() => api<FeedState>('/members/data-feed').then(setSt).catch(() => setSt(null)), [api]);
  useEffect(() => { void load(); }, [load]);

  const save = async () => {
    if (!pick) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ sample: string; plan: string | null }>('/members/data-feed', 'PUT', { provider: pick, key, secret });
      setMsg({ ok: true, text: `Connected. Latest ${r.sample}${r.plan === 'iex' ? ' · free IEX feed (Algo Trader Plus adds every US exchange)' : r.plan === 'sip' ? ' · every US exchange (SIP)' : ''}` });
      setKey('');
      setSecret('');
      setPick(null);
      resetFeedLabel();
      await load();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      await api('/members/data-feed', 'DELETE');
      resetFeedLabel();
      setMsg(null);
      await load();
    } finally {
      setBusy(false);
    }
  };

  if (!st) return null;
  const current = st.feed ? st.providers.find((p) => p.key === st.feed!.provider) : null;
  const chosen = pick ? st.providers.find((p) => p.key === pick)! : null;

  return (
    <Card style={{ marginTop: 12 }}>
      <Text style={[ui.cardTitle, { color: colors.foreground }]}>Your market data</Text>
      <Text style={[ui.small, { color: colors.mutedForeground }]}>
        Live prices are licensed per person, so we can't sell them to you. Subscribe with any provider below, paste your key, and your bot's signals, approvals, exits and backtests use your live data. Without a key, your bot uses shared prices that can be delayed.
      </Text>

      {st.feed ? (
        <View style={[ui.subCard, { borderColor: st.feed.status === 'error' ? RED : GREEN }]}>
          <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13 }}>
            {current?.name ?? st.feed.provider} · key {st.feed.keyHint ?? ''}
          </Text>
          <Text style={[ui.small, { color: st.feed.status === 'error' ? RED : GREEN }]}>
            {st.feed.status === 'error'
              ? `Not working: ${st.feed.lastError ?? 'the key was rejected'}. Your bot is using shared prices until you fix it.`
              : `Working${st.feed.verifiedAt ? ` · checked ${new Date(st.feed.verifiedAt).toLocaleDateString()}` : ''}${st.feed.plan === 'iex' ? ' · IEX feed' : st.feed.plan === 'sip' ? ' · all US exchanges' : ''}`}
          </Text>
          {current ? <Text style={[ui.small, { color: colors.mutedForeground }]}>Covers {current.covers.map((c) => COVER_LABEL[c]).join(', ')}. Other markets use shared prices.</Text> : null}
          <View style={{ flexDirection: 'row', gap: 16, marginTop: 6 }}>
            <Pressable onPress={() => setPick(st.feed!.provider)} disabled={busy}><Text style={{ color: colors.primary, fontSize: 12 }}>Replace key</Text></Pressable>
            <Pressable onPress={() => void remove()} disabled={busy}><Text style={{ color: colors.destructive, fontSize: 12 }}>Remove</Text></Pressable>
          </View>
        </View>
      ) : null}

      {!pick ? (
        <>
          <Text style={[ui.section, { color: colors.mutedForeground }]}>{st.feed ? 'OR SWITCH PROVIDER' : 'PICK A PROVIDER'}</Text>
          {st.providers.map((p) => (
            <View key={p.key} style={[ui.subCard, { borderColor: colors.border }]}>
              <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13 }}>{p.name}</Text>
              <Text style={[ui.small, { color: colors.mutedForeground }]}>{p.covers.map((c) => COVER_LABEL[c]).join(' · ')}</Text>
              <Text style={[ui.small, { color: colors.foreground, marginTop: 2 }]}>{p.blurb}</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 14, marginTop: 6 }}>
                <LinkText label="Sign up" url={p.signupUrl} />
                <LinkText label="Pricing" url={p.pricingUrl} />
                <LinkText label="Find your key" url={p.keyUrl} />
                <LinkText label="Docs" url={p.docsUrl} />
              </View>
              <View style={ui.btnRow}>
                <Btn label={`I have a ${p.name.split(' (')[0]} key`} icon="key-outline" onPress={() => { setPick(p.key); setMsg(null); }} />
              </View>
            </View>
          ))}
        </>
      ) : chosen ? (
        <View style={[ui.subCard, { borderColor: colors.border }]}>
          <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13 }}>Connect {chosen.name}</Text>
          <View style={{ flexDirection: 'row', gap: 14, marginTop: 4 }}>
            <LinkText label="Sign up" url={chosen.signupUrl} />
            <LinkText label="Where's my key?" url={chosen.keyUrl} />
          </View>
          <TextInput
            value={key}
            onChangeText={setKey}
            placeholder={chosen.fields.key}
            placeholderTextColor={colors.mutedForeground}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 10, marginTop: 8, color: colors.foreground }}
            accessibilityLabel={`${chosen.name} ${chosen.fields.key}`}
          />
          {chosen.fields.secret ? (
            <TextInput
              value={secret}
              onChangeText={setSecret}
              placeholder={chosen.fields.secret}
              placeholderTextColor={colors.mutedForeground}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 10, marginTop: 8, color: colors.foreground }}
              accessibilityLabel={`${chosen.name} ${chosen.fields.secret}`}
            />
          ) : null}
          <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 6 }]}>We check it with one small request, store it encrypted, and only ever show its last 4 characters.</Text>
          <View style={ui.btnRow}>
            <Btn label={busy ? 'Checking…' : 'Check & save'} icon="checkmark-circle-outline" tone="go" disabled={busy || key.trim().length < 8 || (!!chosen.fields.secret && secret.trim().length < 8)} onPress={() => void save()} />
            <Btn label="Cancel" disabled={busy} onPress={() => { setPick(null); setKey(''); setSecret(''); }} />
          </View>
          {busy ? <ActivityIndicator style={{ marginTop: 6 }} /> : null}
        </View>
      ) : null}

      {msg ? <Text style={[ui.small, { color: msg.ok ? GREEN : RED, marginTop: 6 }]}>{msg.text}</Text> : null}
    </Card>
  );
}
