// Minimal Anthropic (Claude) Messages API client over raw fetch, no SDK
// dependency (same approach as the Resend email sender). Used by the
// auto-trader's AI analyst and news-sentiment agent.
//
// Env:
//   ANTHROPIC_API_KEY   required
// Docs: https://docs.claude.com/en/api/messages

const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";

export function hasAnthropicKey(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
}

export class AnthropicError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "AnthropicError";
    this.status = status;
  }
}

/**
 * Sends one system + user message and returns the reply parsed as JSON.
 * The prompt must ask for JSON only; this tolerates code fences or stray
 * text around the object by taking the outermost {...}.
 */
export async function claudeJson(opts: {
  model: string;
  system: string;
  user: string;
  maxTokens: number;
  temperature?: number;
  timeoutMs?: number;
}): Promise<unknown> {
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  if (!key) throw new AnthropicError("ANTHROPIC_API_KEY is not set");

  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": API_VERSION,
    },
    body: JSON.stringify({
      model: opts.model,
      max_tokens: opts.maxTokens,
      temperature: opts.temperature ?? 0,
      system: opts.system,
      messages: [{ role: "user", content: opts.user }],
    }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 90_000),
  });
  const body = (await res.json().catch(() => null)) as
    | { content?: Array<{ type: string; text?: string }>; error?: { message?: string } }
    | null;
  if (!res.ok) {
    throw new AnthropicError(`Claude API ${res.status}: ${body?.error?.message ?? res.statusText}`, res.status);
  }
  const text = (body?.content ?? [])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
  return extractJson(text);
}

/** Parses the outermost JSON object in a model reply, or returns null. */
export function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}
