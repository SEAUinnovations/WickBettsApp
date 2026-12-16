// The chart snapshot attached to a LIVE trade waiting for approval (tradeApprovals.ts):
// the lane's last 80 candles with the planned entry, stop and target, and the signal
// candle marked, so the decision can be made from the picture.
import type { Bar } from "./strategy.js";
import { chartPng, type Overlay } from "./vision/chartImage.js";

export const APPROVAL_CHART_BARS = 80;

export async function approvalChart(
  bars: Bar[],
  t: { symbol: string; side: "buy" | "sell"; entry: number; stop: number; target: number; lane: string; tfLabel: string; why: string },
): Promise<string | null> {
  const win = bars.slice(-APPROVAL_CHART_BARS);
  if (win.length < 10) return null;
  const up = t.side === "buy";
  const overlays: Overlay[] = [
    { kind: "zone", from: t.entry, to: t.target, color: "#22C55E" },
    { kind: "zone", from: t.stop, to: t.entry, color: "#EF4444" },
    { kind: "level", price: t.target, color: "#22C55E", label: `TP ${t.target}` },
    { kind: "level", price: t.entry, color: "#E2E8F0", label: `${up ? "BUY" : "SELL"} ${t.entry}` },
    { kind: "level", price: t.stop, color: "#EF4444", label: `SL ${t.stop}`, dash: true },
    { kind: "point", at: { i: win.length - 1, price: win[win.length - 1]!.c }, color: up ? "#22C55E" : "#EF4444", label: "signal" },
  ];
  const png = await chartPng(win, { title: `${t.symbol} · ${t.tfLabel} · ${up ? "LONG" : "SHORT"} waiting for approval`, subtitle: `${t.lane} — ${t.why}`.slice(0, 150), overlays });
  return png.toString("base64");
}
