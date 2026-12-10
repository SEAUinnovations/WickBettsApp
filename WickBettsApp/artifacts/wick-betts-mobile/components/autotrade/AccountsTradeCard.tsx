// Every connected account in one list, with the one switch that matters:
// may the bot trade it? Accounts stay connected (and protected) either way.
// Shows which accounts lead or follow a copy group.
import React from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { GREEN, ORANGE, fmtMoney, s as ui, type Account, type Api, type ConfirmTap, type Run } from './shared';

export interface CopyRoles {
  /** accountId → "Leads <group>" / "Copies <leader>" */
  roles: Record<string, string>;
}

const botName = (a: Account & { provider?: string; propFirm?: string | null }) =>
  a.propFirm ? 'Prop bot' : a.provider === 'tradovate' ? 'Futures · Tradovate' : 'Futures';

export function AccountsTradeCard({ accounts, api, run, busy, armed, confirmTap, allowLive, termsAccepted, onNeedTerms, roles, mode }: {
  accounts: Account[]; api: Api; run: Run; busy: string | null; armed: string | null; confirmTap: ConfirmTap;
  allowLive: boolean; termsAccepted: boolean; onNeedTerms: () => void; roles: Record<string, string>; mode: 'demo' | 'live';
}) {
  const colors = useColors();
  if (!accounts.length) return <Text style={[ui.small, { color: colors.mutedForeground }]}>No accounts yet. Connect one below (Connect brokers) or follow the setup guide.</Text>;
  return (
    <View>
      <Text style={[ui.small, { color: colors.mutedForeground, marginBottom: 6 }]}>
        Switch on the accounts the bots may trade. Off accounts stay connected and their open positions stay protected. The app is in {mode.toUpperCase()} mode: only {mode} accounts trade right now.
      </Text>
      {accounts.map((raw) => {
        const a = raw as Account & { provider?: string; propFirm?: string | null };
        const live = a.environment === 'live';
        const key = `trade-${a.id}`;
        const toggle = () => {
          if (a.enabled) return void run(key, () => api(`/accounts/${a.id}`, 'PATCH', { enabled: false }));
          if (!termsAccepted) return onNeedTerms();
          if (live) return confirmTap(key, () => api(`/accounts/${a.id}`, 'PATCH', { enabled: true, confirm: 'LIVE' }));
          return void run(key, () => api(`/accounts/${a.id}`, 'PATCH', { enabled: true }));
        };
        const blocked = !a.enabled && live && !allowLive;
        return (
          <View key={a.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 9, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <View style={{ flex: 1 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontFamily: 'Inter_600SemiBold' }} numberOfLines={1}>{a.label}</Text>
              <View style={{ flexDirection: 'row', gap: 6, marginTop: 3, flexWrap: 'wrap' }}>
                <Tag tone={live ? 'orange' : 'green'}>{live ? 'LIVE' : 'DEMO'}</Tag>
                <Tag tone="muted">{botName(a)}</Tag>
                {roles[a.id] ? <Tag tone="purple">{roles[a.id]}</Tag> : null}
                {a.haltedReason ? <Tag tone="orange">HALTED</Tag> : null}
              </View>
              <Text style={[ui.small, { color: colors.mutedForeground, marginTop: 2 }]}>
                {a.lastEquity !== null ? fmtMoney(a.lastEquity, a.currency) : 'equity not read yet'}
                {blocked ? ' · live trading is off on the server (AUTOTRADE_ALLOW_LIVE)' : ''}
              </Text>
            </View>
            <Pressable onPress={toggle} disabled={busy !== null || blocked} accessibilityRole="switch" accessibilityState={{ checked: a.enabled, disabled: busy !== null || blocked }}
              accessibilityLabel={`Bot trades ${a.label}`} hitSlop={8} style={{ alignItems: 'center', opacity: blocked ? 0.4 : 1 }}>
              <Ionicons name={a.enabled ? 'toggle' : 'toggle-outline'} size={34} color={a.enabled ? GREEN : armed === key ? ORANGE : colors.mutedForeground} />
              <Text style={{ fontSize: 9, color: armed === key ? ORANGE : colors.mutedForeground }}>{armed === key ? 'tap again' : a.enabled ? 'trading' : 'off'}</Text>
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}
