import { describe, expect, it, vi } from 'vitest';
import { cursorProvider, parseCursorUsageSummary } from '../src/providers/cursor';
import { DEFAULT_SETTINGS } from '../src/types/usage';

const ENTERPRISE_PAYLOAD = {
  billingCycleStart: '2026-11-30T16:06:35.000Z',
  billingCycleEnd: '2026-12-30T16:06:35.000Z',
  membershipType: 'enterprise',
  limitType: 'team',
  isUnlimited: false,
  autoModelSelectedDisplayMessage: "You've used 7% of your included total usage",
  namedModelSelectedDisplayMessage: "You've used 0% of your included API usage",
  individualUsage: {
    plan: {
      enabled: true,
      used: 1709,
      limit: 2000,
      remaining: 291,
      breakdown: {
        included: 1709,
        bonus: 0,
        total: 1709,
      },
      autoPercentUsed: 8.13809523809524,
      apiPercentUsed: 0,
      totalPercentUsed: 6.836,
    },
    onDemand: {
      enabled: true,
      used: 0,
      limit: 56800,
      remaining: 56800,
    },
  },
  teamUsage: {
    onDemand: {
      enabled: true,
      used: 21100424,
      limit: 800000000,
      remaining: 778899576,
    },
  },
};

describe('parseCursorUsageSummary', () => {
  it('parses enterprise usage-summary payload into plan and individual on-demand metrics (hiding team on-demand)', () => {
    const result = parseCursorUsageSummary(ENTERPRISE_PAYLOAD, 1_700_000_000_000);

    expect(result.status).toBe('ok');
    expect(result.channelId).toBe('cursor');
    expect(result.tierBadge).toBe('Enterprise');
    expect(result.metrics).toHaveLength(2);

    expect(result.metrics[0]).toMatchObject({
      id: 'cursor-plan-total',
      label: '包含总用量',
      usedPercent: 6.836,
      resetAt: '2026-12-30T16:06:35.000Z',
      subLabel: 'Auto 8.1% · API 0% · 基础计费 $17.09 / $20.00',
    });

    expect(result.metrics[1]).toMatchObject({
      id: 'cursor-individual-ondemand',
      label: '个人按需 (On-Demand)',
      usedPercent: 0,
      usedDisplay: '$0.00',
      totalDisplay: '$568.00',
      remainingDisplay: '$568.00',
      resetAt: '2026-12-30T16:06:35.000Z',
    });
  });

  it('falls back to used/limit percentage when totalPercentUsed is absent', () => {
    const result = parseCursorUsageSummary(
      {
        membershipType: 'pro',
        billingCycleEnd: '2026-12-30T00:00:00.000Z',
        individualUsage: {
          plan: {
            enabled: true,
            used: 500,
            limit: 2000,
            remaining: 1500,
          },
        },
      },
      1_700_000_000_000,
    );

    expect(result.status).toBe('ok');
    expect(result.tierBadge).toBe('Pro');
    expect(result.metrics).toHaveLength(1);
    expect(result.metrics[0]).toMatchObject({
      usedPercent: 25,
      usedDisplay: '$5.00',
      totalDisplay: '$20.00',
      remainingDisplay: '$15.00',
    });
  });

  it('returns error on invalid payload', () => {
    const result = parseCursorUsageSummary(null, 1_700_000_000_000);
    expect(result.status).toBe('error');
    expect(result.metrics).toEqual([]);
  });
});

describe('cursorProvider.fetchUsage', () => {
  it('returns ok result on valid JSON response', async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(ENTERPRISE_PAYLOAD), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const result = await cursorProvider.fetchUsage(DEFAULT_SETTINGS, {
      fetchFn,
      nowMs: () => 1_700_000_000_000,
    });

    expect(fetchFn).toHaveBeenCalledWith(
      'https://cursor.com/api/usage-summary',
      expect.objectContaining({
        method: 'GET',
        credentials: 'include',
      }),
    );
    expect(result.status).toBe('ok');
    expect(result.metrics).toHaveLength(2);
  });

  it('falls back to in-page query when background fetch gets 401/403', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response('Forbidden', { status: 403 }));
    const cursorPageQuery = vi.fn().mockResolvedValue({
      status: 200,
      payload: ENTERPRISE_PAYLOAD,
    });

    const result = await cursorProvider.fetchUsage(DEFAULT_SETTINGS, {
      fetchFn,
      cursorPageQuery,
      nowMs: () => 1_700_000_000_000,
    });

    expect(cursorPageQuery).toHaveBeenCalledWith(true);
    expect(result.status).toBe('ok');
    expect(result.metrics).toHaveLength(2);
  });

  it('returns unauthenticated on 401 response when no page fallback is available', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response('Unauthorized', { status: 401 }));

    const result = await cursorProvider.fetchUsage(DEFAULT_SETTINGS, {
      fetchFn,
      nowMs: () => 1_700_000_000_000,
    });

    expect(result.status).toBe('unauthenticated');
    expect(result.loginUrl).toBe('https://cursor.com/dashboard/usage');
  });

  it('returns unauthenticated on HTML redirect/login page', async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response('<html>Login</html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    );

    const result = await cursorProvider.fetchUsage(DEFAULT_SETTINGS, {
      fetchFn,
      nowMs: () => 1_700_000_000_000,
    });

    expect(result.status).toBe('unauthenticated');
  });
});
