import { describe, expect, it } from 'vitest';
import { rleCompress, rleCompressMTU } from '../src/epd/rle';

/**
 * Mirrors firmware `rle_decompress_from()` in `EPD/EPD_service.c`
 * so we verify each MTU chunk is self-contained and round-trips byte-for-byte.
 */
function decompressChunksLikeFirmware(chunks: Uint8Array[]): Uint8Array {
  const output: number[] = [];
  for (const chunk of chunks) {
    let pos = 0;
    while (pos < chunk.length) {
      const control = chunk[pos];
      if (control & 0x80) {
        const count = (control & 0x7f) + 3;
        expect(pos + 1).toBeLessThan(chunk.length);
        const value = chunk[pos + 1];
        for (let j = 0; j < count; j++) {
          output.push(value);
        }
        pos += 2;
      } else {
        const count = control + 1;
        expect(pos + 1 + count).toBeLessThanOrEqual(chunk.length);
        pos += 1;
        for (let j = 0; j < count; j++) {
          output.push(chunk[pos++]);
        }
      }
    }
  }
  return new Uint8Array(output);
}

describe('EPD RLE compression', () => {
  it('compresses long repeated planes tightly and round-trips beyond 130 bytes', () => {
    const plane = new Uint8Array(300).fill(0xff);
    const compressed = rleCompress(plane);
    // 300 = 130 + 130 + 40 -> 3 repeat tokens = 6 bytes
    expect(compressed.length).toBe(6);

    const chunks = rleCompressMTU(plane, 18);
    expect(decompressChunksLikeFirmware(chunks)).toEqual(plane);
  });

  it('splits mixed and uncompressible data cleanly on RLE token boundaries', () => {
    const raw = new Uint8Array(512);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = (i * 37 + 11) & 0xff;
    }
    raw.fill(0x00, 100, 210);
    raw.fill(0xaa, 300, 304);

    const maxChunkSize = 18;
    const chunks = rleCompressMTU(raw, maxChunkSize);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(maxChunkSize);
      expect(chunk.length).toBeGreaterThan(0);
    }
    expect(decompressChunksLikeFirmware(chunks)).toEqual(raw);
  });

  it('rejects invalid literal or chunk size limits', () => {
    const data = new Uint8Array([1, 2, 3]);
    expect(() => rleCompress(data, 0)).toThrow(RangeError);
    expect(() => rleCompressMTU(data, 1)).toThrow(RangeError);
  });
});
