// ASHHEADS API (docs/adr/0018-ashheads-mint.md).
//
// Public: the catalog and layer art for the shop's live preview, NFT metadata
// (only once minted), stored files, and the holder license.
// Members: reserve → build → submit a SOL checkout (website only), the "Get
// SOL" hold, their ASHHEADS, linked wallets and the plain bot's two colors.
// Admin: settings check and creating the collection once.

import express, { Router, type NextFunction, type Request, type Response } from "express";
import path from "node:path";
import { eq } from "drizzle-orm";
import { db, ashheadsTable, memberProfilesTable } from "../lib/db.js";
import { requireAdmin, requireAuth } from "../middlewares/requireAuth.js";
import { rateLimit } from "../middlewares/rateLimit.js";
import { logger } from "../lib/logger.js";
import { assetsDir, SLOT_ORDER } from "../services/ashheads/catalog.js";
import { composeAshhead } from "../services/ashheads/compose.js";
import { config } from "../services/ashheads/config.js";
import { HOLDER_LICENSE_HTML, HOLDER_LICENSE_VERSION } from "../services/ashheads/license.js";
import {
  MintError,
  adminStatus,
  buildTransaction,
  cancel,
  collectionMetadata,
  createCollection,
  holdForSol,
  holdings,
  linkMessage,
  linkWallet,
  metadataFor,
  myAshheads,
  reserve,
  setDisplay,
  shopState,
  startSweeper,
  statusOf,
  submitSigned,
  unlinkWallet,
} from "../services/ashheads/mint.js";
import { DEFAULT_LOOK, PLAIN_PALETTE, isPaletteColor } from "../services/ashheads/plainLook.js";
import { readLocal } from "../services/ashheads/storage.js";
import { botTraitsFor } from "../services/ashheads/botLook.js";

const router = Router();
startSweeper();

const reserveLimit = rateLimit({ name: "ashhead_reserve", max: 20, windowMs: 10 * 60 * 1000 });
const buildLimit = rateLimit({ name: "ashhead_build", max: 30, windowMs: 10 * 60 * 1000 });

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res)
    .then((body) => {
      if (!res.headersSent) res.json(body);
    })
    .catch((e: unknown) => {
      if (e instanceof MintError) {
        res.status(e.status).json({ error: e.message, code: e.code });
        return;
      }
      logger.error({ err: e }, "[ashheads] request failed");
      next(e);
    });

const uid = (req: Request) => req.dbUser!.id;
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

// ── Public ──────────────────────────────────────────────────────────────────

router.get("/shop", wrap(() => shopState()));

/** Layer art for the live preview: /api/ashheads/layers/{preview|thumb}/<slot>/<key>.webp */
router.use(
  "/layers",
  (req: Request, res: Response, next: NextFunction) => {
    if (/^\/(preview|thumb)\/[a-z]+\/[a-z0-9-]+\.webp$/.test(req.path)) next();
    else res.status(404).end();
  },
  express.static(path.join(assetsDir()), { immutable: true, maxAge: "30d", fallthrough: false }),
);

router.get("/collection.json", (_req, res) => res.json(collectionMetadata()));

let collectionImage: Promise<Buffer> | null = null;
router.get(
  "/collection.jpg",
  wrap(async (_req, res) => {
    collectionImage ??= showcaseImage().catch((e) => {
      collectionImage = null;
      throw e;
    });
    res.type("image/jpeg").set("Cache-Control", "public, max-age=86400").send(await collectionImage);
    return undefined;
  }),
);

/** A fixed showcase character for the collection image, built once per process. */
async function showcaseImage(): Promise<Buffer> {
  const traits: Record<string, string | null> = { background: "bg-27", body: "black-body", outfit: "grey-white-suit", chain: "ash-head-vv-chain", head: "ash-head-20", eyes: "stoned-eyes", lips: "diamond-grill-red-lip", bandana: "red-bandana" };
  for (const s of SLOT_ORDER) traits[s] ??= null;
  return (await composeAshhead(traits)).image;
}

router.get(
  "/meta/:asset.json",
  wrap(async (req, res) => {
    const m = await metadataFor(String(req.params.asset));
    if (!m) return res.status(404).json({ error: "Not minted" });
    res.set("Cache-Control", "public, max-age=300");
    return m;
  }),
);

/** Preview of a minted ASHHEAD (used until its stored media exists). */
router.get(
  "/preview/:asset.webp",
  wrap(async (req, res) => {
    const [r] = await db.select().from(ashheadsTable).where(eq(ashheadsTable.assetAddress, String(req.params.asset))).limit(1);
    if (!r || r.status !== "minted") return res.status(404).end();
    const c = await composeAshhead(r.traits);
    res.type("image/webp").set("Cache-Control", "public, max-age=3600").send(c.preview);
    return undefined;
  }),
);

/** Files kept on this server's disk (ASHHEAD_STORAGE=local). Names carry a random token. */
router.get(
  "/files/:name",
  wrap(async (req, res) => {
    const name = String(req.params.name);
    const body = await readLocal(name);
    if (!body) return res.status(404).end();
    const ext = path.extname(name).slice(1);
    const type = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", glb: "model/gltf-binary", vrm: "model/gltf-binary" }[ext] ?? "application/octet-stream";
    res.type(type).set("Cache-Control", "public, max-age=31536000, immutable").set("Access-Control-Allow-Origin", "*").send(body);
    return undefined;
  }),
);

router.get("/license", (_req, res) => {
  res.type("html").send(HOLDER_LICENSE_HTML);
});

// ── Members ─────────────────────────────────────────────────────────────────

router.use(requireAuth);

router.get("/look", wrap(async (req) => {
  const [p] = await db.select({ head: memberProfilesTable.botHeadColor, top: memberProfilesTable.botTopColor }).from(memberProfilesTable).where(eq(memberProfilesTable.userId, uid(req))).limit(1);
  const h = await holdings(uid(req)).catch(() => null);
  const shown = h?.ashheads.find((a) => a.asset === h.display) ?? null;
  // Every ASHHEAD the member holds, as a Bot World character (displayed one first).
  const held = [...(h?.ashheads ?? [])].sort((a, b) => Number(b.asset === h?.display) - Number(a.asset === h?.display));
  const bots = await Promise.all(
    held.map(async (a) => ({ asset: a.asset, name: a.name, image: a.media?.preview ?? null, displayed: a.asset === h?.display, bot: await botTraitsFor(a.traits) })),
  );
  return {
    palette: PLAIN_PALETTE,
    plain: { head: p?.head ?? DEFAULT_LOOK.head, top: p?.top ?? DEFAULT_LOOK.top },
    ashhead: shown ? { asset: shown.asset, name: shown.name, traits: shown.traits, image: shown.media?.preview ?? null } : null,
    bots,
  };
}));

router.put(
  "/look",
  wrap(async (req, res) => {
    const head = req.body?.head;
    const top = req.body?.top;
    if (!isPaletteColor(head) || !isPaletteColor(top)) return res.status(400).json({ error: "Pick two colors from the palette" });
    await db
      .insert(memberProfilesTable)
      .values({ userId: uid(req), botHeadColor: head, botTopColor: top })
      .onConflictDoUpdate({ target: memberProfilesTable.userId, set: { botHeadColor: head, botTopColor: top, updatedAt: new Date() } });
    return { ok: true, plain: { head, top } };
  }),
);

router.get("/mine", wrap(async (req) => ({ checkouts: await myAshheads(uid(req)), holdings: await holdings(uid(req)) })));

router.post(
  "/reserve",
  reserveLimit,
  wrap(async (req) => {
    const kind = req.body?.kind === "custom" ? "custom" : req.body?.kind === "random" ? "random" : null;
    if (!kind) throw new MintError("Choose random or custom");
    return reserve(uid(req), kind, req.body?.traits);
  }),
);

router.get("/checkout/:id", wrap((req) => statusOf(uid(req), String(req.params.id))));
router.post("/checkout/:id/hold", wrap((req) => holdForSol(uid(req), String(req.params.id))));
router.post("/checkout/:id/cancel", wrap((req) => cancel(uid(req), String(req.params.id))));
router.post("/checkout/:id/build", buildLimit, wrap((req) => buildTransaction(uid(req), String(req.params.id), str(req.body?.wallet))));
router.post("/checkout/:id/submit", wrap((req) => submitSigned(uid(req), String(req.params.id), str(req.body?.transaction))));

router.get("/wallets/link-message", wrap(async (req) => {
  const address = str(req.query.address);
  const issuedAt = new Date().toISOString();
  return { address, issuedAt, message: linkMessage(uid(req), address, issuedAt) };
}));
router.post("/wallets/link", wrap((req) => linkWallet(uid(req), str(req.body?.address), str(req.body?.issuedAt), str(req.body?.signature))));
router.post("/wallets/unlink", wrap((req) => unlinkWallet(uid(req), str(req.body?.address))));
router.put("/display", wrap((req) => setDisplay(uid(req), str(req.body?.asset) || null)));

// ── Admin ───────────────────────────────────────────────────────────────────

router.get("/admin/status", requireAdmin, wrap(() => adminStatus()));
router.post("/admin/collection", requireAdmin, wrap(() => createCollection()));
router.get("/admin/license-version", requireAdmin, (_req, res) => res.json({ version: HOLDER_LICENSE_VERSION, url: `${config().publicApiUrl}/api/ashheads/license` }));

export default router;
