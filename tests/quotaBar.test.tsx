import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuotaBar } from '../src/popup/components/QuotaBar';
import { QuotaMetric } from '../src/types/usage';

const monthly: QuotaMetric = {
  id: 'monthly', label: '本月费用额度', usedPercent: 25,
  usedDisplay: '¥250.00', totalDisplay: '¥1,000.00', remainingDisplay: '¥750.00',
};

afterEach(() => vi.useRealTimers());

describe('QuotaBar daily spending', () => {
  it('shows a tinted daily percentage badge before the monthly percentage and hides amounts', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T08:00:00Z'));
    const html = renderToStaticMarkup(<QuotaBar showAmounts={false} metric={{
      ...monthly,
      dailyUsage: { date: '2026-11-24', usedDisplay: '¥19.14', usedPercent: 1.9141 },
    }} />);
    expect(html).not.toContain('¥');
    expect(html).not.toContain('今日已用');
    expect(html).toContain('bg-sky-50');
    expect(html).toContain('今日 1.9%');
    expect(html.indexOf('今日 1.9%')).toBeLessThan(html.indexOf('25%'));
  });

  it('labels cached daily data with its date after midnight in Shanghai', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T16:00:00Z'));
    const html = renderToStaticMarkup(<QuotaBar showAmounts={false} metric={{
      ...monthly,
      dailyUsage: { date: '2026-11-24', usedDisplay: '¥19.14', usedPercent: 1.9141 },
    }} />);
    expect(html).toContain('2026-11-24 1.9%');
    expect(html).not.toContain('今日');
  });

  it('shows a zero daily percentage and omits the badge when no percentage is available', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T08:00:00Z'));
    const zero = renderToStaticMarkup(<QuotaBar showAmounts={false} metric={{
      ...monthly, dailyUsage: { date: '2026-11-24', usedDisplay: '¥0.00', usedPercent: 0 },
    }} />);
    expect(zero).toContain('今日 0%');
    const unavailable = renderToStaticMarkup(<QuotaBar showAmounts={false} metric={{
      ...monthly, dailyUsage: { date: '2026-11-24', usedDisplay: '¥0.00' },
    }} />);
    expect(unavailable).not.toContain('今日');
    expect(unavailable).not.toContain('¥');
    expect(unavailable).toContain('25%');
  });

  it('continues showing amount details for other channels by default', () => {
    const html = renderToStaticMarkup(<QuotaBar metric={monthly} />);
    expect(html).toContain('¥250.00');
    expect(html).toContain('¥1,000.00');
    expect(html).toContain('余 ¥750.00');
  });
});
