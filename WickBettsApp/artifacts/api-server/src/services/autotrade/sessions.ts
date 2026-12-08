// Trading windows. The bot trades fully only in the New York and Asia sessions;
// outside them it alerts setups as suggestions and only takes a trade itself
// when the lane's backtest win rate is at least OFF_SESSION_MIN_WINRATE. The
// AI analyst and context agents (inference + paid API calls) pause too.
//
// Times are New York wall-clock (DST-aware):
//   New York  08:00–17:00
//   Asia      19:00–04:00 (Tokyo 09:00–18:00 in winter)
// Override with AUTOTRADE_SESSIONS="ny=08:00-17:00,asia=19:00-04:00".

export type SessionName = "ny" | "asia";
export const OFF_SESSION_MIN_WINRATE = 0.9;

const DEFAULT = "ny=08:00-17:00,asia=19:00-04:00";

function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

export function parseSessions(spec: string): { name: SessionName; start: number; end: number }[] {
  return spec
    .split(",")
    .map((part) => /^\s*(ny|asia)\s*=\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/i.exec(part))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ name: m[1].toLowerCase() as SessionName, start: minutesOf(m[2]), end: minutesOf(m[3]) }));
}

/** Minutes since midnight in New York, and the weekday (0 = Sunday). */
export function nyClock(now: Date): { minutes: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { minutes: Number(get("hour")) * 60 + Number(get("minute")), weekday: wd };
}

/** The session open right now, or null outside both windows. */
export function activeSession(now: Date, spec = process.env.AUTOTRADE_SESSIONS || DEFAULT): SessionName | null {
  const { minutes } = nyClock(now);
  for (const s of parseSessions(spec)) {
    const inside = s.start <= s.end ? minutes >= s.start && minutes < s.end : minutes >= s.start || minutes < s.end;
    if (inside) return s.name;
  }
  return null;
}

/** Live accounts: most orders per session (and per off-session gap). Demo has no cap. */
export const LIVE_TRADES_PER_SESSION = Number(process.env.AUTOTRADE_LIVE_TRADES_PER_SESSION) > 0 ? Math.floor(Number(process.env.AUTOTRADE_LIVE_TRADES_PER_SESSION)) : 5;

/** When the current session (or the gap between sessions) began. Sessions open on the quarter hour. */
export function sessionWindowStart(now: Date, spec = process.env.AUTOTRADE_SESSIONS || DEFAULT): Date {
  const cur = activeSession(now, spec);
  const step = 15 * 60_000;
  let t = Math.floor(now.getTime() / step) * step;
  for (let k = 0; k < 4 * 24; k++) {
    if (activeSession(new Date(t - step), spec) !== cur) return new Date(t);
    t -= step;
  }
  return new Date(t);
}

export const SESSION_LABEL: Record<SessionName, string> = { ny: "New York session", asia: "Asia session" };
