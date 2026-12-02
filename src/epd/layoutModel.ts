import { ChannelId, ChannelStatus, ChannelUsageResult, QuotaMetric } from '../types/usage';
import { clampPercent, formatPercent, shanghaiDate } from '../utils/format';
import { EpdLayoutMode } from './types';

export interface EpdMetricItem {
  id: string;
  groupName?: string;
  label: string;
  suffix?: string;
  usedPercent: number;
  percentText: string;
  alert: boolean;
  compactCountdown?: string;
  detailText?: string;
  dailyBadge?: string;
  remainingText?: string;
  statusBadge?: string;
}

export interface EpdChannelItem {
  channelId: string;
  title: string;
  tierBadge?: string;
  status: ChannelStatus;
  statusTitle: string;
  errorSummary?: string;
  hasAlert: boolean;
  peakPercent?: number;
  metrics: EpdMetricItem[];
}

export interface EpdDashboardModel {
  channels: EpdChannelItem[];
  activeCount: number;
  totalCount: number;
  hasAlert: boolean;
  peakPercent?: number;
  peakChannelTitle?: string;
  peakLabel?: string;
}

export const ALERT_THRESHOLD_PERCENT = 80;

const SHORT_CHANNEL_TITLES: Record<string, string> = {
  antigravity: 'Antigravity',
  'gemini-web': 'Gemini Web',
  'tencent-tokenhub': 'TokenHub',
  'tencent-token': '鹅厂 Token',
};

export function getShortChannelTitle(channelId: string, fallbackName: string): string {
  return SHORT_CHANNEL_TITLES[channelId] ?? fallbackName;
}

export function formatEpdResetTime(
  resetAt: string | undefined,
  options?: { nowMs?: number; longWindow?: boolean },
): string | undefined {
  if (!resetAt) return undefined;
  const targetMs = Date.parse(resetAt);
  if (!Number.isFinite(targetMs)) return undefined;

  const nowMs = options?.nowMs ?? Date.now();
  if (targetMs <= nowMs) return '待重置';

  const date = new Date(targetMs);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');

  if (options?.longWindow === true || targetMs - nowMs >= 24 * 3600_000) {
    return `${mm}/${dd} ${hh}:${min}`;
  }
  return `${hh}:${min}`;
}

function getShortWindowLabel(label: string): string {
  if (label.includes('5 小时') || label.toLowerCase() === '5h') return '5h';
  if (label.includes('周')) return '周';
  return label;
}

function getShortTokenHubLabel(metric: QuotaMetric): string {
  if (metric.id === 'tencent-personal-hunyuan' || metric.label.includes('混元')) {
    return '混元个人版';
  }
  if (metric.id === 'tencent-personal' || metric.label.includes('个人版')) {
    return '个人版';
  }
  return metric.label;
}

function formatDailyBadge(metric: QuotaMetric, nowMs: number): string | undefined {
  if (metric.dailyUsage?.usedPercent === undefined) return undefined;
  const prefix = metric.dailyUsage.date === shanghaiDate(nowMs) ? '今日' : metric.dailyUsage.date;
  const pct =
    metric.dailyUsage.usedPercent > 100
      ? `${metric.dailyUsage.usedPercent.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}%`
      : formatPercent(metric.dailyUsage.usedPercent);
  return `${prefix} ${pct}`;
}

function toEpdMetric(channelId: string, metric: QuotaMetric, nowMs: number): EpdMetricItem {
  const usedPercent = clampPercent(metric.usedPercent);
  const alert = usedPercent >= ALERT_THRESHOLD_PERCENT;

  // Privacy rule: tencent-token never displays RMB (¥) amounts on screen.
  if (channelId === 'tencent-token') {
    const dailyBadge = formatDailyBadge(metric, nowMs);
    const remainingText = `余 ${formatPercent(clampPercent(100 - usedPercent))}`;
    const detailParts = [dailyBadge, remainingText].filter((v): v is string => Boolean(v));
    return {
      id: metric.id,
      label: '本月额度',
      usedPercent,
      percentText: formatPercent(usedPercent),
      alert,
      dailyBadge,
      remainingText,
      statusBadge: metric.statusBadge,
      detailText: detailParts.join(' · '),
    };
  }

  if (channelId === 'tencent-tokenhub') {
    const label = getShortTokenHubLabel(metric);
    const hasAmounts = Boolean(metric.totalDisplay && metric.totalDisplay !== '0');
    const detailText = hasAmounts
      ? `${metric.usedDisplay ?? '0'}/${metric.totalDisplay}`
      : metric.statusBadge;
    return {
      id: metric.id,
      label,
      usedPercent,
      percentText: formatPercent(usedPercent),
      alert,
      compactCountdown: formatEpdResetTime(metric.resetAt, { nowMs, longWindow: true }),
      detailText,
      statusBadge: metric.statusBadge,
    };
  }

  if (channelId === 'antigravity') {
    const shortWindow = getShortWindowLabel(metric.label);
    return {
      id: metric.id,
      groupName: metric.groupName,
      label: shortWindow,
      usedPercent,
      percentText: formatPercent(usedPercent),
      alert,
      compactCountdown: formatEpdResetTime(metric.resetAt, {
        nowMs,
        longWindow: shortWindow === '周',
      }),
    };
  }

  if (channelId === 'gemini-web') {
    const shortWindow = getShortWindowLabel(metric.label);
    return {
      id: metric.id,
      label: shortWindow,
      usedPercent,
      percentText: formatPercent(usedPercent),
      alert,
      compactCountdown: formatEpdResetTime(metric.resetAt, {
        nowMs,
        longWindow: shortWindow === '周',
      }),
    };
  }

  const isLongWindow = metric.label.includes('周') || metric.label.includes('月');
  return {
    id: metric.id,
    groupName: metric.groupName,
    label: metric.label,
    usedPercent,
    percentText: formatPercent(usedPercent),
    alert,
    compactCountdown: formatEpdResetTime(metric.resetAt, {
      nowMs,
      longWindow: isLongWindow,
    }),
  };
}

function getStatusTitle(status: ChannelStatus): string {
  switch (status) {
    case 'ok':
      return '正常';
    case 'unauthenticated':
      return '未登录 / 会话过期';
    case 'unconfigured':
      return '未配置凭据';
    case 'error':
      return '查询异常';
  }
}

export function buildEpdDashboardModel(
  results: ChannelUsageResult[],
  nowMs = Date.now(),
): EpdDashboardModel {
  let activeCount = 0;
  let hasAlert = false;
  let peakPercent: number | undefined;
  let peakChannelTitle: string | undefined;
  let peakLabel: string | undefined;

  const channels: EpdChannelItem[] = results.map((result) => {
    const title = getShortChannelTitle(result.channelId, result.channelName);
    const metrics =
      result.status === 'ok'
        ? result.metrics.map((m) => toEpdMetric(result.channelId, m, nowMs))
        : [];

    if (result.status === 'ok') {
      activeCount++;
    }

    let channelPeak: number | undefined;
    let channelAlert = false;
    for (const metric of metrics) {
      if (metric.alert) {
        channelAlert = true;
        hasAlert = true;
      }
      if (channelPeak === undefined || metric.usedPercent > channelPeak) {
        channelPeak = metric.usedPercent;
      }
      if (peakPercent === undefined || metric.usedPercent >= peakPercent) {
        peakPercent = metric.usedPercent;
        peakChannelTitle = title;
        peakLabel = metric.groupName
          ? `${metric.groupName}·${metric.label}`
          : metric.suffix
            ? `${metric.label}·${metric.suffix}`
            : metric.label;
      }
    }

    return {
      channelId: result.channelId,
      title,
      tierBadge: result.tierBadge,
      status: result.status,
      statusTitle: getStatusTitle(result.status),
      errorSummary: result.errorMessage || (result.status === 'ok' && metrics.length === 0 ? '暂无配额指标' : undefined),
      hasAlert: channelAlert,
      peakPercent: channelPeak,
      metrics,
    };
  });

  return {
    channels,
    activeCount,
    totalCount: results.length,
    hasAlert,
    peakPercent,
    peakChannelTitle,
    peakLabel,
  };
}

export type EpdDensityTier = 'compact' | 'medium' | 'heavy';

export interface EpdLayoutRow {
  channels: EpdChannelItem[];
  weight: number;
}

function getChannelDensity(channel: EpdChannelItem): EpdDensityTier {
  if (channel.status !== 'ok' || channel.metrics.length <= 1) return 'compact';
  if (channel.metrics.length === 2) return 'medium';
  return 'heavy';
}

function countDistinctGroups(channel: EpdChannelItem): number {
  const named = new Set(
    channel.metrics.map((m) => m.groupName).filter((g): g is string => Boolean(g)),
  );
  if (named.size > 0) return named.size;
  return Math.max(1, Math.ceil(channel.metrics.length / 2));
}

function getSingleRowWeight(channel: EpdChannelItem): number {
  const density = getChannelDensity(channel);
  if (density === 'compact') return 58;
  if (density === 'medium') return 60;
  const groups = countDistinctGroups(channel);
  if (groups <= 1) return 100;
  if (groups === 2) return 120;
  return 144;
}

function getPairRowWeight(a: EpdChannelItem, b: EpdChannelItem): number {
  return getChannelDensity(a) === 'medium' || getChannelDensity(b) === 'medium' ? 84 : 72;
}

/**
 * Arranges up to 4 overview channels into adaptive rows so sparse single-metric cards
 * pair up compactly while multi-group channels receive full width and generous vertical space.
 */
export function planOverviewRows(channels: EpdChannelItem[]): EpdLayoutRow[] {
  const items = channels.slice(0, 4);
  if (items.length === 0) return [];
  if (items.length === 1) {
    return [{ channels: [items[0]], weight: 100 }];
  }

  const entries = items.map((channel, index) => ({
    channel,
    index,
    density: getChannelDensity(channel),
  }));

  if (entries.length === 2) {
    return entries.map((entry) => ({
      channels: [entry.channel],
      weight: getSingleRowWeight(entry.channel),
    }));
  }

  interface IndexedRow {
    order: number;
    row: EpdLayoutRow;
  }

  const byLightnessThenOrder = (
    a: (typeof entries)[number],
    b: (typeof entries)[number],
  ) => {
    const rank = (d: EpdDensityTier) => (d === 'compact' ? 0 : d === 'medium' ? 1 : 2);
    const diff = rank(a.density) - rank(b.density);
    return diff !== 0 ? diff : a.index - b.index;
  };

  const makePairRow = (
    first: (typeof entries)[number],
    second: (typeof entries)[number],
  ): IndexedRow => {
    const ordered = first.index <= second.index ? [first, second] : [second, first];
    return {
      order: ordered[0].index,
      row: {
        channels: [ordered[0].channel, ordered[1].channel],
        weight: getPairRowWeight(ordered[0].channel, ordered[1].channel),
      },
    };
  };

  const makeSingleRow = (entry: (typeof entries)[number]): IndexedRow => ({
    order: entry.index,
    row: {
      channels: [entry.channel],
      weight: getSingleRowWeight(entry.channel),
    },
  });

  const heavy = entries.filter((e) => e.density === 'heavy');
  const nonHeavy = entries.filter((e) => e.density !== 'heavy');

  if (entries.length === 3) {
    if (nonHeavy.length >= 2) {
      const sortedLight = [...nonHeavy].sort(byLightnessThenOrder);
      const paired = sortedLight.slice(0, 2);
      const pairedIds = new Set(paired.map((e) => e.index));
      const leftover = entries.find((e) => !pairedIds.has(e.index))!;
      return [makePairRow(paired[0], paired[1]), makeSingleRow(leftover)]
        .sort((a, b) => a.order - b.order)
        .map((r) => r.row);
    }
    return entries.map((entry) => ({
      channels: [entry.channel],
      weight: getSingleRowWeight(entry.channel),
    }));
  }

  // 4 channels
  if (heavy.length === 0) {
    return [
      {
        channels: [items[0], items[1]],
        weight: getPairRowWeight(items[0], items[1]),
      },
      {
        channels: [items[2], items[3]],
        weight: getPairRowWeight(items[2], items[3]),
      },
    ];
  }

  if (heavy.length === 1) {
    const sortedLight = [...nonHeavy].sort(byLightnessThenOrder);
    const pair = sortedLight.slice(0, 2);
    const singleNonHeavy = sortedLight[2];
    return [
      makePairRow(pair[0], pair[1]),
      makeSingleRow(singleNonHeavy),
      makeSingleRow(heavy[0]),
    ]
      .sort((a, b) => a.order - b.order)
      .map((r) => r.row);
  }

  if (heavy.length === 2) {
    return [
      makePairRow(nonHeavy[0], nonHeavy[1]),
      makeSingleRow(heavy[0]),
      makeSingleRow(heavy[1]),
    ]
      .sort((a, b) => a.order - b.order)
      .map((r) => r.row);
  }

  return entries.map((entry) => ({
    channels: [entry.channel],
    weight: getSingleRowWeight(entry.channel),
  }));
}

export function selectFocusChannel(
  channels: EpdChannelItem[],
  focusChannelId: ChannelId | 'auto',
): EpdChannelItem | undefined {
  if (channels.length === 0) return undefined;
  if (focusChannelId !== 'auto') {
    const matched = channels.find((c) => c.channelId === focusChannelId);
    if (matched) return matched;
  }

  let best = channels[0];
  let bestScore = best.status === 'ok' ? (best.peakPercent ?? 0) : -1;
  for (const ch of channels.slice(1)) {
    const score = ch.status === 'ok' ? (ch.peakPercent ?? 0) : -1;
    if (score > bestScore) {
      best = ch;
      bestScore = score;
    }
  }
  return best;
}

function round1(value: number): number {
  return Math.round(clampPercent(value) * 10) / 10;
}

/**
 * Generates a deterministic content fingerprint excluding `updatedAt` and wall-clock time
 * so e-paper refreshes only occur when displayed quota values or states actually change.
 */
export function computeContentFingerprint(
  results: ChannelUsageResult[],
  layoutMode: EpdLayoutMode,
  focusChannelId: ChannelId | 'auto',
): string {
  const canonical = {
    layoutMode,
    focusChannelId: layoutMode === 'focus' ? focusChannelId : 'overview',
    channels: results.map((r) => ({
      id: r.channelId,
      status: r.status,
      tier: r.tierBadge ?? '',
      err: r.status === 'ok' ? '' : (r.errorMessage ?? ''),
      metrics:
        r.status === 'ok'
          ? r.metrics.map((m) => ({
              id: m.id,
              group: m.groupName ?? '',
              label: m.label,
              used: round1(m.usedPercent),
              usedDisp: r.channelId === 'tencent-token' ? '' : (m.usedDisplay ?? ''),
              totalDisp: r.channelId === 'tencent-token' ? '' : (m.totalDisplay ?? ''),
              dailyDate: m.dailyUsage?.date ?? '',
              dailyUsed:
                m.dailyUsage?.usedPercent !== undefined
                  ? Math.round(m.dailyUsage.usedPercent * 10) / 10
                  : null,
              resetAt: m.resetAt ?? '',
              badge: m.statusBadge ?? '',
            }))
          : [],
    })),
  };

  const json = JSON.stringify(canonical);
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0')
  );
}

export function createDemoNormalResults(nowMs = Date.now()): ChannelUsageResult[] {
  const today = shanghaiDate(nowMs);
  return [
    {
      channelId: 'antigravity',
      channelName: 'Antigravity',
      status: 'ok',
      updatedAt: nowMs,
      metrics: [
        {
          id: 'ag-claude-5h',
          groupName: 'Claude',
          label: '5 小时窗口',
          usedPercent: 24.5,
          resetAt: new Date(nowMs + 2.5 * 3600_000).toISOString(),
        },
        {
          id: 'ag-claude-weekly',
          groupName: 'Claude',
          label: '周窗口',
          usedPercent: 41.0,
          resetAt: new Date(nowMs + 3.2 * 86400_000).toISOString(),
        },
        {
          id: 'ag-gemini-5h',
          groupName: 'Gemini Pro',
          label: '5 小时窗口',
          usedPercent: 12.0,
          resetAt: new Date(nowMs + 4.1 * 3600_000).toISOString(),
        },
        {
          id: 'ag-gemini-weekly',
          groupName: 'Gemini Pro',
          label: '周窗口',
          usedPercent: 18.5,
          resetAt: new Date(nowMs + 4.5 * 86400_000).toISOString(),
        },
      ],
    },
    {
      channelId: 'gemini-web',
      channelName: 'Gemini Web',
      tierBadge: 'AI Pro',
      status: 'ok',
      updatedAt: nowMs,
      metrics: [
        {
          id: 'GXU_FIVE_HOURLY',
          label: '5 小时窗口',
          usedPercent: 36.2,
          resetAt: new Date(nowMs + 1.8 * 3600_000).toISOString(),
        },
        {
          id: 'GXU_WEEKLY',
          label: '周窗口',
          usedPercent: 54.0,
          resetAt: new Date(nowMs + 5 * 86400_000).toISOString(),
        },
      ],
    },
    {
      channelId: 'tencent-tokenhub',
      channelName: '腾讯云 TokenHub',
      status: 'ok',
      updatedAt: nowMs,
      metrics: [
        {
          id: 'tencent-personal',
          label: 'TokenPlan 个人版',
          usedPercent: 16.8,
          usedDisplay: '8.4M',
          totalDisplay: '50M',
          remainingDisplay: '41.6M',
          resetAt: new Date(nowMs + 11 * 86400_000).toISOString(),
          statusBadge: '生效中',
        },
        {
          id: 'tencent-personal-hunyuan',
          label: 'TokenPlan 个人版 · 混元',
          usedPercent: 9.2,
          usedDisplay: '4.6M',
          totalDisplay: '50M',
          remainingDisplay: '45.4M',
          resetAt: new Date(nowMs + 11 * 86400_000).toISOString(),
          statusBadge: '生效中',
        },
      ],
    },
    {
      channelId: 'tencent-token',
      channelName: '鹅厂 Token',
      status: 'ok',
      updatedAt: nowMs,
      metrics: [
        {
          id: 'tencent-token-monthly',
          label: '本月费用额度',
          usedPercent: 29.9,
          usedDisplay: '¥1,243.52',
          totalDisplay: '¥4,152.00',
          remainingDisplay: '¥2,908.48',
          dailyUsage: {
            date: today,
            usedDisplay: '¥19.14',
            usedPercent: 1.9,
          },
        },
      ],
    },
  ];
}

export function createDemoWarningResults(nowMs = Date.now()): ChannelUsageResult[] {
  const today = shanghaiDate(nowMs);
  return [
    {
      channelId: 'antigravity',
      channelName: 'Antigravity',
      status: 'ok',
      updatedAt: nowMs,
      metrics: [
        {
          id: 'ag-claude-5h',
          groupName: 'Claude',
          label: '5 小时窗口',
          usedPercent: 86.0,
          resetAt: new Date(nowMs + 52 * 60_000).toISOString(),
        },
        {
          id: 'ag-claude-weekly',
          groupName: 'Claude',
          label: '周窗口',
          usedPercent: 74.5,
          resetAt: new Date(nowMs + 1.4 * 86400_000).toISOString(),
        },
        {
          id: 'ag-gemini-5h',
          groupName: 'Gemini Pro',
          label: '5 小时窗口',
          usedPercent: 32.0,
          resetAt: new Date(nowMs + 3.2 * 3600_000).toISOString(),
        },
        {
          id: 'ag-gemini-weekly',
          groupName: 'Gemini Pro',
          label: '周窗口',
          usedPercent: 45.0,
          resetAt: new Date(nowMs + 2.5 * 86400_000).toISOString(),
        },
      ],
    },
    {
      channelId: 'gemini-web',
      channelName: 'Gemini Web',
      tierBadge: 'AI Ultra',
      status: 'ok',
      updatedAt: nowMs,
      metrics: [
        {
          id: 'GXU_FIVE_HOURLY',
          label: '5 小时窗口',
          usedPercent: 92.4,
          resetAt: new Date(nowMs + 35 * 60_000).toISOString(),
        },
        {
          id: 'GXU_WEEKLY',
          label: '周窗口',
          usedPercent: 81.5,
          resetAt: new Date(nowMs + 2 * 86400_000).toISOString(),
        },
      ],
    },
    {
      channelId: 'tencent-tokenhub',
      channelName: '腾讯云 TokenHub',
      status: 'ok',
      updatedAt: nowMs,
      metrics: [
        {
          id: 'tencent-personal',
          label: 'TokenPlan 个人版',
          usedPercent: 83.2,
          usedDisplay: '41.6M',
          totalDisplay: '50M',
          remainingDisplay: '8.4M',
          resetAt: new Date(nowMs + 4 * 86400_000).toISOString(),
          statusBadge: '生效中',
        },
        {
          id: 'tencent-personal-hunyuan',
          label: 'TokenPlan 个人版 · 混元',
          usedPercent: 19.0,
          usedDisplay: '9.5M',
          totalDisplay: '50M',
          remainingDisplay: '40.5M',
          resetAt: new Date(nowMs + 4 * 86400_000).toISOString(),
          statusBadge: '生效中',
        },
      ],
    },
    {
      channelId: 'tencent-token',
      channelName: '鹅厂 Token',
      status: 'ok',
      updatedAt: nowMs,
      metrics: [
        {
          id: 'tencent-token-monthly',
          label: '本月费用额度',
          usedPercent: 95.4,
          usedDisplay: '¥3,960.00',
          totalDisplay: '¥4,152.00',
          remainingDisplay: '¥192.00',
          dailyUsage: {
            date: today,
            usedDisplay: '¥132.00',
            usedPercent: 3.2,
          },
        },
      ],
    },
  ];
}
