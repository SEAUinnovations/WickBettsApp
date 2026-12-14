// The free plain bot every member gets: rounded head, simple eyes and mouth,
// a plain top. Members pick two colors from a short palette, and that's all.
// Anything beyond two colors comes from an ASHHEAD the member holds.

export const PLAIN_PALETTE = [
  { key: "white", hex: "#F4F4F5" },
  { key: "grey", hex: "#9CA3AF" },
  { key: "black", hex: "#18181B" },
  { key: "red", hex: "#DC2626" },
  { key: "orange", hex: "#F97316" },
  { key: "yellow", hex: "#FACC15" },
  { key: "green", hex: "#22C55E" },
  { key: "blue", hex: "#3B82F6" },
  { key: "purple", hex: "#8B5CF6" },
  { key: "pink", hex: "#EC4899" },
] as const;

export const DEFAULT_LOOK = { head: "orange", top: "black" } as const;

const KEYS = new Set<string>(PLAIN_PALETTE.map((c) => c.key));
export const isPaletteColor = (v: unknown): v is string => typeof v === "string" && KEYS.has(v);
