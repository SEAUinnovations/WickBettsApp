// Pure: which headlines move markets, and which count as breaking (newsMail.test.ts).

export const IMPACT_KEYWORDS =
  /\b(fed (cuts?|hikes?|holds?|signals?)|rate (cut|hike)|federal reserve|fomc|interest rates?|recession|inflation (surges?|jumps?|cools?|eases?)|\bcpi\b|jobs report|nonfarm payrolls|jobless claims (surge|jump|spike)|\bgdp\b (contracts?|shrinks?|surges?)|crashes?|plunges?|plummets?|tumbles?|sinks?|soars?|surges?|rockets?|skyrockets?|record high|record low|all-time high|all-time low|halts? trading|circuit breaker|files? for bankruptcy|bankruptcy|emergency (meeting|cut|rate)|market meltdown|sell-?off (intensifies|deepens|accelerates)|beats? estimates?|misses? estimates?|earnings (beat|miss|surprise)|guidance cut|slashes? (guidance|outlook)|profit warning|downgrades?|upgrades?|price target (raised|cut|slashed)|to (acquire|buy)\b|merger|acquisition|acquires?|buyout|takeover|antitrust|\bsec (probe|investigation|charges)\b|ceo (resigns?|steps down|fired|ousted)|data breach|cyberattack|recalls?|tariffs?|trade war|sanctions?|shutdown|default(s|ed)? on debt)\b/i;

export function isMarketImpacting(headline: string): boolean {
  return IMPACT_KEYWORDS.test(headline);
}

/** Breaking = a market-moving headline published in the last 3 hours. */
export function isBreaking(a: { headline: string; publishedAt: string }, now = Date.now()): boolean {
  const at = Date.parse(a.publishedAt);
  return isMarketImpacting(a.headline) && Number.isFinite(at) && now - at <= 3 * 3_600_000 && at <= now + 5 * 60_000;
}
