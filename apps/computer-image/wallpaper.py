#!/usr/bin/python3
"""Paint the Hyperbot desktop wallpaper on the X root window.

The image is generated in pure Python (no extra packages): a layered periwinkle, peach, mint and
violet gradient with soft translucent discs, thin orbit rings and a wide arc. The process stays
running after painting, because on this X server the root background is reset once the client that
set it disconnects, and openbox only keeps it while openbox itself is running. If generation fails,
a calm solid fallback colour is painted instead.
"""
import ctypes
import math
import os
import signal
import sys

FALLBACK = (0xDD, 0xE2, 0xF3)


def hx(value):
    return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4))


def mix(a, b, t):
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t)


def smooth(t):
    t = 0.0 if t < 0.0 else 1.0 if t > 1.0 else t
    return t * t * (3 - 2 * t)


def render(width, height):
    base = [hx("e6e9fb"), hx("e9e3f7"), hx("dfe3f8"), hx("d3e6f3")]
    sx, sy = width / 1024.0, height / 768.0
    blobs = [
        (-60, -40, 560, hx("9fb0fb"), 0.85),
        (1090, 10, 520, hx("ffc4b4"), 0.78),
        (960, 840, 660, hx("a48ff0"), 0.80),
        (20, 820, 600, hx("86d8cf"), 0.78),
        (520, 400, 460, hx("fbf6ff"), 0.45),
    ]
    blobs = [(bx * sx, by * sy, r * (sx + sy) / 2, col, st) for bx, by, r, col, st in blobs]
    # (cx, cy, radius, fill alpha) discs and (cx, cy, radius, stroke alpha, stroke width) rings
    discs = [(905, 120, 190, 0.27), (110, 690, 150, 0.24), (690, 690, 26, 0.47),
             (250, 90, 14, 0.59), (770, 560, 9, 0.55)]
    rings = [(905, 120, 250, 0.45, 2.0), (110, 690, 205, 0.42, 2.0)]
    arc = (512, 1180, 560, 0.35, 3.0, 200, 340)
    discs = [(cx * sx, cy * sy, r * sx, a) for cx, cy, r, a in discs]
    rings = [(cx * sx, cy * sy, r * sx, a, w) for cx, cy, r, a, w in rings]
    arc = (arc[0] * sx, arc[1] * sy, arc[2] * sx) + arc[3:]
    white = (255, 255, 255)
    out = bytearray(width * height * 4)
    seed = 0x2545F491
    i = 0
    for y in range(height):
        fy = y / max(height - 1, 1)
        for x in range(width):
            fx = x / max(width - 1, 1)
            c = mix(mix(base[0], base[1], fx), mix(base[3], base[2], fx), fy)
            for bx, by, r, col, st in blobs:
                d = math.hypot(x - bx, y - by) / r
                if d < 1:
                    c = mix(c, col, st * (1 - smooth(d)) ** 1.5)
            for cx, cy, r, a in discs:
                d = math.hypot(x - cx, y - cy)
                edge = r - d
                if edge > -1.5:
                    c = mix(c, white, a * smooth((edge + 1.5) / 1.5) if edge < 0 else a)
            for cx, cy, r, a, w in rings:
                d = abs(math.hypot(x - cx, y - cy) - r)
                if d < w / 2 + 1:
                    c = mix(c, white, a * (1 - smooth((d - w / 2) / 1.0)) if d > w / 2 else a)
            cx, cy, r, a, w, start, end = arc
            d = abs(math.hypot(x - cx, y - cy) - r)
            if d < w / 2 + 1:
                ang = math.degrees(math.atan2(y - cy, x - cx)) % 360
                if start <= ang <= end:
                    c = mix(c, white, a * (1 - smooth((d - w / 2) / 1.0)) if d > w / 2 else a)
            dv = math.hypot((fx - 0.5) * 1.1, fy - 0.5) / 0.75
            if dv > 0.6:
                c = mix(c, (c[0] * 0.94, c[1] * 0.94, c[2] * 0.97), smooth((dv - 0.6) / 0.6) * 0.5)
            # xorshift noise to prevent banding
            seed ^= (seed << 13) & 0xFFFFFFFF
            seed ^= seed >> 17
            seed ^= (seed << 5) & 0xFFFFFFFF
            n = (seed / 0xFFFFFFFF - 0.5) * 3.0
            out[i] = max(0, min(255, int(c[2] + n + 0.5)))
            out[i + 1] = max(0, min(255, int(c[1] + n + 0.5)))
            out[i + 2] = max(0, min(255, int(c[0] + n + 0.5)))
            i += 4
    return out


class X11:
    def __init__(self):
        X = self.X = ctypes.CDLL("libX11.so.6")
        P = ctypes.c_void_p
        X.XOpenDisplay.restype = P
        X.XOpenDisplay.argtypes = [ctypes.c_char_p]
        X.XDefaultScreen.argtypes = [P]
        X.XRootWindow.restype = ctypes.c_ulong
        X.XRootWindow.argtypes = [P, ctypes.c_int]
        X.XDefaultVisual.restype = P
        X.XDefaultVisual.argtypes = [P, ctypes.c_int]
        X.XDisplayWidth.argtypes = [P, ctypes.c_int]
        X.XDisplayHeight.argtypes = [P, ctypes.c_int]
        X.XDefaultDepth.argtypes = [P, ctypes.c_int]
        X.XCreatePixmap.restype = ctypes.c_ulong
        X.XCreatePixmap.argtypes = [P, ctypes.c_ulong, ctypes.c_uint, ctypes.c_uint, ctypes.c_uint]
        X.XCreateGC.restype = P
        X.XCreateGC.argtypes = [P, ctypes.c_ulong, ctypes.c_ulong, P]
        X.XCreateImage.restype = ctypes.c_void_p
        X.XCreateImage.argtypes = [P, P, ctypes.c_uint, ctypes.c_int, ctypes.c_int, P,
                                   ctypes.c_uint, ctypes.c_uint, ctypes.c_int, ctypes.c_int]
        X.XPutImage.argtypes = [P, ctypes.c_ulong, P, P, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                ctypes.c_int, ctypes.c_uint, ctypes.c_uint]
        X.XSetWindowBackgroundPixmap.argtypes = [P, ctypes.c_ulong, ctypes.c_ulong]
        X.XSetWindowBackground.argtypes = [P, ctypes.c_ulong, ctypes.c_ulong]
        X.XClearWindow.argtypes = [P, ctypes.c_ulong]
        X.XSync.argtypes = [P, ctypes.c_int]
        X.XDefaultColormap.restype = ctypes.c_ulong
        X.XDefaultColormap.argtypes = [P, ctypes.c_int]
        X.XAllocColor.argtypes = [P, ctypes.c_ulong, ctypes.c_void_p]
        self.display = X.XOpenDisplay(None)
        if not self.display:
            raise RuntimeError("cannot open display")
        self.screen = X.XDefaultScreen(self.display)
        self.root = X.XRootWindow(self.display, self.screen)

    def pixel(self, rgb):
        class Color(ctypes.Structure):
            _fields_ = [("pixel", ctypes.c_ulong), ("red", ctypes.c_ushort), ("green", ctypes.c_ushort),
                        ("blue", ctypes.c_ushort), ("flags", ctypes.c_char), ("pad", ctypes.c_char)]
        color = Color(0, rgb[0] * 257, rgb[1] * 257, rgb[2] * 257, 0, 0)
        self.X.XAllocColor(self.display, self.X.XDefaultColormap(self.display, self.screen), ctypes.byref(color))
        return color.pixel

    def solid(self, rgb):
        self.X.XSetWindowBackground(self.display, self.root, self.pixel(rgb))
        self.X.XClearWindow(self.display, self.root)
        self.X.XSync(self.display, 0)

    def image(self, pixels, width, height):
        depth = self.X.XDefaultDepth(self.display, self.screen)
        pixmap = self.X.XCreatePixmap(self.display, self.root, width, height, depth)
        buf = (ctypes.c_char * len(pixels)).from_buffer(pixels)
        image = self.X.XCreateImage(self.display, self.X.XDefaultVisual(self.display, self.screen), depth, 2, 0,
                                    ctypes.cast(buf, ctypes.c_void_p), width, height, 32, 0)
        if not image:
            raise RuntimeError("cannot create image")
        gc = self.X.XCreateGC(self.display, pixmap, 0, None)
        self.X.XPutImage(self.display, pixmap, gc, image, 0, 0, 0, 0, width, height)
        self.X.XSetWindowBackgroundPixmap(self.display, self.root, pixmap)
        self.X.XClearWindow(self.display, self.root)
        self.X.XSync(self.display, 0)


def main():
    try:
        x = X11()
    except Exception:
        return 0
    width = x.X.XDisplayWidth(x.display, x.screen)
    height = x.X.XDisplayHeight(x.display, x.screen)
    try:
        x.solid(FALLBACK)
    except Exception:
        pass
    try:
        if "--fail" in sys.argv:
            raise RuntimeError("forced failure")
        x.image(render(width, height), width, height)
    except Exception:
        try:
            x.solid(FALLBACK)
        except Exception:
            pass
    if "--once" in sys.argv:
        return 0
    # Keep the connection open so the background stays.
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    while True:
        signal.pause()


if __name__ == "__main__":
    sys.exit(main())
