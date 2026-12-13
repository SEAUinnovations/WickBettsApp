// Notification display + tap routing. Without a notification handler, iOS
// silently drops pushes that arrive while the app is open, and Android 8+
// needs a channel before high-priority alerts show as heads-up banners.
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

let configured = false;

/** Safe to call repeatedly; no-op on web. */
export function configureNotifications(): void {
  if (configured || Platform.OS === 'web') return;
  configured = true;
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
  if (Platform.OS === 'android') {
    void Notifications.setNotificationChannelAsync('default', {
      name: 'Alerts',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: '#A855F7',
    }).catch(() => undefined);
  }
}

/** Where a tapped notification should open, from the `data` the server sends. */
export function pathForNotification(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as { type?: unknown; path?: unknown };
  if (typeof d.path === 'string' && d.path.startsWith('/')) return d.path;
  if (d.type === 'admin_alert') return '/admin/autotrade';
  if (d.type === 'member_order') return '/member-bot';
  if (d.type === 'signal') return '/(tabs)/signals';
  if (d.type === 'news') return '/(tabs)/news';
  return null;
}
