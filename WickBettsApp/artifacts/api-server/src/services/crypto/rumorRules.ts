// Which fact-check findings block a buy. A coin minutes old on pump.fun
// usually has no website, no X account, no news and no indexed pages, and
// many coins share a ticker. Those are normal, not scam evidence, and
// blocking on them meant the bot never bought anything. Only concrete scam
// signals, or claims shown to be false, block.

const SEVERE = /\b(rug|rugged|rugpull|honeypot|freeze authority|mint authority (?:is )?(?:enabled|active|not renounced)|bundl|drain|scam|phish|wash[- ]?trad|paid shill|shill campaign|impersonat|fake (?:partnership|listing|endorsement)|serial (?:launcher|rugger)|dev (?:dumped|sold)|insider)/i;
const ABSENCE = /\b(no (?:website|site|x|twitter|telegram|news|coverage|page|dexscreener|solscan|socials?|primary source|sign)|could ?n[o']t (?:check|verify|find|confirm)|not (?:found|indexed|verified)|unverified|name collision|ticker collision|(?:several|many|multiple) (?:unrelated|different|other) tokens|only mention|anonymous|no information|nothing (?:is being )?said)/i;

/** A red flag that is real scam evidence (not just missing information). */
export function isSevereFlag(flag: string): boolean {
  if (!SEVERE.test(flag)) return false;
  // "could not check freeze authority" is missing information, not evidence.
  if (ABSENCE.test(flag) && !/\b(rugged|honeypot detected|is a honeypot|dumped|drained|confirmed)\b/i.test(flag)) return false;
  return true;
}

export function rumorBlockReason(check: { verdict: string; redFlags: string[] } | null): string | null {
  if (!check) return null;
  const severe = check.redFlags.filter(isSevereFlag);
  if (severe.length) return `red flags: ${severe.slice(0, 2).join("; ")}`;
  if (check.verdict === "false") return "the main claims about it are false";
  return null;
}
