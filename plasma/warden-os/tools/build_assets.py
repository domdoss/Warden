#!/usr/bin/env python3
"""Warden OS — shared asset builder.

Every stage (SDDM, Plymouth, KSplash) draws from the same palette, mark and
wordmark. Run this after changing anything in assets/ or the palette below.
"""
import subprocess
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
OUT = ROOT / "build"
OUT.mkdir(parents=True, exist_ok=True)

# ── palette (mirrors colorschemes/WardenRed.colors) ─────────────────────────
BG      = (10, 5, 6)
BG2     = (18, 10, 11)
BORDER  = (42, 15, 19)
FG      = (242, 233, 234)
DIM     = (138, 90, 95)
EMBER   = (255, 122, 69)
RED     = (255, 47, 60)
DEEPRED = (122, 20, 28)
SAND    = (217, 185, 138)

MONO_BOLD = "/usr/share/fonts/noto/NotoSansMono-Bold.ttf"
MONO_BLACK = "/usr/share/fonts/noto/NotoSansMono-Black.ttf"
MONO = "/usr/share/fonts/noto/NotoSansMono-Regular.ttf"


def svg_to_png(svg: Path, png: Path, size: int):
    subprocess.run(
        ["rsvg-convert", "-w", str(size), "-h", str(size), "-o", str(png), str(svg)],
        check=True,
    )


def spaced(draw, xy, text, font, fill, spacing):
    x, y = xy
    for ch in text:
        draw.text((x, y), ch, font=font, fill=fill)
        w = draw.textlength(ch, font=font)
        x += w + spacing


def spaced_width(draw, text, font, spacing):
    return sum(draw.textlength(c, font=font) + spacing for c in text) - spacing


def radial_glow(size, center, radius, color, strength=255):
    """Soft additive-ish glow layer (RGBA)."""
    w, h = size
    layer = Image.new("RGBA", size, (0, 0, 0, 0))
    px = layer.load()
    cx, cy = center
    import math
    for y in range(max(0, int(cy - radius)), min(h, int(cy + radius))):
        for x in range(max(0, int(cx - radius)), min(w, int(cx + radius))):
            d = math.hypot(x - cx, y - cy) / radius
            if d < 1.0:
                a = int(strength * (1 - d) ** 2)
                px[x, y] = (color[0], color[1], color[2], a)
    return layer


WALL_DIR = ASSETS / "wallpapers"
WALLS = {
    "gate": WALL_DIR / "warden-gate-1080p.png",
    "keep": WALL_DIR / "warden-keep-1080p.png",
    "nightwatch": WALL_DIR / "warden-nightwatch-1080p.png",
    "ramparts": WALL_DIR / "warden-ramparts-1080p.png",
}


def art_background(wall, w=1920, h=1080, dim=0.62, vignette=0.62, wordmark=True, mark=False):
    """Warden avatar wallpaper, dimmed + vignetted so UI on top stays readable."""
    src = Image.open(WALLS[wall]).convert("RGB")
    if src.size != (w, h):
        src = src.resize((w, h), Image.LANCZOS)
    img = Image.eval(src, lambda v: int(v * dim))

    # vignette: build a small radial mask and let PIL scale it up
    sw, sh = 96, 54
    mask = Image.new("L", (sw, sh), 0)
    mp = mask.load()
    import math
    for y in range(sh):
        for x in range(sw):
            nx = (x - sw / 2) / (sw / 2)
            ny = (y - sh / 2) / (sh / 2)
            d = min(1.0, math.hypot(nx, ny * 0.92))
            mp[x, y] = int(255 * vignette * (d ** 2.2))
    mask = mask.resize((w, h), Image.BILINEAR)
    dark = Image.new("RGB", (w, h), BG)
    img = Image.composite(dark, img, mask)

    d = ImageDraw.Draw(img, "RGBA")
    if wordmark:
        f_big = ImageFont.truetype(MONO_BLACK, 38)
        f_small = ImageFont.truetype(MONO, 14)
        spaced(d, (64, h - 132), "WARDEN OS", f_big, FG, 9)
        spaced(d, (66, h - 80), "AGENT CONTROL PLANE", f_small, (200, 90, 70), 4)
        d.rectangle([64, h - 56, 64 + 130, h - 54], fill=EMBER + (220,))

    if mark and (OUT / "mark-128.png").exists():
        m = Image.open(OUT / "mark-128.png").convert("RGBA")
        img.paste(m, (int(w / 2 - 64), int(h * 0.20)), m)

    d.rectangle([0, 0, w, 2], fill=BORDER + (255,))
    return img


def make_wordmark_png(path, size=34, text="WARDEN OS"):
    f = ImageFont.truetype(MONO_BLACK, size)
    tmp = Image.new("RGBA", (10, 10))
    d = ImageDraw.Draw(tmp)
    spacing = max(2, size // 4)
    w = int(spaced_width(d, text, f, spacing)) + 8
    h = int(size * 1.5)
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    spaced(d, (4, int(size * 0.15)), text, f, FG + (255,), spacing)
    img.save(path)


def make_tick(on: bool):
    """One progress tick for Plymouth — an ember bar when on, a dim slot when off."""
    img = Image.new("RGBA", (18, 10), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if on:
        d.rounded_rectangle([0, 0, 17, 9], radius=3, fill=EMBER + (255,))
    else:
        d.rounded_rectangle([0, 0, 17, 9], radius=3, fill=(42, 15, 19, 220),
                            outline=(58, 26, 31, 255), width=1)
    return img


def main():
    # mark at every size each stage needs
    for size in (32, 64, 128, 192, 256, 512, 1024):
        svg_to_png(ASSETS / "warden-mark.svg", OUT / f"mark-{size}.png", size)

    # Warden avatar wallpapers carry the login chain: nightwatch at SDDM,
    # gate at boot, keep for the splash. Dimmed + vignetted so the UI reads.
    art_background("nightwatch", dim=0.66, vignette=0.66).save(OUT / "sddm-bg.png")
    print("sddm-bg.png  (nightwatch)")
    # No baked wordmark on the Plymouth background: the script draws the
    # centered mark/wordmark itself, and a baked corner label gets cropped on
    # non-16:9 (square/4:3) boot screens.
    art_background("gate", dim=0.58, vignette=0.70, wordmark=False).save(OUT / "plymouth-bg.png")
    print("plymouth-bg.png  (gate, no baked wordmark)")
    art_background("keep", dim=0.58, vignette=0.70).save(OUT / "ksplash-bg.png")
    print("ksplash-bg.png  (keep)")
    art_background("nightwatch", dim=0.66, vignette=0.66).save(OUT / "boot-splash.bmp")
    print("boot-splash.bmp  (nightwatch)")

    make_wordmark_png(OUT / "wordmark.png")
    make_wordmark_png(OUT / "wordmark-small.png", 20, "AGENT CONTROL PLANE")
    make_tick(True).save(OUT / "tick-on.png")
    make_tick(False).save(OUT / "tick-off.png")
    print("wordmark + ticks")


if __name__ == "__main__":
    sys.exit(main())
