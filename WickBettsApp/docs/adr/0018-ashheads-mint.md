# 0018: ASHHEADS mint and plain bot looks

Status: built, not launched. Minting stays closed until the settings below are
filled in and `ASHHEAD_SALES_OPEN=true`. Plan: Claude Doc "ASHHEAD mint and
bot looks plan". Code: `artifacts/api-server/src/services/ashheads/`,
`routes/ashheads.ts`, app `app/ashheads/`, `components/ashheads/`, layer art
in `artifacts/api-server/assets/ashheads/` (built by
`scripts/ashheads/prepare-layers.py`). Migration `0046_ashheads`.

## Decisions

1. **Free bots are plain.** Every member bot is a rounded head, simple eyes
   and mouth and a plain top, in two colors from a 10-color palette
   (`plainLook.ts`, saved on `member_profiles`). Nothing else is sold or
   unlocked in the app. Looks never change how a bot trades.
2. **Every ASHHEAD is an NFT.** Season one: up to 3,333 Metaplex Core assets
   on Solana in one collection with a 5% Royalties plugin (enforced by Core).
   Random $50 (rolled by rarity, hidden until minted) or custom $250 (every
   layer picked; an exact combination can exist once). Rare layers have their
   own caps (suits 60, VV chain 120, and so on; see the manifest).
3. **SOL only, website only.** No cards, no Stripe, no other tokens. Prices
   are dollars converted to SOL at the live rate (Coinbase, then Kraken).
   A wallet that's short gets a "Get SOL" step with links to buy in the
   wallet app or an exchange, and the pick is held 30 minutes. WickBetts never
   sells crypto. The phone apps never sell or link to the sale; they only
   show ASHHEADS a member holds.
4. **Pay and mint in one transaction.** The server builds a single legacy
   transaction: buyer → treasury SOL transfer + Core `CreateV1` into the
   buyer's wallet. The asset key and the mint authority sign on the server;
   the buyer's wallet signs last. The server only accepts back the exact
   message it signed, then checks on chain that the treasury received at
   least the quoted lamports and that the buyer owns the asset. Nobody can
   pay without receiving, or receive without paying.
5. **Keys.** The server stores only the treasury's public address. The mint
   authority is a separate hot wallet holding a little SOL for rent and
   storage; startup fails if it equals the treasury or if any wallet setting
   is malformed. Asset keys are generated per build and never stored.
6. **No SDK at runtime.** Transactions and the two Core instructions are
   hand-built (`solanaTx.ts`); tests check the bytes against Metaplex's own
   builders (dev dependencies only) and round-trip through web3.js, the
   path browser wallets use.
7. **Metadata is served by the API** (`/api/ashheads/meta/<asset>.json`)
   and returns 404 until minted, so a random ASHHEAD can't be previewed and
   abandoned. Media (2048 px image with and without background, GLB, VRM)
   is built after the mint and stored locally (Railway volume) or on Arweave
   via Irys (`ASHHEAD_STORAGE=arweave`, paid from the mint authority).
8. **3D.** The art is flat, so the GLB is a cutout of the character with the
   original art on both faces; the VRM adds a VRM 1.0 humanoid skeleton
   (hips, spine, chest, neck, head drive the mesh; limb bones exist so avatar
   apps accept it). Both pass the Khronos glTF validator.
9. **Holders.** A member links a wallet by signing a message (the paying
   wallet is linked automatically). Holdings are read from the chain
   (`getProgramAccounts` filtered by owner + collection, with a fallback to
   our records), so marketplace buys count and an ASHHEAD that leaves the
   wallet drops off the bot.
10. **Not an investment.** No profit share, revenue share, yield or trading
    perks. Holders get commercial rights to their own character under the
    holder license (`/api/ashheads/license`, draft pending a lawyer's review).

## Launch checklist

1. Devnet: set `SOLANA_RPC_URL` to a devnet endpoint, fund a new mint
   authority wallet, set the treasury and `ASHHEAD_PUBLIC_API_URL`, then
   `POST /api/ashheads/admin/collection` and set `ASHHEAD_COLLECTION_ADDRESS`
   from its answer. Open sales and run test mints with Phantom and Solflare,
   including one from an empty wallet (the Get SOL path).
2. Storage: mount a Railway volume at `/data` or switch to Arweave.
3. Lawyer: holder license and launch wording. Trademark search on RAW,
   Buds R Us and PMF.
4. Mainnet: new collection on mainnet, real treasury (hardware wallet or
   multisig), paid RPC endpoint, then `ASHHEAD_SALES_OPEN=true`.

## Not done here

- A sculpted 3D head (the GLB/VRM are faithful cutouts of the 2D art).
- Showing a member's ASHHEAD inside the admin Bot World scene (admin side is
  unchanged by design).
