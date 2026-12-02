import {
  DEFAULT_EPD_PANEL_SETTINGS,
  EpdLayoutMode,
  EpdPanelSettings,
} from './types';

const EPD_SETTINGS_KEY = 'epd_panel_settings_v1';
const ALLOWED_INTERVALS = new Set([5, 15, 30, 60, 180, 360]);

export function mergeEpdSettings(
  raw: Partial<EpdPanelSettings> | undefined | null,
): EpdPanelSettings {
  const layoutMode: EpdLayoutMode = raw?.layoutMode === 'focus' ? 'focus' : 'overview';
  const interval =
    typeof raw?.refreshIntervalMinutes === 'number' &&
    ALLOWED_INTERVALS.has(raw.refreshIntervalMinutes)
      ? raw.refreshIntervalMinutes
      : DEFAULT_EPD_PANEL_SETTINGS.refreshIntervalMinutes;

  return {
    layoutMode,
    focusChannelId: raw?.focusChannelId ?? DEFAULT_EPD_PANEL_SETTINGS.focusChannelId,
    autoConnectOnOpen:
      raw?.autoConnectOnOpen ?? DEFAULT_EPD_PANEL_SETTINGS.autoConnectOnOpen,
    autoRefreshEnabled: raw?.autoRefreshEnabled === true,
    refreshIntervalMinutes: interval,
    pushOnlyWhenChanged: raw?.pushOnlyWhenChanged ?? DEFAULT_EPD_PANEL_SETTINGS.pushOnlyWhenChanged,
    acceptAllDevices: raw?.acceptAllDevices === true,
    preferRle: raw?.preferRle ?? DEFAULT_EPD_PANEL_SETTINGS.preferRle,
    lastFingerprint: typeof raw?.lastFingerprint === 'string' ? raw.lastFingerprint : undefined,
    lastPushedAt: typeof raw?.lastPushedAt === 'number' ? raw.lastPushedAt : undefined,
    lastDeviceId: typeof raw?.lastDeviceId === 'string' ? raw.lastDeviceId : undefined,
    lastDeviceName: typeof raw?.lastDeviceName === 'string' ? raw.lastDeviceName : undefined,
  };
}

function hasChromeStorage(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
}

export async function loadEpdSettings(): Promise<EpdPanelSettings> {
  if (hasChromeStorage()) {
    const res = await chrome.storage.local.get(EPD_SETTINGS_KEY);
    return mergeEpdSettings(res[EPD_SETTINGS_KEY] as Partial<EpdPanelSettings> | undefined);
  }

  try {
    const raw = globalThis.localStorage?.getItem(EPD_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_EPD_PANEL_SETTINGS };
    return mergeEpdSettings(JSON.parse(raw) as Partial<EpdPanelSettings>);
  } catch {
    return { ...DEFAULT_EPD_PANEL_SETTINGS };
  }
}

export async function saveEpdSettings(settings: EpdPanelSettings): Promise<void> {
  const normalized = mergeEpdSettings(settings);
  if (hasChromeStorage()) {
    await chrome.storage.local.set({ [EPD_SETTINGS_KEY]: normalized });
    return;
  }

  try {
    globalThis.localStorage?.setItem(EPD_SETTINGS_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage quota errors in fallback environment.
  }
}
