// Paste-back Robinhood sign-in: pure parsing (connection.test.ts).

/** The code and state from the address Robinhood sent the browser to (paste-back sign-in). Pure. */
export function parsePastedCallback(text: string): { code: string; state: string } | { error: string } {
  const raw = text.trim();
  let q: URLSearchParams;
  try {
    q = new URL(raw).searchParams;
  } catch {
    q = new URLSearchParams(raw.includes("?") ? raw.slice(raw.indexOf("?") + 1) : raw);
  }
  const err = q.get("error_description") ?? q.get("error");
  if (err) return { error: `Robinhood said: ${err}` };
  const code = q.get("code");
  const state = q.get("state");
  if (!code || !state) return { error: "That address has no sign-in code. Paste the full address from the browser after you approve." };
  return { code, state };
}
