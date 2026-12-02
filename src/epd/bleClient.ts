import {
  buildPlanePackets,
  buildSetTimePayload,
  bytesToHex,
  parseConfigNotify,
  parseTextNotify,
} from './protocol';
import {
  EPD_CONTROL_UUID,
  EPD_SERVICE_UUID,
  EPD_VERSION_UUID,
  EpdCmd,
  EpdConnectionState,
  EpdDeviceInfo,
  EpdPushSummary,
  EpdTransferProgress,
} from './types';

export type EpdLogDirection = 'tx' | 'rx' | 'info' | 'error';

export interface EpdBleCallbacks {
  onStateChange?: (state: EpdConnectionState) => void;
  onDeviceInfo?: (info: EpdDeviceInfo | null) => void;
  onLog?: (message: string, direction?: EpdLogDirection) => void;
}

const DEFAULT_MTU = 20;
const MAX_SAFE_MTU = 244;
const INIT_SETTLE_MS = 300;
const MTU_WAIT_MS = 2500;
const AUTO_CONNECT_FAST_TIMEOUT_MS = 3500;
const AUTO_CONNECT_ADVERT_TIMEOUT_MS = 15_000;
const RECONNECT_ADVERT_TIMEOUT_MS = 8_000;
const GATT_CONNECT_TIMEOUT_MS = 10_000;

export interface RememberedDevicePrefs {
  lastDeviceId?: string;
  lastDeviceName?: string;
}

export function findRememberedDevice(
  devices: BluetoothDevice[],
  prefs: RememberedDevicePrefs = {},
): BluetoothDevice | undefined {
  if (devices.length === 0) return undefined;
  if (prefs.lastDeviceId) {
    const byId = devices.find((d) => d.id === prefs.lastDeviceId);
    if (byId) return byId;
  }
  if (prefs.lastDeviceName) {
    const byName = devices.find((d) => d.name === prefs.lastDeviceName);
    if (byName) return byName;
  }
  return devices.find((d) => d.name?.startsWith('NRF_EPD'));
}

type AdvertisementWaitResult = 'received' | 'unsupported' | 'timeout' | 'aborted';

interface AdvertisementWaitOutcome {
  status: AdvertisementWaitResult;
  errorMessage?: string;
  stopWatch: () => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class EpdBleClient {
  private callbacks: EpdBleCallbacks;
  private device: BluetoothDevice | null = null;
  private gattServer: BluetoothRemoteGATTServer | null = null;
  private controlChar: BluetoothRemoteGATTCharacteristic | null = null;
  private deviceInfo: EpdDeviceInfo | null = null;
  private state: EpdConnectionState = 'disconnected';
  private notifyIndex = 0;
  private textDecoder = new TextDecoder();
  private mtuWaiters: Array<() => void> = [];
  private autoConnectAbort: AbortController | null = null;
  private busy = false;

  private readonly handleDisconnected = (): void => {
    const name = this.device?.name || '设备';
    this.clearGattHandles();
    this.setState('disconnected');
    this.log(`蓝牙连接已断开 (${name})`, 'info');
  };

  private readonly handleCharacteristicNotify = (event: Event): void => {
    const target = event.target as BluetoothRemoteGATTCharacteristic | null;
    const view = target?.value;
    if (!view) return;
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const idx = this.notifyIndex++;

    if (idx === 0) {
      const parsedConfig = parseConfigNotify(bytes);
      const asAscii = this.textDecoder.decode(bytes);
      const looksLikeText = asAscii.startsWith('mtu=') || asAscii.startsWith('t=');

      if (parsedConfig && !looksLikeText) {
        this.log(`收到配置: ${parsedConfig.configHex} (${parsedConfig.driverName})`, 'rx');
        if (this.deviceInfo) {
          this.deviceInfo = {
            ...this.deviceInfo,
            configHex: parsedConfig.configHex,
            driverId: parsedConfig.driverId,
            driverName: parsedConfig.driverName,
          };
          this.callbacks.onDeviceInfo?.(this.deviceInfo);
        }
        return;
      }
    }

    const text = this.textDecoder.decode(bytes);
    this.log(text, 'rx');
    const parsedText = parseTextNotify(text);
    if (this.deviceInfo) {
      let updated = false;
      const next = { ...this.deviceInfo };
      if (parsedText.mtu !== undefined) {
        next.mtu = parsedText.mtu;
        updated = true;
      }
      if (parsedText.rleSupport !== undefined) {
        next.rleSupport = parsedText.rleSupport;
        updated = true;
      }
      if (parsedText.deviceTimeSec !== undefined) {
        next.deviceTimeSec = parsedText.deviceTimeSec;
        updated = true;
      }
      if (updated) {
        this.deviceInfo = next;
        this.callbacks.onDeviceInfo?.(this.deviceInfo);
      }
    }

    if (parsedText.mtu !== undefined) {
      this.resolveMtuWaiters();
    }
  };

  constructor(callbacks: EpdBleCallbacks = {}) {
    this.callbacks = callbacks;
  }

  static isSupported(): boolean {
    return typeof navigator !== 'undefined' && Boolean(navigator.bluetooth);
  }

  async getPermittedDevices(): Promise<BluetoothDevice[]> {
    if (!EpdBleClient.isSupported()) {
      return [];
    }
    if (!navigator.bluetooth?.getDevices) {
      this.log('当前浏览器未提供 navigator.bluetooth.getDevices() 接口', 'info');
      return [];
    }
    try {
      return await navigator.bluetooth.getDevices();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log(`读取已授权蓝牙设备失败: ${message}`, 'error');
      return [];
    }
  }

  getState(): EpdConnectionState {
    return this.state;
  }

  getDeviceInfo(): EpdDeviceInfo | null {
    return this.deviceInfo;
  }

  isConnected(): boolean {
    return Boolean(this.gattServer?.connected && this.controlChar);
  }

  cancelAutoConnect(): void {
    if (!this.autoConnectAbort) return;
    const controller = this.autoConnectAbort;
    this.autoConnectAbort = null;
    controller.abort();
    if (this.state === 'connecting' && !this.isConnected()) {
      this.setState('disconnected');
    }
  }

  async connect(options?: {
    acceptAllDevices?: boolean;
    existingDevice?: BluetoothDevice;
  }): Promise<EpdDeviceInfo> {
    if (!EpdBleClient.isSupported() || !navigator.bluetooth) {
      throw new Error('当前浏览器不支持 Web Bluetooth，请使用新版 Edge 或 Chrome。');
    }

    this.cancelAutoConnect();

    let targetDevice = options?.existingDevice;
    if (!targetDevice) {
      const requestOptions: RequestDeviceOptions = options?.acceptAllDevices
        ? {
            acceptAllDevices: true,
            optionalServices: [EPD_SERVICE_UUID],
          }
        : {
            filters: [{ namePrefix: 'NRF_EPD' }],
            optionalServices: [EPD_SERVICE_UUID],
          };

      this.log(
        options?.acceptAllDevices ? '正在搜索全部蓝牙设备...' : '正在搜索 NRF_EPD 设备...',
        'info',
      );
      targetDevice = await navigator.bluetooth.requestDevice(requestOptions);
    }

    this.attachDevice(targetDevice);
    return this.establishGatt(targetDevice);
  }

  async autoConnectLastDevice(
    prefs?: RememberedDevicePrefs & {
      timeoutMs?: number;
      fastConnectTimeoutMs?: number;
      retryDelayMs?: number;
    },
  ): Promise<EpdDeviceInfo | null> {
    if (!EpdBleClient.isSupported() || this.busy) {
      return null;
    }
    if (this.isConnected() && this.deviceInfo) {
      return this.deviceInfo;
    }

    this.cancelAutoConnect();
    const permitted = await this.getPermittedDevices();
    const summary = permitted.map((d) => d.name || d.id.slice(0, 8)).join(', ');
    this.log(`已授权蓝牙设备 (${permitted.length}): ${summary || '无'}`, 'info');

    const matched = findRememberedDevice(permitted, prefs);
    if (!matched) {
      if (permitted.length === 0) {
        this.log(
          '未找到已持久化授权的蓝牙设备。请在 edge://flags（或 chrome://flags）开启 #enable-web-bluetooth-new-permissions-backend 并重启浏览器，再手动连接一次。',
          'info',
        );
      } else {
        this.log('已授权设备列表中未匹配到上次墨水屏，请手动点击「连接墨水屏」重新选择。', 'info');
      }
      return null;
    }

    const controller = new AbortController();
    this.autoConnectAbort = controller;
    const name = matched.name || matched.id.slice(0, 8);
    const fastTimeoutMs = prefs?.fastConnectTimeoutMs ?? AUTO_CONNECT_FAST_TIMEOUT_MS;
    const retryDelayMs = prefs?.retryDelayMs ?? 600;
    this.setState('connecting');

    try {
      this.attachDevice(matched);

      // Phase 1: fast direct connect probe (instant when macOS CoreBluetooth still caches the peripheral).
      this.log(`尝试直接连接上次设备 ${name}...`, 'info');
      let lastErrorMsg = '';
      try {
        return await this.establishGatt(matched, {
          silentFailure: true,
          connectTimeoutMs: fastTimeoutMs,
        });
      } catch (fastErr) {
        if (controller.signal.aborted) {
          return null;
        }
        lastErrorMsg = fastErr instanceof Error ? fastErr.message : String(fastErr);
        this.log(`直连 ${name} 未就绪 (${lastErrorMsg})，监听蓝牙广播...`, 'info');
      }

      // Phase 2: watch BLE advertisements and keep scan active while establishGatt runs.
      const waitOutcome = await this.waitForAdvertisement(
        matched,
        prefs?.timeoutMs ?? AUTO_CONNECT_ADVERT_TIMEOUT_MS,
        controller,
      );

      if (waitOutcome.status === 'aborted' || controller.signal.aborted) {
        waitOutcome.stopWatch();
        return null;
      }

      try {
        if (waitOutcome.status === 'received') {
          this.log(`收到 ${name} 蓝牙广播，正在连接...`, 'info');
          try {
            return await this.establishGatt(matched, { silentFailure: true });
          } catch (firstAdvertErr) {
            if (controller.signal.aborted) return null;
            const msg = firstAdvertErr instanceof Error ? firstAdvertErr.message : String(firstAdvertErr);
            this.log(`首次连接未成功 (${msg})，短暂等待后重试...`, 'info');
            await sleep(retryDelayMs);
            if (controller.signal.aborted) return null;
            return await this.establishGatt(matched, { silentFailure: true });
          }
        }

        if (waitOutcome.status === 'timeout') {
          this.log(`未在限定时间内收到 ${name} 广播，尝试再次直连...`, 'info');
        } else {
          const reason = waitOutcome.errorMessage ? `: ${waitOutcome.errorMessage}` : '';
          this.log(`广播监听不可用${reason}，尝试直连 ${name}...`, 'info');
        }

        await sleep(Math.min(retryDelayMs, 500));
        if (controller.signal.aborted) return null;
        return await this.establishGatt(matched, {
          silentFailure: true,
          connectTimeoutMs: fastTimeoutMs,
        });
      } catch (finalErr) {
        const finalMsg = finalErr instanceof Error ? finalErr.message : String(finalErr);
        if (!controller.signal.aborted && !this.isConnected()) {
          this.clearGattHandles();
          this.setState('disconnected');
          this.log(`自动连接 ${name} 未成功 (${finalMsg})，请确认设备在附近后重试。`, 'info');
        }
        return null;
      } finally {
        waitOutcome.stopWatch();
      }
    } finally {
      if (this.autoConnectAbort === controller) {
        this.autoConnectAbort = null;
      }
    }
  }

  async reconnect(preferred?: string | RememberedDevicePrefs): Promise<EpdDeviceInfo> {
    this.cancelAutoConnect();
    const prefs: RememberedDevicePrefs =
      typeof preferred === 'string' ? { lastDeviceName: preferred } : (preferred ?? {});

    if (!this.device) {
      const permitted = await this.getPermittedDevices();
      const matched = findRememberedDevice(permitted, prefs);
      if (!matched) {
        throw new Error('尚未授权蓝牙设备，请先点击「连接墨水屏」。');
      }
      this.attachDevice(matched);
    }

    const target = this.device!;
    if (this.gattServer?.connected) {
      this.gattServer.disconnect();
      await sleep(200);
    }

    const canWatch = typeof target.watchAdvertisements === 'function';
    try {
      return await this.establishGatt(target, { silentFailure: canWatch });
    } catch (firstErr) {
      if (canWatch) {
        this.setState('connecting');
        this.log(`直连 ${target.name || '设备'} 未响应，监听广播后重试...`, 'info');
        const controller = new AbortController();
        const waitOutcome = await this.waitForAdvertisement(
          target,
          RECONNECT_ADVERT_TIMEOUT_MS,
          controller,
        );
        try {
          if (waitOutcome.status === 'received') {
            return await this.establishGatt(target);
          }
        } finally {
          waitOutcome.stopWatch();
        }
        const message = firstErr instanceof Error ? firstErr.message : '蓝牙重连失败';
        this.log(`重连失败: ${message}`, 'error');
        this.setState('error');
      }
      throw firstErr;
    }
  }

  disconnect(): void {
    this.cancelAutoConnect();
    this.resolveMtuWaiters();
    if (this.device) {
      this.device.removeEventListener('gattserverdisconnected', this.handleDisconnected);
    }
    if (this.gattServer?.connected) {
      this.gattServer.disconnect();
    }
    this.clearGattHandles();
    this.deviceInfo = null;
    this.callbacks.onDeviceInfo?.(null);
    this.setState('disconnected');
    this.log('已主动断开蓝牙连接', 'info');
  }

  async sendPlanes(
    black: Uint8Array,
    red: Uint8Array,
    options?: {
      preferRle?: boolean;
      interleavedCount?: number;
      remembered?: RememberedDevicePrefs;
      onProgress?: (progress: EpdTransferProgress) => void;
    },
  ): Promise<EpdPushSummary> {
    if (this.busy) {
      throw new Error('墨水屏正在传输数据，请等待当前任务完成。');
    }
    this.busy = true;

    try {
      if (!this.isConnected()) {
        this.log('蓝牙未连接，尝试自动重连...', 'info');
        await this.reconnect(options?.remembered);
      }

      const char = this.controlChar;
      const info = this.deviceInfo;
      if (!char || !info) {
        throw new Error('EPD 控制特征未就绪');
      }

      this.setState('transferring');
      const startTime = performance.now();

      await this.writeRaw(char, new Uint8Array([EpdCmd.INIT]), true);
      await sleep(INIT_SETTLE_MS);

      const effectiveMtu = Math.max(DEFAULT_MTU, Math.min(info.mtu || DEFAULT_MTU, MAX_SAFE_MTU));
      const chunkSize = Math.max(2, effectiveMtu - 2);
      const newProtocol = info.rleSupport || info.firmwareVersion >= 0x1a;
      const preferRle = options?.preferRle ?? true;
      const interleavedCount = options?.interleavedCount ?? 20;

      const bw = buildPlanePackets(black, 'bw', { chunkSize, newProtocol, preferRle });
      const redResult = buildPlanePackets(red, 'red', { chunkSize, newProtocol, preferRle });
      const usedRle = bw.usedRle || redResult.usedRle;

      this.log(
        `开始推送图像: MTU=${effectiveMtu}, 分片=${chunkSize}B, RLE=${usedRle ? '开启' : '关闭'}, 黑白=${bw.packets.length}包(${bw.payloadBytes}B), 红色=${redResult.packets.length}包(${redResult.payloadBytes}B)`,
        'info',
      );

      await this.writePackets(char, bw.packets, 'bw', bw.usedRle, interleavedCount, startTime, options?.onProgress);
      await this.writePackets(
        char,
        redResult.packets,
        'red',
        redResult.usedRle,
        interleavedCount,
        startTime,
        options?.onProgress,
      );

      options?.onProgress?.({
        step: 'refresh',
        chunkIndex: 1,
        totalChunks: 1,
        usedRle,
        elapsedMs: Math.round(performance.now() - startTime),
      });

      // SSD1619 full refresh takes ~15-30s; writeWithoutResponse avoids GATT response timeouts.
      await this.writeRaw(char, new Uint8Array([EpdCmd.REFRESH]), !char.properties.writeWithoutResponse);

      const elapsedMs = Math.round(performance.now() - startTime);
      this.log(`图像传输完成 (${(elapsedMs / 1000).toFixed(1)}s)，屏幕正在物理刷新...`, 'info');

      return {
        packetCount: bw.packets.length + redResult.packets.length,
        bwBytes: bw.payloadBytes,
        redBytes: redResult.payloadBytes,
        usedRle,
        chunkSize,
        elapsedMs,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : '蓝牙传输失败';
      this.log(`推送失败: ${message}`, 'error');
      this.setState(this.isConnected() ? 'connected' : 'error');
      throw err;
    } finally {
      this.busy = false;
      if (this.state === 'transferring') {
        this.setState(this.isConnected() ? 'connected' : 'disconnected');
      }
    }
  }

  async clearScreen(): Promise<void> {
    if (this.busy) throw new Error('正在传输中，请稍候');
    if (!this.isConnected()) {
      await this.reconnect();
    }
    const char = this.controlChar;
    if (!char) throw new Error('EPD 控制特征未就绪');
    await this.writeRaw(char, new Uint8Array([EpdCmd.INIT]), true);
    await sleep(150);
    await this.writeRaw(char, new Uint8Array([EpdCmd.CLEAR]), !char.properties.writeWithoutResponse);
    this.log('已发送清屏指令', 'info');
  }

  async restoreCalendarMode(): Promise<void> {
    if (this.busy) throw new Error('正在传输中，请稍候');
    if (!this.isConnected()) {
      await this.reconnect();
    }
    const char = this.controlChar;
    if (!char) throw new Error('EPD 控制特征未就绪');
    const payload = buildSetTimePayload(new Date(), 1);
    const packet = new Uint8Array(1 + payload.length);
    packet[0] = EpdCmd.SET_TIME;
    packet.set(payload, 1);
    await this.writeRaw(char, packet, true);
    this.log('已发送日历模式同步指令', 'info');
  }

  private async connectGattWithTimeout(
    targetDevice: BluetoothDevice,
    timeoutMs: number,
  ): Promise<BluetoothRemoteGATTServer> {
    const gatt = targetDevice.gatt;
    if (!gatt) {
      throw new Error('该设备不支持 GATT 连接');
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        gatt.connect(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            try {
              gatt.disconnect();
            } catch {
              // Ignore cleanup errors on timed out handle.
            }
            reject(new Error(`GATT 连接超时 (${Math.max(1, Math.round(timeoutMs / 1000))}s)`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async establishGatt(
    targetDevice: BluetoothDevice,
    options?: { silentFailure?: boolean; connectTimeoutMs?: number },
  ): Promise<EpdDeviceInfo> {
    if (this.state !== 'connecting') {
      this.setState('connecting');
    }
    this.clearGattHandles();

    try {
      const name = targetDevice.name || '未知设备';
      this.log(`正在连接 ${name}...`, 'info');
      const server = await this.connectGattWithTimeout(
        targetDevice,
        options?.connectTimeoutMs ?? GATT_CONNECT_TIMEOUT_MS,
      );
      this.gattServer = server;

      const service = await server.getPrimaryService(EPD_SERVICE_UUID);
      const char = await service.getCharacteristic(EPD_CONTROL_UUID);
      this.controlChar = char;

      let firmwareVersion = 0x15;
      try {
        const verChar = await service.getCharacteristic(EPD_VERSION_UUID);
        const verData = await verChar.readValue();
        if (verData.byteLength > 0) {
          firmwareVersion = verData.getUint8(0);
        }
      } catch {
        firmwareVersion = 0x15;
      }

      this.deviceInfo = {
        name,
        id: targetDevice.id,
        firmwareVersion,
        firmwareHex: `0x${firmwareVersion.toString(16)}`,
        mtu: DEFAULT_MTU,
        rleSupport: firmwareVersion >= 0x1a,
      };
      this.callbacks.onDeviceInfo?.(this.deviceInfo);
      this.log(`已连接服务，固件版本: ${this.deviceInfo.firmwareHex}`, 'info');

      this.notifyIndex = 0;
      char.removeEventListener('characteristicvaluechanged', this.handleCharacteristicNotify);
      char.addEventListener('characteristicvaluechanged', this.handleCharacteristicNotify);
      await char.startNotifications();

      const mtuPromise = this.waitForMtu(MTU_WAIT_MS);
      await this.writeRaw(char, new Uint8Array([EpdCmd.INIT]), true);
      await mtuPromise;

      this.setState('connected');
      return this.deviceInfo;
    } catch (err) {
      this.clearGattHandles();
      if (!options?.silentFailure) {
        const message = err instanceof Error ? err.message : '蓝牙连接失败';
        this.log(`连接失败: ${message}`, 'error');
        this.setState('error');
      }
      throw err;
    }
  }

  private async writePackets(
    char: BluetoothRemoteGATTCharacteristic,
    packets: Uint8Array[],
    step: 'bw' | 'red',
    usedRle: boolean,
    interleavedCount: number,
    startTime: number,
    onProgress?: (progress: EpdTransferProgress) => void,
  ): Promise<void> {
    let canWriteWithoutResponse = char.properties.writeWithoutResponse;
    let noReplyLeft = interleavedCount;

    for (let i = 0; i < packets.length; i++) {
      const isLast = i === packets.length - 1;
      const shouldConfirm = !canWriteWithoutResponse || isLast || noReplyLeft <= 0;
      const withResponse = shouldConfirm;

      try {
        await this.writeRaw(char, packets[i], withResponse, i < 2);
      } catch (err) {
        if (!withResponse) {
          canWriteWithoutResponse = false;
          await this.writeRaw(char, packets[i], true, false);
        } else {
          throw err;
        }
      }

      if (shouldConfirm) {
        noReplyLeft = interleavedCount;
      } else {
        noReplyLeft--;
      }

      onProgress?.({
        step,
        chunkIndex: i + 1,
        totalChunks: packets.length,
        usedRle,
        elapsedMs: Math.round(performance.now() - startTime),
      });
    }
  }

  private async writeRaw(
    char: BluetoothRemoteGATTCharacteristic,
    payload: Uint8Array,
    withResponse: boolean,
    logBytes = true,
  ): Promise<void> {
    if (logBytes) {
      this.log(bytesToHex(payload), 'tx');
    }
    const copy = new Uint8Array(payload);
    if (withResponse) {
      await char.writeValueWithResponse(copy);
    } else {
      await char.writeValueWithoutResponse(copy);
    }
  }

  private waitForMtu(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve();
      }, timeoutMs);
      this.mtuWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private resolveMtuWaiters(): void {
    const waiters = this.mtuWaiters.splice(0, this.mtuWaiters.length);
    for (const done of waiters) {
      done();
    }
  }

  private attachDevice(targetDevice: BluetoothDevice): void {
    if (this.device && this.device !== targetDevice) {
      this.device.removeEventListener('gattserverdisconnected', this.handleDisconnected);
      if (this.gattServer?.connected) {
        this.gattServer.disconnect();
      }
    }
    this.device = targetDevice;
    this.device.removeEventListener('gattserverdisconnected', this.handleDisconnected);
    this.device.addEventListener('gattserverdisconnected', this.handleDisconnected);
  }

  private waitForAdvertisement(
    device: BluetoothDevice,
    timeoutMs: number,
    externalController: AbortController,
  ): Promise<AdvertisementWaitOutcome> {
    const noop = () => {};
    if (typeof device.watchAdvertisements !== 'function') {
      return Promise.resolve({ status: 'unsupported', stopWatch: noop });
    }
    if (externalController.signal.aborted) {
      return Promise.resolve({ status: 'aborted', stopWatch: noop });
    }

    const scanController = new AbortController();
    let onExternalAbort = () => {};
    const stopWatch = () => {
      externalController.signal.removeEventListener('abort', onExternalAbort);
      if (!scanController.signal.aborted) {
        scanController.abort();
      }
    };

    return new Promise<AdvertisementWaitOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (
        status: AdvertisementWaitResult,
        keepScanAlive = false,
        errorMessage?: string,
      ) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        device.removeEventListener('advertisementreceived', onAdvertisement);
        if (!keepScanAlive) {
          stopWatch();
        }
        resolve({ status, errorMessage, stopWatch });
      };

      const onAdvertisement = () => finish('received', true);
      onExternalAbort = () => {
        stopWatch();
        finish('aborted');
      };

      device.addEventListener('advertisementreceived', onAdvertisement);
      externalController.signal.addEventListener('abort', onExternalAbort, { once: true });
      timer = setTimeout(() => finish('timeout'), timeoutMs);

      try {
        Promise.resolve(device.watchAdvertisements!({ signal: scanController.signal })).catch(
          (err) => {
            if (settled) return;
            const name = err instanceof Error ? err.name : '';
            const msg = err instanceof Error ? err.message : String(err);
            if (name === 'AbortError' || externalController.signal.aborted) {
              finish('aborted');
            } else {
              finish('unsupported', false, msg);
            }
          },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        finish('unsupported', false, msg);
      }
    });
  }

  private clearGattHandles(): void {
    if (this.controlChar) {
      this.controlChar.removeEventListener('characteristicvaluechanged', this.handleCharacteristicNotify);
    }
    this.controlChar = null;
    this.gattServer = null;
    this.notifyIndex = 0;
  }

  private setState(next: EpdConnectionState): void {
    this.state = next;
    this.callbacks.onStateChange?.(next);
  }

  private log(message: string, direction: EpdLogDirection = 'info'): void {
    this.callbacks.onLog?.(message, direction);
  }
}
