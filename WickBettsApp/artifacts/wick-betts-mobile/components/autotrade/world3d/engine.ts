// A tiny 3D engine for react-native-svg: perspective camera, flat-shaded
// polygons, glowing spheres, beams and labels, painter-sorted. No WebGL and
// no new packages, so it runs the same on iOS, Android and web.

export type V3 = [number, number, number];

export interface Camera {
  /** Orbit angle around the vertical axis (radians). */
  yaw: number;
  /** Tilt down toward the ground (radians). */
  pitch: number;
  /** Distance from the target. */
  dist: number;
  /** Screen center and focal length in pixels. */
  cx: number;
  cy: number;
  f: number;
  /** World point the camera orbits. */
  target: V3;
}

export interface Projected {
  x: number;
  y: number;
  /** Camera-space depth (larger = farther). */
  z: number;
  /** Pixels per world unit at this depth. */
  s: number;
}

export function project(p: V3, cam: Camera): Projected {
  const x0 = p[0] - cam.target[0];
  const y0 = p[1] - cam.target[1];
  const z0 = p[2] - cam.target[2];
  const cy = Math.cos(cam.yaw);
  const sy = Math.sin(cam.yaw);
  // Yaw around Y.
  const x1 = x0 * cy - z0 * sy;
  const z1 = x0 * sy + z0 * cy;
  // Pitch around X: the camera sits above the target, looking down at it.
  const cp = Math.cos(cam.pitch);
  const sp = Math.sin(cam.pitch);
  const y2 = y0 * cp + z1 * sp;
  const z2 = -y0 * sp + z1 * cp;
  const depth = z2 + cam.dist;
  const s = cam.f / Math.max(0.1, depth);
  return { x: cam.cx + x1 * s, y: cam.cy - y2 * s, z: depth, s };
}

// ── Color ───────────────────────────────────────────────────────────────────

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function shade(hex: string, k: number, fog?: { color: string; t: number }): string {
  const [r, g, b] = hexToRgb(hex);
  const f = fog ? hexToRgb(fog.color) : null;
  const ft = fog ? Math.max(0, Math.min(1, fog.t)) : 0;
  const c = (v: number, i: number) => {
    const lit = v * k;
    return Math.max(0, Math.min(255, Math.round(f ? lit + (f[i]! - lit) * ft : lit)));
  };
  return `rgb(${c(r, 0)},${c(g, 1)},${c(b, 2)})`;
}

// ── Transforms (for posing characters) ──────────────────────────────────────

export type Xf = (p: V3) => V3;

/** Rotate around a vertical axis through pivot. */
export function rotY(a: number, pivot: V3 = [0, 0, 0]): Xf {
  const c = Math.cos(a), s = Math.sin(a);
  return ([x, y, z]) => {
    const dx = x - pivot[0], dz = z - pivot[2];
    return [pivot[0] + dx * c + dz * s, y, pivot[2] - dx * s + dz * c];
  };
}

/** Swing around a sideways axis through pivot: + tips "down" toward −z (forward). */
export function rotX(a: number, pivot: V3): Xf {
  const c = Math.cos(a), s = Math.sin(a);
  return ([x, y, z]) => {
    const dy = y - pivot[1], dz = z - pivot[2];
    return [x, pivot[1] + dy * c - dz * s, pivot[2] + dy * s + dz * c];
  };
}

/** Tilt sideways around a front-back axis through pivot. */
export function rotZ(a: number, pivot: V3): Xf {
  const c = Math.cos(a), s = Math.sin(a);
  return ([x, y, z]) => {
    const dx = x - pivot[0], dy = y - pivot[1];
    return [pivot[0] + dx * c - dy * s, pivot[1] + dx * s + dy * c, z];
  };
}

export const compose = (...fs: Xf[]): Xf => (p) => fs.reduce((q, f) => f(q), p);

/** Applies a transform to every point of a set of shapes. */
export function transform(shapes: Shape[], f: Xf): Shape[] {
  return shapes.map((s) => {
    if (s.kind === "face") return { ...s, pts: s.pts.map(f) };
    if (s.kind === "sphere") return { ...s, c: f(s.c) };
    if (s.kind === "beam") return { ...s, a: f(s.a), b: f(s.b) };
    return { ...s, p: f(s.p) };
  });
}

/** Flat polygon in the XY plane at depth z (a face decal: eyes, lips, prints). */
export function decal(pts2: Array<[number, number]>, z: number, color: string, id?: string, opacity?: number, bias = 0.35): Face {
  return { kind: "face", pts: pts2.map(([x, y]) => [x, y, z] as V3), color, id, opacity, flat: true, bias };
}

export function ellipse2(cx: number, cy: number, rx: number, ry: number, n = 12, from = 0, to = Math.PI * 2): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const a = from + ((to - from) * i) / (to - from >= Math.PI * 2 - 1e-6 ? n : n - 1);
    out.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
  }
  return out;
}

/** Extrudes a 2D outline (XY) between depths z0 (front) and z1 (back). */
export function extrude(outline: Array<[number, number]>, z0: number, z1: number, color: string, id?: string, frontColor?: string): Face[] {
  const front = outline.map(([x, y]) => [x, y, z0] as V3);
  const back = outline.map(([x, y]) => [x, y, z1] as V3);
  const faces: Face[] = [];
  for (let i = 0; i < outline.length; i++) {
    const j = (i + 1) % outline.length;
    faces.push({ kind: "face", pts: [front[i]!, front[j]!, back[j]!, back[i]!], color, id });
  }
  faces.push({ kind: "face", pts: back, color, id });
  faces.push({ kind: "face", pts: front, color: frontColor ?? color, id });
  return faces;
}

/** Rounded rectangle outline (w × h, corner radius r) centered at (cx, cy). */
export function roundedRect(cx: number, cy: number, w: number, h: number, r: number, seg = 3): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  const corners: Array<[number, number, number]> = [
    [cx + w / 2 - r, cy + h / 2 - r, 0],
    [cx - w / 2 + r, cy + h / 2 - r, Math.PI / 2],
    [cx - w / 2 + r, cy - h / 2 + r, Math.PI],
    [cx + w / 2 - r, cy - h / 2 + r, (3 * Math.PI) / 2],
  ];
  for (const [x, y, a0] of corners) {
    for (let i = 0; i <= seg; i++) {
      const a = a0 + (i / seg) * (Math.PI / 2);
      pts.push([x + Math.cos(a) * r, y + Math.sin(a) * r]);
    }
  }
  return pts;
}

export function mix(a: string, b: string, t: number): string {
  const A = hexToRgb(a);
  const B = hexToRgb(b);
  const c = (i: number) => Math.round(A[i]! + (B[i]! - A[i]!) * Math.max(0, Math.min(1, t)));
  return `#${[c(0), c(1), c(2)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/** Red (−1) … grey (0) … green (+1). */
export function biasColor(b: number): string {
  return b >= 0 ? mix("#8A94A6", "#34D399", Math.min(1, b / 0.6)) : mix("#8A94A6", "#FF5A5F", Math.min(1, -b / 0.6));
}

// ── Geometry ────────────────────────────────────────────────────────────────

export interface Face {
  kind: "face";
  pts: V3[];
  color: string;
  id?: string;
  opacity?: number;
  /** Skip lighting (emissive). */
  flat?: boolean;
  /** Draw order layer: 0 = ground (always first), 1 = everything else. */
  layer?: number;
  /** Shapes with the same group (a character) are sorted as one object. */
  group?: string;
  /** Pulls a part forward within its group (face details over the face). */
  bias?: number;
}
export interface Sphere {
  kind: "sphere";
  c: V3;
  r: number;
  color: string;
  id?: string;
  glow?: number;
  /** < 1 for see-through auras. */
  opacity?: number;
  group?: string;
  bias?: number;
}
export interface Beam {
  kind: "beam";
  a: V3;
  b: V3;
  color: string;
  width: number;
  opacity?: number;
}
export interface Label {
  kind: "label";
  p: V3;
  text: string;
  color: string;
  size: number;
  id?: string;
  /** Hide when farther than this many pixels-per-unit threshold. */
  minScale?: number;
  /** Font family (a font loaded in app/_layout.tsx); default Inter bold. */
  font?: string;
  weight?: string;
  /** Outline color (drawn under the fill) so a name reads on any background. */
  outline?: string;
  letterSpacing?: number;
  /** Largest on-screen size in px (default 12). */
  maxPx?: number;
  /** Which end of the text sits at p (default middle). */
  anchor?: "start" | "middle" | "end";
}
/** A ticker's logo badge (Bot World watchlist): a disc that always faces the camera. */
export interface Icon {
  kind: "icon";
  p: V3;
  /** Radius in world units. */
  r: number;
  ticker: string;
  /** Ring around the badge (state: searching, trading, open trade). */
  ring: string;
  glow?: number;
  id?: string;
  minScale?: number;
}
export type Shape = Face | Sphere | Beam | Label | Icon;

const LIGHT: V3 = normalize([-0.45, 0.85, -0.35]);

function normalize(v: V3): V3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
function sub(a: V3, b: V3): V3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function cross(a: V3, b: V3): V3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/** Lambert brightness for a face, 0.45–1. */
export function brightness(pts: V3[]): number {
  if (pts.length < 3) return 1;
  const n = normalize(cross(sub(pts[1]!, pts[0]!), sub(pts[2]!, pts[0]!)));
  const d = Math.abs(n[0] * LIGHT[0] + n[1] * LIGHT[1] + n[2] * LIGHT[2]);
  return 0.62 + 0.48 * d;
}

/** Ring of points around a vertical axis. */
function ring(c: V3, r: number, y: number, sides: number, rot = 0): V3[] {
  return Array.from({ length: sides }, (_, i) => {
    const a = rot + (i / sides) * Math.PI * 2;
    return [c[0] + Math.cos(a) * r, y, c[2] + Math.sin(a) * r] as V3;
  });
}

/** Vertical prism (cylinder when sides is high) standing on c. */
export function prism(c: V3, r: number, h: number, sides: number, color: string, id?: string, topColor?: string): Face[] {
  const bot = ring(c, r, c[1], sides);
  const top = ring(c, r, c[1] + h, sides);
  const faces: Face[] = [];
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    faces.push({ kind: "face", pts: [bot[i]!, bot[j]!, top[j]!, top[i]!], color, id });
  }
  faces.push({ kind: "face", pts: top, color: topColor ?? color, id });
  return faces;
}

/** Tapered prism (r0 at the bottom, r1 at the top) — towers, spires. */
export function frustum(c: V3, r0: number, r1: number, h: number, sides: number, color: string, id?: string, capTop = true): Face[] {
  const bot = ring(c, r0, c[1], sides, Math.PI / sides);
  const top = ring(c, r1, c[1] + h, sides, Math.PI / sides);
  const faces: Face[] = [];
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    faces.push({ kind: "face", pts: [bot[i]!, bot[j]!, top[j]!, top[i]!], color, id });
  }
  if (capTop && r1 > 0.001) faces.push({ kind: "face", pts: top, color, id });
  return faces;
}

/** Box standing on c (w along x, d along z). */
export function box(c: V3, w: number, h: number, d: number, color: string, id?: string): Face[] {
  const [x, y, z] = c;
  const X0 = x - w / 2, X1 = x + w / 2, Z0 = z - d / 2, Z1 = z + d / 2, Y1 = y + h;
  const v = (a: number, b: number, cc: number): V3 => [a, b, cc];
  return [
    { kind: "face", pts: [v(X0, y, Z0), v(X1, y, Z0), v(X1, Y1, Z0), v(X0, Y1, Z0)], color, id },
    { kind: "face", pts: [v(X0, y, Z1), v(X1, y, Z1), v(X1, Y1, Z1), v(X0, Y1, Z1)], color, id },
    { kind: "face", pts: [v(X0, y, Z0), v(X0, y, Z1), v(X0, Y1, Z1), v(X0, Y1, Z0)], color, id },
    { kind: "face", pts: [v(X1, y, Z0), v(X1, y, Z1), v(X1, Y1, Z1), v(X1, Y1, Z0)], color, id },
    { kind: "face", pts: [v(X0, Y1, Z0), v(X1, Y1, Z0), v(X1, Y1, Z1), v(X0, Y1, Z1)], color, id },
  ];
}

/** Octahedron crystal centered on c (stretch > 1 makes it taller). */
export function crystal(c: V3, r: number, color: string, id?: string, stretch = 1.5, spin = 0): Face[] {
  const top: V3 = [c[0], c[1] + r * stretch, c[2]];
  const bot: V3 = [c[0], c[1] - r * stretch, c[2]];
  const mid = ring(c, r, c[1], 4, spin);
  const faces: Face[] = [];
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    faces.push({ kind: "face", pts: [mid[i]!, mid[j]!, top], color, id });
    faces.push({ kind: "face", pts: [mid[j]!, mid[i]!, bot], color, id });
  }
  return faces;
}

/** Flat polygon on the ground plane (y) as a fan of wedges, colored per wedge. */
export function groundDisk(c: V3, r: number, sides: number, colorAt: (angle: number) => string): Face[] {
  const pts = ring(c, r, c[1], sides);
  return pts.map((p, i) => {
    const q = pts[(i + 1) % sides]!;
    const a = ((i + 0.5) / sides) * Math.PI * 2;
    return { kind: "face" as const, pts: [c, p, q], color: colorAt(a) };
  });
}

// ── Render list ─────────────────────────────────────────────────────────────

export type DrawItem =
  | { kind: "poly"; z: number; layer: number; points: string; fill: string; opacity: number; id?: string }
  | { kind: "circle"; z: number; layer: number; x: number; y: number; r: number; fill: string; glow: number; opacity: number; id?: string }
  | { kind: "line"; z: number; layer: number; x1: number; y1: number; x2: number; y2: number; stroke: string; width: number; opacity: number }
  | { kind: "text"; z: number; layer: number; x: number; y: number; text: string; fill: string; size: number; id?: string; font?: string; weight?: string; outline?: string; letterSpacing?: number; anchor?: "start" | "middle" | "end" }
  | { kind: "icon"; z: number; layer: number; x: number; y: number; r: number; ticker: string; ring: string; glow: number; id?: string };

/**
 * Projects, lights and depth-sorts shapes (by layer, then farthest first).
 * Fog blends far faces toward the sky color for depth.
 */
/** Night: 0 = full day … 1 = deep night. Lit surfaces (flat faces, glowing spheres) keep their color. */
const NIGHT_BLUE: [number, number, number] = [18, 28, 64];
function darken(color: string, night: number, k = 1): string {
  if (!color.startsWith("#")) return color;
  const [r, g, b] = hexToRgb(color);
  const dim = k * (1 - 0.66 * night);
  const c = (v: number, i: number) => Math.round(Math.max(0, Math.min(255, v * dim + (NIGHT_BLUE[i]! - v * dim) * 0.28 * night)));
  return `rgb(${c(r, 0)},${c(g, 1)},${c(b, 2)})`;
}

export function buildDrawList(shapes: Shape[], cam: Camera, fog?: { color: string; near: number; far: number }, night = 0): DrawItem[] {
  const out: Array<DrawItem & { group?: string; bias?: number }> = [];
  for (const sh of shapes) {
    if (sh.kind === "face") {
      const pr = sh.pts.map((p) => project(p, cam));
      if (pr.some((p) => p.z < 0.5)) continue;
      const z = pr.reduce((s, p) => s + p.z, 0) / pr.length;
      const fogT = fog ? (z - fog.near) / (fog.far - fog.near) : 0;
      const fill = !sh.color.startsWith("#")
        ? sh.color
        : night > 0 && !sh.flat
          ? shade(darken(sh.color, night, brightness(sh.pts)).replace(/^rgb\((\d+),(\d+),(\d+)\)$/, (_m, r, g, b) => `#${[r, g, b].map((v: string) => Number(v).toString(16).padStart(2, "0")).join("")}`), 1, fog ? { color: fog.color, t: fogT * 0.6 } : undefined)
          : shade(sh.color, sh.flat ? 1 : brightness(sh.pts), fog ? { color: fog.color, t: fogT * 0.6 } : undefined);
      out.push({ kind: "poly", z, layer: sh.layer ?? 1, points: pr.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" "), fill, opacity: sh.opacity ?? 1, id: sh.id, group: sh.group, bias: sh.bias });
    } else if (sh.kind === "sphere") {
      const p = project(sh.c, cam);
      if (p.z < 0.5) continue;
      out.push({ kind: "circle", layer: 1, z: p.z - sh.r * 0.5, x: p.x, y: p.y, r: Math.max(1.5, sh.r * p.s), fill: night > 0 && !(sh.glow && sh.glow > 0) ? darken(sh.color, night) : sh.color, glow: sh.glow ?? 0, opacity: sh.opacity ?? 1, id: sh.id, group: sh.group, bias: sh.bias });
    } else if (sh.kind === "beam") {
      const a = project(sh.a, cam);
      const b = project(sh.b, cam);
      if (a.z < 0.5 || b.z < 0.5) continue;
      out.push({ kind: "line", layer: 1, z: Math.max(a.z, b.z), x1: a.x, y1: a.y, x2: b.x, y2: b.y, stroke: night > 0 ? darken(sh.color, night) : sh.color, width: sh.width * ((a.s + b.s) / 2) * 0.05, opacity: sh.opacity ?? 0.7 });
    } else if (sh.kind === "icon") {
      const p = project(sh.p, cam);
      if (p.z < 0.5 || (sh.minScale !== undefined && p.s < sh.minScale)) continue;
      out.push({ kind: "icon", layer: 1, z: p.z, x: p.x, y: p.y, r: Math.max(5, Math.min(26, sh.r * p.s)), ticker: sh.ticker, ring: sh.ring, glow: sh.glow ?? 0, id: sh.id });
    } else {
      const p = project(sh.p, cam);
      if (p.z < 0.5 || (sh.minScale !== undefined && p.s < sh.minScale)) continue;
      // Labels always draw on top of what's behind them at the same spot.
      out.push({ kind: "text", layer: 2, z: p.z, x: p.x, y: p.y, text: sh.text, fill: sh.color, size: Math.max(7, Math.min(sh.maxPx ?? 12, sh.size * p.s * 0.04)), id: sh.id, font: sh.font, weight: sh.weight, outline: sh.outline, letterSpacing: sh.letterSpacing, anchor: sh.anchor });
    }
  }
  // Grouped shapes (characters) sort as one object at their mean depth; inside
  // a group, parts sort by their own depth minus their bias.
  const sums = new Map<string, { s: number; n: number }>();
  for (const it of out) {
    if (!it.group) continue;
    const g = sums.get(it.group) ?? { s: 0, n: 0 };
    g.s += it.z;
    g.n += 1;
    sums.set(it.group, g);
  }
  for (const it of out) {
    if (!it.group) continue;
    const g = sums.get(it.group)!;
    it.z = g.s / g.n + (it.z - (it.bias ?? 0)) * 0.001;
  }
  // Ground first, then objects back-to-front, then labels on top.
  return out.sort((a, b) => a.layer - b.layer || b.z - a.z);
}

/**
 * Where something is in the world: the middle of the box around every shape
 * tagged with this id, and how big that box is. Null if nothing has the id.
 * Used to fly the camera to whatever was tapped.
 */
export function focusOf(shapes: Shape[], id: string): { c: V3; size: number } | null {
  let lo: V3 | null = null;
  let hi: V3 | null = null;
  const add = (p: V3, r = 0) => {
    if (!lo || !hi) {
      lo = [p[0] - r, p[1] - r, p[2] - r];
      hi = [p[0] + r, p[1] + r, p[2] + r];
      return;
    }
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k]!, p[k]! - r);
      hi[k] = Math.max(hi[k]!, p[k]! + r);
    }
  };
  for (const sh of shapes) {
    if (!("id" in sh) || sh.id !== id) continue;
    if (sh.kind === "face") for (const p of sh.pts) add(p);
    else if (sh.kind === "sphere") add(sh.c, sh.r);
    else if (sh.kind === "icon") add(sh.p, sh.r);
    else if (sh.kind === "label") add(sh.p);
  }
  if (!lo || !hi) return null;
  const a = lo as V3;
  const b = hi as V3;
  return {
    c: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2],
    size: Math.max(b[0] - a[0], b[1] - a[1], b[2] - a[2]),
  };
}
