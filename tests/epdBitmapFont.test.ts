import { describe, expect, it, vi } from 'vitest';
import {
  drawBitmapText,
  fitBitmapText,
  measureBitmapText,
  parseBitmapFontBuffer,
} from '../src/epd/bitmapFont';

function readNodeFile(url: URL): Uint8Array {
  const proc = (globalThis as {
    process?: { getBuiltinModule?: (id: string) => unknown };
  }).process;
  const fs = proc?.getBuiltinModule?.('node:fs') as
    | { readFileSync: (path: URL) => Uint8Array }
    | undefined;
  if (!fs) {
    throw new Error('node:fs builtin is unavailable in test runtime');
  }
  return fs.readFileSync(url);
}

async function decompressGzip(gzBytes: Uint8Array): Promise<ArrayBuffer> {
  const stream = new Blob([new Uint8Array(gzBytes)])
    .stream()
    .pipeThrough(
      new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
    );
  return new Response(stream).arrayBuffer();
}

function buildSyntheticWqf1(): ArrayBuffer {
  // Single glyph 'A' (65): dwidth=8, w=4, h=3, xoff=1, yoff=-1
  // Bitmap rows (1 byte/row): 0b1100_0000, 0b1010_0000, 0b1111_0000
  const buf = new ArrayBuffer(12 + 7 + 3);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  bytes.set([0x57, 0x51, 0x46, 0x31], 0); // "WQF1"
  view.setUint8(4, 16);
  view.setUint8(5, 14);
  view.setUint16(6, 0, true);
  view.setUint32(8, 1, true);

  let off = 12;
  view.setUint16(off, 65, true); // 'A'
  view.setUint8(off + 2, 8);
  view.setUint8(off + 3, 4);
  view.setUint8(off + 4, 3);
  view.setInt8(off + 5, 1);
  view.setInt8(off + 6, -1);
  off += 7;
  bytes[off] = 0b1100_0000;
  bytes[off + 1] = 0b1010_0000;
  bytes[off + 2] = 0b1111_0000;
  return buf;
}

describe('EPD 1-bit bitmap font (WQF1)', () => {
  it('parses WQF1 binary headers, signed offsets, and draws run-length merged fillRects', () => {
    const font = parseBitmapFontBuffer(buildSyntheticWqf1());
    expect(font.pixelSize).toBe(16);
    expect(font.ascent).toBe(14);
    expect(font.glyphs.size).toBe(1);

    const glyph = font.glyphs.get(65)!;
    expect(glyph.dwidth).toBe(8);
    expect(glyph.xoff).toBe(1);
    expect(glyph.yoff).toBe(-1);

    const rects: Array<[number, number, number, number]> = [];
    const fakeCtx = {
      fillStyle: '#000000',
      fillRect: (x: number, y: number, w: number, h: number) => {
        rects.push([x, y, w, h]);
      },
    } as unknown as CanvasRenderingContext2D;

    const missingSpy = vi.fn(() => 10);
    // gx = 10 + 1 = 11, gy = 20 + 14 - 3 - (-1) = 32
    const drawnWidth = drawBitmapText(fakeCtx, font, 'A?', 10.2, 20.4, {
      onMissingChar: missingSpy,
    });
    expect(drawnWidth).toBe(18);
    expect(missingSpy).toHaveBeenCalledTimes(1);
    expect(rects).toEqual([
      [11, 32, 2, 1],
      [11, 33, 1, 1],
      [13, 33, 1, 1],
      [11, 34, 4, 1],
    ]);
  });

  it('loads the compiled public/fonts/wqy16.bin.gz asset with core CJK and ASCII glyphs', async () => {
    const gzBytes = readNodeFile(new URL('../public/fonts/wqy16.bin.gz', import.meta.url));
    const arrayBuffer = await decompressGzip(gzBytes);

    const font = parseBitmapFontBuffer(arrayBuffer);
    expect(font.pixelSize).toBe(16);
    expect(font.ascent).toBe(14);
    expect(font.glyphs.size).toBeGreaterThan(7000);

    for (const ch of 'Token用量更新鹅厂今日余个人版周天告警0123456789%.…') {
      expect(font.glyphs.has(ch.codePointAt(0)!)).toBe(true);
    }

    const full = '鹅厂 Token 今日 2.1% 余 41.6%';
    const fullWidth = measureBitmapText(font, full);
    expect(fullWidth).toBeGreaterThan(100);
    expect(fitBitmapText(font, full, fullWidth)).toBe(full);

    const clipped = fitBitmapText(font, full, 90);
    expect(clipped.endsWith('…')).toBe(true);
    expect(measureBitmapText(font, clipped)).toBeLessThanOrEqual(90);
  });

  it('rejects invalid magic or truncated WQF1 font buffers', () => {
    const badMagic = new Uint8Array(16).buffer;
    expect(() => parseBitmapFontBuffer(badMagic)).toThrow(/magic/i);

    const valid = new Uint8Array(buildSyntheticWqf1());
    const truncated = valid.slice(0, valid.length - 1).buffer;
    expect(() => parseBitmapFontBuffer(truncated)).toThrow(/truncated/i);
  });
});
