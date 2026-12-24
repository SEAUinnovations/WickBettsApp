// Paste-back Robinhood sign-in: pure parsing (connection.test.ts).

/** The code and state from the address Robinhood sent the browser to (paste-back sign-in). Pure. */
export function parsePastedCallback(text: string): { code: string; state: string } | { error: string } {
  const raw = text.trim();
  if (!raw) return { error: "Paste the address from the browser after you approve in Robinhood." };
  // Codes are opaque: a literal "+" must stay a "+", but URLSearchParams would read it as a space.
  const query = (raw.includes("?") ? raw.slice(raw.indexOf("?") + 1) : raw).split("#")[0]!.replace(/\+/g, "%2B");
  const q = new URLSearchParams(query);
  const err = q.get("error_description") ?? q.get("error");
  if (err) return { error: `Robinhood said: ${err}` };
  const code = q.get("code");
  const state = q.get("state");
  if (!code && q.get("client_id")) return { error: "That's Robinhood's sign-in page, not the final address. Approve there first, then copy the address of the page that won't load (it starts with http://localhost:8976)." };
  if (!code || !state) return { error: "That address has no sign-in code. Paste the full address from the browser after you approve." };
  return { code, state };
}

/** A plain-English message for Robinhood's token errors, or null to show the error as is. Pure. */
export function friendlyTokenError(code: string | null | undefined): string | null {
  return code === "invalid_grant"
    ? "Robinhood didn't accept that sign-in code. Codes work once and expire quickly. Tap Connect Robinhood again, approve, and paste the new address right away."
    : null;
}
