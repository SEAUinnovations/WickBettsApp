// The time zone every clock time in the app is shown in (Settings → Timezone,
// stored on the account profile): UTC, ET, CT, MT or PT. Times carry the zone's
// label ("3:05 PM CT") so it's never ambiguous. Set from the signed-in user's
// profile (AuthContext); defaults to New York like the profile does.
import { useSyncExternalStore } from 'react';

export const TIME_ZONES = [
  { label: 'UTC', value: 'UTC', abbr: 'UTC' },
  { label: 'New York (ET)', value: 'America/New_York', abbr: 'ET' },
  { label: 'Chicago (CT)', value: 'America/Chicago', abbr: 'CT' },
  { label: 'Denver (MT)', value: 'America/Denver', abbr: 'MT' },
  { label: 'Los Angeles (PT)', value: 'America/Los_Angeles', abbr: 'PT' },
] as const;

const DEFAULT_TZ = 'America/New_York';
let current: string = DEFAULT_TZ;
const listeners = new Set<() => void>();

function valid(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function setDisplayTimeZone(tz: string | null | undefined): void {
  const next = tz && valid(tz) ? tz : DEFAULT_TZ;
  if (next === current) return;
  current = next;
  for (const l of listeners) l();
}

export function displayTimeZone(): string {
  return current;
}

/** Re-renders the caller when the display time zone changes. */
export function useDisplayTimeZone(): string {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
    () => current,
  );
}

export function zoneAbbr(tz = current): string {
  return TIME_ZONES.find((z) => z.value === tz)?.abbr ?? tz.split('/').pop()!.replace(/_/g, ' ');
}

type When = string | number | Date;

/** "3:05 PM CT" */
export function fmtClock(when: When, opts: { seconds?: boolean } = {}): string {
  const d = new Date(when);
  if (Number.isNaN(d.getTime())) return String(when);
  return `${d.toLocaleTimeString('en-US', { timeZone: current, hour: 'numeric', minute: '2-digit', ...(opts.seconds ? { second: '2-digit' } : {}) })} ${zoneAbbr()}`;
}

/** "Dec 16, 3:05 PM CT" */
export function fmtDateTime(when: When): string {
  const d = new Date(when);
  if (Number.isNaN(d.getTime())) return String(when);
  return `${d.toLocaleString('en-US', { timeZone: current, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} ${zoneAbbr()}`;
}

/** "Dec 16" (the calendar day in the display zone) */
export function fmtDay(when: When, opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }): string {
  const d = new Date(when);
  if (Number.isNaN(d.getTime())) return String(when);
  return d.toLocaleDateString('en-US', { timeZone: current, ...opts });
}
