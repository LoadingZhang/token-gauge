#!/usr/bin/env python3
"""Compile WenQuanYi 16px BDF bitmap font into a compact gzipped WQF1 binary for the EPD renderer."""

from pathlib import Path
import gzip
import struct
import sys

DEFAULT_BDF = Path("/Users/loading/codes/EPD-nRF5/tools/fonts/wenquanyi_12ptb.bdf")
ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "public" / "fonts" / "wqy16.bin.gz"

EXTRA_SYMBOLS = "¥￥·…—：（）【】、，。？！“”‘’％℃°±×÷→←↑↓"


def build_allowed_codepoints() -> set[int]:
    allowed = set(range(0x20, 0x7F))
    allowed.update(ord(ch) for ch in EXTRA_SYMBOLS)
    for b1 in range(0xA1, 0xF8):
        for b2 in range(0xA1, 0xFF):
            try:
                ch = bytes([b1, b2]).decode("gb2312")
            except UnicodeDecodeError:
                continue
            if len(ch) == 1:
                allowed.add(ord(ch))
    return allowed


def parse_bdf(bdf_path: Path, allowed: set[int]) -> list[tuple[int, int, int, int, int, int, bytes]]:
    glyphs: list[tuple[int, int, int, int, int, int, bytes]] = []
    lines = bdf_path.read_text(encoding="utf-8", errors="ignore").splitlines()
    i = 0
    total = len(lines)

    while i < total:
        line = lines[i]
        if line.startswith("ENCODING "):
            code = int(line.split()[1])
            if code in allowed and 0 <= code <= 0xFFFF:
                dwidth = 16
                bbx = [0, 0, 0, 0]
                rows: list[bytes] = []
                i += 1
                while i < total and not lines[i].startswith("ENDCHAR"):
                    cur = lines[i]
                    if cur.startswith("DWIDTH "):
                        dwidth = int(cur.split()[1])
                    elif cur.startswith("BBX "):
                        bbx = [int(v) for v in cur.split()[1:5]]
                    elif cur == "BITMAP":
                        i += 1
                        while i < total and not lines[i].startswith("ENDCHAR"):
                            rows.append(bytes.fromhex(lines[i].strip()))
                            i += 1
                        break
                    i += 1

                bw, bh, xoff, yoff = bbx
                row_bytes = (bw + 7) // 8
                bitmap = bytearray()
                for row in rows[:bh]:
                    bitmap.extend(row[:row_bytes].ljust(row_bytes, b"\x00"))
                if len(bitmap) < row_bytes * bh:
                    bitmap.extend(b"\x00" * (row_bytes * bh - len(bitmap)))
                glyphs.append((code, dwidth, bw, bh, xoff, yoff, bytes(bitmap)))
        i += 1

    glyphs.sort(key=lambda g: g[0])
    return glyphs


def encode_wqf1(glyphs: list[tuple[int, int, int, int, int, int, bytes]], pixel_size: int = 16, ascent: int = 14) -> bytes:
    buf = bytearray()
    buf.extend(b"WQF1")
    buf.extend(struct.pack("<BBHI", pixel_size, ascent, 0, len(glyphs)))
    for code, dwidth, bw, bh, xoff, yoff, bitmap in glyphs:
        buf.extend(struct.pack("<HBBBbb", code, dwidth, bw, bh, xoff, yoff))
        buf.extend(bitmap)
    return bytes(buf)


def main() -> int:
    bdf_path = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_BDF
    out_path = Path(sys.argv[2]) if len(sys.argv) > 2 else DEFAULT_OUT
    if not bdf_path.is_file():
        print(f"BDF file not found: {bdf_path}", file=sys.stderr)
        return 1

    allowed = build_allowed_codepoints()
    glyphs = parse_bdf(bdf_path, allowed)
    raw = encode_wqf1(glyphs)
    compressed = gzip.compress(raw, compresslevel=9, mtime=0)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(compressed)

    codes = {g[0] for g in glyphs}
    missing = [ch for ch in "Token用量更新鹅厂今日余个人版周天告警…" if ord(ch) not in codes]
    print(f"Compiled {len(glyphs)} glyphs -> {out_path} ({len(compressed):,} bytes gz, {len(raw):,} bytes raw)")
    if missing:
        print(f"Warning: missing sample glyphs: {missing}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
