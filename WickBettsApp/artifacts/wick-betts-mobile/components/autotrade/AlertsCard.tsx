// Alert delivery status + test. Admin alerts go to every admin's phone (push)
// and email; this card shows whether each channel is actually wired up.
import React, { useState } from 'react';
import { Platform, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { Btn, GREEN, ORANGE, s, type Api, type Overview } from './shared';

interface Delivery {
  skipped: string | null;
  push: { sent: number; failed: Record<string, number>; recipients: number };
  email: { recipients: number; sent: number; errors: string[] };
}

export function AlertsCard({ status, api, busy }: { status: Overview['alerts']; api: Api; busy: string | null }) {
  const colors = useColors();
  const { ensurePushRegistered } = useAuth();
  const [result, setResult] = useState<string | null>(null);
  const [working, setWorking] = useState<string | null>(null);

  const Row = ({ ok, label, hint }: { ok: boolean; label: string; hint?: string }) => (
    <View style={{ flexDirection: 'row', gap: 6, alignItems: 'flex-start', marginTop: 6 }}>
      <Ionicons name={ok ? 'checkmark-circle' : 'alert-circle'} size={15} color={ok ? GREEN : ORANGE} />
      <View style={{ flex: 1 }}>
        <Text style={[s.small, { color: colors.foreground }]}>{label}</Text>
        {!ok && hint ? <Text style={[s.small, { color: colors.mutedForeground }]}>{hint}</Text> : null}
      </View>
    </View>
  );

  const register = async () => {
    setWorking('register');
    const r = await ensurePushRegistered();
    setResult(
      r === 'registered' ? 'This device is registered for push alerts.'
        : r === 'denied' ? 'Notifications are blocked for this app. Allow them in your phone settings, then try again.'
        : r === 'unsupported' ? 'Push isn\'t available in the web app. Open the iOS or Android app to register, or rely on email.'
        : 'Couldn\'t register this device. Try again from the mobile app.',
    );
    setWorking(null);
  };

  const test = async () => {
    setWorking('test');
    try {
      const { delivery } = await api<{ delivery: Delivery }>('/alerts/test', 'POST', { level: 'warning' });
      const failed = Object.entries(delivery.push.failed).map(([k, n]) => `${k} ×${n}`).join(', ');
      setResult(
        `Push: ${delivery.push.sent}/${delivery.push.recipients} device(s)${failed ? ` (rejected: ${failed})` : ''}. ` +
        `Email: ${delivery.email.sent}/${delivery.email.recipients}${delivery.email.errors.length ? ` (${delivery.email.errors[0]})` : ''}.` +
        (delivery.push.sent === 0 && delivery.email.sent === 0 ? ' Nothing was delivered — fix the items above.' : ''),
      );
    } catch (e) {
      setResult(e instanceof Error ? e.message : 'Test failed.');
    } finally {
      setWorking(null);
    }
  };

  return (
    <Card style={{ marginBottom: 14 }}>
      <View style={s.rowBetween}>
        <Text style={[s.cardTitle, { color: colors.foreground }]}>Alerts</Text>
        {status && (status.adminDevices > 0 || status.emailConfigured) ? <Tag tone="green">ON</Tag> : <Tag tone="orange">NOT REACHING YOU</Tag>}
      </View>
      <Text style={[s.small, { color: colors.mutedForeground }]}>
        Critical (daily loss halt, close-all failure, bot stuck 15+ min) and warnings (order failures, errors, live arming, data outages) go to push and email. Info (live orders, restarts, daily brief) goes to push. Alerts go only to admins.
      </Text>
      {status ? (
        <>
          <Row ok={status.adminDevices > 0} label={`${status.adminDevices} admin device(s) registered for push`}
            hint={Platform.OS === 'web' ? 'Open the mobile app and tap "Register this phone".' : 'Tap "Register this phone" below.'} />
          <Row ok={status.emailConfigured} label={status.emailConfigured ? `Email on: ${status.emailRecipients} recipient(s)` : 'Email off'}
            hint="Set RESEND_API_KEY (and optionally ADMIN_ALERT_EMAILS) in Railway." />
          <Row ok={status.expoAccessTokenSet} label={status.expoAccessTokenSet ? 'Expo access token set' : 'Expo access token not set'}
            hint="Only needed if your Expo project has enhanced push security on. If the test shows InvalidCredentials, set EXPO_ACCESS_TOKEN." />
          <Text style={[s.small, { color: colors.mutedForeground, marginTop: 6 }]}>
            Demo orders {status.demoOrderAlerts ? 'alert' : 'don\'t alert'} (AUTOTRADE_ALERT_DEMO_ORDERS) · Daily brief {status.dailyBriefAlerts ? 'alerts' : 'doesn\'t alert'}
          </Text>
        </>
      ) : null}
      {result ? <Text style={[s.small, { color: colors.foreground, marginTop: 8 }]}>{result}</Text> : null}
      <View style={s.btnRow}>
        {Platform.OS !== 'web' ? (
          <Btn label={working === 'register' ? 'Registering…' : 'Register this phone'} icon="phone-portrait-outline" disabled={working !== null || busy !== null} onPress={() => void register()} />
        ) : null}
        <Btn label={working === 'test' ? 'Sending…' : 'Send test alert'} icon="notifications-outline" disabled={working !== null || busy !== null} onPress={() => void test()} />
      </View>
    </Card>
  );
}
