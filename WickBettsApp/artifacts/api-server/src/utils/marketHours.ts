/** US regular session (NYSE): weekdays 9:30–16:00 New York time. Holidays not counted. */
export function nyRegularSession(now: Date = new Date()): boolean {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const wd = get("weekday");
  if (wd === "Sat" || wd === "Sun") return false;
  const m = (Number(get("hour")) % 24) * 60 + Number(get("minute"));
  return m >= 9 * 60 + 30 && m < 16 * 60;
}
