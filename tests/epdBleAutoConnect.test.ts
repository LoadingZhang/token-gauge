import { afterEach, describe, expect, it, vi } from 'vitest';
import { EpdBleClient, findRememberedDevice } from '../src/epd/bleClient';
import { mergeEpdSettings } from '../src/epd/storage';
import {
  EPD_CONTROL_UUID,
  EPD_SERVICE_UUID,
  EPD_VERSION_UUID,
  EpdCmd,
  EpdConnectionState,
} from '../src/epd/types';

class MockGattCharacteristic extends EventTarget {
  readonly uuid = EPD_CONTROL_UUID;
  readonly properties = {
    broadcast: false,
    read: false,
    writeWithoutResponse: true,
    write: true,
    notify: true,
    indicate: false,
    authenticatedSignedWrites: false,
    reliableWrite: false,
    writableAuxiliaries: false,
  };
  value?: DataView;
  readonly written: Uint8Array[] = [];

  async startNotifications() {
    return this as unknown as BluetoothRemoteGATTCharacteristic;
  }

  async stopNotifications() {
    return this as unknown as BluetoothRemoteGATTCharacteristic;
  }

  async readValue() {
    return new DataView(new Uint8Array([0x1a]).buffer);
  }

  async writeValueWithResponse(data: BufferSource) {
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    this.written.push(new Uint8Array(bytes));
    if (bytes[0] === EpdCmd.INIT) {
      queueMicrotask(() => {
        const config = new Uint8Array([0x14, 0x13, 0x06, 0x05, 0x04, 0x03, 0x02, 0x02, 0xff, 0x12, 0x07, 0x01, 0x00]);
        this.value = new DataView(config.buffer);
        this.dispatchEvent(new Event('characteristicvaluechanged'));

        const mtuText = new TextEncoder().encode('mtu=244 rle=1');
        this.value = new DataView(mtuText.buffer);
        this.dispatchEvent(new Event('characteristicvaluechanged'));
      });
    }
  }

  async writeValueWithoutResponse(data: BufferSource) {
    await this.writeValueWithResponse(data);
  }

  async writeValue(data: BufferSource) {
    await this.writeValueWithResponse(data);
  }
}

function createMockBluetoothDevice(options: {
  id: string;
  name?: string;
  connectImpl?: (attempt: number, activeScanSignal?: AbortSignal) => Promise<void>;
  emitAdvertDelayMs?: number;
  onWatchAbort?: () => void;
}) {
  const device = new EventTarget() as BluetoothDevice & {
    id: string;
    name?: string;
    gatt: BluetoothRemoteGATTServer;
    watchAdvertisements: (opts?: { signal?: AbortSignal }) => Promise<void>;
  };
  const controlChar = new MockGattCharacteristic();
  let connected = false;
  let connectAttempt = 0;
  let lastScanSignal: AbortSignal | undefined;
  const disconnectSpy = vi.fn(() => {
    connected = false;
  });

  const versionChar = {
    readValue: async () => new DataView(new Uint8Array([0x1a]).buffer),
  };

  const service = {
    device,
    uuid: EPD_SERVICE_UUID,
    isPrimary: true,
    getCharacteristic: async (uuid: string) => {
      if (uuid === EPD_VERSION_UUID) {
        return versionChar as unknown as BluetoothRemoteGATTCharacteristic;
      }
      return controlChar as unknown as BluetoothRemoteGATTCharacteristic;
    },
  };

  device.id = options.id;
  device.name = options.name;
  device.gatt = {
    device,
    get connected() {
      return connected;
    },
    connect: async () => {
      connectAttempt++;
      if (options.connectImpl) {
        await options.connectImpl(connectAttempt, lastScanSignal);
      }
      connected = true;
      return device.gatt;
    },
    disconnect: disconnectSpy,
    getPrimaryService: async () => service as unknown as BluetoothRemoteGATTService,
  };

  device.watchAdvertisements = vi.fn(
    (opts?: { signal?: AbortSignal }) =>
      new Promise<void>((resolve) => {
        lastScanSignal = opts?.signal;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => {
          if (timer !== undefined) clearTimeout(timer);
          options.onWatchAbort?.();
          resolve();
        };
        if (opts?.signal) {
          if (opts.signal.aborted) {
            onAbort();
            return;
          }
          opts.signal.addEventListener('abort', onAbort, { once: true });
        }
        if (options.emitAdvertDelayMs !== undefined) {
          timer = setTimeout(() => {
            device.dispatchEvent(new Event('advertisementreceived'));
            resolve();
          }, options.emitAdvertDelayMs);
        } else {
          resolve();
        }
      }),
  );

  return {
    device,
    controlChar,
    disconnectSpy,
    getLastScanSignal: () => lastScanSignal,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('EPD auto-connect & remembered device matching', () => {
  it('prioritizes lastDeviceId > lastDeviceName > NRF_EPD prefix without matching unrelated devices', () => {
    const speaker = { id: 'dev-1', name: 'BT Speaker' } as BluetoothDevice;
    const epdOld = { id: 'dev-2', name: 'NRF_EPD_AAAA' } as BluetoothDevice;
    const epdTarget = { id: 'dev-3', name: 'NRF_EPD_33CD' } as BluetoothDevice;

    expect(
      findRememberedDevice([speaker, epdOld, epdTarget], {
        lastDeviceId: 'dev-3',
        lastDeviceName: 'NRF_EPD_AAAA',
      })?.id,
    ).toBe('dev-3');

    expect(
      findRememberedDevice([speaker, epdOld, epdTarget], {
        lastDeviceId: 'missing-id',
        lastDeviceName: 'NRF_EPD_AAAA',
      })?.id,
    ).toBe('dev-2');

    expect(findRememberedDevice([speaker, epdTarget])?.id).toBe('dev-3');
    expect(findRememberedDevice([speaker])).toBeUndefined();
  });

  it('defaults autoConnectOnOpen to true and persists lastDeviceId and refresh intervals', () => {
    const defaults = mergeEpdSettings(undefined);
    expect(defaults.autoConnectOnOpen).toBe(true);
    expect(defaults.lastDeviceId).toBeUndefined();
    expect(defaults.refreshIntervalMinutes).toBe(30);

    const saved = mergeEpdSettings({
      autoConnectOnOpen: false,
      lastDeviceId: 'dev-33cd',
      lastDeviceName: 'NRF_EPD_33CD',
      refreshIntervalMinutes: 180,
    });
    expect(saved.autoConnectOnOpen).toBe(false);
    expect(saved.lastDeviceId).toBe('dev-33cd');
    expect(saved.lastDeviceName).toBe('NRF_EPD_33CD');
    expect(saved.refreshIntervalMinutes).toBe(180);

    expect(mergeEpdSettings({ refreshIntervalMinutes: 360 }).refreshIntervalMinutes).toBe(360);
    expect(mergeEpdSettings({ refreshIntervalMinutes: 99 }).refreshIntervalMinutes).toBe(30);
  });

  it('connects immediately in phase 1 when cached GATT connect succeeds without waiting for adverts', async () => {
    const { device } = createMockBluetoothDevice({
      id: 'dev-33cd',
      name: 'NRF_EPD_33CD',
    });
    vi.stubGlobal('navigator', {
      bluetooth: {
        getDevices: vi.fn(async () => [device]),
        requestDevice: vi.fn(),
      },
    });

    const client = new EpdBleClient();
    const info = await client.autoConnectLastDevice({
      lastDeviceId: 'dev-33cd',
      lastDeviceName: 'NRF_EPD_33CD',
    });

    expect(info?.id).toBe('dev-33cd');
    expect(device.watchAdvertisements).not.toHaveBeenCalled();
    expect(client.isConnected()).toBe(true);
  });

  it('falls back to advertisement watch and keeps scan alive until GATT connect finishes', async () => {
    let scanAbortedDuringConnect: boolean | undefined;
    const abortSpy = vi.fn();
    const { device, getLastScanSignal } = createMockBluetoothDevice({
      id: 'dev-33cd',
      name: 'NRF_EPD_33CD',
      emitAdvertDelayMs: 10,
      onWatchAbort: abortSpy,
      connectImpl: async (attempt, scanSignal) => {
        if (attempt === 1) {
          throw new Error('Device is no longer in range');
        }
        scanAbortedDuringConnect = scanSignal?.aborted;
      },
    });
    vi.stubGlobal('navigator', {
      bluetooth: {
        getDevices: vi.fn(async () => [device]),
        requestDevice: vi.fn(),
      },
    });

    const states: EpdConnectionState[] = [];
    const client = new EpdBleClient({
      onStateChange: (s) => states.push(s),
    });

    const info = await client.autoConnectLastDevice({
      lastDeviceId: 'dev-33cd',
      lastDeviceName: 'NRF_EPD_33CD',
      timeoutMs: 500,
      retryDelayMs: 5,
    });

    expect(info).not.toBeNull();
    expect(info!.mtu).toBe(244);
    expect(info!.rleSupport).toBe(true);
    expect(info!.driverName).toBe('4.2寸 (三色, SSD1619)');
    expect(scanAbortedDuringConnect).toBe(false);
    expect(getLastScanSignal()?.aborted).toBe(true);
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(client.isConnected()).toBe(true);
    expect(states.at(-1)).toBe('connected');
    expect(states).not.toContain('error');
  });

  it('handles hanging GATT connect via timeout cleanup and recovers silently to disconnected', async () => {
    const { device, disconnectSpy } = createMockBluetoothDevice({
      id: 'dev-33cd',
      name: 'NRF_EPD_33CD',
      connectImpl: () => new Promise<void>(() => {}), // hangs indefinitely
    });
    vi.stubGlobal('navigator', {
      bluetooth: {
        getDevices: vi.fn(async () => [device]),
        requestDevice: vi.fn(),
      },
    });

    const states: EpdConnectionState[] = [];
    const logs: string[] = [];
    const client = new EpdBleClient({
      onStateChange: (s) => states.push(s),
      onLog: (msg) => logs.push(msg),
    });

    const info = await client.autoConnectLastDevice({
      lastDeviceId: 'dev-33cd',
      fastConnectTimeoutMs: 20,
      timeoutMs: 20,
      retryDelayMs: 5,
    });

    expect(info).toBeNull();
    expect(disconnectSpy).toHaveBeenCalled();
    expect(client.isConnected()).toBe(false);
    expect(states.at(-1)).toBe('disconnected');
    expect(states).not.toContain('error');
    expect(logs.some((line) => line.includes('GATT 连接超时'))).toBe(true);
  });

  it('aborts advertisement watch cleanly when cancelled or when no permitted devices exist', async () => {
    const abortedSpy = vi.fn();
    const { device } = createMockBluetoothDevice({
      id: 'dev-33cd',
      name: 'NRF_EPD_33CD',
      connectImpl: async () => {
        throw new Error('Device is no longer in range');
      },
      onWatchAbort: abortedSpy,
    });
    vi.stubGlobal('navigator', {
      bluetooth: {
        getDevices: vi.fn(async () => [device]),
        requestDevice: vi.fn(),
      },
    });

    const client = new EpdBleClient();
    const pending = client.autoConnectLastDevice({
      lastDeviceId: 'dev-33cd',
      timeoutMs: 5_000,
    });

    await new Promise((r) => setTimeout(r, 15));
    client.cancelAutoConnect();
    const result = await pending;

    expect(result).toBeNull();
    expect(abortedSpy).toHaveBeenCalledTimes(1);
    expect(client.getState()).toBe('disconnected');

    const logs: string[] = [];
    const emptyClient = new EpdBleClient({ onLog: (msg) => logs.push(msg) });
    vi.stubGlobal('navigator', {
      bluetooth: {
        getDevices: vi.fn(async () => []),
        requestDevice: vi.fn(),
      },
    });
    expect(await emptyClient.autoConnectLastDevice()).toBeNull();
    expect(logs.some((line) => line.includes('已授权蓝牙设备 (0)'))).toBe(true);
  });

  it('logs backend flag guidance when getDevices() returns empty array', async () => {
    const logs: string[] = [];
    const client = new EpdBleClient({ onLog: (msg) => logs.push(msg) });
    vi.stubGlobal('navigator', {
      bluetooth: {
        getDevices: vi.fn(async () => []),
        requestDevice: vi.fn(),
      },
    });

    const info = await client.autoConnectLastDevice({
      lastDeviceId: 'dev-33cd',
      lastDeviceName: 'NRF_EPD_33CD',
    });

    expect(info).toBeNull();
    expect(
      logs.some((line) => line.includes('#enable-web-bluetooth-new-permissions-backend')),
    ).toBe(true);
  });
});
