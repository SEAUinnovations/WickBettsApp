#!/usr/bin/env python3
"""Prepare the ASHHEADS layer library for the API server.

Usage: python3 scripts/ashheads/prepare-layers.py <ASHHEADS source folder> <output dir> [--manifest-only]

Source: the original 3000x3000 layer folders (HEAD, EYES, BACKGROUND, ...).
Output (committed to the repo, served by /api/ashheads/layers):
  full/<slot>/<key>.png|jpg  2048x2048, what the minted image is composited from
  preview/<slot>/<key>.webp  512x512, stacked in the app's live builder
  thumb/<slot>/<key>.webp    the trait cropped to its own pixels, 160px, for pickers
  manifest.json              slots, draw order, options, rarity weights, supply caps
"""
import json, os, re, sys
from PIL import Image

SRC, OUT = sys.argv[1], sys.argv[2]
MANIFEST_ONLY = "--manifest-only" in sys.argv
FULL, PREVIEW, THUMB = 2048, 512, 160

# Rarity tiers -> random-roll weights.
W = {"common": 10, "uncommon": 5, "rare": 2, "legendary": 1}

# slot key, label, source folders, optional, draw order is list order.
SLOTS = [
    ("background", "Background", ["BACKGROUND"], False),
    ("body", "Body", ["BODY", "SleepyBody"], False),
    ("outfit", "Outfit", ["HOODIE", "BUBBLE COAT", "SUITS", "PEA COAT"], True),
    ("scarf", "Scarf", ["SCARF"], True),
    ("chain", "Chain", ["CHAINS"], True),
    ("head", "Head", ["HEAD"], False),
    ("eyes", "Eyes", ["EYES"], False),
    ("lids", "Eyelids", ["EYE LIDS"], True),
    ("nose", "Nose", ["NOSE"], True),
    ("lips", "Lips", ["LIPS"], False),
    ("bandana", "Bandana", ["Bandana"], True),
]

# Files that are a scarf baked onto a plain body: body + scarf already covers them.
SKIP = {"BrownPMFScarfBlack.png", "BrownPMFScarfPolka.png", "RedPMFScarfBlack.png", "WhitePMFScarfBlack.png", "PurpNose.png"}
# Pea coats that already include a scarf.
COAT_WITH_SCARF = {"BrownPMFScarfBrownPCoat.png", "PMFScarfBrownPCoat.png", "RedPMFScarfBlackPCoat.png", "WhitePMFScarfBlackPCoat.png"}
# Rarity overrides (default common) and hard supply caps for the first season.
RARITY = {
    "SUITS": ("legendary", 60), "AshHeadVVChain.png": ("legendary", 120), "AshHeadChain.png": ("rare", 300),
    "AshHead#19.png": ("rare", 150), "AshHead#20.png": ("rare", 150), "SPACERAWhoodie.png": ("rare", 150),
    "BUBBLE COAT": ("uncommon", None), "PEA COAT": ("uncommon", None), "BlackDIAMOND.png": ("uncommon", None), "RedDIAMOND.png": ("uncommon", None),
    "DiamondGrillRedLip.png": ("rare", 200), "StonedEyes.png": ("uncommon", None), "WateryRedEyes.png": ("uncommon", None),
    "BudsRUsSleepy.png": ("rare", 150), "BudsRUsSleepy2.png": ("rare", 150), "PolkaBody.png": ("uncommon", None), "RedPolkaBody.png": ("uncommon", None),
}
# Chance of "none" for optional slots, as a weight next to the options' total.
NONE_SHARE = {"outfit": 0.35, "scarf": 0.8, "chain": 0.75, "lids": 0.5, "nose": 0.3, "bandana": 0.85}


def slug(name: str) -> str:
    base = os.path.splitext(name)[0].replace("$", "s").replace("#", "-")
    base = re.sub(r"([a-z0-9])([A-Z])", r"\1-\2", base)
    base = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1-\2", base)
    return re.sub(r"[^a-z0-9]+", "-", base.lower()).strip("-")


def pretty(name: str) -> str:
    base = os.path.splitext(name)[0].replace("$", "S").replace("#", " #")
    base = re.sub(r"([a-z])([A-Z])", r"\1 \2", base)
    base = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", base)
    base = base.replace("W A", "W/ A").replace(" Wpocket", " w/ Pocket").replace("Wpocket", " w/ Pocket")
    base = base.replace("P Bubble", "Bubble").replace("P Coat", "Pea Coat").replace("PCoat", "Pea Coat")
    return re.sub(r"\s+", " ", base).strip()


NAME_OVERRIDES = {
    "BlackBodyWA$HWOODS.png": "Black Body A$HWOODS", "GreenBodyWA$HWOODS.png": "Green Body A$HWOODS", "WhiteBodyWA$HWOODS.png": "White Body A$HWOODS",
    "BlackRAWhoodie.png": "Black RAW Hoodie", "BrownRAWhoodie.png": "Brown RAW Hoodie", "PurpleRAWhoodie.png": "Purple RAW Hoodie",
    "RedRAWHoodie.png": "Red RAW Hoodie", "SPACERAWhoodie.png": "Space RAW Hoodie", "BlackDIAMOND.png": "Black Diamond Hoodie",
    "RedDIAMOND.png": "Red Diamond Hoodie", "BlackZA.png": "Black ZA Hoodie", "PinkGetMeLit.png": "Pink Get Me Lit Hoodie",
    "PurpleGetMeLit.png": "Purple Get Me Lit Hoodie", "RedGetMeLit.png": "Red Get Me Lit Hoodie",
    "AshHeadChain.png": "Ashhead Chain", "AshHeadVVChain.png": "Ashhead VV Chain",
    "BudsRUsSleepy.png": "Buds R Us Shirt", "BudsRUsSleepy2.png": "Buds R Us Shirt 2",
    "BrownPMFScarfBrownPCoat.png": "Brown Pea Coat + Brown PMF Scarf", "PMFScarfBrownPCoat.png": "Brown Pea Coat + White PMF Scarf",
    "RedPMFScarfBlackPCoat.png": "Black Pea Coat + Red PMF Scarf", "WhitePMFScarfBlackPCoat.png": "Black Pea Coat + White PMF Scarf",
    "BlackPCoat.png": "Black Pea Coat", "BrownPCoat.png": "Brown Pea Coat", "CherryPieNose#2.png": "Cherry Pie Nose",
    "PurpNose#2.png": "Purp Nose", "ZaNose#1.png": "Za Nose", "ZaNose#3.png": "Za Nose 2",
    "PinkLipPlane.png": "Pink Lips", "RedLipPlane.png": "Red Lips", "RedLipGolds.png": "Red Lips Golds", "RedLipOutline.png": "Red Lips Outline",
    "RedLipPaper.png": "Red Lips Paper", "RedLipBlunt.png": "Red Lips Blunt", "TongueRedLip.png": "Red Lips Tongue",
    "DiamondGrillRedLip.png": "Red Lips Diamond Grill", "DoughnutLip.png": "Doughnut Lips", "NoSnitchinLip.png": "No Snitchin Lips", "WeedLip.png": "Weed Lips",
    "BlackRedSuit.png": "Black and Red Suit", "GreyWhiteSuit.png": "Grey and White Suit",
}


def save_variants(src_path: str, slot: str, key: str, is_bg: bool):
    im = Image.open(src_path).convert("RGB" if is_bg else "RGBA")
    if im.size != (3000, 3000):
        raise SystemExit(f"{src_path}: expected 3000x3000, got {im.size}")
    for d in ("full", "preview", "thumb"):
        os.makedirs(os.path.join(OUT, d, slot), exist_ok=True)
    full = im.resize((FULL, FULL), Image.LANCZOS)
    if is_bg:
        full.save(os.path.join(OUT, "full", slot, key + ".jpg"), quality=86, optimize=True, progressive=True)
    else:
        full.quantize(colors=256, method=Image.FASTOCTREE, dither=Image.FLOYDSTEINBERG).save(os.path.join(OUT, "full", slot, key + ".png"), optimize=True)
    prev = im.resize((PREVIEW, PREVIEW), Image.LANCZOS)
    prev.save(os.path.join(OUT, "preview", slot, key + ".webp"), quality=80, method=6)
    crop = im if is_bg else im.crop(im.getchannel("A").getbbox() or (0, 0, 3000, 3000))
    crop.thumbnail((THUMB, THUMB), Image.LANCZOS)
    crop.save(os.path.join(OUT, "thumb", slot, key + ".webp"), quality=80, method=6)


manifest = {"version": 1, "canvas": FULL, "slots": []}
for slot, label, folders, optional in SLOTS:
    options = []
    for folder in folders:
        d = os.path.join(SRC, folder)
        names = sorted((n for n in os.listdir(d) if n.lower().endswith(".png") and n not in SKIP),
                       key=lambda n: [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", n)])
        for n in names:
            key = slug(n)
            tier, cap = RARITY.get(n) or RARITY.get(folder) or ("common", None)
            opt = {"key": key, "name": NAME_OVERRIDES.get(n) or pretty(n), "rarity": tier, "weight": W[tier]}
            if cap:
                opt["maxSupply"] = cap
            if slot == "body":
                opt["kind"] = "shirt" if folder == "SleepyBody" else "body"
                if folder == "SleepyBody" and n not in NAME_OVERRIDES:
                    opt["name"] = pretty(n).replace("Sleepy", "Shirt")
            if slot == "outfit":
                opt["kind"] = {"HOODIE": "hoodie", "BUBBLE COAT": "bubble-coat", "SUITS": "suit", "PEA COAT": "pea-coat"}[folder]
                if n in COAT_WITH_SCARF:
                    opt["hasScarf"] = True
            if slot == "head":
                opt["name"] = "Ashhead " + n.split("#")[1].split(".")[0]
            if slot == "background":
                opt["name"] = "Background " + n.split("#")[1].split(".")[0]
            if not MANIFEST_ONLY:
                save_variants(os.path.join(d, n), slot, key, slot == "background")
            options.append(opt)
    keys = [o["key"] for o in options]
    assert len(keys) == len(set(keys)), f"duplicate keys in {slot}"
    total = sum(o["weight"] for o in options)
    entry = {"key": slot, "label": label, "optional": optional, "options": options}
    if optional:
        share = NONE_SHARE[slot]
        entry["noneWeight"] = round(total * share / (1 - share), 2)
    manifest["slots"].append(entry)
    print(f"{slot:11s} {len(options):3d} options")

with open(os.path.join(OUT, "manifest.json"), "w") as f:
    json.dump(manifest, f, indent=2)
    f.write("\n")
