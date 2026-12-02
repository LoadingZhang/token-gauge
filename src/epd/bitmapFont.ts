export interface BitmapGlyph {
  code: number;
  dwidth: number;
  w: number;
  h: number;
  xoff: number;
  yoff: number;
  bitmap: Uint8Array;
}

export interface BitmapFont {
  pixelSize: number;
  ascent: number;
  glyphs: Map<number, BitmapGlyph>;
}

const WQF1_MAGIC = [0x57, 0x51, 0x46, 0x31]; // "WQF1"
const fontPromiseCache = new Map<string, Promise<BitmapFont>>();

export function parseBitmapFontBuffer(buffer: ArrayBuffer): BitmapFont {
  if (buffer.byteLength < 12) {
    throw new Error('Invalid WQF1 font buffer: header too short');
  }
  const view = new DataView(buffer);
  for (let i = 0; i < 4; i++) {
    if (view.getUint8(i) !== WQF1_MAGIC[i]) {
      throw new Error('Invalid WQF1 font magic');
    }
  }

  const pixelSize = view.getUint8(4);
  const ascent = view.getUint8(5);
  const count = view.getUint32(8, true);

  const glyphs = new Map<number, BitmapGlyph>();
  let offset = 12;

  for (let idx = 0; idx < count; idx++) {
    if (offset + 7 > buffer.byteLength) {
      throw new Error(`Truncated WQF1 glyph header at index ${idx}`);
    }
    const code = view.getUint16(offset, true);
    const dwidth = view.getUint8(offset + 2);
    const w = view.getUint8(offset + 3);
    const h = view.getUint8(offset + 4);
    const xoff = view.getInt8(offset + 5);
    const yoff = view.getInt8(offset + 6);
    offset += 7;

    const rowBytes = Math.ceil(w / 8);
    const bitmapLen = rowBytes * h;
    if (offset + bitmapLen > buffer.byteLength) {
      throw new Error(`Truncated WQF1 glyph bitmap for code ${code}`);
    }

    const bitmap = new Uint8Array(buffer, offset, bitmapLen);
    glyphs.set(code, { code, dwidth, w, h, xoff, yoff, bitmap });
    offset += bitmapLen;
  }

  return { pixelSize, ascent, glyphs };
}

export function resolveDefaultWqy16Url(): string {
  if (typeof chrome !== 'undefined' && chrome.runtime?.getURL) {
    return chrome.runtime.getURL('fonts/wqy16.bin.gz');
  }
  return './fonts/wqy16.bin.gz';
}

export function loadWqy16BitmapFont(url = resolveDefaultWqy16Url()): Promise<BitmapFont> {
  const cached = fontPromiseCache.get(url);
  if (cached) return cached;

  const task = (async () => {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('DecompressionStream is unavailable in this browser');
    }
    const response = await fetch(url);
    if (!response.ok || !response.body) {
      throw new Error(`Failed to fetch bitmap font (${response.status})`);
    }
    const stream = response.body.pipeThrough(
      new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
    );
    const buffer = await new Response(stream).arrayBuffer();
    return parseBitmapFontBuffer(buffer);
  })().catch((err) => {
    fontPromiseCache.delete(url);
    throw err;
  });

  fontPromiseCache.set(url, task);
  return task;
}

export function measureBitmapText(
  font: BitmapFont,
  text: string,
  fallbackCharWidth?: number,
): number {
  const fallbackW = fallbackCharWidth ?? Math.round(font.pixelSize * 0.65);
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    const glyph = code !== undefined ? font.glyphs.get(code) : undefined;
    width += glyph ? glyph.dwidth : fallbackW;
  }
  return width;
}

export function fitBitmapText(
  font: BitmapFont,
  text: string,
  maxWidth: number,
  fallbackCharWidth?: number,
): string {
  if (maxWidth <= 0) return '';
  if (measureBitmapText(font, text, fallbackCharWidth) <= maxWidth) return text;

  const fallbackW = fallbackCharWidth ?? Math.round(font.pixelSize * 0.65);
  const ellipsis = font.glyphs.has(0x2026) ? '…' : '...';
  const ellipsisW = measureBitmapText(font, ellipsis, fallbackW);
  if (ellipsisW > maxWidth) return '';

  let width = 0;
  let result = '';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    const glyph = code !== undefined ? font.glyphs.get(code) : undefined;
    const chW = glyph ? glyph.dwidth : fallbackW;
    if (width + chW + ellipsisW > maxWidth) break;
    width += chW;
    result += ch;
  }
  return `${result}${ellipsis}`;
}

export interface DrawBitmapTextOptions {
  color?: string;
  align?: 'left' | 'right' | 'center';
  maxWidth?: number;
  onMissingChar?: (
    ctx: CanvasRenderingContext2D,
    ch: string,
    x: number,
    topY: number,
    color: string,
  ) => number;
}

export function drawBitmapText(
  ctx: CanvasRenderingContext2D,
  font: BitmapFont,
  text: string,
  x: number,
  y: number,
  options: DrawBitmapTextOptions = {},
): number {
  const { color = '#000000', align = 'left', maxWidth, onMissingChar } = options;
  const fallbackW = Math.round(font.pixelSize * 0.65);
  const rendered =
    maxWidth !== undefined ? fitBitmapText(font, text, maxWidth, fallbackW) : text;

  const totalW = measureBitmapText(font, rendered, fallbackW);
  let cx =
    align === 'right'
      ? Math.round(x - totalW)
      : align === 'center'
        ? Math.round(x - totalW / 2)
        : Math.round(x);
  const startX = cx;
  const baseY = Math.round(y);

  ctx.fillStyle = color;

  for (const ch of rendered) {
    const code = ch.codePointAt(0);
    const glyph = code !== undefined ? font.glyphs.get(code) : undefined;
    if (!glyph) {
      if (onMissingChar) {
        cx += onMissingChar(ctx, ch, cx, baseY, color);
        ctx.fillStyle = color;
      } else {
        cx += fallbackW;
      }
      continue;
    }

    const gx = cx + glyph.xoff;
    const gy = baseY + font.ascent - glyph.h - glyph.yoff;
    const rowBytes = Math.ceil(glyph.w / 8);

    for (let row = 0; row < glyph.h; row++) {
      const rowOffset = row * rowBytes;
      let runStart = -1;

      for (let col = 0; col < glyph.w; col++) {
        const byte = glyph.bitmap[rowOffset + (col >> 3)];
        const bitOn = (byte & (1 << (7 - (col & 7)))) !== 0;

        if (bitOn) {
          if (runStart === -1) runStart = col;
        } else if (runStart !== -1) {
          ctx.fillRect(gx + runStart, gy + row, col - runStart, 1);
          runStart = -1;
        }
      }
      if (runStart !== -1) {
        ctx.fillRect(gx + runStart, gy + row, glyph.w - runStart, 1);
      }
    }

    cx += glyph.dwidth;
  }

  return cx - startX;
}
