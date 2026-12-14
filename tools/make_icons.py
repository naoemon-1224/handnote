# アプリアイコン(PNG)を生成するスクリプト。外部ライブラリ不要(標準ライブラリのみ)。
# 使い方: python tools/make_icons.py
import math
import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "icons"
BG = (38, 70, 140)      # 背景色(紺)
PAPER = (250, 250, 247)  # 紙の色
INK = (38, 70, 140)      # 線の色


def seg_dist(px, py, ax, ay, bx, by):
    """点(px,py)と線分(a,b)の距離"""
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def pixel(u, v):
    """0〜1の正規化座標で色を返す(紙の上に手書きの波線)"""
    # 紙(角丸の長方形)
    if 0.2 <= u <= 0.8 and 0.14 <= v <= 0.86:
        # 波線(手書き風)を3本
        for row, amp in ((0.34, 0.025), (0.5, 0.03), (0.66, 0.02)):
            if 0.28 <= u <= 0.72:
                y = row + amp * math.sin((u - 0.28) * 22)
                if abs(v - y) < 0.018:
                    return INK
        return PAPER
    return BG


def make_png(size, path):
    rows = []
    ss = 3  # アンチエイリアス用のサブサンプル数
    for y in range(size):
        row = bytearray([0])  # フィルタ種別 0
        for x in range(size):
            r = g = b = 0
            for sy in range(ss):
                for sx in range(ss):
                    c = pixel((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size)
                    r += c[0]; g += c[1]; b += c[2]
            n = ss * ss
            row += bytes((r // n, g // n, b // n))
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 9))
    png += chunk(b"IEND", b"")
    path.write_bytes(png)
    print("wrote", path)


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    for s in (180, 192, 512):
        make_png(s, OUT / f"icon-{s}.png")
