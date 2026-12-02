import { describe, expect, it } from 'vitest';
import {
  buildImagePacketFlags,
  buildPlanePackets,
  buildSetTimePayload,
  parseConfigNotify,
  parseTextNotify,
} from '../src/epd/protocol';
import { EpdCmd } from '../src/epd/types';

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

describe('EPD BLE protocol helpers', () => {
  it('parses the hardware baseline config notification for SSD1619 4.2" BWR', () => {
    const parsed = parseConfigNotify(hexToBytes('1413060504030202ff12070100'));
    expect(parsed).toEqual({
      configHex: '1413060504030202ff12070100',
      pinsHex: '1413060504030207',
      driverId: 0x02,
      driverName: '4.2寸 (三色, SSD1619)',
    });
  });

  it('parses mtu, rle flag, and device time text notifications', () => {
    expect(parseTextNotify('mtu=244 rle=1')).toEqual({
      mtu: 244,
      rleSupport: true,
    });
    expect(parseTextNotify('mtu=23')).toEqual({
      mtu: 23,
    });
    expect(parseTextNotify('t=1763990000')).toEqual({
      deviceTimeSec: 1763990000,
    });
  });

  it('builds WRITE_IMG flags for both legacy (<0x1a) and RLE-capable (>=0x1a) firmware', () => {
    expect(buildImagePacketFlags('bw', 0, true, true)).toBe(0x06);
    expect(buildImagePacketFlags('bw', 1, true, true)).toBe(0x04);
    expect(buildImagePacketFlags('red', 0, true, false)).toBe(0x03);
    expect(buildImagePacketFlags('red', 2, true, false)).toBe(0x01);

    expect(buildImagePacketFlags('bw', 0, false, false)).toBe(0x0f);
    expect(buildImagePacketFlags('bw', 1, false, false)).toBe(0xff);
    expect(buildImagePacketFlags('red', 0, false, false)).toBe(0x00);
    expect(buildImagePacketFlags('red', 1, false, false)).toBe(0xf0);
  });

  it('uses RLE when smaller and falls back to plain chunks when incompressible', () => {
    const blankPlane = new Uint8Array(15_000).fill(0xff);
    const rleResult = buildPlanePackets(blankPlane, 'bw', {
      chunkSize: 18,
      newProtocol: true,
      preferRle: true,
    });
    expect(rleResult.usedRle).toBe(true);
    expect(rleResult.payloadBytes).toBeLessThan(400);
    expect(rleResult.packets[0][0]).toBe(EpdCmd.WRITE_IMG);
    expect(rleResult.packets[0][1]).toBe(0x06);

    const noisyPlane = new Uint8Array(64);
    for (let i = 0; i < noisyPlane.length; i++) {
      noisyPlane[i] = (i * 53 + 7) & 0xff;
    }
    const plainFallback = buildPlanePackets(noisyPlane, 'red', {
      chunkSize: 18,
      newProtocol: true,
      preferRle: true,
    });
    expect(plainFallback.usedRle).toBe(false);
    expect(plainFallback.payloadBytes).toBe(64);
    expect(plainFallback.packets[0][1]).toBe(0x03);
    expect(plainFallback.packets[1][1]).toBe(0x01);
  });

  it('encodes SET_TIME payload with big-endian unix seconds and display mode', () => {
    const date = new Date('2026-11-24T12:00:00Z');
    const payload = buildSetTimePayload(date, 1);
    expect(payload.length).toBe(6);
    const decodedSec =
      ((payload[0] << 24) | (payload[1] << 16) | (payload[2] << 8) | payload[3]) >>> 0;
    expect(decodedSec).toBe(Math.floor(date.getTime() / 1000));
    expect(payload[5]).toBe(1);
  });
});
