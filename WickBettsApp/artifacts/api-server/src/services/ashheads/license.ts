// ASHHEADS holder license, linked from every NFT's metadata and its VRM file.
// DRAFT: the plan calls for a lawyer to review this before mainnet launch.
// Bump HOLDER_LICENSE_VERSION whenever the text changes.

export const HOLDER_LICENSE_VERSION = "2026-12-draft-1";

const TERMS: Array<[string, string]> = [
  [
    "What you own",
    "When you hold an ASHHEAD NFT from the WickBetts ASHHEADS collection, you own that NFT. WickBetts keeps the copyright in the ASHHEADS art, the layer library and the WickBetts and ASHHEADS names and logos. This license gives you broad rights to use your own character.",
  ],
  [
    "Commercial rights to your character",
    "While you hold the NFT, you may use, copy, display and adapt the character it represents (its image and 3D model) in your own content, merchandise and products, worldwide, and keep everything you earn from them.",
  ],
  [
    "The rights follow the NFT",
    "These rights belong to whoever holds the NFT. If you sell or transfer it, the rights pass to the new holder and you must stop starting new uses. Products you made and sold while you held it may stay on sale until existing stock runs out.",
  ],
  [
    "What this doesn't cover",
    "Your character only: not the WickBetts or ASHHEADS names and logos, not other holders' characters, and not the layer library to make new characters. Don't suggest WickBetts endorses or makes your products. Don't use your character for hateful, violent, sexual or unlawful content.",
  ],
  [
    "What WickBetts may do",
    "You let WickBetts show every ASHHEAD, including yours, in the WickBetts apps, on its website and in its own content and marketing.",
  ],
  [
    "Not an investment",
    "ASHHEADS are characters and art. Holding one gives no share of WickBetts' profits or revenue, no yield, and no trading advantage: an ASHHEAD bot trades exactly like a plain bot. WickBetts makes no promise about any resale price. Resales pay a 5% royalty to WickBetts.",
  ],
  ["Changes", "WickBetts may update this license; the version below says which one applies. Updates won't take away the commercial rights in section 2 from the current holder."],
];

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const HOLDER_LICENSE_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ASHHEADS holder license</title>
<style>body{font:16px/1.55 system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;color:#18181b}h1{font-size:28px}h2{font-size:18px;margin-top:28px}.v{color:#71717a;font-size:14px}</style>
</head><body>
<h1>ASHHEADS holder license</h1>
${TERMS.map(([h, p], i) => `<h2>${i + 1}. ${esc(h)}</h2><p>${esc(p)}</p>`).join("\n")}
<p class="v">Version ${HOLDER_LICENSE_VERSION}</p>
</body></html>`;
