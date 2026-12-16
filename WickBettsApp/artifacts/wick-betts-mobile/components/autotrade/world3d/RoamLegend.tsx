// Legend for the neighborhood: where a bot lives and roams from its P&L since
// its starting capital (neighborhood.ts tierFor / outingsFor). Collapses to a
// pill; the choice is remembered per device.
import React, { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons } from '@expo/vector-icons';
import { HILLS_USD } from './neighborhood';

const KEY = 'botworld.roamLegend';
const MUTED = '#94A3B8';

type Row = { icon: React.ComponentProps<typeof Ionicons>['name']; color: string; title: string; when: string; text: string };
const ROWS: Row[] = [
  { icon: 'diamond-outline', color: '#F5D27A', title: 'The Hills', when: `+$${HILLS_USD} profit, or a live $${HILLS_USD}+ balance`, text: 'Lives in a mansion: champagne and cigars by the pool.' },
  { icon: 'home-outline', color: '#86EFAC', title: 'The Suburbs', when: `$0 to +$${HILLS_USD}`, text: "Lives in a house. A live bot that's up heads to the Hills to party with the wealthy, then comes home." },
  { icon: 'business-outline', color: '#FCA5A5', title: 'The Block', when: 'below $0', text: 'Stays on the block until it gets back above $0.' },
  { icon: 'barbell-outline', color: '#93C5FD', title: 'The gym', when: 'live bots', text: 'Off-duty live bots go work out behind the apartments now and then.' },
  { icon: 'pause-circle-outline', color: '#CBD5E1', title: 'Demo bots', when: 'profit only', text: "Stay at home: demo balances aren't real, so only profit picks where they live, and they don't roam." },
  { icon: 'stats-chart-outline', color: '#E2E8F0', title: 'In a trade', when: 'any P&L', text: 'Stays home at its desk. A take profit pops champagne.' },
];

export function RoamLegend({ maxWidth = 268, defaultOpen = false }: { maxWidth?: number; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => {
    AsyncStorage.getItem(KEY)
      .then((v) => {
        if (v === 'open' || v === 'closed') setOpen(v === 'open');
      })
      .catch(() => undefined);
  }, []);
  const toggle = () =>
    setOpen((o) => {
      AsyncStorage.setItem(KEY, o ? 'closed' : 'open').catch(() => undefined);
      return !o;
    });

  if (!open) {
    return (
      <Pressable onPress={toggle} accessibilityRole="button" accessibilityLabel="Show how bots roam" hitSlop={6}
        style={{ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, backgroundColor: 'rgba(7,11,20,0.85)', borderWidth: 1, borderColor: '#334155' }}>
        <Ionicons name="map-outline" size={13} color="#E2E8F0" />
        <Text style={{ color: '#E2E8F0', fontSize: 11, fontFamily: 'Inter_700Bold' }}>How bots roam</Text>
        <Ionicons name="chevron-down" size={12} color={MUTED} />
      </Pressable>
    );
  }
  return (
    <View style={{ alignSelf: 'flex-start', maxWidth, borderRadius: 14, padding: 10, backgroundColor: 'rgba(7,11,20,0.9)', borderWidth: 1, borderColor: '#334155', gap: 7 }}>
      <Pressable onPress={toggle} accessibilityRole="button" accessibilityLabel="Hide how bots roam" hitSlop={6} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Ionicons name="map-outline" size={13} color="#E2E8F0" />
        <Text style={{ color: '#E2E8F0', fontSize: 12, fontFamily: 'Inter_700Bold', flex: 1 }}>How bots roam</Text>
        <Ionicons name="chevron-up" size={13} color={MUTED} />
      </Pressable>
      <Text style={{ color: MUTED, fontSize: 10 }}>By each bot's P&L in dollars since its starting capital. Only live bots move around.</Text>
      {ROWS.map((r) => (
        <View key={r.title} style={{ flexDirection: 'row', gap: 8 }}>
          <Ionicons name={r.icon} size={14} color={r.color} style={{ marginTop: 1 }} />
          <View style={{ flex: 1 }}>
            <Text style={{ color: r.color, fontSize: 11, fontFamily: 'Inter_700Bold' }}>
              {r.title} <Text style={{ color: MUTED, fontFamily: 'Inter_600SemiBold' }}>· {r.when}</Text>
            </Text>
            <Text style={{ color: '#CBD5E1', fontSize: 10.5, lineHeight: 14 }}>{r.text}</Text>
          </View>
        </View>
      ))}
    </View>
  );
}
