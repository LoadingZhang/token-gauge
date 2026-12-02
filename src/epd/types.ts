import { ChannelId } from '../types/usage';

export const EPD_WIDTH = 400;
export const EPD_HEIGHT = 300;

export const EPD_SERVICE_UUID = '62750001-d828-918d-fb46-b6c11c675aec';
export const EPD_CONTROL_UUID = '62750002-d828-918d-fb46-b6c11c675aec';
export const EPD_VERSION_UUID = '62750003-d828-918d-fb46-b6c11c675aec';

/**
 * Subset of EPD-nRF5 BLE commands used by the dashboard.
 * SET_PINS (0x00) and SET_CONFIG (0x90) are intentionally omitted so device config stays intact.
 */
export const EpdCmd = {
  INIT: 0x01,
  CLEAR: 0x02,
  REFRESH: 0x05,
  SLEEP: 0x06,
  SET_TIME: 0x20,
  WRITE_IMG: 0x30,
} as const;

export const EPD_DRIVERS: Record<number, string> = {
  0x01: '4.2寸 (黑白, UC8176)',
  0x02: '4.2寸 (三色, SSD1619)',
  0x03: '4.2寸 (三色, UC8176)',
  0x04: '4.2寸 (黑白, SSD1619)',
  0x05: '4.2寸 (四色, JD79668)',
  0x06: '7.5寸 (黑白, UC8179)',
  0x07: '7.5寸 (三色, UC8179)',
  0x08: '7.5寸低分 (黑白, UC8159)',
  0x09: '7.5寸低分 (三色, UC8159)',
  0x0a: '7.5寸HD (黑白, SSD1677)',
  0x0b: '7.5寸HD (三色, SSD1677)',
  0x0c: '7.5寸 (四色, JD79665)',
  0x0d: '5.83寸 (四色, JD79665)',
  0x0e: '5.83寸低分 (三色, UC8159)',
  0x0f: '5.83寸低分 (黑白, UC8159)',
  0x10: '5.83寸 (三色, UC8179)',
  0x11: '5.83寸 (黑白, UC8179)',
};

export type EpdLayoutMode = 'overview' | 'focus';
export type EpdDataSourceMode = 'live' | 'demo-normal' | 'demo-warning';
export type EpdConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'transferring'
  | 'error';

export interface EpdPanelSettings {
  layoutMode: EpdLayoutMode;
  focusChannelId: ChannelId | 'auto';
  autoConnectOnOpen: boolean;
  autoRefreshEnabled: boolean;
  refreshIntervalMinutes: number;
  pushOnlyWhenChanged: boolean;
  acceptAllDevices: boolean;
  preferRle: boolean;
  lastFingerprint?: string;
  lastPushedAt?: number;
  lastDeviceId?: string;
  lastDeviceName?: string;
}

export const DEFAULT_EPD_PANEL_SETTINGS: EpdPanelSettings = {
  layoutMode: 'overview',
  focusChannelId: 'auto',
  autoConnectOnOpen: true,
  autoRefreshEnabled: false,
  refreshIntervalMinutes: 30,
  pushOnlyWhenChanged: true,
  acceptAllDevices: false,
  preferRle: true,
};

export interface EpdDeviceInfo {
  name: string;
  id: string;
  firmwareVersion: number;
  firmwareHex: string;
  driverId?: number;
  driverName?: string;
  configHex?: string;
  mtu: number;
  rleSupport: boolean;
  deviceTimeSec?: number;
}

export interface EpdTransferProgress {
  step: 'bw' | 'red' | 'refresh';
  chunkIndex: number;
  totalChunks: number;
  usedRle: boolean;
  elapsedMs: number;
}

export interface EpdPushSummary {
  packetCount: number;
  bwBytes: number;
  redBytes: number;
  usedRle: boolean;
  chunkSize: number;
  elapsedMs: number;
}
