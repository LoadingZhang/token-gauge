import { describe, expect, it } from 'vitest';
import {
  buildEpdDashboardModel,
  computeContentFingerprint,
  createDemoNormalResults,
  createDemoWarningResults,
  formatEpdResetTime,
  planOverviewRows,
  selectFocusChannel,
} from '../src/epd/layoutModel';
import { ChannelUsageResult } from '../src/types/usage';

describe('EPD dashboard layout model & fingerprint', () => {
  it('hides RMB amounts for tencent-token and preserves daily percent badge', () => {
    const now = Date.parse('2026-11-24T08:00:00Z');
    const normal = createDemoNormalResults(now);
    const model = buildEpdDashboardModel(normal, now);

    expect(model.activeCount).toBe(4);
    expect(model.totalCount).toBe(4);
    expect(model.hasAlert).toBe(false);

    const tencentToken = model.channels.find((c) => c.channelId === 'tencent-token');
    expect(tencentToken).toBeDefined();
    expect(tencentToken!.metrics).toHaveLength(1);
    const metric = tencentToken!.metrics[0];
    expect(metric.dailyBadge).toBe('今日 1.9%');
    expect(metric.remainingText).toBe('余 70.1%');
    expect(metric.detailText).toBe('今日 1.9% · 余 70.1%');
    expect(JSON.stringify(tencentToken)).not.toContain('¥');
  });

  it('flags metrics >= 80% as alert and auto-selects highest channel in focus mode', () => {
    const now = Date.parse('2026-11-24T08:00:00Z');
    const warning = createDemoWarningResults(now);
    const model = buildEpdDashboardModel(warning, now);

    expect(model.hasAlert).toBe(true);
    expect(model.peakPercent).toBe(95.4);
    expect(model.peakChannelTitle).toBe('鹅厂 Token');

    const focus = selectFocusChannel(model.channels, 'auto');
    expect(focus?.channelId).toBe('tencent-token');
  });

  it('keeps content fingerprint stable across wall-clock/updatedAt changes but detects real updates', () => {
    const t1 = Date.parse('2026-11-24T08:00:00Z');
    const t2 = Date.parse('2026-11-24T08:30:00Z');
    const base = createDemoNormalResults(t1);
    const laterWithSameQuota: ChannelUsageResult[] = base.map((ch) => ({
      ...ch,
      updatedAt: t2,
    }));

    const fp1 = computeContentFingerprint(base, 'overview', 'auto');
    const fp2 = computeContentFingerprint(laterWithSameQuota, 'overview', 'auto');
    expect(fp1).toBe(fp2);

    const changedQuota: ChannelUsageResult[] = base.map((ch) =>
      ch.channelId === 'gemini-web'
        ? {
            ...ch,
            metrics: ch.metrics.map((m, idx) =>
              idx === 0 ? { ...m, usedPercent: m.usedPercent + 1.5 } : m,
            ),
          }
        : ch,
    );
    const fp3 = computeContentFingerprint(changedQuota, 'overview', 'auto');
    expect(fp3).not.toBe(fp1);

    const fpFocus = computeContentFingerprint(base, 'focus', 'gemini-web');
    expect(fpFocus).not.toBe(fp1);
  });

  it('maps unauthenticated and error channel states cleanly', () => {
    const now = Date.parse('2026-11-24T08:00:00Z');
    const model = buildEpdDashboardModel(
      [
        {
          channelId: 'gemini-web',
          channelName: 'Gemini Web',
          status: 'unauthenticated',
          metrics: [],
          errorMessage: '请先登录 gemini.google.com',
          updatedAt: now,
        },
        {
          channelId: 'tencent-tokenhub',
          channelName: '腾讯云 TokenHub',
          status: 'unconfigured',
          metrics: [],
          errorMessage: '请配置 SecretId / SecretKey',
          updatedAt: now,
        },
      ],
      now,
    );

    expect(model.activeCount).toBe(0);
    expect(model.channels[0].statusTitle).toBe('未登录 / 会话过期');
    expect(model.channels[1].statusTitle).toBe('未配置凭据');
  });

  it('preserves Antigravity groupName and plans adaptive rows across 1-4 channels', () => {
    const now = Date.parse('2026-11-24T08:00:00Z');
    const demo = createDemoNormalResults(now);
    // Simulate user order: tencent-token (1), antigravity (4), gemini-web (2), tokenhub (1)
    const reordered: ChannelUsageResult[] = [
      demo[3],
      demo[0],
      demo[1],
      {
        ...demo[2],
        metrics: [demo[2].metrics[0]],
      },
    ];
    const model = buildEpdDashboardModel(reordered, now);
    const ag = model.channels.find((c) => c.channelId === 'antigravity')!;
    expect(ag.metrics[0].groupName).toBe('Claude');
    expect(ag.metrics[0].label).toBe('5h');
    expect(ag.metrics[1].label).toBe('周');

    const rows4 = planOverviewRows(model.channels);
    expect(rows4).toHaveLength(3);
    expect(rows4[0].channels.map((c) => c.channelId)).toEqual([
      'tencent-token',
      'tencent-tokenhub',
    ]);
    expect(rows4[1].channels.map((c) => c.channelId)).toEqual(['antigravity']);
    expect(rows4[2].channels.map((c) => c.channelId)).toEqual(['gemini-web']);
    expect(rows4[1].weight).toBeGreaterThan(rows4[0].weight);
    expect(rows4[0].weight).toBeGreaterThan(rows4[2].weight);

    // 4 compact/medium channels without heavy -> 2x2 grid
    const light4 = buildEpdDashboardModel([demo[3], demo[1], demo[2], demo[3]], now);
    const rowsLight4 = planOverviewRows(light4.channels);
    expect(rowsLight4).toHaveLength(2);
    expect(rowsLight4[0].channels).toHaveLength(2);
    expect(rowsLight4[1].channels).toHaveLength(2);

    // 3 channels (1 heavy + 2 compact/medium) -> pair + heavy full-width row
    const rows3 = planOverviewRows(model.channels.slice(0, 3));
    expect(rows3).toHaveLength(2);
    expect(rows3[0].channels.map((c) => c.channelId)).toEqual(['tencent-token', 'gemini-web']);
    expect(rows3[1].channels.map((c) => c.channelId)).toEqual(['antigravity']);

    // 2 channels -> 2 full-width rows with weighted height
    const rows2 = planOverviewRows(model.channels.slice(0, 2));
    expect(rows2).toHaveLength(2);
    expect(rows2[0].channels).toHaveLength(1);
    expect(rows2[1].channels).toHaveLength(1);
    expect(rows2[1].weight).toBeGreaterThan(rows2[0].weight);

    // 1 channel -> single full-screen card
    const rows1 = planOverviewRows(model.channels.slice(0, 1));
    expect(rows1).toHaveLength(1);
    expect(rows1[0].channels).toHaveLength(1);
  });

  it('formats reset time as HH:mm for hourly windows and MM/dd HH:mm for weekly/monthly windows', () => {
    const now = new Date(2026, 10, 24, 10, 15, 0).getTime();
    const hourlyReset = new Date(2026, 10, 24, 14, 5, 0).toISOString();
    const weeklyResetSoon = new Date(2026, 10, 24, 18, 30, 0).toISOString();
    const weeklyResetLater = new Date(2026, 11, 1, 9, 45, 0).toISOString();
    const expiredReset = new Date(2026, 10, 24, 9, 0, 0).toISOString();

    expect(formatEpdResetTime(hourlyReset, { nowMs: now, longWindow: false })).toBe('14:05');
    expect(formatEpdResetTime(weeklyResetSoon, { nowMs: now, longWindow: true })).toBe('11/24 18:30');
    expect(formatEpdResetTime(weeklyResetLater, { nowMs: now, longWindow: false })).toBe('12/01 09:45');
    expect(formatEpdResetTime(expiredReset, { nowMs: now, longWindow: false })).toBe('待重置');
    expect(formatEpdResetTime(undefined, { nowMs: now })).toBeUndefined();

    const model = buildEpdDashboardModel(
      [
        {
          channelId: 'gemini-web',
          channelName: 'Gemini Web',
          status: 'ok',
          updatedAt: now,
          metrics: [
            { id: 'h5', label: '5 小时窗口', usedPercent: 12, resetAt: hourlyReset },
            { id: 'wk', label: '周窗口', usedPercent: 30, resetAt: weeklyResetLater },
          ],
        },
        {
          channelId: 'tencent-tokenhub',
          channelName: '腾讯云 TokenHub',
          status: 'ok',
          updatedAt: now,
          metrics: [
            { id: 'tencent-personal', label: 'TokenPlan 个人版', usedPercent: 6, resetAt: weeklyResetLater },
          ],
        },
      ],
      now,
    );

    expect(model.channels[0].metrics[0].compactCountdown).toBe('14:05');
    expect(model.channels[0].metrics[1].compactCountdown).toBe('12/01 09:45');
    expect(model.channels[1].metrics[0].compactCountdown).toBe('12/01 09:45');
  });
});
