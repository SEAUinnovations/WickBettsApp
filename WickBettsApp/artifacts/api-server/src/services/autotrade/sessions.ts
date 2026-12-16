// Trading windows. The bot trades fully only in the New York, London and Asia sessions;
// outside them it alerts setups as suggestions and only takes a trade itself
// when the lane's backtest win rate is at least OFF_SESSION_MIN_WINRATE. The
// AI analyst and context agents (inference + paid API calls) pause too.
//
// Times are New York wall-clock (DST-aware):
//   New York  08:00–17:00
//   London    03:00–08:00 (London opens 08:00 its time; from the New York open on
//             the overlap counts as New York)
//   Asia      19:00–04:00 (Tokyo 09:00–18:00 in winter; 03:00–04:00 counts as London)
// The first matching window wins, so order matters.
// Override with AUTOTRADE_SESSIONS="ny=08:00-17:00,london=03:00-08:00,asia=19:00-04:00".

export type SessionName = "ny" | "london" | "asia";
export const OFF_SESSION_MIN_WINRATE = 0.9;

const DEFAULT = "ny=08:00-17:00,london=03:00-08:00,asia=19:00-04:00";

function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

export function parseSessions(spec: string): { name: SessionName; start: number; end: number }[] {
  return spec
    .split(",")
    .map((part) => /^\s*(ny|london|asia)\s*=\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/i.exec(part))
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

/** No longer enforced (owner, Dec 16: no trades-per-session cap, demo or live); kept for the env setting's tests. */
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

export const SESSION_LABEL: Record<SessionName, string> = { ny: "New York session", london: "London session", asia: "Asia session" };

/** Grading starts this long before each session opens. */
export const GRADE_LEAD_MS = 30 * 60_000;

/**
 * Re-grade before every session (owner, Dec 16; replaces fixed intervals and the
 * re-grade buttons): once per New York / London / Asia session, starting 30 minutes
 * before it opens so lanes are fresh at the open. lastGradedMs 0 = grade now.
 */
export function gradeDue(lastGradedMs: number, now: Date, spec = process.env.AUTOTRADE_SESSIONS || DEFAULT): boolean {
  if (lastGradedMs <= 0) return true;
  const ahead = new Date(now.getTime() + GRADE_LEAD_MS);
  if (!activeSession(ahead, spec)) return false;
  return lastGradedMs < sessionWindowStart(ahead, spec).getTime() - GRADE_LEAD_MS;
}

const periodCache = new Map<number, string>();
/**
 * The loss limit's period: the session window (New York, Asia, or the gap between
 * them) that `now` falls in, as a stable key. Stored in the account's day_start_date,
 * so the loss limit (and its starting equity) resets when a new session opens.
 */
export function lossPeriodKey(now: Date, spec = process.env.AUTOTRADE_SESSIONS || DEFAULT): string {
  const bucket = Math.floor(now.getTime() / (15 * 60_000));
  const cacheKey = spec === DEFAULT ? bucket : -1;
  const hit = cacheKey >= 0 ? periodCache.get(cacheKey) : undefined;
  if (hit) return hit;
  const key = `s:${sessionWindowStart(now, spec).toISOString()}`;
  if (cacheKey >= 0) {
    if (periodCache.size > 200) periodCache.clear();
    periodCache.set(cacheKey, key);
  }
  return key;
}

/** What the current loss-limit period is called, for messages ("New York session", "off-session"). */
export function lossPeriodLabel(now: Date, spec = process.env.AUTOTRADE_SESSIONS || DEFAULT): string {
  const s = activeSession(now, spec);
  return s ? SESSION_LABEL[s] : "off-session window";
}

/** Halt reasons from the loss limit (current wording and the old daily one). */
export const LOSS_LIMIT_HALT = /^(Session|Daily) loss limit hit/;

/**
 * A loss-limit halt lifts only once the session it happened in is over: the
 * halt time must be before the current session window began. (Comparing stored
 * keys isn't enough: an old-format key would look like a new session.)
 */
export function lossHaltExpired(haltedReason: string | null | undefined, haltedAt: Date | string | null | undefined, now: Date, spec = process.env.AUTOTRADE_SESSIONS || DEFAULT): boolean {
  if (!haltedReason || !LOSS_LIMIT_HALT.test(haltedReason) || !haltedAt) return false;
  const at = haltedAt instanceof Date ? haltedAt : new Date(haltedAt);
  if (Number.isNaN(at.getTime())) return false;
  return at.getTime() < sessionWindowStart(now, spec).getTime();
}
