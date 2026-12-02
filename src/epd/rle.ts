/**
 * RLE compression compatible with EPD-nRF5 firmware (`rle_decompress_from` in EPD_service.c)
 * and web controller (`html/js/rle.js`).
 */
export function rleCompress(data: Uint8Array, maxLiteralSize = 128): Uint8Array {
  if (!Number.isInteger(maxLiteralSize) || maxLiteralSize < 1) {
    throw new RangeError('maxLiteralSize must be a positive integer');
  }
  const literalLimit = Math.min(maxLiteralSize, 128);
  const result: number[] = [];
  let i = 0;

  while (i < data.length) {
    let runLen = 1;
    while (i + runLen < data.length && runLen < 130 && data[i + runLen] === data[i]) {
      runLen++;
    }

    if (runLen >= 3) {
      result.push(0x80 | (runLen - 3), data[i]);
      i += runLen;
      continue;
    }

    const literalStart = i;
    let literalLen = 0;
    while (i < data.length && literalLen < literalLimit) {
      if (i + 2 < data.length && data[i] === data[i + 1] && data[i] === data[i + 2]) {
        break;
      }
      literalLen++;
      i++;
    }

    if (literalLen === 0) {
      result.push(0x00, data[i++]);
    } else {
      result.push(literalLen - 1);
      for (let j = literalStart; j < literalStart + literalLen; j++) {
        result.push(data[j]);
      }
    }
  }

  return new Uint8Array(result);
}

/**
 * Splits an RLE stream at RLE-code boundaries so every packet is self-contained
 * and never exceeds `maxChunkSize` bytes.
 */
export function rleCompressMTU(data: Uint8Array, maxChunkSize: number): Uint8Array[] {
  if (!Number.isInteger(maxChunkSize) || maxChunkSize < 2) {
    throw new RangeError('maxChunkSize must be at least 2');
  }

  const maxLit = Math.min(maxChunkSize - 1, 128);
  const compressed = rleCompress(data, maxLit);
  const chunks: Uint8Array[] = [];
  let i = 0;
  let start = 0;

  while (i < compressed.length) {
    const control = compressed[i];
    const codeLen = control & 0x80 ? 2 : control + 2;

    if (i - start + codeLen > maxChunkSize && i > start) {
      chunks.push(compressed.slice(start, i));
      start = i;
    }
    i += codeLen;
  }

  if (i > start) {
    chunks.push(compressed.slice(start, i));
  }

  return chunks;
}
