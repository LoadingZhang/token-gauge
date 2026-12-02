import {
  Activity,
  Bluetooth,
  BluetoothConnected,
  BluetoothOff,
  Clock,
  Download,
  Eraser,
  Monitor,
  RefreshCw,
  Send,
  Trash2,
  ZoomIn,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sortResultsByChannelOrder } from '../providers/registry';
import {
  ChannelId,
  ChannelUsageResult,
  DEFAULT_SETTINGS,
  ExtensionSettings,
  RuntimeRequest,
  RuntimeResponse,
} from '../types/usage';
import { formatAbsoluteTime, formatPercent } from '../utils/format';
import { BitmapFont, loadWqy16BitmapFont } from './bitmapFont';
import { EpdBleClient, EpdLogDirection } from './bleClient';
import {
  createDemoNormalResults,
  createDemoWarningResults,
  EpdDashboardModel,
} from './layoutModel';
import { EpdRenderOutput, renderEpdDashboard } from './renderer';
import { loadEpdSettings, saveEpdSettings } from './storage';
import {
  DEFAULT_EPD_PANEL_SETTINGS,
  EPD_HEIGHT,
  EPD_WIDTH,
  EpdConnectionState,
  EpdDataSourceMode,
  EpdDeviceInfo,
  EpdLayoutMode,
  EpdPanelSettings,
  EpdPushSummary,
  EpdTransferProgress,
} from './types';

interface LogEntry {
  id: number;
  time: string;
  text: string;
  direction: EpdLogDirection;
}

const INTERVAL_OPTIONS = [5, 15, 30, 60, 180, 360] as const;

function hasExtensionRuntime(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.runtime?.sendMessage);
}

function sendRuntimeMessage<T>(msg: RuntimeRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!hasExtensionRuntime()) {
      reject(new Error('当前非扩展环境'));
      return;
    }
    chrome.runtime.sendMessage(msg, (response: RuntimeResponse<T>) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!response) {
        reject(new Error('后台服务无响应'));
        return;
      }
      if (!response.ok) {
        reject(new Error(response.error));
        return;
      }
      resolve(response.data);
    });
  });
}

function formatClockTime(date = new Date()): string {
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

function formatRemainingCountdown(targetMs: number | null, nowMs: number): string {
  if (!targetMs) return '未开启';
  const diffSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  const hours = Math.floor(diffSec / 3600);
  const min = Math.floor((diffSec % 3600) / 60);
  const sec = diffSec % 60;
  if (hours > 0) {
    return `${hours}小时${String(min).padStart(2, '0')}分${String(sec).padStart(2, '0')}秒`;
  }
  if (min > 0) return `${min}分${String(sec).padStart(2, '0')}秒`;
  return `${sec}秒`;
}

export default function EpdApp() {
  const isRuntimeAvailable = hasExtensionRuntime();
  const bleSupported = EpdBleClient.isSupported();

  const [panelSettings, setPanelSettings] = useState<EpdPanelSettings>(DEFAULT_EPD_PANEL_SETTINGS);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [extensionSettings, setExtensionSettings] = useState<ExtensionSettings>(DEFAULT_SETTINGS);
  const [liveResults, setLiveResults] = useState<ChannelUsageResult[]>([]);
  const [dataSource, setDataSource] = useState<EpdDataSourceMode>(
    isRuntimeAvailable ? 'live' : 'demo-normal',
  );
  const [demoBaseTime] = useState(() => Date.now());
  const [previewScale, setPreviewScale] = useState<1 | 2>(2);
  const [loadingUsage, setLoadingUsage] = useState(false);
  const [usageError, setUsageError] = useState<string | null>(null);

  const [connState, setConnState] = useState<EpdConnectionState>('disconnected');
  const [autoConnecting, setAutoConnecting] = useState(false);
  const [deviceInfo, setDeviceInfo] = useState<EpdDeviceInfo | null>(null);
  const [permittedDevices, setPermittedDevices] = useState<BluetoothDevice[]>([]);
  const [progress, setProgress] = useState<EpdTransferProgress | null>(null);
  const [lastPushSummary, setLastPushSummary] = useState<EpdPushSummary | null>(null);
  const [pushNotice, setPushNotice] = useState<string | null>(null);
  const [bleError, setBleError] = useState<string | null>(null);

  const [dashboardModel, setDashboardModel] = useState<EpdDashboardModel | null>(null);
  const [bitmapFont, setBitmapFont] = useState<BitmapFont | null>(null);
  const [currentFingerprint, setCurrentFingerprint] = useState<string>('');
  const [nextRefreshAt, setNextRefreshAt] = useState<number | null>(null);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const [logs, setLogs] = useState<LogEntry[]>([]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const latestRenderRef = useRef<EpdRenderOutput | null>(null);
  const bleClientRef = useRef<EpdBleClient | null>(null);
  const nextLogIdRef = useRef(1);
  const scheduledBusyRef = useRef(false);

  const panelSettingsRef = useRef(panelSettings);
  panelSettingsRef.current = panelSettings;
  const dataSourceRef = useRef(dataSource);
  dataSourceRef.current = dataSource;
  const extensionSettingsRef = useRef(extensionSettings);
  extensionSettingsRef.current = extensionSettings;
  const permittedDevicesRef = useRef(permittedDevices);
  permittedDevicesRef.current = permittedDevices;
  const bitmapFontRef = useRef(bitmapFont);
  bitmapFontRef.current = bitmapFont;

  const appendLog = useCallback((text: string, direction: EpdLogDirection = 'info') => {
    setLogs((prev) => {
      const next: LogEntry = {
        id: nextLogIdRef.current++,
        time: formatClockTime(),
        text,
        direction,
      };
      return [...prev.slice(-29), next];
    });
  }, []);

  const updatePanelSettings = useCallback((updater: (prev: EpdPanelSettings) => EpdPanelSettings) => {
    setPanelSettings((prev) => {
      const next = updater(prev);
      void saveEpdSettings(next);
      return next;
    });
  }, []);

  const refreshPermittedDevices = useCallback(async (): Promise<BluetoothDevice[]> => {
    if (!bleClientRef.current) return [];
    const devices = await bleClientRef.current.getPermittedDevices();
    setPermittedDevices(devices);
    return devices;
  }, []);

  useEffect(() => {
    const client = new EpdBleClient({
      onStateChange: setConnState,
      onDeviceInfo: setDeviceInfo,
      onLog: appendLog,
    });
    bleClientRef.current = client;
    void client.getPermittedDevices().then(setPermittedDevices);

    const handlePageUnload = () => {
      client.disconnect();
    };
    window.addEventListener('pagehide', handlePageUnload);
    window.addEventListener('beforeunload', handlePageUnload);

    return () => {
      window.removeEventListener('pagehide', handlePageUnload);
      window.removeEventListener('beforeunload', handlePageUnload);
      client.disconnect();
      bleClientRef.current = null;
    };
  }, [appendLog]);

  useEffect(() => {
    let active = true;
    loadWqy16BitmapFont()
      .then((font) => {
        if (!active) return;
        setBitmapFont(font);
        appendLog(`已加载 1-bit 点阵字库 (${font.glyphs.size} 字形)`, 'info');
      })
      .catch((err) => {
        if (!active) return;
        const msg = err instanceof Error ? err.message : '加载点阵字库失败';
        appendLog(`点阵字库加载失败，回退系统字体: ${msg}`, 'info');
      });
    return () => {
      active = false;
    };
  }, [appendLog]);

  const fetchLiveUsage = useCallback(
    async (forceRefresh: boolean): Promise<ChannelUsageResult[]> => {
      if (!hasExtensionRuntime()) {
        return createDemoNormalResults(demoBaseTime);
      }
      setLoadingUsage(true);
      setUsageError(null);
      try {
        const [loadedExtSettings, usage] = await Promise.all([
          sendRuntimeMessage<ExtensionSettings>({ type: 'GET_SETTINGS' }),
          sendRuntimeMessage<ChannelUsageResult[]>({ type: 'GET_USAGE', forceRefresh }),
        ]);
        setExtensionSettings(loadedExtSettings);
        const ordered = sortResultsByChannelOrder(usage, loadedExtSettings.channelOrder);
        setLiveResults(ordered);
        return ordered;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '拉取用量数据失败';
        setUsageError(msg);
        appendLog(`拉取用量失败: ${msg}`, 'error');
        throw err;
      } finally {
        setLoadingUsage(false);
      }
    },
    [appendLog, demoBaseTime],
  );

  useEffect(() => {
    let active = true;
    (async () => {
      const loaded = await loadEpdSettings();
      if (!active) return;
      setPanelSettings(loaded);
      setSettingsLoaded(true);

      if (hasExtensionRuntime()) {
        void fetchLiveUsage(false)
          .then(() => fetchLiveUsage(true))
          .catch(() => {
            // Error already handled inside fetchLiveUsage.
          });
      }

      const client = bleClientRef.current;
      if (active && client && EpdBleClient.isSupported() && loaded.autoConnectOnOpen) {
        setAutoConnecting(true);
        try {
          const info = await client.autoConnectLastDevice({
            lastDeviceId: loaded.lastDeviceId,
            lastDeviceName: loaded.lastDeviceName,
          });
          if (active && info) {
            updatePanelSettings((prev) => ({
              ...prev,
              lastDeviceId: info.id,
              lastDeviceName: info.name,
            }));
            await refreshPermittedDevices();
          }
        } finally {
          if (active) setAutoConnecting(false);
        }
      }
    })();
    return () => {
      active = false;
      bleClientRef.current?.cancelAutoConnect();
    };
  }, [fetchLiveUsage, refreshPermittedDevices, updatePanelSettings]);

  const displayedResults = useMemo(() => {
    if (dataSource === 'demo-normal') {
      return createDemoNormalResults(demoBaseTime);
    }
    if (dataSource === 'demo-warning') {
      return createDemoWarningResults(demoBaseTime);
    }
    return sortResultsByChannelOrder(liveResults, extensionSettings.channelOrder);
  }, [dataSource, demoBaseTime, liveResults, extensionSettings.channelOrder]);

  const renderToCanvas = useCallback(
    (results: ChannelUsageResult[], settingsOverride?: EpdPanelSettings): EpdRenderOutput | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;

      const activeSettings = settingsOverride ?? panelSettingsRef.current;
      const latestTs = results.reduce((max, item) => Math.max(max, item.updatedAt || 0), 0);
      const output = renderEpdDashboard(ctx, results, {
        layoutMode: activeSettings.layoutMode,
        focusChannelId: activeSettings.focusChannelId,
        updatedAt: latestTs > 0 ? latestTs : Date.now(),
        bitmapFont: bitmapFontRef.current,
      });

      latestRenderRef.current = output;
      setDashboardModel(output.model);
      setCurrentFingerprint(output.fingerprint);
      return output;
    },
    [],
  );

  useEffect(() => {
    renderToCanvas(displayedResults, panelSettings);
  }, [displayedResults, panelSettings, bitmapFont, renderToCanvas]);

  const pushRenderedOutput = useCallback(
    async (output: EpdRenderOutput, forcePush: boolean): Promise<boolean> => {
      const client = bleClientRef.current;
      if (!client) return false;

      const settings = panelSettingsRef.current;
      if (!forcePush && settings.pushOnlyWhenChanged && settings.lastFingerprint === output.fingerprint) {
        appendLog('显示内容指纹未变化，跳过本次蓝牙刷屏', 'info');
        setPushNotice('显示内容未变化，已跳过蓝牙刷屏');
        return false;
      }

      setBleError(null);
      setPushNotice(null);
      setProgress(null);

      try {
        const summary = await client.sendPlanes(output.black, output.red, {
          preferRle: settings.preferRle,
          remembered: {
            lastDeviceId: settings.lastDeviceId,
            lastDeviceName: settings.lastDeviceName,
          },
          onProgress: setProgress,
        });
        setLastPushSummary(summary);
        setPushNotice(
          `发送成功 (${(summary.elapsedMs / 1000).toFixed(1)}s${summary.usedRle ? ' · RLE压缩' : ''})，墨水屏约需 15–30 秒完成物理刷新。`,
        );
        updatePanelSettings((prev) => ({
          ...prev,
          lastFingerprint: output.fingerprint,
          lastPushedAt: Date.now(),
          lastDeviceId: client.getDeviceInfo()?.id ?? prev.lastDeviceId,
          lastDeviceName: client.getDeviceInfo()?.name ?? prev.lastDeviceName,
        }));
        await refreshPermittedDevices();
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '推屏失败';
        setBleError(msg);
        throw err;
      } finally {
        setProgress(null);
      }
    },
    [appendLog, refreshPermittedDevices, updatePanelSettings],
  );

  const runScheduledCycle = useCallback(async () => {
    if (scheduledBusyRef.current) return;
    scheduledBusyRef.current = true;
    try {
      appendLog('触发定时自动刷新...', 'info');
      let latest = displayedResults;
      if (dataSourceRef.current === 'live' && hasExtensionRuntime()) {
        latest = await fetchLiveUsage(true);
      }
      const rendered = renderToCanvas(latest, panelSettingsRef.current);
      if (!rendered) return;

      const client = bleClientRef.current;
      const canAutoReconnect =
        Boolean(client?.isConnected()) ||
        Boolean(client?.getDeviceInfo()) ||
        permittedDevicesRef.current.length > 0;

      if (!canAutoReconnect) {
        appendLog('定时刷新已更新预览（尚未连接墨水屏，跳过蓝牙推送）', 'info');
        return;
      }

      await pushRenderedOutput(rendered, false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '定时刷新失败';
      appendLog(`定时刷新异常: ${msg}`, 'error');
    } finally {
      scheduledBusyRef.current = false;
    }
  }, [appendLog, displayedResults, fetchLiveUsage, pushRenderedOutput, renderToCanvas]);

  useEffect(() => {
    if (!settingsLoaded) return;
    if (!panelSettings.autoRefreshEnabled) {
      setNextRefreshAt(null);
      return;
    }
    const intervalMs = panelSettings.refreshIntervalMinutes * 60_000;
    setNextRefreshAt(Date.now() + intervalMs);
  }, [settingsLoaded, panelSettings.autoRefreshEnabled, panelSettings.refreshIntervalMinutes]);

  useEffect(() => {
    if (!panelSettings.autoRefreshEnabled || nextRefreshAt === null) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setClockNow(now);
      if (now >= nextRefreshAt) {
        setNextRefreshAt(now + panelSettings.refreshIntervalMinutes * 60_000);
        void runScheduledCycle();
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [panelSettings.autoRefreshEnabled, panelSettings.refreshIntervalMinutes, nextRefreshAt, runScheduledCycle]);

  const handleConnect = async (existingDevice?: BluetoothDevice) => {
    const client = bleClientRef.current;
    if (!client) return;
    setAutoConnecting(false);
    setBleError(null);
    setPushNotice(null);
    try {
      const info = await client.connect({
        acceptAllDevices: panelSettings.acceptAllDevices,
        existingDevice,
      });
      updatePanelSettings((prev) => ({
        ...prev,
        lastDeviceId: info.id,
        lastDeviceName: info.name,
      }));
      const devices = await refreshPermittedDevices();
      if (devices.length > 0) {
        const summary = devices.map((d) => d.name || d.id.slice(0, 8)).join(', ');
        appendLog(`持久化蓝牙授权已生效 (${devices.length}): ${summary}`, 'info');
      } else {
        appendLog(
          '浏览器未持久化此蓝牙授权（getDevices() 仍为空）。请开启 edge://flags/#enable-web-bluetooth-new-permissions-backend 并重启浏览器后再手动连接一次。',
          'info',
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '连接失败';
      setBleError(msg);
    }
  };

  const handleReconnect = async () => {
    const client = bleClientRef.current;
    if (!client) return;
    setAutoConnecting(false);
    setBleError(null);
    setPushNotice(null);
    try {
      const info = await client.reconnect({
        lastDeviceId: panelSettings.lastDeviceId,
        lastDeviceName: panelSettings.lastDeviceName,
      });
      updatePanelSettings((prev) => ({
        ...prev,
        lastDeviceId: info.id,
        lastDeviceName: info.name,
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : '重连失败';
      setBleError(msg);
    }
  };

  const handleManualPush = async () => {
    const output = latestRenderRef.current ?? renderToCanvas(displayedResults);
    if (!output) return;
    try {
      await pushRenderedOutput(output, true);
    } catch {
      // Error already surfaced via setBleError.
    }
  };

  const handleClearScreen = async () => {
    const client = bleClientRef.current;
    if (!client) return;
    if (!window.confirm('确认清除墨水屏当前显示内容？')) return;
    setBleError(null);
    setPushNotice(null);
    try {
      await client.clearScreen();
      setPushNotice('清屏指令已发送，请等待屏幕刷新完成。');
    } catch (err) {
      setBleError(err instanceof Error ? err.message : '清屏失败');
    }
  };

  const handleRestoreCalendar = async () => {
    const client = bleClientRef.current;
    if (!client) return;
    if (!window.confirm('确认同步当前时间并切回设备原生“日历模式”？')) return;
    setBleError(null);
    setPushNotice(null);
    try {
      await client.restoreCalendarMode();
      setPushNotice('已切回日历模式并同步当前时间。');
    } catch (err) {
      setBleError(err instanceof Error ? err.message : '切回日历模式失败');
    }
  };

  const handleDownloadPng = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const link = document.createElement('a');
    link.download = `token-gauge-epd-${EPD_WIDTH}x${EPD_HEIGHT}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
  };

  const handleRefreshUsage = async () => {
    if (dataSource !== 'live') {
      setDataSource('live');
    }
    try {
      await fetchLiveUsage(true);
    } catch {
      // Error surfaced via usageError.
    }
  };

  const progressPercent = useMemo(() => {
    if (!progress) return 0;
    if (progress.step === 'refresh') return 100;
    const base = progress.step === 'bw' ? 0 : 50;
    const ratio = progress.totalChunks > 0 ? progress.chunkIndex / progress.totalChunks : 1;
    return Math.min(99, Math.round(base + ratio * 50));
  }, [progress]);

  const progressLabel = useMemo(() => {
    if (!progress) return '';
    if (progress.step === 'refresh') return '正在发送屏幕刷新指令...';
    const stepText = progress.step === 'bw' ? '黑白平面' : '红色平面';
    return `${stepText} ${progress.chunkIndex}/${progress.totalChunks} (${(progress.elapsedMs / 1000).toFixed(1)}s)`;
  }, [progress]);

  const isBusy = connState === 'connecting' || connState === 'transferring';
  const isConnected = connState === 'connected' || connState === 'transferring';
  const availableChannels = useMemo(
    () =>
      displayedResults.map((r) => ({
        id: r.channelId as ChannelId,
        name: r.channelName,
      })),
    [displayedResults],
  );

  const fingerprintChanged =
    Boolean(currentFingerprint) && currentFingerprint !== panelSettings.lastFingerprint;

  return (
    <div className="min-h-screen bg-slate-100 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 px-6 py-3 backdrop-blur dark:border-slate-800 dark:bg-slate-900/95">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-slate-900 to-rose-600 text-white shadow-xs">
              <Monitor className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-bold leading-tight">
                墨水屏展示面板 · EPD 4.2" BWR
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                400×300 黑白红三色看板 · 兼容 EPD-nRF5 (`NRF_EPD_33CD`)
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleRefreshUsage()}
              disabled={loadingUsage}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingUsage ? 'animate-spin' : ''}`} />
              刷新用量数据
            </button>
            <button
              type="button"
              onClick={handleDownloadPng}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" />
              导出 400×300 PNG
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto grid max-w-6xl grid-cols-1 gap-5 p-6 lg:grid-cols-12">
        {/* Left column: Canvas Preview & Layout Controls */}
        <section className="space-y-4 lg:col-span-7">
          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-rose-600" />
                <h2 className="text-sm font-semibold">墨水屏实时预览</h2>
                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                  {EPD_WIDTH}×{EPD_HEIGHT}
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                <ZoomIn className="h-3.5 w-3.5 text-slate-400" />
                {([1, 2] as const).map((scale) => (
                  <button
                    key={scale}
                    type="button"
                    onClick={() => setPreviewScale(scale)}
                    className={`rounded-md px-2 py-1 text-xs font-medium cursor-pointer ${
                      previewScale === scale
                        ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300'
                    }`}
                  >
                    {scale}x
                  </button>
                ))}
              </div>
            </div>

            {usageError && dataSource === 'live' && (
              <div className="mb-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:bg-rose-950/50 dark:text-rose-300">
                {usageError}
              </div>
            )}

            <div className="flex justify-center rounded-xl bg-slate-200/70 p-4 dark:bg-slate-950">
              <div className="rounded-xl border-4 border-slate-800 bg-white p-2 shadow-md dark:border-slate-700">
                <canvas
                  ref={canvasRef}
                  width={EPD_WIDTH}
                  height={EPD_HEIGHT}
                  style={{
                    width: previewScale === 2 ? 'min(100%, 800px)' : '400px',
                    height: 'auto',
                  }}
                  className="epd-canvas block border border-slate-300 bg-white"
                />
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-3 border-t border-slate-100 pt-4 sm:grid-cols-2 dark:border-slate-800">
              <div>
                <span className="mb-1.5 block text-[11px] font-medium text-slate-500">
                  数据源
                </span>
                <div className="inline-flex rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
                  {(
                    [
                      { id: 'live', label: '实时数据', disabled: !isRuntimeAvailable },
                      { id: 'demo-normal', label: '示例：正常', disabled: false },
                      { id: 'demo-warning', label: '示例：告警', disabled: false },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      disabled={item.disabled}
                      onClick={() => setDataSource(item.id)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                        dataSource === item.id
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-slate-100'
                          : 'text-slate-600 hover:text-slate-900 dark:text-slate-300'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <span className="mb-1.5 block text-[11px] font-medium text-slate-500">
                  看板版式
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
                    {(
                      [
                        { id: 'overview', label: '多渠道总览' },
                        { id: 'focus', label: '单渠道聚焦' },
                      ] as Array<{ id: EpdLayoutMode; label: string }>
                    ).map((mode) => (
                      <button
                        key={mode.id}
                        type="button"
                        onClick={() =>
                          updatePanelSettings((prev) => ({ ...prev, layoutMode: mode.id }))
                        }
                        className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                          panelSettings.layoutMode === mode.id
                            ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-slate-100'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-300'
                        }`}
                      >
                        {mode.label}
                      </button>
                    ))}
                  </div>

                  {panelSettings.layoutMode === 'focus' && (
                    <select
                      aria-label="聚焦渠道"
                      value={panelSettings.focusChannelId}
                      onChange={(e) =>
                        updatePanelSettings((prev) => ({
                          ...prev,
                          focusChannelId: e.target.value as ChannelId | 'auto',
                        }))
                      }
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      <option value="auto">自动（峰值最高）</option>
                      {availableChannels.map((ch) => (
                        <option key={ch.id} value={ch.id}>
                          {ch.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>
            </div>

            {dashboardModel && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2 text-[11px] text-slate-600 dark:bg-slate-800/50 dark:text-slate-300">
                <span>
                  渠道 {dashboardModel.activeCount}/{dashboardModel.totalCount} 正常
                  {dashboardModel.peakPercent !== undefined
                    ? ` · 峰值 ${dashboardModel.peakChannelTitle} ${formatPercent(dashboardModel.peakPercent)}`
                    : ''}
                </span>
                <span className="font-mono text-[10px] text-slate-400">
                  指纹: {currentFingerprint || '-'}
                  {panelSettings.lastFingerprint
                    ? fingerprintChanged
                      ? ' (有更新)'
                      : ' (与上次推送一致)'
                    : ''}
                </span>
              </div>
            )}
          </div>
        </section>

        {/* Right column: BLE Connection, Push Controls, Scheduler & Logs */}
        <section className="space-y-4 lg:col-span-5">
          {/* Bluetooth Card */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                {isConnected ? (
                  <BluetoothConnected className="h-4 w-4 text-emerald-500" />
                ) : connState === 'error' ? (
                  <BluetoothOff className="h-4 w-4 text-rose-500" />
                ) : (
                  <Bluetooth className="h-4 w-4 text-indigo-500" />
                )}
                <h2 className="text-sm font-semibold">蓝牙设备连接</h2>
              </div>

              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  isConnected
                    ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                    : connState === 'connecting'
                      ? 'bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
                      : connState === 'error'
                        ? 'bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                        : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {connState === 'connected'
                  ? '已连接'
                  : autoConnecting
                    ? '自动连接中...'
                    : connState === 'connecting'
                      ? '连接中...'
                      : connState === 'transferring'
                        ? '传输中...'
                        : connState === 'error'
                          ? '连接异常'
                          : '未连接'}
              </span>
            </div>

            {!bleSupported && (
              <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/50 dark:text-amber-200">
                当前环境不支持 Web Bluetooth (`navigator.bluetooth`)，请在桌面版 Edge / Chrome 中打开此页面。
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!bleSupported || connState === 'transferring' || (connState === 'connecting' && !autoConnecting)}
                onClick={() => void handleConnect()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50 cursor-pointer"
              >
                <Bluetooth className="h-3.5 w-3.5" />
                连接墨水屏
              </button>

              <button
                type="button"
                disabled={!bleSupported || isBusy}
                onClick={() => void handleReconnect()}
                className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
              >
                重连
              </button>

              {isConnected && (
                <button
                  type="button"
                  disabled={connState === 'transferring'}
                  onClick={() => bleClientRef.current?.disconnect()}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 cursor-pointer"
                >
                  断开
                </button>
              )}
            </div>

            {autoConnecting && (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-sky-50 px-3 py-2 text-xs text-sky-700 dark:bg-sky-950/50 dark:text-sky-300">
                <span>
                  正在监听上次设备（{panelSettings.lastDeviceName || 'NRF_EPD'}）广播并自动连接...
                </span>
                <button
                  type="button"
                  onClick={() => {
                    bleClientRef.current?.cancelAutoConnect();
                    setAutoConnecting(false);
                  }}
                  className="shrink-0 font-medium underline hover:no-underline cursor-pointer"
                >
                  取消
                </button>
              </div>
            )}

            {!isConnected && permittedDevices.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="text-slate-500">已授权设备:</span>
                {permittedDevices.map((dev) => (
                  <button
                    key={dev.id}
                    type="button"
                    disabled={connState === 'connecting' && !autoConnecting}
                    onClick={() => void handleConnect(dev)}
                    className="rounded-md bg-slate-100 px-2 py-0.5 font-medium text-slate-700 hover:bg-indigo-50 hover:text-indigo-700 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
                  >
                    {dev.name || dev.id.slice(0, 8)}
                  </button>
                ))}
              </div>
            )}

            {bleSupported &&
              panelSettings.autoConnectOnOpen &&
              !isConnected &&
              !autoConnecting &&
              panelSettings.lastDeviceName &&
              permittedDevices.length === 0 && (
                <div className="rounded-lg bg-slate-50 px-3 py-2 text-[11px] leading-relaxed text-slate-500 dark:bg-slate-800/50 dark:text-slate-400">
                  当前浏览器未返回已记住的蓝牙权限（<code>getDevices()</code> 为空）。请开启{' '}
                  <code>edge://flags/#enable-web-bluetooth-new-permissions-backend</code>（Use the new
                  permissions backend for Web Bluetooth，配合{' '}
                  <code>#enable-experimental-web-platform-features</code>），并
                  <strong>完全重启浏览器</strong>后重新点击一次「连接墨水屏」；若浏览器中无此开关，可右键
                  <strong>固定此标签页</strong>保持连接。
                </div>
              )}

            <div className="space-y-1.5">
              <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={panelSettings.autoConnectOnOpen}
                  onChange={(e) =>
                    updatePanelSettings((prev) => ({
                      ...prev,
                      autoConnectOnOpen: e.target.checked,
                    }))
                  }
                  className="h-3.5 w-3.5 accent-indigo-600 rounded cursor-pointer"
                />
                <span>打开页面时自动连接上次设备</span>
              </label>

              <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={panelSettings.acceptAllDevices}
                  onChange={(e) =>
                    updatePanelSettings((prev) => ({
                      ...prev,
                      acceptAllDevices: e.target.checked,
                    }))
                  }
                  className="h-3.5 w-3.5 accent-indigo-600 rounded cursor-pointer"
                />
                <span>扫描全部蓝牙设备（默认仅筛选 NRF_EPD）</span>
              </label>
            </div>

            {deviceInfo && (
              <div className="grid grid-cols-2 gap-x-3 gap-y-1 rounded-lg bg-slate-50 px-3 py-2 text-[11px] dark:bg-slate-800/50">
                <div>
                  <span className="text-slate-400">设备: </span>
                  <span className="font-medium">{deviceInfo.name}</span>
                </div>
                <div>
                  <span className="text-slate-400">固件: </span>
                  <span className="font-mono font-medium">{deviceInfo.firmwareHex}</span>
                </div>
                <div className="col-span-2">
                  <span className="text-slate-400">驱动: </span>
                  <span className="font-medium">{deviceInfo.driverName || '等待设备上报'}</span>
                </div>
                <div>
                  <span className="text-slate-400">MTU: </span>
                  <span className="font-mono">{deviceInfo.mtu}</span>
                </div>
                <div>
                  <span className="text-slate-400">RLE 压缩: </span>
                  <span className="font-medium">{deviceInfo.rleSupport ? '支持' : '关闭'}</span>
                </div>
              </div>
            )}

            {bleSupported &&
              panelSettings.autoConnectOnOpen &&
              isConnected &&
              permittedDevices.length === 0 && (
                <div className="rounded-lg bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-800 dark:bg-amber-950/50 dark:text-amber-200">
                  当前蓝牙连接仅在本次标签页有效（<code>getDevices()</code> 仍为空），关闭标签页后无法自动重连。请开启{' '}
                  <code>edge://flags/#enable-web-bluetooth-new-permissions-backend</code>{' '}
                  并完全重启浏览器后重新点击「连接墨水屏」；若浏览器中无此开关，可固定此标签页或接入本地蓝牙桥接。
                </div>
              )}

            {bleError && (
              <div className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:bg-rose-950/50 dark:text-rose-300">
                {bleError}
              </div>
            )}
          </div>

          {/* Push Controls Card */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="text-sm font-semibold">推送与屏幕控制</h2>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!bleSupported || isBusy}
                onClick={() => void handleManualPush()}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
              >
                <Send className="h-3.5 w-3.5" />
                {connState === 'transferring' ? '正在推送到墨水屏...' : '推送到墨水屏'}
              </button>

              <button
                type="button"
                disabled={!isConnected || isBusy}
                onClick={() => void handleClearScreen()}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
              >
                <Eraser className="h-3.5 w-3.5" />
                清屏
              </button>

              <button
                type="button"
                disabled={!isConnected || isBusy}
                onClick={() => void handleRestoreCalendar()}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
              >
                <Clock className="h-3.5 w-3.5" />
                切回日历
              </button>
            </div>

            {progress && (
              <div className="space-y-1">
                <div className="flex justify-between text-[11px] text-slate-600 dark:text-slate-300">
                  <span>{progressLabel}</span>
                  <span className="font-mono">{progressPercent}%</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                  <div
                    className="h-full bg-rose-600 transition-all duration-150"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
              </div>
            )}

            {pushNotice && (
              <div className="rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                {pushNotice}
              </div>
            )}

            {lastPushSummary && !progress && (
              <p className="text-[11px] text-slate-400">
                上次传输：{lastPushSummary.packetCount} 包（黑白 {lastPushSummary.bwBytes}B + 红色{' '}
                {lastPushSummary.redBytes}B，分片 {lastPushSummary.chunkSize}B）
              </p>
            )}
          </div>

          {/* Scheduler Card */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Clock className="h-4 w-4 text-sky-500" />
                <h2 className="text-sm font-semibold">定时自动刷新</h2>
              </div>
              <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={panelSettings.autoRefreshEnabled}
                  onChange={(e) =>
                    updatePanelSettings((prev) => ({
                      ...prev,
                      autoRefreshEnabled: e.target.checked,
                    }))
                  }
                  className="h-4 w-4 accent-sky-600 rounded cursor-pointer"
                />
                <span>开启</span>
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <label className="space-y-1">
                <span className="block text-[11px] text-slate-500">刷新周期</span>
                <select
                  value={panelSettings.refreshIntervalMinutes}
                  onChange={(e) =>
                    updatePanelSettings((prev) => ({
                      ...prev,
                      refreshIntervalMinutes: Number(e.target.value),
                    }))
                  }
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800"
                >
                  {INTERVAL_OPTIONS.map((m) => (
                    <option key={m} value={m}>
                      {m >= 60 ? `每 ${m / 60} 小时` : `每 ${m} 分钟`}
                    </option>
                  ))}
                </select>
              </label>

              <div className="space-y-1">
                <span className="block text-[11px] text-slate-500">下次刷新倒计时</span>
                <div className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-xs dark:border-slate-700 dark:bg-slate-800">
                  {panelSettings.autoRefreshEnabled
                    ? formatRemainingCountdown(nextRefreshAt, clockNow)
                    : '未开启'}
                </div>
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={panelSettings.pushOnlyWhenChanged}
                onChange={(e) =>
                  updatePanelSettings((prev) => ({
                    ...prev,
                    pushOnlyWhenChanged: e.target.checked,
                  }))
                }
                className="h-3.5 w-3.5 accent-sky-600 rounded cursor-pointer"
              />
              <span>仅用量或状态变化时推送（指纹去重省电）</span>
            </label>

            <div className="rounded-lg bg-slate-50 px-3 py-2 text-[11px] leading-relaxed text-slate-500 dark:bg-slate-800/50 dark:text-slate-400">
              <p>
                保持此标签页开启（建议右键标签页「固定」）并完成一次蓝牙连接，即可定时自动拉取数据并刷屏。
              </p>
              {panelSettings.lastPushedAt && (
                <p className="mt-1 text-slate-600 dark:text-slate-300">
                  上次推屏：{formatAbsoluteTime(panelSettings.lastPushedAt)}
                </p>
              )}
            </div>
          </div>

          {/* Log Card */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-sm font-semibold">运行日志</h2>
              <button
                type="button"
                onClick={() => setLogs([])}
                className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
              >
                <Trash2 className="h-3 w-3" />
                清空
              </button>
            </div>
            <div className="h-44 overflow-y-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[11px] leading-relaxed text-slate-200">
              {logs.length === 0 ? (
                <div className="text-slate-500">暂无日志</div>
              ) : (
                logs.map((entry) => (
                  <div key={entry.id} className="break-all">
                    <span className="text-slate-500">{entry.time} </span>
                    <span
                      className={
                        entry.direction === 'error'
                          ? 'text-rose-400'
                          : entry.direction === 'rx'
                            ? 'text-emerald-400'
                            : entry.direction === 'tx'
                              ? 'text-sky-400'
                              : 'text-slate-200'
                      }
                    >
                      {entry.direction === 'tx'
                        ? '⇑ '
                        : entry.direction === 'rx'
                          ? '⇓ '
                          : ''}
                      {entry.text}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
