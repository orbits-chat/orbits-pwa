#!/usr/bin/env python3
"""Makes every app icon from branding/<flavor>/source.png (1024 px). Needs Pillow. Run after changing a source:

    python3 scripts/make-icons.py

Writes, per flavor (prod, stg, dev):
  branding/<flavor>/icon-1024.png   the source as is: each flavor is an opaque tile (prod dark, stg and dev white),
                                    which stays visible on dark and light docks alike
  branding/<flavor>/web/*           PWA icons, copied into the build by vite.config.ts (ORBITS_FLAVOR)
  desktop/icons/<flavor>/*          desktop app icons (desktop/build.mjs); icon-mac-1024.png in the macOS shape
and public/icons/* from prod (the default web build), desktop/icons/tray-template.png (macOS menu bar).
"""
from pathlib import Path

import math

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
FLAVORS = ['prod', 'stg', 'dev']


def macos_tile(img: Image.Image) -> Image.Image:
    """The macOS app icon shape (Big Sur and later): the art in an 824 px rounded square on a 1024 px canvas,
    with continuous corners (a superellipse, not circular arcs) and a soft shadow underneath, as Apple's
    template has."""
    size, tile, ss = 1024, 824, 4  # supersampled 4x for smooth edges
    half = tile * ss / 2
    pts = []
    for i in range(2048):
        t = 2 * math.pi * i / 2048
        c, s_ = math.cos(t), math.sin(t)
        x = half * math.copysign(abs(c) ** (2 / 5), c)  # |x|^5 + |y|^5 = 1
        y = half * math.copysign(abs(s_) ** (2 / 5), s_)
        pts.append((size * ss / 2 + x, size * ss / 2 + y))
    big = Image.new('L', (size * ss, size * ss), 0)
    ImageDraw.Draw(big).polygon(pts, fill=255)
    mask = big.resize((size, size), Image.LANCZOS)
    art = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    off = (size - tile) // 2
    art.paste(img.resize((tile, tile), Image.LANCZOS), (off, off))
    art.putalpha(mask)
    shadow = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    shadow.putalpha(mask.point(lambda v: v * 0.3))
    shadow = shadow.transform(shadow.size, Image.AFFINE, (1, 0, 0, 0, 1, -12)).filter(ImageFilter.GaussianBlur(14))
    out = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    out.alpha_composite(shadow)
    out.alpha_composite(art)
    return out


def on_background(img: Image.Image, size: int, scale: float, bg) -> Image.Image:
    """The icon scaled into an opaque square (maskable and Apple touch icons have no transparency)."""
    out = Image.new('RGBA', (size, size), bg)
    inner = round(size * scale)
    out.alpha_composite(img.resize((inner, inner), Image.LANCZOS), ((size - inner) // 2, (size - inner) // 2))
    return out.convert('RGB')


def silhouette(prod: Image.Image, size: int) -> Image.Image:
    """White planet on transparent, from the bright shape of the prod icon (notification badge, menu bar)."""
    lum = prod.convert('L')
    alpha = lum.point(lambda v: 0 if v < 120 else 255 if v > 200 else round((v - 120) * 255 / 80))
    white = Image.new('RGBA', prod.size, (255, 255, 255, 0))
    white.putalpha(alpha)
    bbox = alpha.getbbox()
    shape = white.crop(bbox)
    side = max(shape.size)
    sq = Image.new('RGBA', (side, side), (255, 255, 255, 0))
    sq.alpha_composite(shape, ((side - shape.width) // 2, (side - shape.height) // 2))
    pad = round(side * 0.06)
    framed = Image.new('RGBA', (side + 2 * pad, side + 2 * pad), (255, 255, 255, 0))
    framed.alpha_composite(sq, (pad, pad))
    return framed.resize((size, size), Image.LANCZOS)


def save(img: Image.Image, path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, optimize=True)


def main():
    prod_source = Image.open(ROOT / 'branding/prod/source.png').convert('RGBA')
    for flavor in FLAVORS:
        src = Image.open(ROOT / f'branding/{flavor}/source.png').convert('RGBA')
        icon = src
        save(icon, ROOT / f'branding/{flavor}/icon-1024.png')
        bg = (0, 0, 0, 255)  # unused: every source fills its square
        web = ROOT / f'branding/{flavor}/web'
        save(icon.resize((192, 192), Image.LANCZOS), web / 'icon-192.png')
        save(icon.resize((512, 512), Image.LANCZOS), web / 'icon-512.png')
        save(icon.resize((64, 64), Image.LANCZOS), web / 'favicon-64.png')
        save(on_background(icon, 512, 1.0, bg), web / 'maskable-512.png')  # full bleed: the art sits in the safe zone
        save(on_background(icon, 180, 1.0, bg), web / 'apple-touch-icon.png')
        save(silhouette(prod_source, 72), web / 'badge-72.png')
        desk = ROOT / f'desktop/icons/{flavor}'
        save(icon, desk / 'icon-1024.png')
        save(macos_tile(icon), desk / 'icon-mac-1024.png')
        save(icon.resize((192, 192), Image.LANCZOS), desk / 'icon-192.png')
        save(icon.resize((512, 512), Image.LANCZOS), desk / 'icon-512.png')  # Linux: hicolor stops at 512x512
    for f in (ROOT / 'branding/prod/web').iterdir():
        save(Image.open(f), ROOT / 'public/icons' / f.name)
    save(silhouette(prod_source, 36), ROOT / 'desktop/icons/tray-template.png')  # 18 pt at 2x
    print('icons written')


if __name__ == '__main__':
    main()
