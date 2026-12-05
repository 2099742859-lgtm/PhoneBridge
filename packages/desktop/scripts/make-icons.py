"""Generates the PhoneBridge app/tray icons without any third-party dependency."""
import math
import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "assets"
OUT.mkdir(parents=True, exist_ok=True)

SS = 2  # supersampling factor (1024px output -> 2048px render)


def rounded_rect_sdf(x, y, cx, cy, hw, hh, r):
    dx = abs(x - cx) - (hw - r)
    dy = abs(y - cy) - (hh - r)
    ax, ay = max(dx, 0.0), max(dy, 0.0)
    return math.hypot(ax, ay) + min(max(dx, dy), 0.0) - r


def lerp(a, b, t):
    return a + (b - a) * t


def render(size):
    w = h = size
    buf = [[(0.0, 0.0, 0.0, 0.0)] * w for _ in range(h)]
    s = size * SS

    for py in range(s):
        for px in range(s):
            x = (px + 0.5) / SS
            y = (py + 0.5) / SS

            # background: rounded square with vertical gradient
            d = rounded_rect_sdf(x, y, w / 2, h / 2, w / 2 - 1, h / 2 - 1, w * 0.22)
            if d <= 0:
                t = y / h
                r = lerp(37, 14, t)
                g = lerp(99, 165, t)
                b = lerp(235, 233, t)
                alpha = 1.0
            else:
                r = g = b = 0.0
                alpha = 0.0

            if alpha > 0:
                # phone body (white outline)
                body = rounded_rect_sdf(x, y, w / 2, h / 2, w * 0.185, h * 0.30, w * 0.055)
                stroke = abs(body) - w * 0.022
                if stroke <= 0 and body > -w * 0.02:
                    r = g = b = 255.0

                # lens ring
                cd = math.hypot(x - w / 2, y - h / 2) - w * 0.115
                ring = abs(cd) - w * 0.028
                if ring <= 0:
                    r = g = b = 255.0
                # lens pupil
                if math.hypot(x - w / 2, y - h / 2) <= w * 0.045:
                    r, g, b = 15.0, 23.0, 42.0

            # accumulate (box filter)
            iy, ix = py // SS, px // SS
            ar, ag, ab, aa = buf[iy][ix]
            buf[iy][ix] = (ar + r, ag + g, ab + b, aa + alpha)

    n = SS * SS
    rows = []
    for y in range(h):
        row = bytearray()
        row.append(0)  # filter type
        for x in range(w):
            r, g, b, a = buf[y][x]
            row += bytes(
                (
                    min(255, int(r / n + 0.5)),
                    min(255, int(g / n + 0.5)),
                    min(255, int(b / n + 0.5)),
                    min(255, int(a / n * 255 + 0.5)),
                )
            )
        rows.append(bytes(row))
    return b"".join(rows), w, h


def write_png(path, size):
    raw, w, h = render(size)

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 9))
    png += chunk(b"IEND", b"")
    path.write_bytes(png)
    print(f"wrote {path} ({path.stat().st_size} bytes)")


write_png(OUT / "icon.png", 1024)
write_png(OUT / "tray.png", 32)
