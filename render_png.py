#!/usr/bin/env python3
"""
Render whoops' colored terminal output to a PNG, entirely offline.

  python3 whoops.py --hr hr.csv --cal cal.zip --color | python3 render_png.py
  python3 whoops.py --demo --color | python3 render_png.py -o whoops.png

Needs Pillow (`pip install pillow`) — the only optional dependency in this
repo, and only for this script.
"""

import argparse
import re
import sys

BG = (40, 44, 52)
FG = (200, 204, 210)

FONTS = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",       # linux
    "/System/Library/Fonts/Menlo.ttc",                            # macos
    "/System/Library/Fonts/Monaco.ttf",
    "C:/Windows/Fonts/consola.ttf",                               # windows
]
BOLD_FONTS = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
    "/System/Library/Fonts/Menlo.ttc",
    "C:/Windows/Fonts/consolab.ttf",
]

ANSI = re.compile(r"\x1b\[([0-9;]*)m")


def parse(lines):
    """ANSI text -> grid of (char, fg, bg, bold)."""
    grid = []
    for line in lines:
        cells, pos = [], 0
        fg, bg, bo = FG, None, False
        for m in ANSI.finditer(line):
            cells += [(ch, fg, bg, bo) for ch in line[pos:m.start()]]
            pos = m.end()
            p = [int(x) for x in m.group(1).split(";") if x] or [0]
            i = 0
            while i < len(p):
                c = p[i]
                if c == 0:
                    fg, bg, bo = FG, None, False
                elif c == 1:
                    bo = True
                elif c == 22:
                    bo = False
                elif c == 38 and len(p) >= i + 5 and p[i + 1] == 2:
                    fg = tuple(p[i + 2:i + 5])
                    i += 4
                elif c == 48 and len(p) >= i + 5 and p[i + 1] == 2:
                    bg = tuple(p[i + 2:i + 5])
                    i += 4
                elif c == 39:
                    fg = FG
                elif c == 49:
                    bg = None
                i += 1
        cells += [(ch, fg, bg, bo) for ch in line[pos:]]
        grid.append(cells)
    return grid


def load_font(paths, size, fallback=None):
    from PIL import ImageFont
    for p in paths:
        try:
            return ImageFont.truetype(p, size)
        except OSError:
            continue
    return fallback


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[1])
    ap.add_argument("-o", "--out", default="whoops.png")
    ap.add_argument("--size", type=int, default=15, help="font size")
    args = ap.parse_args()

    try:
        from PIL import Image, ImageDraw, ImageFont
    except ImportError:
        sys.exit("render_png.py needs Pillow:  pip install pillow")

    text = sys.stdin.read()
    if "\x1b[" not in text:
        print("warning: no ANSI colors in input — did you pass --color "
              "to whoops.py?", file=sys.stderr)
    grid = parse(text.splitlines())
    while grid and not any(c[0].strip() for c in grid[-1]):
        grid.pop()

    font = load_font(FONTS, args.size)
    if font is None:
        print("warning: no monospace TTF found, using bitmap font",
              file=sys.stderr)
        font = ImageFont.load_default()
        cw, lh = 6, 12
    else:
        cw = font.getbbox("M")[2]
        lh = args.size + 6
    font_b = load_font(BOLD_FONTS, args.size, fallback=font)

    width = max((len(r) for r in grid), default=1)
    pad = 18
    img = Image.new("RGB", (width * cw + 2 * pad, len(grid) * lh + 2 * pad), BG)
    d = ImageDraw.Draw(img)
    for y, row in enumerate(grid):
        for x, (ch, fg, bg, bo) in enumerate(row):
            px, py = pad + x * cw, pad + y * lh
            if bg:
                d.rectangle([px, py, px + cw, py + lh - 1], fill=bg)
            if ch.strip():
                d.text((px, py + 2), ch, font=font_b if bo else font, fill=fg)
    img.save(args.out)
    print(f"wrote {args.out}  ({img.size[0]}x{img.size[1]})", file=sys.stderr)


if __name__ == "__main__":
    main()
