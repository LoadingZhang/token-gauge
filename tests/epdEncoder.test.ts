import { describe, expect, it } from 'vitest';
import { classifyBwrPixel, encodeBwrPlanes, quantizeBwrRgba } from '../src/epd/encoder';
import { EPD_HEIGHT, EPD_WIDTH } from '../src/epd/types';

function setPixel(buf: Uint8ClampedArray, width: number, x: number, y: number, r: number, g: number, b: number) {
  const idx = (y * width + x) * 4;
  buf[idx] = r;
  buf[idx + 1] = g;
  buf[idx + 2] = b;
  buf[idx + 3] = 255;
}

describe('EPD BWR quantizer and bit-plane encoder', () => {
  it('quantizes anti-aliased strokes cleanly to black, white, or red', () => {
    expect(classifyBwrPixel(255, 0, 0)).toBe('red');
    // Light pink AA halo around red text stays white rather than bloating red strokes
    expect(classifyBwrPixel(255, 220, 220)).toBe('white');
    // Mid-light gray AA fringe stays white (threshold 140) so CJK stroke counters stay open
    expect(classifyBwrPixel(155, 155, 155)).toBe('white');
    // Dark gray stroke core stays black
    expect(classifyBwrPixel(130, 130, 130)).toBe('black');
    expect(classifyBwrPixel(255, 255, 255)).toBe('white');

    const rgba = new Uint8ClampedArray(4 * 1 * 4);
    setPixel(rgba, 4, 0, 0, 255, 255, 255);
    setPixel(rgba, 4, 1, 0, 10, 10, 10);
    setPixel(rgba, 4, 2, 0, 250, 20, 20);
    setPixel(rgba, 4, 3, 0, 255, 220, 220);

    const q = quantizeBwrRgba(rgba, 4, 1);
    expect(Array.from(q)).toEqual([
      255, 255, 255, 255,
      0, 0, 0, 255,
      255, 0, 0, 255,
      255, 255, 255, 255,
    ]);
  });

  it('encodes 400x300 BWR bit-planes with MSB ordering and EPD-nRF5 polarity', () => {
    const rgba = new Uint8ClampedArray(EPD_WIDTH * EPD_HEIGHT * 4).fill(255);
    // Row 0: x=0 black, x=1 red, x=2..7 white, x=8 red
    setPixel(rgba, EPD_WIDTH, 0, 0, 0, 0, 0);
    setPixel(rgba, EPD_WIDTH, 1, 0, 255, 0, 0);
    setPixel(rgba, EPD_WIDTH, 8, 0, 255, 0, 0);

    const { black, red } = encodeBwrPlanes(rgba, EPD_WIDTH, EPD_HEIGHT);
    expect(black.length).toBe(15_000);
    expect(red.length).toBe(15_000);

    // Byte 0 (x=0..7): bit7=black(0), bit6=red(black=0, red=0), bits5..0=white(black=1, red=1)
    expect(black[0]).toBe(0b0011_1111);
    expect(red[0]).toBe(0b1011_1111);

    // Byte 1 (x=8..15): bit7=red(black=0, red=0), bits6..0=white(black=1, red=1)
    expect(black[1]).toBe(0b0111_1111);
    expect(red[1]).toBe(0b0111_1111);

    // Untouched white byte
    expect(black[2]).toBe(0xff);
    expect(red[2]).toBe(0xff);
  });
});
