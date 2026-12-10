// Market heatmap math shared by the market board panel and the billboards in
// the Bot World neighborhood. Pure (no React).

export interface Stock { s: string; name: string; cap: number; pct: number; price: number; watch: string | null }
export interface Board {
  at: number;
  indexes: Array<{ s: string; label: string; price: number; pct: number }>;
  sectors: Array<{ name: string; cap: number; pct: number; stocks: Stock[] }>;
  groups: Array<{ id: string; label: string; pct: number | null; stocks: Array<{ s: string; pct: number; price: number }>; leader: string | null; laggard: string | null }>;
  breadth: { up: number; down: number };
  note: string | null;
}

export interface Box { x: number; y: number; w: number; h: number }

/** Squarified treemap (Bruls et al.): lays values into a box with tiles as square as possible. */
export function squarify(values: number[], box: Box): Box[] {
  const total = values.reduce((a, v) => a + v, 0);
  if (!values.length || total <= 0) return [];
  const area = box.w * box.h;
  const items = values.map((v, i) => ({ i, a: (v / total) * area })).sort((p, q) => q.a - p.a);
  const out: Box[] = new Array(values.length);
  let { x, y, w, h } = box;
  let row: typeof items = [];
  const worst = (r: typeof items, side: number) => {
    const s = r.reduce((a, it) => a + it.a, 0);
    const mx = Math.max(...r.map((it) => it.a));
    const mn = Math.min(...r.map((it) => it.a));
    return Math.max((side * side * mx) / (s * s), (s * s) / (side * side * mn));
  };
  const layout = (r: typeof items) => {
    const s = r.reduce((a, it) => a + it.a, 0);
    if (w >= h) {
      const cw = s / h;
      let cy = y;
      for (const it of r) { const ch = it.a / cw; out[it.i] = { x, y: cy, w: cw, h: ch }; cy += ch; }
      x += cw; w -= cw;
    } else {
      const ch = s / w;
      let cx = x;
      for (const it of r) { const cw = it.a / ch; out[it.i] = { x: cx, y, w: cw, h: ch }; cx += cw; }
      y += ch; h -= ch;
    }
  };
  for (const it of items) {
    const side = Math.min(w, h);
    if (!row.length || worst([...row, it], side) <= worst(row, side)) row.push(it);
    else { layout(row); row = [it]; }
  }
  if (row.length) layout(row);
  return out;
}

/** Finviz-like colours: deep red at −3%, grey at 0, deep green at +3%. */
export function heatColor(pct: number): string {
  const t = Math.max(-1, Math.min(1, pct / 3));
  const grey = [65, 69, 84];
  const end = t >= 0 ? [48, 204, 90] : [246, 53, 56];
  const k = Math.pow(Math.abs(t), 0.8);
  const c = grey.map((g, i) => Math.round(g + (end[i]! - g) * k));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

