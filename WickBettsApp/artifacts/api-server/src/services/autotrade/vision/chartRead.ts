// AI chart read (owner, Dec 16): a picture of the chart goes to Claude, which answers like a
// discretionary trader: long, short or neutral, how sure, where to enter, the stop, the target
// and why. The bots use it; the owner can also send a screenshot of any chart for the same read.
//
//   agent read   every hour of the New York / London / Asia sessions (VISION_READ_EVERY_MIN),
//                per market: the 4H and 1H charts with the month / week volume-profile levels
//                (POC, VAH, VAL) drawn on, and the last close.
//   your read    POST /vision/read with a screenshot (and the market, when it's one the bots
//                trade): the same read on your picture.
//   check        (code, not the model) the numbers must make sense against the real market:
//                entry within 3 ATR (1H) of the last close, stop and target on the right sides,
//                at least 1:1. Levels that fail are dropped; the bias stays.
//   use          a read under 3 hours old is the AI part of the setup-edge equation
//                (+confidence with the trade, −confidence against); a read of 80%+ confidence
//                against a trade blocks it; reads of 70%+ with levels go out as trade ideas and
//                show on the live decision board.

import { claudeJson, hasAnthropicKey, type ClaudeImage } from "../../../lib/anthropic.js";
import { db, visionChartsTable } from "../../../lib/db.js";
import { logger } from "../../../lib/logger.js";
import { notifyAdmins } from "../../../utils/adminAlerts.js";
import { hourlyBars, type SeriesKey } from "../../marketData.js";
import { activeSession } from "../sessions.js";
import { atr, type Bar, type Side } from "../strategy.js";
import { ALLOWED_SYMBOLS } from "../symbols.js";
import { volumeProfile } from "../volume.js";
import { chartPng, rollUp, type Overlay } from "./chartImage.js";



export * from "./chartReadCore.js";
import { CHART_READ, READ_SYSTEM, parseRead, setLatestRead, latestReads, type ChartRead } from "./chartReadCore.js";

const lastRunHour = { bucket: 0 };
let running = false;

const fmtPx = (x: number | null) => (x === null ? "—" : Number(x.toPrecision(7)).toString());

/** The month and week volume-profile levels, drawn on the picture. */
function profileOverlays(hourly: Bar[]): Overlay[] {
  const out: Overlay[] = [];
  const end = hourly.at(-1)?.t ?? 0;
  for (const [label, days, color] of [["1M", 30, "#a78bfa"], ["1W", 7, "#38bdf8"]] as const) {
    const p = volumeProfile(hourly.filter((b) => b.t >= end - days * 86_400_000), 48);
    if (!p) continue;
    out.push({ kind: "level", price: p.poc, color, label: `${label} POC` }, { kind: "level", price: p.vah, color, label: `${label} VAH`, dash: true }, { kind: "level", price: p.val, color, label: `${label} VAL`, dash: true });
  }
  return out;
}

async function askClaude(images: ClaudeImage[], user: string): Promise<unknown> {
  return claudeJson({ model: process.env.ANTHROPIC_VISION_MODEL || "claude-sonnet-5-5", system: READ_SYSTEM, user, maxTokens: 900, timeoutMs: 90_000, images });
}

/** Market context for checking a read: last close and the 1H ATR. */
async function marketContext(symbol: string): Promise<{ hourly: Bar[]; lastClose: number; atr: number } | null> {
  const { bars } = await hourlyBars(symbol as SeriesKey, 40);
  const hourly = bars as Bar[];
  if (hourly.length < 60) return null;
  const a = atr(hourly, 14).at(-1);
  if (!a || !Number.isFinite(a)) return null;
  return { hourly, lastClose: hourly.at(-1)!.c, atr: a };
}

async function store(read: ChartRead, image: string, model: string): Promise<void> {
  await db.insert(visionChartsTable).values({ id: read.id, symbol: read.symbol ?? "UPLOAD", tf: "READ", image, patterns: [] as any, bias: read as any, model } as any);
}

function announce(read: ChartRead): void {
  if (!read.symbol || read.bias === "neutral" || read.confidence < CHART_READ.ideaConfidence || read.entry === null) return;
  const msg = `${read.symbol} ${read.bias.toUpperCase()} ${Math.round(read.confidence * 100)}%: entry ${fmtPx(read.entry)}, stop ${fmtPx(read.stop)}, target ${fmtPx(read.target)} (1:${read.rr})`;
  notifyAdmins({ level: "info", title: `AI chart read: ${read.symbol} ${read.bias.toUpperCase()}`, body: msg, details: [...read.why, ...(read.invalidation ? [`Wrong if: ${read.invalidation}`] : [])], dedupeKey: `chartread:${read.symbol}:${read.bias}:${Math.floor(read.at / (4 * 3_600_000))}` });
}

/** One market: the 4H and 1H pictures → a read. */
export async function readMarketChart(symbol: string, now = Date.now()): Promise<ChartRead | null> {
  const m = await marketContext(symbol);
  if (!m) return null;
  const h1 = m.hourly.slice(-CHART_READ.windowBars);
  const h4 = rollUp(m.hourly, 4 * 3_600_000, now).slice(-CHART_READ.windowBars);
  const overlays = profileOverlays(m.hourly);
  const pngs = await Promise.all([
    chartPng(h4, { title: `${symbol} · 4H`, subtitle: "month / week volume profile: POC solid, VAH / VAL dashed", overlays }),
    chartPng(h1, { title: `${symbol} · 1H`, subtitle: "month / week volume profile: POC solid, VAH / VAL dashed", overlays }),
  ]);
  const raw = await askClaude(
    pngs.map((b) => ({ mediaType: "image/png" as const, data: b.toString("base64") })),
    `${symbol}. Charts: 4H then 1H. Last close ${m.lastClose}. 1H ATR ${Number(m.atr.toPrecision(4))}. Session: ${activeSession(new Date(now)) ?? "between sessions"}.`,
  );
  const read = parseRead(raw, { symbol, source: "agent", at: now, lastClose: m.lastClose, atr: m.atr });
  if (!read) return null;
  setLatestRead(read);
  await store(read, pngs[1]!.toString("base64"), process.env.ANTHROPIC_VISION_MODEL || "claude-sonnet-5-5").catch(() => undefined);
  announce(read);
  return read;
}

/** Your screenshot → a read. With a market the bots trade, it's checked and counts as that market's latest read. */
export async function readScreenshot(image: ClaudeImage, opts: { symbol?: string | null; note?: string | null } = {}): Promise<ChartRead> {
  if (!hasAnthropicKey()) throw new Error("ANTHROPIC_API_KEY is not set");
  const symbol = opts.symbol && (ALLOWED_SYMBOLS as readonly string[]).includes(opts.symbol) ? opts.symbol : null;
  const m = symbol ? await marketContext(symbol).catch(() => null) : null;
  const now = Date.now();
  const raw = await askClaude([image], `Screenshot of a chart${opts.symbol ? ` (${opts.symbol})` : ""}.${m ? ` The market's last close is ${m.lastClose}; 1H ATR ${Number(m.atr.toPrecision(4))}.` : ""}${opts.note ? ` Trader's note: ${opts.note.slice(0, 300)}` : ""}`);
  const read = parseRead(raw, { symbol: symbol ?? opts.symbol ?? null, source: "upload", at: now, lastClose: m?.lastClose ?? null, atr: m?.atr ?? null });
  if (!read) throw new Error("The model's reply couldn't be read");
  if (symbol && m) setLatestRead(read);
  await store(read, image.data, "upload").catch(() => undefined);
  return read;
}

/** Every market, once per CHART_READ.everyMin inside the sessions. */
export async function runChartReads(symbols: string[], now = Date.now()): Promise<void> {
  if (running || !hasAnthropicKey() || process.env.VISION_ENABLED === "false") return;
  if (!activeSession(new Date(now))) return;
  const bucket = Math.floor(now / (CHART_READ.everyMin * 60_000));
  if (bucket === lastRunHour.bucket) return;
  lastRunHour.bucket = bucket;
  running = true;
  try {
    let n = 0;
    for (const s of symbols) {
      try {
        if (await readMarketChart(s, now)) n++;
      } catch (err) {
        logger.warn(`[vision] chart read ${s}: ${err instanceof Error ? err.message : String(err)}`);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    logger.info(`[vision] chart reads: ${n} markets (${latestReads().filter((r) => now - r.at < 60_000 * CHART_READ.everyMin && r.bias !== "neutral").map((r) => `${r.symbol} ${r.bias} ${Math.round(r.confidence * 100)}%`).join(", ") || "all neutral"})`);
  } finally {
    running = false;
  }
}
