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
export interface ClaudeImage {
  mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
  /** Base64 without the data-URL prefix. */
  data: string;
}

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
/** Claude accepts images up to 5 MB each (base64 is ~4/3 the raw size). */
const MAX_IMAGE_BASE64 = Math.floor((5 * 1024 * 1024 * 4) / 3);

/** Splits a data URL into a Claude image block, or explains why it can't be used. */
export function imageFromDataUrl(dataUrl: string): ClaudeImage | string {
  const m = /^data:(image\/[a-z+.-]+);base64,(.+)$/i.exec(dataUrl.trim());
  if (!m) return "Image must be a base64 data URL (data:image/...;base64,...)";
  const mediaType = m[1].toLowerCase() === "image/jpg" ? "image/jpeg" : m[1].toLowerCase();
  if (!IMAGE_TYPES.has(mediaType)) return "Image must be JPEG, PNG, GIF or WebP";
  if (m[2].length > MAX_IMAGE_BASE64) return "Image is larger than 5 MB; please upload a smaller screenshot";
  return { mediaType: mediaType as ClaudeImage["mediaType"], data: m[2] };
}

export async function claudeJson(opts: {
  model: string;
  system: string;
  user: string;
  maxTokens: number;
  /** Ignored: current Claude models reject `temperature` (400 "deprecated for this model"). */
  temperature?: number;
  timeoutMs?: number;
  /** Images sent before the text in the user turn. */
  images?: ClaudeImage[];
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
      system: opts.system,
      messages: [
        {
          role: "user",
          content: opts.images?.length
            ? [
                ...opts.images.map((img) => ({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } })),
                { type: "text", text: opts.user },
              ]
            : opts.user,
        },
      ],
    }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 90_000),
  });
  const body = (await res.json().catch(() => null)) as
    | { content?: Array<{ type: string; text?: string }>; error?: { message?: string }; stop_reason?: string }
    | null;
  if (!res.ok) {
    throw new AnthropicError(`Claude API ${res.status}: ${body?.error?.message ?? res.statusText}`, res.status);
  }
  const text = (body?.content ?? [])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
  const parsed = extractJson(text);
  if (parsed === null) {
    // Say why, so a cut-off or chatty reply is visible in the logs.
    console.warn(`[claude] ${opts.model}: reply wasn't JSON (stop_reason ${body?.stop_reason ?? "?"}, ${text.length} chars): ${text.slice(0, 160).replace(/\s+/g, " ")}`);
  }
  return parsed;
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
