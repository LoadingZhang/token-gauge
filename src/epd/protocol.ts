import { rleCompressMTU } from './rle';
import { EPD_DRIVERS, EpdCmd } from './types';

export function bytesToHex(data: Uint8Array): string {
  let out = '';
  for (let i = 0; i < data.length; i++) {
    out += data[i].toString(16).padStart(2, '0');
  }
  return out;
}

export interface ParsedConfigNotify {
  configHex: string;
  pinsHex: string;
  driverId: number;
  driverName: string;
}

/**
 * Parses the initial binary configuration notification sent by EPD-nRF5 after INIT.
 * Example payload: `1413060504030202ff12070100` (driverId = data[7] = 0x02).
 */
export function parseConfigNotify(data: Uint8Array): ParsedConfigNotify | undefined {
  if (data.length < 8) return undefined;

  const configHex = bytesToHex(data);
  let pinsHex = bytesToHex(data.slice(0, 7));
  if (data.length > 10) {
    pinsHex += bytesToHex(data.slice(10, 11));
  }

  const driverId = data[7];
  const driverName =
    EPD_DRIVERS[driverId] ?? `未知驱动 (0x${driverId.toString(16).padStart(2, '0')})`;

  return {
    configHex,
    pinsHex,
    driverId,
    driverName,
  };
}

export interface ParsedTextNotify {
  mtu?: number;
  rleSupport?: boolean;
  deviceTimeSec?: number;
}

export function parseTextNotify(text: string): ParsedTextNotify {
  const result: ParsedTextNotify = {};
  const trimmed = text.trim();

  const mtuMatch = /(?:^|\s)mtu=(\d+)/.exec(trimmed);
  if (mtuMatch) {
    const parsedMtu = Number.parseInt(mtuMatch[1], 10);
    if (Number.isFinite(parsedMtu) && parsedMtu > 0) {
      result.mtu = parsedMtu;
    }
  }

  if (/(?:^|\s)rle=1(?:\s|$)/.test(trimmed)) {
    result.rleSupport = true;
  }

  const timeMatch = /^t=(\d+)/.exec(trimmed);
  if (timeMatch) {
    const parsedTime = Number.parseInt(timeMatch[1], 10);
    if (Number.isFinite(parsedTime)) {
      result.deviceTimeSec = parsedTime;
    }
  }

  return result;
}

export function buildImagePacketFlags(
  step: 'bw' | 'red',
  chunkIndex: number,
  newProtocol: boolean,
  useRle: boolean,
): number {
  if (!newProtocol) {
    return (step === 'bw' ? 0x0f : 0x00) | (chunkIndex === 0 ? 0x00 : 0xf0);
  }
  return (step === 'bw' ? 0x00 : 0x01) | (chunkIndex === 0 ? 0x02 : 0x00) | (useRle ? 0x04 : 0x00);
}

export function buildPlanePackets(
  plane: Uint8Array,
  step: 'bw' | 'red',
  options: {
    chunkSize: number;
    newProtocol: boolean;
    preferRle?: boolean;
  },
): { packets: Uint8Array[]; usedRle: boolean; payloadBytes: number } {
  const { chunkSize, newProtocol, preferRle = true } = options;
  if (!Number.isInteger(chunkSize) || chunkSize < 2) {
    throw new RangeError('chunkSize must be an integer >= 2');
  }

  let chunks: Uint8Array[];
  let usedRle = false;
  let payloadBytes = plane.length;

  if (newProtocol && preferRle) {
    const compressedChunks = rleCompressMTU(plane, chunkSize);
    const compressedSize = compressedChunks.reduce((sum, item) => sum + item.length, 0);
    if (compressedSize < plane.length) {
      chunks = compressedChunks;
      usedRle = true;
      payloadBytes = compressedSize;
    } else {
      chunks = splitPlainChunks(plane, chunkSize);
    }
  } else {
    chunks = splitPlainChunks(plane, chunkSize);
  }

  const packets = chunks.map((chunk, index) => {
    const flags = buildImagePacketFlags(step, index, newProtocol, usedRle);
    const packet = new Uint8Array(2 + chunk.length);
    packet[0] = EpdCmd.WRITE_IMG;
    packet[1] = flags;
    packet.set(chunk, 2);
    return packet;
  });

  return { packets, usedRle, payloadBytes };
}

function splitPlainChunks(data: Uint8Array, chunkSize: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    chunks.push(data.slice(offset, offset + chunkSize));
  }
  return chunks;
}

/**
 * Builds EPD_CMD_SET_TIME payload matching `syncTime()` in `html/js/main.js`.
 * `mode = 1` switches back to calendar mode; `mode = 2` switches to clock mode.
 */
export function buildSetTimePayload(date = new Date(), mode = 1): Uint8Array {
  const timestampSec = Math.floor(date.getTime() / 1000);
  const tzOffsetHours = Math.trunc(-date.getTimezoneOffset() / 60);
  return new Uint8Array([
    (timestampSec >>> 24) & 0xff,
    (timestampSec >>> 16) & 0xff,
    (timestampSec >>> 8) & 0xff,
    timestampSec & 0xff,
    tzOffsetHours & 0xff,
    mode & 0xff,
  ]);
}
