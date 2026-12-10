// Lets the setup guide open a section of the auto-trader screen and scroll to
// it ("Open copy trading", "Choose accounts"). Collapsible sections listen for
// their id and report where they sit; the screen supplies the scroll.

type Listener = (id: string) => void;
const listeners = new Set<Listener>();
const positions = new Map<string, number>();
let scrollTo: ((y: number) => void) | null = null;

export function onOpenSection(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Opens the section with this id and scrolls it into view. */
export function openSection(id: string): void {
  for (const fn of listeners) fn(id);
  // Give the section a frame to open before scrolling.
  setTimeout(() => {
    const y = positions.get(id);
    if (y !== undefined && scrollTo) scrollTo(Math.max(0, y - 12));
  }, 120);
}

export function setSectionPosition(id: string, y: number): void {
  positions.set(id, y);
}

export function setSectionScroller(fn: ((y: number) => void) | null): void {
  scrollTo = fn;
}
