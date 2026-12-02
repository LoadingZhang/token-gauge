import { EPD_HEIGHT, EPD_WIDTH } from './types';

export type BwrColor = 'black' | 'white' | 'red';

export function classifyBwrPixel(r: number, g: number, b: number): BwrColor {
  if (r >= 160 && r - Math.max(g, b) >= 60) {
    return 'red';
  }
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  return luma < 140 ? 'black' : 'white';
}

/**
 * Quantizes anti-aliased RGBA canvas pixels into strict black / white / red palette
 * while preserving dark glyph edges and avoiding pinkish halos on red text.
 */
export function quantizeBwrRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8ClampedArray {
  const expectedLength = width * height * 4;
  if (rgba.length < expectedLength) {
    throw new RangeError(`RGBA buffer too small: expected at least ${expectedLength}, got ${rgba.length}`);
  }

  const output = new Uint8ClampedArray(expectedLength);
  for (let i = 0; i < expectedLength; i += 4) {
    const color = classifyBwrPixel(rgba[i], rgba[i + 1], rgba[i + 2]);
    if (color === 'red') {
      output[i] = 255;
      output[i + 1] = 0;
      output[i + 2] = 0;
    } else if (color === 'black') {
      output[i] = 0;
      output[i + 1] = 0;
      output[i + 2] = 0;
    } else {
      output[i] = 255;
      output[i + 1] = 255;
      output[i + 2] = 255;
    }
    output[i + 3] = 255;
  }
  return output;
}

/**
 * Encodes an RGBA image into SSD1619 BWR black/white and red bit-planes (MSB-first).
 * Polarity matches EPD-nRF5 firmware and web controller:
 * - red pixel:   red bit = 0, black bit = 0
 * - white pixel: red bit = 1, black bit = 1
 * - black pixel: red bit = 1, black bit = 0
 */
export function encodeBwrPlanes(
  rgba: Uint8ClampedArray,
  width = EPD_WIDTH,
  height = EPD_HEIGHT,
): { black: Uint8Array; red: Uint8Array } {
  const expectedLength = width * height * 4;
  if (rgba.length < expectedLength) {
    throw new RangeError(`RGBA buffer too small: expected at least ${expectedLength}, got ${rgba.length}`);
  }

  const byteWidth = Math.ceil(width / 8);
  const planeLength = byteWidth * height;
  const black = new Uint8Array(planeLength);
  const red = new Uint8Array(planeLength).fill(0xff);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pixelIdx = (y * width + x) * 4;
      const color = classifyBwrPixel(rgba[pixelIdx], rgba[pixelIdx + 1], rgba[pixelIdx + 2]);
      const offset = y * byteWidth + (x >> 3);
      const bit = 1 << (7 - (x & 7));

      if (color === 'red') {
        red[offset] &= ~bit;
        black[offset] &= ~bit;
      } else if (color === 'white') {
        black[offset] |= bit;
      }
    }
  }

  return { black, red };
}
