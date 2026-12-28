"""Small drawing kit on Pillow. Coordinates are 1280x720; everything is drawn at 2x and reduced."""
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

W, H, K = 1280, 720, 2
BAND = 634  # The caption band starts here. Scenes stay above it.
PAPER, INK, MUTE, RULE = "#F5F2EA", "#1B2333", "#5E6778", "#CFCABD"
CARD, NIGHT = "#FFFFFF", "#182031"
BLUE, ORANGE, GREEN, GOLD, RED = "#2C5CD6", "#CF5A1E", "#17805A", "#D99A1C", "#BE3A3A"
DARKTEXT, DARKMUTE = "#E9ECF3", "#8D99B0"

FACES = {"sans": "DejaVuSans.ttf", "bold": "DejaVuSans-Bold.ttf", "mono": "DejaVuSansMono.ttf", "monob": "DejaVuSansMono-Bold.ttf"}
FONT_DIRS = [Path("/usr/share/fonts/truetype/dejavu"), Path("/usr/share/fonts/TTF"), Path("/usr/share/fonts/dejavu"), Path("/Library/Fonts")]


@lru_cache(None)
def font(face, px):
    for d in FONT_DIRS:
        if (d / FACES[face]).exists():
            return ImageFont.truetype(str(d / FACES[face]), px)
    raise SystemExit(f"{FACES[face]} not found. Install the DejaVu fonts.")


@lru_cache(None)
def rgb(c):
    return tuple(int(c[i:i + 2], 16) for i in (1, 3, 5))


def mix(a, b, p):
    """Color `a` at opacity `p` over `b`."""
    return tuple(round(y + (x - y) * p) for x, y in zip(rgb(a), rgb(b)))


def ease(t, start=0.0, dur=0.6):
    x = min(1.0, max(0.0, (t - start) / dur))
    return x * x * (3 - 2 * x)


class Canvas:
    def __init__(self):
        self.im = Image.new("RGB", (W * K, H * K), PAPER)
        self.d = ImageDraw.Draw(self.im)
        self.boxes = []  # Every visible text box, for the clipping and overlap checks.

    def frame(self):
        return self.im.reduce(K)

    def text(self, x, y, s, size=20, face="sans", fill=INK, a=1.0, on=PAPER, anchor="la", maxw=None):
        """Draws one line. Fails if it is wider than `maxw`, so no text is ever cut."""
        f = font(face, round(size * K))
        w = f.getlength(s) / K
        if maxw is not None and w > maxw + 0.5:
            raise ValueError(f"text is {w:.0f}px wide, limit {maxw:.0f}: {s!r}")
        if a > 0.02 and s:
            self.d.text((x * K, y * K), s, font=f, fill=mix(fill, on, a), anchor=anchor)
            if a > 0.5:
                b = self.d.textbbox((x * K, y * K), s, font=f, anchor=anchor)
                self.boxes.append((*[v / K for v in b], s))
        return w

    def box(self, x, y, w, h, fill=CARD, line=None, r=10, a=1.0, on=PAPER, width=1.5):
        if a <= 0.02 or w <= 0 or h <= 0:
            return
        self.d.rounded_rectangle((x * K, y * K, (x + w) * K, (y + h) * K), min(r, w / 2, h / 2) * K, fill=mix(fill, on, a) if fill else None,
                                 outline=mix(line, on, a) if line else None, width=round(width * K))

    def line(self, pts, fill=INK, width=2.0, a=1.0, on=PAPER):
        if a > 0.02 and len(pts) > 1:
            self.d.line([(x * K, y * K) for x, y in pts], fill=mix(fill, on, a), width=round(width * K), joint="curve")

    def dot(self, x, y, r, fill, line=None, a=1.0, on=PAPER, width=2):
        if a > 0.02:
            self.d.ellipse(((x - r) * K, (y - r) * K, (x + r) * K, (y + r) * K), fill=mix(fill, on, a), outline=mix(line, on, a) if line else None, width=round(width * K))

    def poly(self, pts, fill, a=1.0, on=PAPER):
        if a > 0.02:
            self.d.polygon([(x * K, y * K) for x, y in pts], fill=mix(fill, on, a))

    def arrow(self, x0, y0, x1, y1, fill=INK, width=2.5, p=1.0, on=PAPER):
        """An arrow that grows from its tail as `p` goes from 0 to 1."""
        if p <= 0.03:
            return
        x1, y1 = x0 + (x1 - x0) * p, y0 + (y1 - y0) * p
        n = max(((x1 - x0) ** 2 + (y1 - y0) ** 2) ** 0.5, 0.01)
        ux, uy = (x1 - x0) / n, (y1 - y0) / n
        self.line([(x0, y0), (x1 - ux * 9, y1 - uy * 9)], fill, width, on=on)
        self.poly([(x1, y1), (x1 - ux * 13 - uy * 7, y1 - uy * 13 + ux * 7), (x1 - ux * 13 + uy * 7, y1 - uy * 13 - ux * 7)], fill, on=on)

    # Shared pieces.
    def head(self, title, a=1.0):
        self.text(60, 62, title, 32, "bold", a=a, maxw=1160)

    def source(self, s, a=1.0):
        self.text(60, 604, "Source: " + s, 14, fill=MUTE, a=a, maxw=1160)

    def code(self, x, y, w, title, lines, hot=(), a=1.0, size=16, pitch=25):
        """A code card. `lines` is [(number, text)]; `hot` holds the numbers to stress."""
        h = 44 + pitch * len(lines) + 12
        self.box(x, y, w, h, NIGHT, a=a)
        self.text(x + 18, y + 13, title, 14, "mono", DARKMUTE, a, NIGHT, maxw=w - 36)
        for i, (n, s) in enumerate(lines):
            ly = y + 44 + i * pitch
            if n in hot:
                self.box(x + 8, ly - 3, w - 16, pitch, "#2B3956", r=5, a=a, on=NIGHT)
            bg = "#2B3956" if n in hot else NIGHT
            self.text(x + 50, ly, str(n) if n else "", size, "mono", DARKMUTE, a, bg, anchor="ra")
            self.text(x + 64, ly, s, size, "mono", DARKTEXT if n in hot or not hot else "#AEB8CB", a, bg, maxw=w - 76)
        return h

    def term(self, x, y, w, h, rows, size=16, pitch=25):
        """A terminal card. Rows are (text, color, opacity)."""
        self.box(x, y, w, h, NIGHT)
        for i, (s, color, a) in enumerate(rows):
            self.text(x + 20, y + 18 + i * pitch, s, size, "mono", color, a, NIGHT, maxw=w - 40)

    def board(self, x, y, cell, tiles, frame, prev=None, p=1.0):
        """An 8x8 board. `frame` is [cells, scores, marks]; pawns glide from `prev`."""
        self.box(x - 8, y - 8, cell * 8 + 16, cell * 8 + 16, CARD, RULE, r=12)
        for i, t in enumerate(tiles):
            cx, cy = x + i % 8 * cell, y + i // 8 * cell
            self.box(cx + 1.5, cy + 1.5, cell - 3, cell - 3, INK if t == 1 else "#EFEBE0", r=5, on=CARD)
        for m in frame[2]:
            cx, cy, r = x + (m % 8 + 0.5) * cell, y + (m // 8 + 0.5) * cell, cell * 0.23
            self.poly([(cx, cy - r), (cx + r, cy), (cx, cy + r), (cx - r, cy)], GOLD)
        same = frame[0][0] == frame[0][1]
        for i, color in ((1, ORANGE), (0, BLUE)):
            b = frame[0][i]
            a = prev[0][i] if prev else b
            q = ease(p, 0, 1)
            px, py = a % 8 + (b % 8 - a % 8) * q, a // 8 + (b // 8 - a // 8) * q
            off = (0.13 if i else -0.13) * cell if same else 0
            self.dot(x + (px + 0.5) * cell + off, y + (py + 0.5) * cell + off, cell * 0.3, color, CARD)
