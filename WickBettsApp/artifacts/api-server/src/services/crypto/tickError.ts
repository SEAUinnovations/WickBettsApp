// Readable "Last error" for the Crypto card (pure; tested in tickError.test.ts).

/**
 * "Last error" text for the Crypto card: when it happened and the real cause,
 * not the SQL that failed. Drizzle wraps the driver error, so look at `cause`.
 */
export function describeTickError(err: unknown, at = new Date()): string {
  const e = err as { message?: string; cause?: { message?: string } } | null;
  const cause = e?.cause?.message ?? "";
  const raw = cause || (err instanceof Error ? err.message : String(err));
  const text = /timeout exceeded when trying to connect/i.test(raw)
    ? "Database connection timed out, so this check was skipped; the next one retries."
    : /Failed query/.test(raw) && !cause
      ? "A database query failed; the next check retries."
      : raw.slice(0, 300);
  return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC: ${text}`;
}
