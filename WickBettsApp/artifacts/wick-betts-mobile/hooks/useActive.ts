// Polling only while you can see it: the app is in the foreground (on the web,
// the tab is visible) and, for screens, the screen is the one in front. Effects
// that poll take `active` as a dependency, so they stop when it turns false and
// load at once (then keep their normal fast pace) when you come back.

import { useCallback, useEffect, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { useFocusEffect } from 'expo-router';

const visibleNow = () => (Platform.OS === 'web' && typeof document !== 'undefined' ? document.visibilityState !== 'hidden' : AppState.currentState === 'active' || AppState.currentState == null);

/** App in the foreground (web: tab visible). Safe anywhere, including root providers. */
export function useAppActive(): boolean {
  const [active, setActive] = useState(visibleNow);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => setActive(s === 'active'));
    const onVis = () => setActive(visibleNow());
    if (Platform.OS === 'web' && typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);
    return () => {
      sub.remove();
      if (Platform.OS === 'web' && typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis);
    };
  }, []);
  return active;
}

/** App in the foreground AND this screen focused. Use inside screens and their components. */
export function useActive(): boolean {
  const app = useAppActive();
  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  return app && focused;
}
