// One broker in "Connect brokers": a colored badge, the name, what's connected,
// and the action (connect / sign in / sign out).
import React from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { GREEN, ORANGE } from './shared';

export const BROKERS = {
  genesisfx: { name: 'GenesisFX', sub: 'TradeLocker · CFDs', color: '#2563EB', icon: 'trending-up' },
  tradovate: { name: 'Tradovate', sub: 'CME futures', color: '#F59E0B', icon: 'speedometer-outline' },
  robinhood: { name: 'Robinhood', sub: 'Options · real money', color: '#22C55E', icon: 'leaf-outline' },
  alpaca: { name: 'Alpaca', sub: 'Options lab · paper', color: '#FACC15', icon: 'flask-outline' },
} as const;
export type BrokerKey = keyof typeof BROKERS;

export function BrokerRow({ broker, status, ok, action, onPress, danger, disabled, armed }: {
  broker: BrokerKey;
  status: string;
  ok: boolean | null;
  action?: string;
  onPress?: () => void;
  danger?: boolean;
  disabled?: boolean;
  armed?: boolean;
}) {
  const colors = useColors();
  const b = BROKERS[broker];
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: colors.border }}>
      <View style={{ width: 36, height: 36, borderRadius: 10, backgroundColor: b.color + '26', borderWidth: 1, borderColor: b.color, alignItems: 'center', justifyContent: 'center' }}>
        <Ionicons name={b.icon as React.ComponentProps<typeof Ionicons>['name']} size={18} color={b.color} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={{ color: colors.foreground, fontFamily: 'Inter_700Bold', fontSize: 13 }}>{b.name} <Text style={{ color: colors.mutedForeground, fontFamily: 'Inter_400Regular', fontSize: 11 }}>{b.sub}</Text></Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: ok === null ? colors.mutedForeground : ok ? GREEN : ORANGE }} />
          <Text style={{ color: colors.mutedForeground, fontSize: 11 }} numberOfLines={2}>{status}</Text>
        </View>
      </View>
      {action && onPress ? (
        <Pressable disabled={disabled} onPress={onPress} style={{ paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999, backgroundColor: armed ? '#F87171' : danger ? 'transparent' : b.color, borderWidth: danger ? 1 : 0, borderColor: '#F87171', opacity: disabled ? 0.5 : 1 }}>
          <Text style={{ color: armed ? '#0B1220' : danger ? '#F87171' : '#0B1220', fontSize: 12, fontFamily: 'Inter_700Bold' }}>{armed ? 'Tap again' : action}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
