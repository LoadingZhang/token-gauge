import { ChannelUsageResult, ExtensionSettings, QuotaMetric } from '../types/usage';
import { clampPercent, formatPercent } from '../utils/format';
import { runInSiteTab } from './siteTab';
import { ChannelProvider, ProviderDeps } from './types';

const CURSOR_ORIGIN = 'https://cursor.com';
const CURSOR_USAGE_PAGE_URL = `${CURSOR_ORIGIN}/dashboard/usage`;
const CURSOR_USAGE_SUMMARY_URL = `${CURSOR_ORIGIN}/api/usage-summary`;
const LOGIN_MESSAGE =
  'Cursor 未登录或会话已过期，请先在当前浏览器打开 cursor.com/dashboard/usage 完成登录。';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) {
    return undefined;
  }
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

function formatUsdFromCents(cents: number): string {
  const dollars = cents / 100;
  return `$${dollars.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatMembershipBadge(membershipType: unknown): string | undefined {
  if (typeof membershipType !== 'string' || !membershipType.trim()) return undefined;
  const normalized = membershipType.trim().toLowerCase();
  const labels: Record<string, string> = {
    enterprise: 'Enterprise',
    team: 'Team',
    business: 'Business',
    ultra: 'Ultra',
    pro_plus: 'Pro+',
    pro: 'Pro',
    free: 'Free',
    free_trial: 'Trial',
  };
  return labels[normalized] ?? normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function baseResult(updatedAt: number): Omit<ChannelUsageResult, 'status' | 'metrics'> {
  return {
    channelId: 'cursor',
    channelName: 'Cursor',
    loginUrl: CURSOR_USAGE_PAGE_URL,
    updatedAt,
  };
}

function buildOnDemandMetric(
  id: string,
  label: string,
  onDemand: Record<string, unknown> | undefined,
  resetAt: string | undefined,
  groupName?: string,
): QuotaMetric | undefined {
  if (!onDemand || onDemand.enabled !== true) return undefined;
  const used = finiteNumber(onDemand.used);
  const limit = finiteNumber(onDemand.limit);
  const remaining = finiteNumber(onDemand.remaining);
  if (used === undefined) return undefined;

  if (limit !== undefined && limit > 0) {
    const usedPercent = clampPercent((used / limit) * 100);
    return {
      id,
      groupName,
      label,
      usedPercent,
      usedDisplay: formatUsdFromCents(used),
      totalDisplay: formatUsdFromCents(limit),
      remainingDisplay: formatUsdFromCents(remaining ?? Math.max(0, limit - used)),
      resetAt,
    };
  }

  return {
    id,
    groupName,
    label,
    usedPercent: 0,
    statusBadge: '无上限',
    subLabel: `当前周期已用 ${formatUsdFromCents(used)}`,
    resetAt,
  };
}

export function parseCursorUsageSummary(
  payload: unknown,
  updatedAt = Date.now(),
): ChannelUsageResult {
  const base = { ...baseResult(updatedAt), rawPayload: payload };
  const body = asRecord(payload);
  if (!body) {
    return {
      ...base,
      status: 'error',
      metrics: [],
      errorMessage: 'Cursor 配额接口返回格式异常，请稍后刷新。',
    };
  }

  const tierBadge = formatMembershipBadge(body.membershipType);
  const resetAt =
    typeof body.billingCycleEnd === 'string' && body.billingCycleEnd.trim()
      ? body.billingCycleEnd.trim()
      : undefined;
  const isUnlimited = body.isUnlimited === true;

  const metrics: QuotaMetric[] = [];
  const individual = asRecord(body.individualUsage);
  const plan = asRecord(individual?.plan);

  if (plan && plan.enabled !== false) {
    const used = finiteNumber(plan.used);
    const limit = finiteNumber(plan.limit);
    const remaining = finiteNumber(plan.remaining);
    const totalPct = finiteNumber(plan.totalPercentUsed);
    const autoPct = finiteNumber(plan.autoPercentUsed);
    const apiPct = finiteNumber(plan.apiPercentUsed);

    if (totalPct !== undefined) {
      const subParts: string[] = [];
      if (autoPct !== undefined) subParts.push(`Auto ${formatPercent(autoPct)}`);
      if (apiPct !== undefined) subParts.push(`API ${formatPercent(apiPct)}`);
      if (used !== undefined && limit !== undefined && limit > 0) {
        subParts.push(`基础计费 ${formatUsdFromCents(used)} / ${formatUsdFromCents(limit)}`);
      }
      metrics.push({
        id: 'cursor-plan-total',
        label: '包含总用量',
        usedPercent: clampPercent(totalPct),
        resetAt,
        statusBadge: isUnlimited ? '无限额度' : undefined,
        subLabel: subParts.length > 0 ? subParts.join(' · ') : undefined,
      });
    } else if (used !== undefined && limit !== undefined && limit > 0) {
      metrics.push({
        id: 'cursor-plan-total',
        label: '包含总用量',
        usedPercent: clampPercent((used / limit) * 100),
        usedDisplay: formatUsdFromCents(used),
        totalDisplay: formatUsdFromCents(limit),
        remainingDisplay: formatUsdFromCents(remaining ?? Math.max(0, limit - used)),
        resetAt,
        statusBadge: isUnlimited ? '无限额度' : undefined,
      });
    }
  }

  const individualOnDemand = buildOnDemandMetric(
    'cursor-individual-ondemand',
    '个人按需 (On-Demand)',
    asRecord(individual?.onDemand),
    resetAt,
  );
  if (individualOnDemand) {
    metrics.push(individualOnDemand);
  }

  if (metrics.length === 0) {
    return {
      ...base,
      tierBadge,
      status: 'error',
      metrics: [],
      errorMessage: 'Cursor 未返回可用的配额指标，请打开开发者选项查看原始响应。',
    };
  }

  return {
    ...base,
    tierBadge,
    status: 'ok',
    metrics,
  };
}

function isUnauthenticated(response: Response): boolean {
  if (
    response.status === 401 ||
    response.status === 403 ||
    response.type === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400)
  ) {
    return true;
  }
  if (response.url) {
    try {
      const parsed = new URL(response.url);
      if (
        (parsed.hostname !== 'cursor.com' && parsed.hostname !== 'www.cursor.com') ||
        parsed.pathname.includes('/login') ||
        parsed.pathname.includes('/signin')
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

// This function is serialized by chrome.scripting; keep it self-contained.
export async function queryCursorUsageInPage(): Promise<{
  status: number;
  payload?: unknown;
  error?: string;
}> {
  if (location.hostname !== 'cursor.com' && location.hostname !== 'www.cursor.com') {
    return { status: 401 };
  }
  try {
    const response = await fetch('/api/usage-summary', {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (
      response.status === 401 ||
      response.status === 403 ||
      response.headers.get('content-type')?.includes('text/html')
    ) {
      return { status: 401 };
    }
    if (!response.ok) return { status: response.status };
    return { status: response.status, payload: await response.json() };
  } catch {
    return { status: 0, error: 'Cursor 页面内查询失败，请打开 cursor.com/dashboard/usage 后刷新。' };
  }
}

export const cursorProvider: ChannelProvider = {
  id: 'cursor',
  name: 'Cursor',
  description: '复用浏览器登录态查询 cursor.com/dashboard/usage 套餐与按需额度',
  authType: 'cookie',

  async fetchUsage(
    _settings: ExtensionSettings,
    deps: ProviderDeps = {},
  ): Promise<ChannelUsageResult> {
    const fetchFn = deps.fetchFn ?? fetch;
    const base = baseResult((deps.nowMs ?? Date.now)());
    const pageQuery =
      deps.cursorPageQuery ??
      (deps.fetchFn
        ? undefined
        : (createIfMissing: boolean) =>
            runInSiteTab(CURSOR_ORIGIN, queryCursorUsageInPage, createIfMissing));

    const unauthenticated = (debug?: unknown): ChannelUsageResult => ({
      ...base,
      status: 'unauthenticated',
      metrics: [],
      errorMessage: LOGIN_MESSAGE,
      ...(debug !== undefined ? { rawPayload: debug } : {}),
    });

    const queryFromPage = async (
      createIfMissing: boolean,
    ): Promise<ChannelUsageResult | undefined> => {
      if (!pageQuery) return undefined;
      try {
        const res = await pageQuery(createIfMissing);
        if (!res) return undefined;
        if (res.status === 401 || res.status === 403) return unauthenticated({ source: 'tab', status: res.status });
        if (res.status !== 200) {
          return {
            ...base,
            status: 'error',
            metrics: [],
            errorMessage: res.error ?? `Cursor 页面请求失败 (HTTP ${res.status})`,
          };
        }
        return parseCursorUsageSummary(res.payload, base.updatedAt);
      } catch {
        return {
          ...base,
          status: 'error',
          metrics: [],
          errorMessage: '无法读取 Cursor 页面，请在扩展管理中允许访问 cursor.com 后重试。',
        };
      }
    };

    const recoverSession = async (debug?: unknown): Promise<ChannelUsageResult> =>
      (await queryFromPage(true)) ?? unauthenticated(debug);

    try {
      const response = await fetchFn(CURSOR_USAGE_SUMMARY_URL, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
      });

      if (isUnauthenticated(response)) {
        return recoverSession({
          source: 'background',
          status: response.status,
          type: response.type,
          url: response.url,
        });
      }

      if (!response.ok) {
        return {
          ...base,
          status: 'error',
          metrics: [],
          errorMessage: `Cursor 配额请求失败 (HTTP ${response.status})`,
        };
      }

      if (response.headers.get('content-type')?.includes('text/html')) {
        return recoverSession({
          source: 'background',
          status: response.status,
          contentType: response.headers.get('content-type'),
          url: response.url,
        });
      }

      const payload: unknown = await response.json();
      return parseCursorUsageSummary(payload, base.updatedAt);
    } catch (error) {
      const recovered = await queryFromPage(true);
      if (recovered) return recovered;
      return {
        ...base,
        status: 'error',
        metrics: [],
        errorMessage: error instanceof Error ? error.message : 'Cursor 网络请求异常',
      };
    }
  },
};
