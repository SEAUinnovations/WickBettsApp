// Chart pictures for the vision agent (Dec 2026): daily and 4H candlesticks drawn
// as an SVG and rasterised to PNG with sharp. Every 10th bar carries its index
// along the bottom so the vision model can point at exact candles ("bar 37"), and
// prices run up the right edge. The same renderer draws the confirmed patterns
// back over the chart (necklines, trendlines, entry / stop / target).

import sharp from "sharp";
import type { Bar } from "../strategy.js";

export interface Pt {
  /** Bar index in the drawn window (0 = oldest shown). */
  i: number;
  price: number;
}

export type Overlay =
  | { kind: "line"; a: Pt; b: Pt; color: string; width?: number; dash?: boolean; label?: string; extend?: boolean }
  | { kind: "level"; price: number; color: string; label: string; dash?: boolean }
  | { kind: "point"; at: Pt; color: string; label?: string }
  | { kind: "zone"; from: number; to: number; color: string };

export const CHART = { width: 1100, height: 600, left: 16, right: 92, top: 48, bottom: 40 } as const;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function fmt(p: number): string {
  const a = Math.abs(p);
  return a >= 1000 ? p.toFixed(1) : a >= 10 ? p.toFixed(2) : a >= 1 ? p.toFixed(4) : p.toPrecision(4);
}

/** Price ↔ pixel mapping for a window of bars (shared by the drawing and the checks). */
export function chartScale(bars: Bar[], extra: number[] = []) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const b of bars) {
    lo = Math.min(lo, b.l);
    hi = Math.max(hi, b.h);
  }
  for (const p of extra) if (Number.isFinite(p)) {
    lo = Math.min(lo, p);
    hi = Math.max(hi, p);
  }
  const pad = (hi - lo) * 0.06 || Math.abs(hi) * 0.01 || 1;
  lo -= pad;
  hi += pad;
  const plotW = CHART.width - CHART.left - CHART.right;
  const plotH = CHART.height - CHART.top - CHART.bottom;
  const step = plotW / Math.max(1, bars.length);
  return {
    lo,
    hi,
    step,
    x: (i: number) => CHART.left + (i + 0.5) * step,
    y: (p: number) => CHART.top + ((hi - p) / (hi - lo)) * plotH,
  };
}

/** SVG for bars plus overlays. title / subtitle go across the top. */
export function chartSvg(bars: Bar[], opts: { title: string; subtitle?: string; overlays?: Overlay[] }): string {
  const ov = opts.overlays ?? [];
  const extra = ov.flatMap((o) => (o.kind === "level" ? [o.price] : o.kind === "line" ? [o.a.price, o.b.price] : o.kind === "point" ? [o.at.price] : []));
  const s = chartScale(bars, extra);
  const W = CHART.width;
  const H = CHART.height;
  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
  out.push(`<rect width="${W}" height="${H}" fill="#0B0F17"/>`);
  // Grid and price axis.
  for (let k = 0; k <= 6; k++) {
    const p = s.lo + ((s.hi - s.lo) * k) / 6;
    const y = s.y(p);
    out.push(`<line x1="${CHART.left}" y1="${y}" x2="${W - CHART.right}" y2="${y}" stroke="#1C2433" stroke-width="1"/>`);
    out.push(`<text x="${W - CHART.right + 6}" y="${y + 4}" fill="#8B95A7" font-family="DejaVu Sans, sans-serif" font-size="12">${fmt(p)}</text>`);
  }
  // Bar indices every 10 bars (and the last), with a tick.
  for (let i = 0; i < bars.length; i++) {
    if (i % 10 !== 0 && i !== bars.length - 1) continue;
    const x = s.x(i);
    out.push(`<line x1="${x}" y1="${H - CHART.bottom}" x2="${x}" y2="${H - CHART.bottom + 5}" stroke="#8B95A7" stroke-width="1"/>`);
    out.push(`<line x1="${x}" y1="${CHART.top}" x2="${x}" y2="${H - CHART.bottom}" stroke="#151C29" stroke-width="1"/>`);
    out.push(`<text x="${x}" y="${H - CHART.bottom + 18}" fill="#C7CED9" font-family="DejaVu Sans, sans-serif" font-size="12" text-anchor="middle">${i}</text>`);
  }
  // Zones behind the candles.
  for (const o of ov) if (o.kind === "zone") {
    const y1 = s.y(Math.max(o.from, o.to));
    const y2 = s.y(Math.min(o.from, o.to));
    out.push(`<rect x="${CHART.left}" y="${y1}" width="${W - CHART.left - CHART.right}" height="${Math.max(1, y2 - y1)}" fill="${o.color}" opacity="0.12"/>`);
  }
  // Candles.
  const bw = Math.max(1, s.step * 0.62);
  bars.forEach((b, i) => {
    const up = b.c >= b.o;
    const col = up ? "#26A69A" : "#EF5350";
    const x = s.x(i);
    out.push(`<line x1="${x}" y1="${s.y(b.h)}" x2="${x}" y2="${s.y(b.l)}" stroke="${col}" stroke-width="1.2"/>`);
    const top = s.y(Math.max(b.o, b.c));
    const h = Math.max(1, s.y(Math.min(b.o, b.c)) - top);
    out.push(`<rect x="${x - bw / 2}" y="${top}" width="${bw}" height="${h}" fill="${col}"/>`);
  });
  // Lines, levels, points on top.
  for (const o of ov) {
    if (o.kind === "level") {
      const y = s.y(o.price);
      out.push(`<line x1="${CHART.left}" y1="${y}" x2="${W - CHART.right}" y2="${y}" stroke="${o.color}" stroke-width="1.6"${o.dash ? ' stroke-dasharray="6 4"' : ""}/>`);
      out.push(`<rect x="${W - CHART.right + 2}" y="${y - 9}" width="${CHART.right - 4}" height="18" rx="3" fill="${o.color}"/>`);
      out.push(`<text x="${W - CHART.right + 6}" y="${y + 4}" fill="#0B0F17" font-family="DejaVu Sans, sans-serif" font-size="11" font-weight="bold">${esc(o.label)}</text>`);
    } else if (o.kind === "line") {
      let { a, b } = o;
      if (o.extend && b.i !== a.i) {
        // Run the line on to the right edge (a neckline or trendline projected forward).
        const slope = (b.price - a.price) / (b.i - a.i);
        const end = bars.length - 1;
        if (end > b.i) b = { i: end, price: b.price + slope * (end - b.i) };
      }
      out.push(`<line x1="${s.x(a.i)}" y1="${s.y(a.price)}" x2="${s.x(b.i)}" y2="${s.y(b.price)}" stroke="${o.color}" stroke-width="${o.width ?? 2.2}"${o.dash ? ' stroke-dasharray="7 5"' : ""}/>`);
      if (o.label) out.push(`<text x="${(s.x(a.i) + s.x(b.i)) / 2}" y="${(s.y(a.price) + s.y(b.price)) / 2 - 8}" fill="${o.color}" font-family="DejaVu Sans, sans-serif" font-size="13" font-weight="bold" text-anchor="middle" stroke="#0B0F17" stroke-width="3" paint-order="stroke">${esc(o.label)}</text>`);
    } else if (o.kind === "point") {
      out.push(`<circle cx="${s.x(o.at.i)}" cy="${s.y(o.at.price)}" r="5" fill="${o.color}" stroke="#0B0F17" stroke-width="1.5"/>`);
      if (o.label) out.push(`<text x="${s.x(o.at.i)}" y="${s.y(o.at.price) - 10}" fill="${o.color}" font-family="DejaVu Sans, sans-serif" font-size="12" font-weight="bold" text-anchor="middle" stroke="#0B0F17" stroke-width="3" paint-order="stroke">${esc(o.label)}</text>`);
    }
  }
  out.push(`<text x="${CHART.left}" y="22" fill="#F1F5F9" font-family="DejaVu Sans, sans-serif" font-size="17" font-weight="bold">${esc(opts.title)}</text>`);
  if (opts.subtitle) out.push(`<text x="${CHART.left}" y="40" fill="#94A3B8" font-family="DejaVu Sans, sans-serif" font-size="12">${esc(opts.subtitle)}</text>`);
  out.push("</svg>");
  return out.join("");
}

/** PNG of the chart (what the vision model sees, and what the app shows). */
export async function chartPng(bars: Bar[], opts: { title: string; subtitle?: string; overlays?: Overlay[] }): Promise<Buffer> {
  return sharp(Buffer.from(chartSvg(bars, opts))).png({ compressionLevel: 9 }).toBuffer();
}

/** Bars rolled up into 4H or daily candles (UTC buckets), only ones fully closed by `now`. */
export function rollUp(bars: Bar[], ms: number, now: number): Bar[] {
  const out: Bar[] = [];
  for (const b of [...bars].sort((x, y) => x.t - y.t)) {
    const t = Math.floor(b.t / ms) * ms;
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, b.h);
      last.l = Math.min(last.l, b.l);
      last.c = b.c;
      (last as Bar & { v?: number }).v = ((last as Bar & { v?: number }).v ?? 0) + ((b as Bar & { v?: number }).v ?? 0);
    } else out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c, ...((b as Bar & { v?: number }).v !== undefined ? { v: (b as Bar & { v?: number }).v } : {}) } as Bar);
  }
  return out.filter((b) => b.t + ms <= now);
}
