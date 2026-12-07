// Animation clock for the SVG 3D views. Redrawing hundreds of SVG shapes ties
// up the JS thread, which is what made taps and keystrokes elsewhere on the
// screen get dropped. So the clock:
//   - runs on requestAnimationFrame, throttled to `fps`, and never queues frames;
//   - stops while `paused` (e.g. scrolled off screen), while the keyboard is
//     up, and while the app is in the background;
//   - skips a frame after one that ran long, so input always gets a turn.
import { useEffect, useRef, useState } from 'react';
import { AppState, Keyboard, Platform } from 'react-native';

export function useClock({ fps, paused, onTick }: { fps: number; paused?: boolean; onTick?: (dt: number) => void }): number {
  const [t, setT] = useState(0);
  const [keyboard, setKeyboard] = useState(false);
  const [active, setActive] = useState(AppState.currentState === 'active');
  const tick = useRef(onTick);
  tick.current = onTick;

  useEffect(() => {
    const show = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow', () => setKeyboard(true));
    const hide = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide', () => setKeyboard(false));
    const app = AppState.addEventListener('change', (s) => setActive(s === 'active'));
    return () => {
      show.remove();
      hide.remove();
      app.remove();
    };
  }, []);

  const running = !paused && !keyboard && active;
  useEffect(() => {
    if (!running) return;
    let raf = 0;
    let last = Date.now();
    let cost = 0;
    const frameMs = 1000 / fps;
    const loop = () => {
      const now = Date.now();
      const elapsed = now - last;
      // Wait out a long previous frame so touches and typing get the thread.
      if (elapsed >= frameMs + cost) {
        const dt = Math.min(0.25, elapsed / 1000);
        last = now;
        tick.current?.(dt);
        setT((v) => v + dt);
        cost = Math.min(200, Date.now() - now);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [running, fps]);

  return t;
}
